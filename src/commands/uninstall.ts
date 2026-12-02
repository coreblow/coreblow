import fs from "node:fs/promises";
import path from "node:path";
import { cancel, confirm, isCancel, multiselect, note, select } from "@clack/prompts";
import { formatCliCommand } from "../cli/command-format.js";
import { isNixMode } from "../config/config.js";
import { resolveGatewayService } from "../daemon/service.js";
import type { RuntimeEnv } from "../runtime.js";
import { stylePromptHint, stylePromptMessage, stylePromptTitle } from "../terminal/prompt-style.js";
import { resolveHomeDir, shortenHomeInString } from "../utils.js";
import { resolveCleanupPlanFromDisk } from "./cleanup-plan.js";
import {
  assertSafeStateDir,
  classifyWorkspaceSafety,
  removePath,
  removeStateAndLinkedPaths,
  removeWorkspaceDirs,
} from "./cleanup-utils.js";
import {
  cleanupShellRcFiles,
  detectCliInstallInfo,
  discoverSiblingProfiles,
  resolveBootstrapArtifacts,
  resolveCacheCleanupTargets,
  resolveDesktopCleanupTargets,
  type CliInstallInfo,
  type SiblingProfile,
} from "./uninstall-system.js";

type UninstallScope =
  | "service"
  | "state"
  | "workspace"
  | "app"
  | "caches"
  | "shellRc"
  | "bootstrapRuntime";
type InteractiveModeChoice = "keep-data" | "full" | "custom" | "cancel";

export type UninstallOptions = {
  service?: boolean;
  state?: boolean;
  workspace?: boolean;
  app?: boolean;
  all?: boolean;
  full?: boolean;
  data?: boolean;
  gui?: boolean;
  keepData?: boolean;
  yes?: boolean;
  nonInteractive?: boolean;
  dryRun?: boolean;
};

const multiselectStyled = <T>(params: Parameters<typeof multiselect<T>>[0]) =>
  multiselect({
    ...params,
    message: stylePromptMessage(params.message),
    options: params.options.map((opt) =>
      opt.hint === undefined ? opt : { ...opt, hint: stylePromptHint(opt.hint) },
    ),
  });

function addFullScopes(scopes: Set<UninstallScope>): void {
  scopes.add("service");
  scopes.add("state");
  scopes.add("workspace");
  scopes.add("app");
  scopes.add("caches");
  scopes.add("shellRc");
}

function addKeepDataScopes(scopes: Set<UninstallScope>): void {
  scopes.add("service");
  scopes.add("app");
  scopes.add("shellRc");
  scopes.add("bootstrapRuntime");
}

function buildScopeSelection(opts: UninstallOptions): {
  scopes: Set<UninstallScope>;
  hadExplicit: boolean;
  isFullMode: boolean;
} {
  const isFullMode = Boolean(opts.full || opts.all);
  const hadExplicit = Boolean(
    isFullMode ||
      opts.data ||
      opts.gui ||
      opts.keepData ||
      opts.service ||
      opts.state ||
      opts.workspace ||
      opts.app,
  );
  const scopes = new Set<UninstallScope>();
  if (isFullMode) {
    addFullScopes(scopes);
  }
  if (opts.keepData) {
    addKeepDataScopes(scopes);
  }
  if (opts.data) {
    scopes.add("state");
    scopes.add("caches");
  }
  if (opts.gui || opts.app) {
    scopes.add("app");
  }
  if (opts.service) {
    scopes.add("service");
  }
  if (opts.state) {
    scopes.add("state");
  }
  if (opts.workspace) {
    scopes.add("workspace");
  }
  return { scopes, hadExplicit, isFullMode };
}

async function stopAndUninstallService(
  runtime: RuntimeEnv,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (isNixMode) {
    runtime.error("Nix mode detected; service uninstall is disabled.");
    return false;
  }
  const service = resolveGatewayService();
  let loaded = false;
  try {
    loaded = await service.isLoaded({ env });
  } catch (err) {
    runtime.error(`Gateway service check failed: ${String(err)}`);
    return false;
  }
  if (!loaded) {
    runtime.log(`Gateway service ${service.notLoadedText}.`);
    return true;
  }
  try {
    await service.stop({ env, stdout: process.stdout });
  } catch (err) {
    runtime.error(`Gateway stop failed: ${String(err)}`);
  }
  try {
    await service.uninstall({ env, stdout: process.stdout });
    return true;
  } catch (err) {
    runtime.error(`Gateway uninstall failed: ${String(err)}`);
    return false;
  }
}

