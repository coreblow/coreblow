import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RuntimeEnv } from "../runtime.js";
import { resolveHomeDir, shortenHomeInString } from "../utils.js";

export type CliInstallMethod =
  | "dev-checkout"
  | "nix"
  | "docker"
  | "homebrew"
  | "pnpm-global"
  | "npm-global"
  | "source-install"
  | "unknown";

export type CliInstallInfo = {
  method: CliInstallMethod;
  resolvedEntry: string | null;
  stewardManaged: boolean;
  label: string;
  uninstallHint: string;
};

export type SiblingProfile = {
  name: string;
  stateDir: string;
};

export type ShellRcCleanupResult = {
  updatedFiles: string[];
};

export type BootstrapArtifacts = {
  runtimeDir: string;
  nodeRuntimeDir: string;
  sourceDir: string;
  receiptPath: string;
  stampPath: string;
};

/** Resolve bootstrap runtime, source checkout, and receipt paths inside `$COREBLOW_STATE_DIR`. */
export function resolveBootstrapArtifacts(stateDir: string): BootstrapArtifacts {
  return {
    runtimeDir: path.join(stateDir, "runtime"),
    nodeRuntimeDir: path.join(stateDir, "runtime", "node"),
    sourceDir: path.join(stateDir, "src"),
    receiptPath: path.join(stateDir, "install-receipt.json"),
    stampPath: path.join(stateDir, ".coreblow-bootstrap-complete"),
  };
}

const SHELL_RC_FILES = [".zshrc", ".zprofile", ".bashrc", ".bash_profile", ".profile"] as const;

