import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNonExitingRuntime } from "../runtime.js";
import { captureEnv } from "../test-utils/env.js";
import {
  cleanupShellRcFiles,
  detectCliInstallInfo,
  discoverSiblingProfiles,
  resolveDesktopCleanupTargets,
} from "./uninstall-system.js";

const serviceMock = vi.hoisted(() => ({
  label: "LaunchAgent",
  loadedText: "loaded",
  notLoadedText: "not loaded",
  isLoaded: vi.fn(async () => false),
  stop: vi.fn(async () => {}),
  uninstall: vi.fn(async () => {}),
}));

const desktopTargetsOverride = vi.hoisted(() => ({
  targets: null as string[] | null,
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    isNixMode: false,
  };
});

vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => serviceMock,
}));

vi.mock("./uninstall-system.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./uninstall-system.js")>();
  return {
    ...actual,
    resolveDesktopCleanupTargets: vi.fn(
      async (options?: Parameters<typeof actual.resolveDesktopCleanupTargets>[0]) =>
        desktopTargetsOverride.targets ?? (await actual.resolveDesktopCleanupTargets(options)),
    ),
  };
});

const { uninstallCommand } = await import("./uninstall.js");

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

describe("uninstallCommand & helpers", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let tmpRoot = "";
  let fakeHome = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    desktopTargetsOverride.targets = null;
    envSnapshot = captureEnv([
      "HOME",
      "COREBLOW_HOME",
      "COREBLOW_STATE_DIR",
      "COREBLOW_CONFIG_PATH",
      "COREBLOW_OAUTH_DIR",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
    ]);
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coreblow-uninstall-suite-"));
    fakeHome = path.join(tmpRoot, "home");
    await fs.mkdir(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.COREBLOW_HOME;
    delete process.env.COREBLOW_STATE_DIR;
    delete process.env.COREBLOW_CONFIG_PATH;
    delete process.env.COREBLOW_OAUTH_DIR;
    process.env.XDG_CACHE_HOME = path.join(fakeHome, ".cache");
    process.env.XDG_DATA_HOME = path.join(fakeHome, ".local", "share");
  });

  afterEach(async () => {
    envSnapshot.restore();
    desktopTargetsOverride.targets = null;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function makeRuntime() {
    const runtime = createNonExitingRuntime();
    const logs: string[] = [];
    const errors: string[] = [];
    const exit = vi.fn();
    vi.spyOn(runtime, "log").mockImplementation((...args: unknown[]) => {
      logs.push(String(args[0] ?? ""));
    });
    vi.spyOn(runtime, "error").mockImplementation((...args: unknown[]) => {
      errors.push(String(args[0] ?? ""));
    });
    runtime.exit = exit as unknown as typeof runtime.exit;
    return { runtime, logs, errors, exit };
  }

  it("recommends creating a backup before removing state or workspaces", async () => {
    const { runtime, logs } = makeRuntime();
    await uninstallCommand(runtime, {
      state: true,
      yes: true,
      nonInteractive: true,
      dryRun: true,
    });

    expect(logs.some((line) => line.includes("coreblow backup create"))).toBe(true);
  });

  it("does not recommend backup for service-only uninstall", async () => {
    const { runtime, logs } = makeRuntime();
    await uninstallCommand(runtime, {
      service: true,
      yes: true,
      nonInteractive: true,
      dryRun: true,
    });

    expect(logs.some((line) => line.includes("coreblow backup create"))).toBe(false);
  });

  it("rejects conflicting --data and --keep-data flags", async () => {
    const { runtime, errors, exit } = makeRuntime();
    await uninstallCommand(runtime, {
      data: true,
      keepData: true,
      yes: true,
      nonInteractive: true,
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join("\n")).toContain("Cannot combine --data with --keep-data");
  });

  it("refuses state removal when COREBLOW_STATE_DIR resolves to $HOME or system dirs", async () => {
    for (const unsafeDir of [fakeHome, "/", "/Users", "/Applications"]) {
      process.env.COREBLOW_STATE_DIR = unsafeDir;
      const { runtime, errors, exit } = makeRuntime();

      await uninstallCommand(runtime, {
        state: true,
        yes: true,
        nonInteractive: true,
      });

      expect(exit).toHaveBeenCalledWith(1);
      expect(errors.join("\n")).toContain("Refusing to remove unsafe state directory");
      expect(await exists(fakeHome)).toBe(true);
    }
  });

  it("handles --full --yes cleanly: protects sibling profiles and custom git/external workspaces", async () => {
    const stateDir = path.join(fakeHome, ".coreblow");
    const safeWs = path.join(stateDir, "workspace");
    const gitWs = path.join(stateDir, "repo-ws");
    const externalWs = path.join(fakeHome, "my-external-project");
    const siblingDev = path.join(fakeHome, ".coreblow-dev");
    const xdgCache = path.join(fakeHome, ".cache", "coreblow");
    const fakeDesktopApp = path.join(tmpRoot, "Applications", "CoreBlow.app");
    const zshrc = path.join(fakeHome, ".zshrc");

    await fs.mkdir(safeWs, { recursive: true });
    await fs.mkdir(path.join(gitWs, ".git"), { recursive: true });
    await fs.mkdir(externalWs, { recursive: true });
    await fs.mkdir(siblingDev, { recursive: true });
    await fs.mkdir(xdgCache, { recursive: true });
    await fs.mkdir(fakeDesktopApp, { recursive: true });

    await fs.writeFile(
      path.join(stateDir, "coreblow.json"),
      JSON.stringify({
        agents: {
          defaults: { workspace: safeWs },
          list: [
            { id: "repo", workspace: gitWs },
            { id: "external", workspace: externalWs },
          ],
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      zshrc,
      [
        "export PATH=\"/usr/local/bin:$PATH\"",
        "# CoreBlow Completion",
        `[ -f "${stateDir}/completions/coreblow.zsh" ] && source "${stateDir}/completions/coreblow.zsh"`,
        "alias ll='ls -la'",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o640 },
    );

    desktopTargetsOverride.targets = [fakeDesktopApp];
    serviceMock.isLoaded.mockResolvedValueOnce(true);

    const { runtime, logs, exit } = makeRuntime();
    await uninstallCommand(runtime, {
      full: true,
      yes: true,
      nonInteractive: true,
    });

    expect(exit).not.toHaveBeenCalled();
    expect(serviceMock.stop).toHaveBeenCalledTimes(1);
    expect(serviceMock.uninstall).toHaveBeenCalledTimes(1);
    expect(await exists(stateDir)).toBe(false);
    expect(await exists(safeWs)).toBe(false);
    expect(await exists(xdgCache)).toBe(false);
    expect(await exists(fakeDesktopApp)).toBe(false);

    // Sibling profile and user project workspaces are preserved
    expect(await exists(siblingDev)).toBe(true);
    expect(await exists(externalWs)).toBe(true);
    // Note: gitWs is inside stateDir (~/.coreblow/repo-ws), so workspace guard skips explicit
    // workspace deletion while state removal clears ~/.coreblow; externalWs stays untouched.
    const joined = logs.join("\n");
    expect(joined).toContain("Preserved 1 sibling profile(s): dev");
    expect(joined).toContain("Skipping custom user workspace");

    const updatedRc = await fs.readFile(zshrc, "utf8");
    expect(updatedRc).toContain("export PATH=\"/usr/local/bin:$PATH\"");
    expect(updatedRc).toContain("alias ll='ls -la'");
    expect(updatedRc).not.toContain("coreblow.zsh");
    expect(updatedRc).not.toContain("# CoreBlow Completion");
  });

  it("supports --data, --gui, and --keep-data modes with accurate scope isolation", async () => {
    const stateDir = path.join(fakeHome, ".coreblow");
    const safeWs = path.join(stateDir, "workspace");
    const siblingDev = path.join(fakeHome, ".coreblow-dev");
    const xdgCache = path.join(fakeHome, ".cache", "coreblow");
    const fakeDesktopApp = path.join(tmpRoot, "Applications", "CoreBlow.app");
    const zshrc = path.join(fakeHome, ".zshrc");

    await fs.mkdir(safeWs, { recursive: true });
    await fs.mkdir(siblingDev, { recursive: true });
    await fs.mkdir(xdgCache, { recursive: true });
    await fs.mkdir(fakeDesktopApp, { recursive: true });
    await fs.writeFile(
      zshrc,
      "# CoreBlow\nexport PATH=\"$HOME/.coreblow/bin:$PATH\"\nexport FOO=bar\n",
      "utf8",
    );
    desktopTargetsOverride.targets = [fakeDesktopApp];

    // --gui removes only Desktop app targets
    const guiRt = makeRuntime();
    await uninstallCommand(guiRt.runtime, { gui: true, yes: true, nonInteractive: true });
    expect(await exists(fakeDesktopApp)).toBe(false);
    expect(await exists(stateDir)).toBe(true);
    expect(serviceMock.uninstall).not.toHaveBeenCalled();

    // --keep-data removes service + Desktop app + shell RC, preserves state
    await fs.mkdir(fakeDesktopApp, { recursive: true });
    serviceMock.isLoaded.mockResolvedValueOnce(true);
    const keepRt = makeRuntime();
    await uninstallCommand(keepRt.runtime, { keepData: true, yes: true, nonInteractive: true });
    expect(serviceMock.uninstall).toHaveBeenCalledTimes(1);
    expect(await exists(fakeDesktopApp)).toBe(false);
    expect(await exists(stateDir)).toBe(true);
    expect(await fs.readFile(zshrc, "utf8")).toBe("export FOO=bar\n");

    // --data removes active state + cache, preserves sibling profile
    const dataRt = makeRuntime();
    await uninstallCommand(dataRt.runtime, { data: true, yes: true, nonInteractive: true });
    expect(await exists(stateDir)).toBe(false);
    expect(await exists(xdgCache)).toBe(false);
    expect(await exists(siblingDev)).toBe(true);
  });

  it("cleans shell RC files atomically preserving permissions and leaves files untouched on --dry-run", async () => {
    const zshrc = path.join(fakeHome, ".zshrc");
    const original = [
      "export PATH=\"/opt/homebrew/bin:$PATH\"",
      "# CoreBlow",
      "export PATH=\"$HOME/.coreblow/bin:$PATH\"",
      "# CoreBlow Completion",
      "[ -f \"$HOME/.coreblow/completions/coreblow.zsh\" ] && source \"$HOME/.coreblow/completions/coreblow.zsh\"",
      "export EDITOR=vim",
      "",
    ].join("\n");
    await fs.writeFile(zshrc, original, { encoding: "utf8", mode: 0o640 });
    await fs.chmod(zshrc, 0o640);

    const dryRt = makeRuntime();
    const dryRes = await cleanupShellRcFiles(dryRt.runtime, { homeDir: fakeHome, dryRun: true });
    expect(dryRes.updatedFiles).toEqual([zshrc]);
    expect(await fs.readFile(zshrc, "utf8")).toBe(original);

    const liveRt = makeRuntime();
    const liveRes = await cleanupShellRcFiles(liveRt.runtime, { homeDir: fakeHome, dryRun: false });
    expect(liveRes.updatedFiles).toEqual([zshrc]);
    const cleaned = await fs.readFile(zshrc, "utf8");
    expect(cleaned).toBe("export PATH=\"/opt/homebrew/bin:$PATH\"\nexport EDITOR=vim\n");
    const stat = await fs.stat(zshrc);
    expect(stat.mode & 0o777).toBe(0o640);
  });

  it("discovers sibling ~/.coreblow-* profiles excluding active stateDir", async () => {
    await fs.mkdir(path.join(fakeHome, ".coreblow"), { recursive: true });
    await fs.mkdir(path.join(fakeHome, ".coreblow-dev"), { recursive: true });
    await fs.mkdir(path.join(fakeHome, ".coreblow-work"), { recursive: true });

    const siblings = await discoverSiblingProfiles({
      homeDir: fakeHome,
      activeStateDir: path.join(fakeHome, ".coreblow"),
    });
    expect(siblings.map((s) => s.name)).toEqual(["dev", "work"]);
  });

  it("detects CLI install method accurately across dev checkout, npm, pnpm, Homebrew, Nix, and Docker", () => {
    const dev = detectCliInstallInfo({
      argv1: "/Users/dev/coreblow/coreblow.mjs",
      platform: "darwin",
      realpath: (p) => p,
      exists: (p) => p === "/Users/dev/coreblow/.git" || p === "/Users/dev/coreblow/coreblow.mjs",
    });
    expect(dev.method).toBe("dev-checkout");
    expect(dev.stewardManaged).toBe(true);

    const npmGlobal = detectCliInstallInfo({
      argv1: "/usr/local/bin/coreblow",
      platform: "darwin",
      realpath: () => "/usr/local/lib/node_modules/coreblow/coreblow.mjs",
      exists: () => false,
    });
    expect(npmGlobal.method).toBe("npm-global");
    expect(npmGlobal.uninstallHint).toContain("npm uninstall -g coreblow");

    const pnpmGlobal = detectCliInstallInfo({
      argv1: "/Users/demo/Library/pnpm/coreblow",
      platform: "darwin",
      realpath: () => "/Users/demo/Library/pnpm/global/5/node_modules/coreblow/coreblow.mjs",
      exists: () => false,
    });
    expect(pnpmGlobal.method).toBe("pnpm-global");
    expect(pnpmGlobal.uninstallHint).toContain("pnpm remove -g coreblow");

    const brew = detectCliInstallInfo({
      argv1: "/opt/homebrew/bin/coreblow",
      platform: "darwin",
      realpath: () => "/opt/homebrew/Cellar/coreblow/2.6.0/libexec/coreblow.mjs",
      exists: () => false,
    });
    expect(brew.method).toBe("homebrew");
    expect(brew.uninstallHint).toContain("brew uninstall coreblow");

    const nix = detectCliInstallInfo({
      argv1: "/nix/store/abc-coreblow/bin/coreblow",
      platform: "linux",
      realpath: (p) => p,
      exists: () => false,
    });
    expect(nix.method).toBe("nix");
    expect(nix.stewardManaged).toBe(true);

    const docker = detectCliInstallInfo({
      argv1: "/app/coreblow.mjs",
      platform: "linux",
      realpath: (p) => p,
      exists: (p) => p === "/.dockerenv",
    });
    expect(docker.method).toBe("docker");
    expect(docker.stewardManaged).toBe(true);
  });

  it("includes fallback CoreBlow Studio desktop targets only when they exist on disk", async () => {
    const targetsWithoutFallback = await resolveDesktopCleanupTargets({
      platform: "darwin",
      homeDir: fakeHome,
      exists: async () => false,
    });
    expect(targetsWithoutFallback).toContain("/Applications/CoreBlow.app");
    expect(targetsWithoutFallback).not.toContain("/Applications/CoreBlow Studio.app");

    const targetsWithFallback = await resolveDesktopCleanupTargets({
      platform: "darwin",
      homeDir: fakeHome,
      exists: async (p) => p === "/Applications/CoreBlow Studio.app",
    });
    expect(targetsWithFallback).toContain("/Applications/CoreBlow Studio.app");
  });

  it("preserves runtime/node and src/ on --data, cleans bootstrap runtime on --keep-data, and wipes all on --full", async () => {
    const stateDir = path.join(fakeHome, ".coreblow");
    const nodeRuntimeDir = path.join(stateDir, "runtime", "node");
    const srcDir = path.join(stateDir, "src");
    const configFile = path.join(stateDir, "coreblow.json");
    const receiptFile = path.join(stateDir, "install-receipt.json");
    const stampFile = path.join(stateDir, ".coreblow-bootstrap-complete");
    const safeWs = path.join(stateDir, "workspace");

    await fs.mkdir(nodeRuntimeDir, { recursive: true });
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(safeWs, { recursive: true });
    await fs.writeFile(path.join(nodeRuntimeDir, "node"), "", "utf8");
    await fs.writeFile(path.join(srcDir, "coreblow.mjs"), "", "utf8");
    await fs.writeFile(configFile, "{}", "utf8");
    await fs.writeFile(receiptFile, '{"ok":true}', "utf8");
    await fs.writeFile(stampFile, "done\n", "utf8");

    // 1. --data removes config/receipt/stamp/workspace inside stateDir while protecting runtime/ and src/
    const dataRt = makeRuntime();
    await uninstallCommand(dataRt.runtime, { data: true, yes: true, nonInteractive: true });
    expect(await exists(nodeRuntimeDir)).toBe(true);
    expect(await exists(srcDir)).toBe(true);
    expect(await exists(configFile)).toBe(false);
    expect(await exists(receiptFile)).toBe(false);
    expect(await exists(stampFile)).toBe(false);

    // 2. --keep-data removes bootstrap runtime/node, receipt, and stamp while preserving user config & workspace
    await fs.mkdir(safeWs, { recursive: true });
    await fs.writeFile(configFile, "{}", "utf8");
    await fs.writeFile(receiptFile, '{"ok":true}', "utf8");
    await fs.writeFile(stampFile, "done\n", "utf8");
    const keepRt = makeRuntime();
    await uninstallCommand(keepRt.runtime, { keepData: true, yes: true, nonInteractive: true });
    expect(await exists(nodeRuntimeDir)).toBe(false);
    expect(await exists(path.join(stateDir, "runtime"))).toBe(false);
    expect(await exists(receiptFile)).toBe(false);
    expect(await exists(stampFile)).toBe(false);
    expect(await exists(configFile)).toBe(true);
    expect(await exists(safeWs)).toBe(true);
    expect(await exists(srcDir)).toBe(true);

    // 3. --full removes everything including runtime/node and src/
    await fs.mkdir(nodeRuntimeDir, { recursive: true });
    await fs.writeFile(receiptFile, '{"ok":true}', "utf8");
    await fs.writeFile(stampFile, "done\n", "utf8");
    const fullRt = makeRuntime();
    await uninstallCommand(fullRt.runtime, { full: true, yes: true, nonInteractive: true });
    expect(await exists(stateDir)).toBe(false);
  });
});