async function removeTargets(
  targets: readonly string[],
  runtime: RuntimeEnv,
  dryRun: boolean,
): Promise<void> {
  for (const target of targets) {
    await removePath(target, runtime, {
      dryRun,
      label: target,
    });
  }
}

async function removeBootstrapRuntimeArtifacts(
  stateDir: string,
  runtime: RuntimeEnv,
  dryRun: boolean,
): Promise<void> {
  const bootstrap = resolveBootstrapArtifacts(stateDir);
  const candidates = [bootstrap.nodeRuntimeDir, bootstrap.receiptPath, bootstrap.stampPath];
  for (const candidate of candidates) {
    const exists = await fs
      .lstat(candidate)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      continue;
    }
    await removePath(candidate, runtime, { dryRun, label: candidate });
  }
  if (!dryRun) {
    const remaining = await fs.readdir(bootstrap.runtimeDir).catch(() => null);
    if (remaining !== null && remaining.length === 0) {
      await fs.rmdir(bootstrap.runtimeDir).catch(() => {});
    }
  }
}

function logBackupRecommendation(runtime: RuntimeEnv) {
  runtime.log(`Recommended first: ${formatCliCommand("coreblow backup create")}`);
}

async function renderInteractiveSummary(params: {
  installInfo: CliInstallInfo;
  stateDir: string;
  workspaceDirs: readonly string[];
  siblingProfiles: readonly SiblingProfile[];
  desktopTargets: readonly string[];
}): Promise<void> {
  const service = resolveGatewayService();
  const serviceLoaded = await service.isLoaded({ env: process.env }).catch(() => false);
  const serviceStatus = serviceLoaded ? `${service.label} (${service.loadedText})` : `${service.label} (${service.notLoadedText})`;
  const siblingSummary =
    params.siblingProfiles.length > 0
      ? params.siblingProfiles.map((p) => `${p.name} (${shortenHomeInString(p.stateDir)})`).join(", ")
      : "none";
  const workspaceSummary =
    params.workspaceDirs.length > 0
      ? params.workspaceDirs.map((dir) => shortenHomeInString(dir)).join(", ")
      : "none";

  note(
    [
      `CLI install: ${params.installInfo.label}`,
      `Gateway service: ${serviceStatus}`,
      `Active state dir: ${shortenHomeInString(params.stateDir)}`,
      `Workspaces: ${workspaceSummary}`,
      `Sibling profiles: ${siblingSummary}`,
      `Desktop targets: ${params.desktopTargets.map((t) => shortenHomeInString(t)).slice(0, 2).join(", ")}`,
    ].join("\n"),
    "Detected CoreBlow Components",
  );
}

async function promptInteractiveScopes(params: {
  stateDir: string;
  installInfo: CliInstallInfo;
  workspaceDirs: readonly string[];
  siblingProfiles: readonly SiblingProfile[];
  desktopTargets: readonly string[];
  runtime: RuntimeEnv;
}): Promise<{ scopes: Set<UninstallScope>; isFullMode: boolean } | null> {
  await renderInteractiveSummary({
    installInfo: params.installInfo,
    stateDir: params.stateDir,
    workspaceDirs: params.workspaceDirs,
    siblingProfiles: params.siblingProfiles,
    desktopTargets: params.desktopTargets,
  });

  const mode = await select<InteractiveModeChoice>({
    message: stylePromptMessage("Select uninstall mode"),
    options: [
      {
        value: "keep-data",
        label: "Keep data",
        hint: "Remove service, Desktop app, and shell RC; keep state & workspaces",
      },
      {
        value: "full",
        label: "Full uninstall",
        hint: "Remove service, active state, safe workspaces, Desktop app/data, caches, and shell RC",
      },
      {
        value: "custom",
        label: "Custom scopes",
        hint: "Choose individual components",
      },
      {
        value: "cancel",
        label: "Cancel",
      },
    ],
    initialValue: "keep-data",
  });

  if (isCancel(mode) || mode === "cancel") {
    cancel(stylePromptTitle("Uninstall cancelled.") ?? "Uninstall cancelled.");
    params.runtime.exit(0);
    return null;
  }

  const scopes = new Set<UninstallScope>();
  if (mode === "keep-data") {
    addKeepDataScopes(scopes);
    return { scopes, isFullMode: false };
  }
  if (mode === "full") {
    addFullScopes(scopes);
    return { scopes, isFullMode: true };
  }

  const selection = await multiselectStyled<UninstallScope>({
    message: "Uninstall which components?",
    options: [
      {
        value: "service",
        label: "Gateway service",
        hint: "launchd / systemd / schtasks",
      },
      { value: "state", label: "State + config", hint: shortenHomeInString(params.stateDir) },
      { value: "workspace", label: "Workspaces", hint: "agent files (custom repos protected)" },
      { value: "app", label: "CoreBlow Desktop", hint: "app bundle + Electron userData" },
      { value: "caches", label: "XDG / OS caches", hint: "cache + local share directories" },
      { value: "shellRc", label: "Shell RC entries", hint: "remove # CoreBlow PATH & completions" },
    ],
    initialValues: ["service", "app", "shellRc"],
  });

  if (isCancel(selection)) {
    cancel(stylePromptTitle("Uninstall cancelled.") ?? "Uninstall cancelled.");
    params.runtime.exit(0);
    return null;
  }

  for (const value of selection) {
    scopes.add(value);
  }
  return { scopes, isFullMode: false };
}