function hasRepoCheckoutMarkers(
  dir: string,
  exists: (target: string) => boolean,
): boolean {
  let current = path.resolve(dir);
  for (let depth = 0; depth < 6; depth += 1) {
    if (
      exists(path.join(current, ".git")) &&
      (exists(path.join(current, "coreblow.mjs")) || exists(path.join(current, "package.json")))
    ) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return false;
}

function formatInstallHint(method: CliInstallMethod): Pick<CliInstallInfo, "label" | "stewardManaged" | "uninstallHint"> {
  switch (method) {
    case "docker":
      return {
        label: "Docker container",
        stewardManaged: true,
        uninstallHint:
          "Container runtime detected — CLI remains inside image. Remove container/image via Docker (`docker rm -f ...`).",
      };
    case "nix":
      return {
        label: "Nix store",
        stewardManaged: true,
        uninstallHint:
          "Nix-managed installation detected — store path left untouched. Remove via your Nix profile or flake.",
      };
    case "dev-checkout":
      return {
        label: "Local git dev checkout",
        stewardManaged: true,
        uninstallHint:
          "Local git dev checkout detected — repository left untouched. If linked globally, run `pnpm unlink --global` or remove the symlink.",
      };
    case "homebrew":
      return {
        label: "Homebrew",
        stewardManaged: false,
        uninstallHint: "CLI remains installed via Homebrew. Remove with: brew uninstall coreblow",
      };
    case "pnpm-global":
      return {
        label: "pnpm global",
        stewardManaged: false,
        uninstallHint: "CLI remains installed via pnpm. Remove with: pnpm remove -g coreblow",
      };
    case "npm-global":
      return {
        label: "npm global",
        stewardManaged: false,
        uninstallHint: "CLI remains installed via npm. Remove with: npm uninstall -g coreblow",
      };
    case "source-install":
      return {
        label: "Source install ($HOME/.coreblow/src)",
        stewardManaged: false,
        uninstallHint:
          'Source install CLI symlink remains. Remove symlink manually (`rm -f "$(command -v coreblow)"`).',
      };
    default:
      return {
        label: "CLI package",
        stewardManaged: false,
        uninstallHint:
          "CLI remains installed. Remove via your package manager (`npm uninstall -g coreblow` or `pnpm remove -g coreblow`).",
      };
  }
}

/** Detect how the active `coreblow` CLI binary was installed without mutating steward-owned paths. */
export function detectCliInstallInfo(options?: {
  argv1?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  isNixMode?: boolean;
  exists?: (target: string) => boolean;
  realpath?: (target: string) => string;
}): CliInstallInfo {
  const platform = options?.platform ?? process.platform;
  const exists = options?.exists ?? existsSync;
  const realpath = options?.realpath ?? ((target: string) => realpathSync(target));
  const homeDir = options?.homeDir ?? resolveHomeDir() ?? os.homedir();
  const rawEntry = options?.argv1 ?? process.argv[1] ?? "";

  let resolvedEntry: string | null = null;
  if (rawEntry.trim()) {
    try {
      resolvedEntry = realpath(rawEntry);
    } catch {
      resolvedEntry = path.resolve(rawEntry);
    }
  }

  const normalizedEntry = (resolvedEntry ?? "").replaceAll("\\", "/");
  const normalizedArgv1 = rawEntry.replaceAll("\\", "/");
  const sourceInstallDir = path.join(homeDir, ".coreblow", "src").replaceAll("\\", "/");

  let method: CliInstallMethod = "unknown";
  if (platform === "linux" && exists("/.dockerenv")) {
    method = "docker";
  } else if (options?.isNixMode || normalizedEntry.startsWith("/nix/store/")) {
    method = "nix";
  } else if (
    normalizedEntry.includes("/Cellar/") ||
    normalizedEntry.includes("/homebrew/opt/") ||
    normalizedEntry.includes("/linuxbrew/") ||
    normalizedArgv1.includes("/Cellar/")
  ) {
    method = "homebrew";
  } else if (normalizedEntry.startsWith(`${sourceInstallDir}/`) || normalizedEntry === sourceInstallDir) {
    method = "source-install";
  } else if (
    normalizedEntry &&
    hasRepoCheckoutMarkers(path.dirname(normalizedEntry), exists) &&
    !normalizedEntry.includes("/node_modules/")
  ) {
    method = "dev-checkout";
  } else if (
    normalizedEntry.includes("/pnpm/") ||
    normalizedArgv1.includes("/pnpm/") ||
    normalizedEntry.includes("/.pnpm/")
  ) {
    method = "pnpm-global";
  } else if (normalizedEntry.includes("/node_modules/")) {
    method = "npm-global";
  }

  return {
    method,
    resolvedEntry,
    ...formatInstallHint(method),
  };
}

/** Discover sibling named profile state directories (`$HOME/.coreblow-*`) excluding the active state dir. */
export async function discoverSiblingProfiles(options?: {
  homeDir?: string;
  activeStateDir?: string;
}): Promise<SiblingProfile[]> {
  const homeDir = options?.homeDir ?? resolveHomeDir() ?? os.homedir();
  if (!homeDir) {
    return [];
  }
  const activeResolved = options?.activeStateDir ? path.resolve(options.activeStateDir) : null;
  try {
    const entries = await fs.readdir(homeDir, { withFileTypes: true });
    const profiles: SiblingProfile[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(".coreblow-")) {
        continue;
      }
      const name = entry.name.slice(".coreblow-".length).trim();
      if (!name) {
        continue;
      }
      const stateDir = path.join(homeDir, entry.name);
      if (activeResolved && path.resolve(stateDir) === activeResolved) {
        continue;
      }
      profiles.push({ name, stateDir });
    }
    return profiles.toSorted((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

async function pathExistsOnDisk(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** Resolve Desktop bundle & Electron/AppData cleanup targets for the current platform. */
export async function resolveDesktopCleanupTargets(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (target: string) => Promise<boolean>;
}): Promise<string[]> {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? resolveHomeDir() ?? os.homedir();
  const env = options?.env ?? process.env;
  const exists = options?.exists ?? pathExistsOnDisk;

  if (platform === "darwin") {
    const library = path.join(homeDir, "Library");
    const primary = [
      "/Applications/CoreBlow.app",
      path.join(library, "Application Support", "CoreBlow"),
      path.join(library, "Application Support", "@coreblow", "desktop"),
      path.join(library, "Caches", "CoreBlow"),
      path.join(library, "Caches", "ai.coreblow.studio"),
      path.join(library, "Logs", "CoreBlow"),
      path.join(library, "Saved Application State", "ai.coreblow.studio.savedState"),
      path.join(library, "HTTPStorages", "ai.coreblow.studio"),
      path.join(library, "WebKit", "ai.coreblow.studio"),
    ];
    const fallbacks = [
      "/Applications/CoreBlow Studio.app",
      path.join(library, "Application Support", "CoreBlow Studio"),
    ];
    for (const candidate of fallbacks) {
      if (await exists(candidate)) {
        primary.push(candidate);
      }
    }
    return primary;
  }

  if (platform === "win32") {
    const appData = env.APPDATA || path.win32.join(homeDir, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
    return [
      path.win32.join(appData, "CoreBlow"),
      path.win32.join(localAppData, "CoreBlow"),
      path.win32.join(localAppData, "Programs", "CoreBlow"),
    ];
  }

  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  return [path.join(xdgConfig, "CoreBlow"), path.join(xdgConfig, "@coreblow", "desktop")];
}

/** Resolve XDG / OS cache and local share targets outside active `$COREBLOW_STATE_DIR`. */
export function resolveCacheCleanupTargets(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? resolveHomeDir() ?? os.homedir();
  const env = options?.env ?? process.env;

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
    return [path.win32.join(localAppData, "coreblow", "cache")];
  }

  const xdgCache = env.XDG_CACHE_HOME || path.join(homeDir, ".cache");
  const xdgData = env.XDG_DATA_HOME || path.join(homeDir, ".local", "share");
  return [path.join(xdgCache, "coreblow"), path.join(xdgData, "coreblow")];
}

function isCoreBlowHeaderLine(line: string): boolean {
  const trimmed = line.trim();
  return /^#\s*coreblow\b/i.test(trimmed);
}

function isCoreBlowOwnedShellLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("coreblow.zsh") ||
    lower.includes("coreblow.bash") ||
    lower.includes("coreblow completion")
  ) {
    return true;
  }
  if (
    /\bpath\b/i.test(trimmed) &&
    (lower.includes("/.coreblow") || lower.includes("\\.coreblow") || lower.includes("/coreblow/"))
  ) {
    return true;
  }
  return false;
}

export function stripCoreBlowShellEntries(content: string): { next: string; changed: boolean } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (isCoreBlowHeaderLine(line)) {
      const nextLine = lines[i + 1];
      if (nextLine !== undefined && isCoreBlowOwnedShellLine(nextLine)) {
        i += 1;
      }
      continue;
    }
    if (isCoreBlowOwnedShellLine(line)) {
      continue;
    }
    kept.push(line);
  }

  let next = kept.join(eol);
  next = next.replace(/(?:\r?\n){3,}/g, `${eol}${eol}`);
  if (content.endsWith("\n") && next.length > 0 && !next.endsWith(eol)) {
    next += eol;
  }
  return { next, changed: next !== content };
}

