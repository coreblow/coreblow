import fs from "node:fs/promises";
import path from "node:path";
import { resolveDefaultAgentWorkspaceDir } from "../agents/workspace.js";
import type { CoreBlowConfig } from "../config/config.js";
import type { RuntimeEnv } from "../runtime.js";
import { resolveHomeDir, resolveUserPath, shortenHomeInString } from "../utils.js";

export type RemovalResult = {
  ok: boolean;
  skipped?: boolean;
};

export type CleanupResolvedPaths = {
  stateDir: string;
  configPath: string;
  oauthDir: string;
  configInsideState: boolean;
  oauthInsideState: boolean;
};

export function collectWorkspaceDirs(cfg: CoreBlowConfig | undefined): string[] {
  const dirs = new Set<string>();
  const defaults = cfg?.agents?.defaults;
  if (typeof defaults?.workspace === "string" && defaults.workspace.trim()) {
    dirs.add(resolveUserPath(defaults.workspace));
  }
  const list = Array.isArray(cfg?.agents?.list) ? cfg?.agents?.list : [];
  for (const agent of list) {
    const workspace = (agent as { workspace?: unknown }).workspace;
    if (typeof workspace === "string" && workspace.trim()) {
      dirs.add(resolveUserPath(workspace));
    }
  }
  if (dirs.size === 0) {
    dirs.add(resolveDefaultAgentWorkspaceDir());
  }
  return [...dirs];
}

export function buildCleanupPlan(params: {
  cfg: CoreBlowConfig | undefined;
  stateDir: string;
  configPath: string;
  oauthDir: string;
}): {
  configInsideState: boolean;
  oauthInsideState: boolean;
  workspaceDirs: string[];
} {
  return {
    configInsideState: isPathWithin(params.configPath, params.stateDir),
    oauthInsideState: isPathWithin(params.oauthDir, params.stateDir),
    workspaceDirs: collectWorkspaceDirs(params.cfg),
  };
}

export function isPathWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

const UNSAFE_POSIX_TARGETS = new Set([
  "/Users",
  "/home",
  "/Applications",
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/var",
  "/opt",
  "/Library",
]);

const UNSAFE_WINDOWS_TARGETS = new Set([
  "users",
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
]);

function normalizePathForComparison(target: string): string {
  return path.resolve(target).replace(/[\\/]+$/, "") || path.parse(path.resolve(target)).root;
}

/** Return true if removing `target` would target root, home, or a system/app container. */
export function isUnsafeRemovalTarget(
  target: string,
  options?: { homeDir?: string },
): boolean {
  if (!target || !target.trim()) {
    return true;
  }
  const trimmed = target.trim();
  const isWinStyle = /^[a-zA-Z]:[\\/]/.test(trimmed) || process.platform === "win32";
  const pathApi = isWinStyle ? path.win32 : path.posix;
  const resolved = isWinStyle ? pathApi.resolve(trimmed) : path.resolve(trimmed);
  const root = pathApi.parse(resolved).root;
  if (resolved === root) {
    return true;
  }

  const normalized = resolved.replace(/[\\/]+$/, "");
  const home = options?.homeDir ?? resolveHomeDir();
  if (home) {
    const resolvedHome = isWinStyle ? pathApi.resolve(home) : path.resolve(home);
    if (normalizePathForComparison(normalized) === normalizePathForComparison(resolvedHome)) {
      return true;
    }
    if (isWinStyle && normalized.toLowerCase() === resolvedHome.replace(/[\\/]+$/, "").toLowerCase()) {
      return true;
    }
  }

  if (UNSAFE_POSIX_TARGETS.has(normalized)) {
    return true;
  }

  if (isWinStyle) {
    const withoutDrive = normalized.slice(root.length).replace(/\\/g, "/").toLowerCase();
    if (UNSAFE_WINDOWS_TARGETS.has(withoutDrive)) {
      return true;
    }
  }

  return false;
}

/** Validate that a resolved state directory is safe to delete. */
export function assertSafeStateDir(
  stateDir: string,
  options?: { homeDir?: string },
): { safe: boolean; reason?: string } {
  if (isUnsafeRemovalTarget(stateDir, options)) {
    const display = shortenHomeInString(stateDir || "<empty>");
    return {
      safe: false,
      reason: `Refusing to remove unsafe state directory: ${display}`,
    };
  }
  return { safe: true };
}

function isUnderCoreBlowHomeDir(resolvedWorkspace: string, homeDir: string): boolean {
  const resolvedHome = path.resolve(homeDir);
  if (!isPathWithin(resolvedWorkspace, resolvedHome)) {
    return false;
  }
  const rel = path.relative(resolvedHome, resolvedWorkspace);
  if (!rel || rel === ".") {
    return false;
  }
  const topSegment = rel.split(path.sep)[0] ?? "";
  return topSegment === ".coreblow" || topSegment.startsWith(".coreblow-");
}