async function resolveSafeWorkspacesForRemoval(params: {
  workspaceDirs: readonly string[];
  stateDir: string;
  interactive: boolean;
  yes: boolean;
  dryRun: boolean;
  runtime: RuntimeEnv;
}): Promise<string[]> {
  const approved: string[] = [];
  for (const workspace of params.workspaceDirs) {
    const safety = await classifyWorkspaceSafety(workspace, { stateDir: params.stateDir });
    if (safety.safe) {
      approved.push(workspace);
      continue;
    }

    const displayDir = shortenHomeInString(workspace);
    if (!params.interactive || params.yes) {
      params.runtime.log(
        `Skipping custom user workspace ${displayDir} (${safety.reason}); remove manually if intended.`,
      );
      continue;
    }

    const confirmCustom = await confirm({
      message: stylePromptMessage(
        `Workspace ${displayDir} ${safety.reason} and looks like a user project. Delete anyway?`,
      ),
      initialValue: false,
    });
    if (!isCancel(confirmCustom) && confirmCustom) {
      approved.push(workspace);
    } else {
      params.runtime.log(`Preserved custom user workspace: ${displayDir}`);
    }
  }
  return approved;
}

async function handleSiblingProfilesCleanup(params: {
  siblingProfiles: readonly SiblingProfile[];
  isFullMode: boolean;
  includesState: boolean;
  interactive: boolean;
  yes: boolean;
  dryRun: boolean;
  runtime: RuntimeEnv;
}): Promise<void> {
  if (params.siblingProfiles.length === 0 || (!params.isFullMode && !params.includesState)) {
    return;
  }
  const summary = params.siblingProfiles
    .map((p) => `${p.name} (${shortenHomeInString(p.stateDir)})`)
    .join(", ");

  if (!params.interactive || params.yes) {
    params.runtime.log(
      `Preserved ${params.siblingProfiles.length} sibling profile(s): ${summary} (run with --profile <name> to uninstall individually).`,
    );
    return;
  }

  if (!params.isFullMode) {
    params.runtime.log(`Preserved sibling profile(s): ${summary}.`);
    return;
  }

  const removeSiblings = await confirm({
    message: stylePromptMessage(
      `Also stop services and remove ${params.siblingProfiles.length} sibling profile(s) (${summary})?`,
    ),
    initialValue: false,
  });
  if (isCancel(removeSiblings) || !removeSiblings) {
    params.runtime.log(`Preserved sibling profile(s): ${summary}.`);
    return;
  }

  for (const sibling of params.siblingProfiles) {
    if (params.dryRun) {
      params.runtime.log(`[dry-run] stop service and remove sibling profile ${shortenHomeInString(sibling.stateDir)}`);
      continue;
    }
    const siblingEnv: NodeJS.ProcessEnv = {
      ...process.env,
      COREBLOW_PROFILE: sibling.name,
      COREBLOW_STATE_DIR: sibling.stateDir,
    };
    await stopAndUninstallService(params.runtime, siblingEnv);
    await removePath(sibling.stateDir, params.runtime, {
      dryRun: params.dryRun,
      label: sibling.stateDir,
    });
  }
}