/** Atomically remove CoreBlow-owned shell RC blocks while preserving permissions and unrelated entries. */
export async function cleanupShellRcFiles(
  runtime: RuntimeEnv,
  options?: {
    homeDir?: string;
    dryRun?: boolean;
    rcFiles?: readonly string[];
  },
): Promise<ShellRcCleanupResult> {
  const homeDir = options?.homeDir ?? resolveHomeDir() ?? os.homedir();
  const candidates = options?.rcFiles ?? SHELL_RC_FILES;
  const updatedFiles: string[] = [];

  for (const name of candidates) {
    const rcPath = path.isAbsolute(name) ? name : path.join(homeDir, name);
    let targetPath = rcPath;
    try {
      const lstat = await fs.lstat(rcPath);
      if (lstat.isSymbolicLink()) {
        targetPath = await fs.realpath(rcPath);
      } else if (!lstat.isFile()) {
        continue;
      }
    } catch {
      continue;
    }

    let original: string;
    let mode: number;
    try {
      const stat = await fs.stat(targetPath);
      mode = stat.mode & 0o777;
      original = await fs.readFile(targetPath, "utf8");
    } catch (err) {
      runtime.error(`Failed to inspect ${shortenHomeInString(rcPath)}: ${String(err)}`);
      continue;
    }

    const { next, changed } = stripCoreBlowShellEntries(original);
    if (!changed) {
      continue;
    }

    const displayPath = shortenHomeInString(rcPath);
    if (options?.dryRun) {
      runtime.log(`[dry-run] clean CoreBlow entries in ${displayPath}`);
      updatedFiles.push(rcPath);
      continue;
    }

    const tempPath = path.join(
      path.dirname(targetPath),
      `.${path.basename(targetPath)}.coreblow-tmp-${process.pid}-${Date.now()}`,
    );
    try {
      await fs.writeFile(tempPath, next, { encoding: "utf8", mode });
      await fs.chmod(tempPath, mode);
      await fs.rename(tempPath, targetPath);
      runtime.log(`Cleaned CoreBlow entries in ${displayPath}`);
      updatedFiles.push(rcPath);
    } catch (err) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      runtime.error(`Failed to update ${displayPath}: ${String(err)}`);
    }
  }

  return { updatedFiles };
}