/** Classify whether a workspace directory is safe for automatic removal during uninstall. */
export async function classifyWorkspaceSafety(
  workspaceDir: string,
  options?: { homeDir?: string; stateDir?: string },
): Promise<{ safe: boolean; reason?: string }> {
  if (isUnsafeRemovalTarget(workspaceDir, { homeDir: options?.homeDir })) {
    return { safe: false, reason: "resolves to an unsafe system or home path" };
  }
  const resolved = path.resolve(workspaceDir);
  const homeDir = options?.homeDir ?? resolveHomeDir();
  const safeState =
    options?.stateDir && !isUnsafeRemovalTarget(options.stateDir, { homeDir })
      ? path.resolve(options.stateDir)
      : null;

  const insideState = Boolean(safeState && isPathWithin(resolved, safeState));
  const insideCoreBlowHome = Boolean(homeDir && isUnderCoreBlowHomeDir(resolved, homeDir));
  if (!insideState && !insideCoreBlowHome) {
    return { safe: false, reason: "lies outside $HOME/.coreblow*" };
  }

  try {
    await fs.lstat(path.join(resolved, ".git"));
    return { safe: false, reason: "contains a user .git repository" };
  } catch {
    return { safe: true };
  }
}

export async function removePath(
  target: string,
  runtime: RuntimeEnv,
  opts?: { dryRun?: boolean; label?: string },
): Promise<RemovalResult> {
  if (!target?.trim()) {
    return { ok: false, skipped: true };
  }
  const resolved = path.resolve(target);
  const label = opts?.label ?? resolved;
  const displayLabel = shortenHomeInString(label);
  if (isUnsafeRemovalTarget(resolved)) {
    runtime.error(`Refusing to remove unsafe path: ${displayLabel}`);
    return { ok: false };
  }
  if (opts?.dryRun) {
    runtime.log(`[dry-run] remove ${displayLabel}`);
    return { ok: true, skipped: true };
  }
  try {
    await fs.rm(resolved, { recursive: true, force: true });
    runtime.log(`Removed ${displayLabel}`);
    return { ok: true };
  } catch (err) {
    runtime.error(`Failed to remove ${displayLabel}: ${String(err)}`);
    return { ok: false };
  }
}

async function listExistingPreservedSubdirs(
  stateDir: string,
  preserveDirs: readonly string[],
): Promise<{ preservedPaths: Set<string>; preservedNames: string[] }> {
  const resolvedState = path.resolve(stateDir);
  const preservedPaths = new Set<string>();
  const preservedNames: string[] = [];

  for (const dir of preserveDirs) {
    const resolvedDir = path.resolve(dir);
    if (!isPathWithin(resolvedDir, resolvedState) || resolvedDir === resolvedState) {
      continue;
    }
    try {
      await fs.lstat(resolvedDir);
      preservedPaths.add(resolvedDir);
      preservedNames.push(path.relative(resolvedState, resolvedDir));
    } catch {
      // Directory absent on disk; nothing inside stateDir needs preservation here.
    }
  }

  return { preservedPaths, preservedNames };
}

export async function removeStateAndLinkedPaths(
  cleanup: CleanupResolvedPaths,
  runtime: RuntimeEnv,
  opts?: { dryRun?: boolean; preserveDirs?: readonly string[] },
): Promise<void> {
  const preserveDirs = opts?.preserveDirs ?? [];
  const { preservedPaths, preservedNames } =
    preserveDirs.length > 0
      ? await listExistingPreservedSubdirs(cleanup.stateDir, preserveDirs)
      : { preservedPaths: new Set<string>(), preservedNames: [] };

  if (preservedPaths.size > 0) {
    const resolvedState = path.resolve(cleanup.stateDir);
    let entries: string[] = [];
    try {
      entries = await fs.readdir(resolvedState);
    } catch (err) {
      runtime.error(
        `Failed to inspect ${shortenHomeInString(cleanup.stateDir)}: ${String(err)}`,
      );
    }
    for (const entry of entries) {
      const childPath = path.join(resolvedState, entry);
      if (preservedPaths.has(path.resolve(childPath))) {
        continue;
      }
      await removePath(childPath, runtime, {
        dryRun: opts?.dryRun,
        label: childPath,
      });
    }
    runtime.log(
      `Preserved runtime/source directories in ${shortenHomeInString(cleanup.stateDir)}: ${preservedNames.join(", ")}`,
    );
  } else {
    await removePath(cleanup.stateDir, runtime, {
      dryRun: opts?.dryRun,
      label: cleanup.stateDir,
    });
  }

  if (!cleanup.configInsideState && !preservedPaths.has(path.resolve(cleanup.configPath))) {
    await removePath(cleanup.configPath, runtime, {
      dryRun: opts?.dryRun,
      label: cleanup.configPath,
    });
  }
  if (!cleanup.oauthInsideState && !preservedPaths.has(path.resolve(cleanup.oauthDir))) {
    await removePath(cleanup.oauthDir, runtime, {
      dryRun: opts?.dryRun,
      label: cleanup.oauthDir,
    });
  }
}

export async function removeWorkspaceDirs(
  workspaceDirs: readonly string[],
  runtime: RuntimeEnv,
  opts?: { dryRun?: boolean },
): Promise<void> {
  for (const workspace of workspaceDirs) {
    await removePath(workspace, runtime, {
      dryRun: opts?.dryRun,
      label: workspace,
    });
  }
}

export async function listAgentSessionDirs(stateDir: string): Promise<string[]> {
  const root = path.join(stateDir, "agents");
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name, "sessions"));
  } catch {
    return [];
  }
}