export async function uninstallCommand(runtime: RuntimeEnv, opts: UninstallOptions) {
  if (opts.data && opts.keepData) {
    runtime.error("Cannot combine --data with --keep-data.");
    runtime.exit(1);
    return;
  }

  const interactive = !opts.nonInteractive;
  if (!interactive && !opts.yes) {
    runtime.error("Non-interactive mode requires --yes.");
    runtime.exit(1);
    return;
  }

  const initialSelection = buildScopeSelection(opts);
  if (!initialSelection.hadExplicit && !interactive) {
    runtime.error("Non-interactive mode requires explicit scopes (use --full or --all).");
    runtime.exit(1);
    return;
  }

  const dryRun = Boolean(opts.dryRun);
  const { stateDir, configPath, oauthDir, configInsideState, oauthInsideState, workspaceDirs } =
    resolveCleanupPlanFromDisk();
  const installInfo = detectCliInstallInfo({ isNixMode });
  const siblingProfiles = await discoverSiblingProfiles({ activeStateDir: stateDir });
  const desktopTargets = await resolveDesktopCleanupTargets();
  const cacheTargets = resolveCacheCleanupTargets();

  let scopes = initialSelection.scopes;
  let isFullMode = initialSelection.isFullMode;

  if (!initialSelection.hadExplicit) {
    const prompted = await promptInteractiveScopes({
      stateDir,
      installInfo,
      workspaceDirs,
      siblingProfiles,
      desktopTargets,
      runtime,
    });
    if (!prompted) {
      return;
    }
    scopes = prompted.scopes;
    isFullMode = prompted.isFullMode;
  }

  if (scopes.size === 0) {
    runtime.log("Nothing selected.");
    return;
  }

  if (scopes.has("state") || scopes.has("caches") || scopes.has("bootstrapRuntime")) {
    const stateCheck = assertSafeStateDir(stateDir);
    if (!stateCheck.safe) {
      runtime.error(stateCheck.reason ?? "Refusing to remove unsafe state directory.");
      runtime.exit(1);
      return;
    }
  }

  if (interactive && !opts.yes) {
    const ok = await confirm({
      message: stylePromptMessage("Proceed with uninstall?"),
    });
    if (isCancel(ok) || !ok) {
      cancel(stylePromptTitle("Uninstall cancelled.") ?? "Uninstall cancelled.");
      runtime.exit(0);
      return;
    }
  }

  if (scopes.has("state") || scopes.has("workspace")) {
    logBackupRecommendation(runtime);
  }

  if (scopes.has("service")) {
    if (dryRun) {
      runtime.log("[dry-run] remove gateway service");
    } else {
      await stopAndUninstallService(runtime);
    }
  }

  if (scopes.has("state")) {
    const preserveDirs =
      opts.data && !isFullMode && !opts.keepData
        ? (() => {
            const bootstrap = resolveBootstrapArtifacts(stateDir);
            return [bootstrap.runtimeDir, bootstrap.sourceDir];
          })()
        : undefined;
    await removeStateAndLinkedPaths(
      { stateDir, configPath, oauthDir, configInsideState, oauthInsideState },
      runtime,
      { dryRun, preserveDirs },
    );
  }

  if (scopes.has("bootstrapRuntime") && !scopes.has("state")) {
    await removeBootstrapRuntimeArtifacts(stateDir, runtime, dryRun);
  }

  if (scopes.has("workspace")) {
    const safeWorkspaces = await resolveSafeWorkspacesForRemoval({
      workspaceDirs,
      stateDir,
      interactive,
      yes: Boolean(opts.yes),
      dryRun,
      runtime,
    });
    if (safeWorkspaces.length > 0) {
      await removeWorkspaceDirs(safeWorkspaces, runtime, { dryRun });
    }
  }

  if (scopes.has("app")) {
    await removeTargets(desktopTargets, runtime, dryRun);
  }

  if (scopes.has("caches")) {
    await removeTargets(cacheTargets, runtime, dryRun);
  }

  if (scopes.has("shellRc")) {
    await cleanupShellRcFiles(runtime, { dryRun });
  }

  await handleSiblingProfilesCleanup({
    siblingProfiles,
    isFullMode,
    includesState: scopes.has("state"),
    interactive,
    yes: Boolean(opts.yes),
    dryRun,
    runtime,
  });

  runtime.log(installInfo.uninstallHint);

  if (scopes.has("state") && !scopes.has("workspace")) {
    const home = resolveHomeDir();
    if (home && workspaceDirs.some((dir) => dir.startsWith(path.resolve(home)))) {
      runtime.log("Tip: workspaces were preserved. Re-run with --workspace to remove them.");
    }
  }
}
