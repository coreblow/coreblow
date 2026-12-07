import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export type SandboxMode = "off" | "regular" | "auto-allow";

export interface SandboxOptions {
  enabled?: boolean;
  mode?: SandboxMode;
  cwd?: string;
  allowWritePaths?: string[];
  protectedPaths?: string[];
  denyReadCredentials?: boolean;
  allowToolchainCaches?: boolean;
  excludedCommands?: string[];
  failIfUnavailable?: boolean;
}

export interface SandboxAvailability {
  available: boolean;
  engine: "seatbelt" | "bwrap" | "none";
  details: string;
}

export interface SandboxedCommandResult {
  command: string;
  sandboxed: boolean;
  engine: "seatbelt" | "bwrap" | "none";
  reason?: string;
}

const DEFAULT_PROTECTED_PATHS = [
  ".coreblow",
  ".git/hooks",
  ".git/config",
  ".zshrc",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".coreblow/.env",
];

const DEFAULT_EXCLUDED_COMMANDS = ["docker", "docker *", "podman", "podman *"];

// Any shell metacharacter that can chain commands, spawn subshells, redirect I/O, or break lines
// must NEVER bypass the OS sandbox via a leading excluded prefix like "docker ps && ...".
const SHELL_COMPOUND_OR_SUBSTITUTION_RE = /[;&|`\n\r<>]|\$\(|<\(|>\(/;

function escapeSeatbeltString(value: string): string {
  return value.replace(/[\r\n\0]/g, "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function expandWithRealPaths(paths: string[]): string[] {
  const expanded = new Set<string>();
  for (const p of paths) {
    if (!p) continue;
    const resolved = path.resolve(p);
    expanded.add(resolved);
    try {
      if (fs.existsSync(resolved)) {
        expanded.add(fs.realpathSync(resolved));
      }
    } catch {
      // Ignore unresolvable symlinks on non-existent test fixtures
    }
  }
  return Array.from(expanded);
}

function getToolchainCacheDirs(home: string): string[] {
  if (!home) return [];
  return [
    path.resolve(home, ".npm"),
    path.resolve(home, ".pnpm-store"),
    path.resolve(home, ".local/share/pnpm"),
    path.resolve(home, ".bun"),
    path.resolve(home, ".cargo"),
    path.resolve(home, ".cache"),
    path.resolve(home, "Library/Caches"),
    path.resolve(home, "Library/pnpm"),
  ];
}

/**
 * Checks if the underlying host OS supports sandbox-exec (macOS Seatbelt) or bwrap (Linux/WSL).
 */
export function checkSandboxAvailability(): SandboxAvailability {
  if (process.platform === "darwin") {
    const seatbeltPath = "/usr/bin/sandbox-exec";
    if (fs.existsSync(seatbeltPath)) {
      return {
        available: true,
        engine: "seatbelt",
        details: "Apple Seatbelt (sandbox-exec) active",
      };
    }
  }

  if (process.platform === "linux") {
    // Check if bwrap binary exists in standard PATHs
    const bwrapCandidates = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
    for (const p of bwrapCandidates) {
      if (fs.existsSync(p)) {
        return {
          available: true,
          engine: "bwrap",
          details: `Bubblewrap (${p}) active`,
        };
      }
    }
    return {
      available: false,
      engine: "none",
      details: "Bubblewrap (bwrap) not found in system PATH",
    };
  }

  return {
    available: false,
    engine: "none",
    details: `OS sandboxing not supported on ${process.platform}`,
  };
}

/**
 * Generates an Apple Seatbelt profile for macOS sandbox-exec.
 */
export function generateSeatbeltProfile(options: SandboxOptions = {}): string {
  const cwd = path.resolve(options.cwd || process.cwd());
  const tmpDir = path.resolve(os.tmpdir());
  const home = os.homedir();

  const rawAllowWrite = [
    cwd,
    tmpDir,
    ...(process.platform === "darwin" ? ["/tmp", "/private/tmp"] : ["/tmp"]),
    ...(options.allowWritePaths || []).map((p) => path.resolve(cwd, p)),
    ...(options.allowToolchainCaches !== false ? getToolchainCacheDirs(home) : []),
  ];
  const allowWrite = expandWithRealPaths(rawAllowWrite);

  const rawProtectedPaths = (options.protectedPaths || DEFAULT_PROTECTED_PATHS).map((p) => {
    if (p.startsWith("~")) return path.resolve(home, p.slice(1).replace(/^\/+/, ""));
    if (path.isAbsolute(p)) return p;
    return path.resolve(cwd, p);
  });
  const protectedPaths = expandWithRealPaths(rawProtectedPaths);

  const profileLines = ["(version 1)", "(debug deny)", "(allow default)"];

  // Deny read for sensitive credential directories if requested
  if (options.denyReadCredentials) {
    const credentialDirs = expandWithRealPaths([
      path.resolve(home, ".ssh"),
      path.resolve(home, ".aws"),
      path.resolve(home, ".gnupg"),
      path.resolve(home, ".kube"),
      path.resolve(home, ".coreblow/credentials"),
    ]);
    for (const cDir of credentialDirs) {
      profileLines.push(`(deny file-read* (subpath "${escapeSeatbeltString(cDir)}"))`);
    }
  }

  // Allow file writes only in cwd, temp directories, and developer toolchain caches
  profileLines.push("(deny file-write*)");
  for (const wPath of allowWrite) {
    profileLines.push(`(allow file-write* (subpath "${escapeSeatbeltString(wPath)}"))`);
  }

  // Explicitly deny writes to protected paths even inside writable directories
  for (const pPath of protectedPaths) {
    profileLines.push(`(deny file-write* (subpath "${escapeSeatbeltString(pPath)}"))`);
  }

  return profileLines.join("\n");
}

/**
 * Checks if command is in the sandbox exclusion list (e.g. docker *).
 * Compound/chained/substituted commands (&&, ;, |, $(), backticks, newlines, redirections)
 * are never excluded so an attacker cannot piggyback arbitrary commands after "docker ".
 */
export function isCommandExcludedFromSandbox(
  command: string,
  excludedList: string[] = DEFAULT_EXCLUDED_COMMANDS,
): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_COMPOUND_OR_SUBSTITUTION_RE.test(trimmed)) {
    return false;
  }
  for (const pattern of excludedList) {
    if (pattern.endsWith(" *")) {
      const prefix = pattern.slice(0, -2);
      if (trimmed === prefix || trimmed.startsWith(`${prefix} `)) {
        return true;
      }
    } else if (trimmed === pattern || trimmed.startsWith(`${pattern} `)) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps a shell command in OS-level sandbox isolation.
 */
export function buildSandboxedCommand(
  rawCommand: string,
  options: SandboxOptions = {},
): SandboxedCommandResult {
  if (options.enabled === false || options.mode === "off") {
    return {
      command: rawCommand,
      sandboxed: false,
      engine: "none",
      reason: "Sandbox disabled in configuration",
    };
  }

  if (isCommandExcludedFromSandbox(rawCommand, options.excludedCommands)) {
    return {
      command: rawCommand,
      sandboxed: false,
      engine: "none",
      reason: "Command matches sandbox exclusion rule",
    };
  }

  const availability = checkSandboxAvailability();
  if (!availability.available) {
    if (options.failIfUnavailable) {
      throw new Error(`Sandbox required but unavailable: ${availability.details}`);
    }
    return {
      command: rawCommand,
      sandboxed: false,
      engine: "none",
      reason: `Sandbox unavailable: ${availability.details}`,
    };
  }

  if (availability.engine === "seatbelt") {
    const profile = generateSeatbeltProfile(options);
    const escapedProfile = profile.replace(/'/g, "'\\''");
    const escapedCommand = rawCommand.replace(/'/g, "'\\''");
    const wrapped = `sandbox-exec -p '${escapedProfile}' bash -c '${escapedCommand}'`;
    return {
      command: wrapped,
      sandboxed: true,
      engine: "seatbelt",
    };
  }

  if (availability.engine === "bwrap") {
    const cwd = path.resolve(options.cwd || process.cwd());
    const home = os.homedir();
    const quotedCwd = shellSingleQuote(cwd);
    const bwrapArgs: string[] = ["--ro-bind / /", `--bind ${quotedCwd} ${quotedCwd}`, "--bind /tmp /tmp"];

    if (options.allowToolchainCaches !== false) {
      for (const cacheDir of getToolchainCacheDirs(home)) {
        if (fs.existsSync(cacheDir)) {
          const quotedCache = shellSingleQuote(cacheDir);
          bwrapArgs.push(`--bind ${quotedCache} ${quotedCache}`);
        }
      }
    }

    const protectedPaths = (options.protectedPaths || DEFAULT_PROTECTED_PATHS).map((p) => {
      if (p.startsWith("~")) return path.resolve(home, p.slice(1).replace(/^\/+/, ""));
      if (path.isAbsolute(p)) return p;
      return path.resolve(cwd, p);
    });
    for (const pPath of protectedPaths) {
      if (fs.existsSync(pPath) && pPath.startsWith(`${cwd}/`)) {
        const quotedProtected = shellSingleQuote(pPath);
        bwrapArgs.push(`--ro-bind ${quotedProtected} ${quotedProtected}`);
      }
    }

    if (options.denyReadCredentials) {
      for (const credSub of [".ssh", ".aws", ".gnupg", ".kube", ".coreblow/credentials"]) {
        const credPath = path.resolve(home, credSub);
        if (fs.existsSync(credPath)) {
          bwrapArgs.push(`--tmpfs ${shellSingleQuote(credPath)}`);
        }
      }
    }

    // Bubblewrap bind-mounts / read-only except cwd, /tmp, and existing toolchain caches
    const wrapped = `bwrap ${bwrapArgs.join(" ")} --dev /dev --proc /proc bash -c ${shellSingleQuote(rawCommand)}`;
    return {
      command: wrapped,
      sandboxed: true,
      engine: "bwrap",
    };
  }

  return {
    command: rawCommand,
    sandboxed: false,
    engine: "none",
  };
}
