import { execFile, spawn, type ChildProcess, type ExecFileOptions, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";

export interface DirectoryCheckDeps {
  existsFn?: (p: string) => boolean;
  statFn?: (p: string) => { isDirectory: () => boolean };
  homeDir?: string;
}

export interface ExternalTerminalDeps extends DirectoryCheckDeps {
  cwd?: string;
  fallbackDir?: string;
  platform?: NodeJS.Platform;
  execFileFn?: (
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null) => void,
  ) => void;
  spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
}

function isValidDirectory(
  candidate: string | undefined,
  existsFn: (p: string) => boolean,
  statFn: (p: string) => { isDirectory: () => boolean },
): candidate is string {
  if (!candidate || typeof candidate !== "string") {
    return false;
  }
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes(".asar")) {
    return false;
  }
  try {
    return existsFn(trimmed) && statFn(trimmed).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves a verified existing directory path for launching an external terminal,
 * falling back to `fallbackDir` and ultimately `os.homedir()`.
 */
export function resolveExternalTerminalCwd(
  cwd: string | undefined,
  fallbackDir: string | undefined,
  deps: DirectoryCheckDeps = {},
): string {
  const existsFn = deps.existsFn ?? fs.existsSync;
  const statFn = deps.statFn ?? fs.statSync;
  const homeDir = deps.homeDir ?? os.homedir();

  if (isValidDirectory(cwd, existsFn, statFn)) {
    return cwd.trim();
  }
  if (isValidDirectory(fallbackDir, existsFn, statFn)) {
    return fallbackDir.trim();
  }
  return homeDir;
}

function spawnDetachedTerminal(
  command: string,
  args: readonly string[],
  cwd: string,
  spawnFn: NonNullable<ExternalTerminalDeps["spawnFn"]>,
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawnFn(command, args, {
        cwd,
        shell: false,
        detached: true,
        stdio: "ignore",
      });
      let settled = false;
      child.once("error", () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      });
      child.once("spawn", () => {
        if (!settled) {
          settled = true;
          child.unref?.();
          resolve(true);
        }
      });
    } catch {
      resolve(false);
    }
  });
}

/**
 * Launches the host OS external terminal in `cwd` using argument arrays (`shell: false`)
 * so paths containing spaces, quotes, `$`, or backticks never trigger shell interpolation.
 */
export async function openExternalTerminal(deps: ExternalTerminalDeps = {}): Promise<boolean> {
  const targetCwd = resolveExternalTerminalCwd(deps.cwd, deps.fallbackDir, {
    existsFn: deps.existsFn,
    statFn: deps.statFn,
    homeDir: deps.homeDir,
  });
  const platform = deps.platform ?? process.platform;
  const execFileFn = deps.execFileFn ?? ((file, args, options, cb) => execFile(file, args, options, cb));
  const spawnFn = deps.spawnFn ?? ((command, args, options) => spawn(command, args, options));

  if (platform === "darwin") {
    return await new Promise<boolean>((resolve) => {
      try {
        execFileFn("open", ["-a", "Terminal", targetCwd], { shell: false }, (err) => {
          resolve(!err);
        });
      } catch {
        resolve(false);
      }
    });
  }

  if (platform === "win32") {
    return await spawnDetachedTerminal("powershell.exe", ["-NoExit"], targetCwd, spawnFn);
  }

  const linuxCandidates: Array<{ cmd: string; args: string[] }> = [
    { cmd: "x-terminal-emulator", args: ["--working-directory", targetCwd] },
    { cmd: "gnome-terminal", args: ["--working-directory", targetCwd] },
    { cmd: "xterm", args: [] },
  ];

  for (const candidate of linuxCandidates) {
    const launched = await spawnDetachedTerminal(candidate.cmd, candidate.args, targetCwd, spawnFn);
    if (launched) {
      return true;
    }
  }
  return false;
}
