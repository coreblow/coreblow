// @ts-nocheck
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, test, vi , Mock } from "vitest";
import type { CoreBlowConfig } from "../config/config.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  assertSafeStateDir,
  buildCleanupPlan,
  classifyWorkspaceSafety,
  isUnsafeRemovalTarget,
  removeStateAndLinkedPaths,
  removeWorkspaceDirs,
} from "./cleanup-utils.js";
import { applyAgentDefaultPrimaryModel } from "./model-default.js";

describe("buildCleanupPlan", () => {
  test("resolves inside-state flags and workspace dirs", () => {
    const tmpRoot = path.join(path.parse(process.cwd()).root, "tmp");
    const cfg = {
      agents: {
        defaults: { workspace: path.join(tmpRoot, "coreblow-workspace-1") },
        list: [{ workspace: path.join(tmpRoot, "coreblow-workspace-2") }],
      },
    };
    const plan = buildCleanupPlan({
      cfg: cfg as unknown as CoreBlowConfig,
      stateDir: path.join(tmpRoot, "coreblow-state"),
      configPath: path.join(tmpRoot, "coreblow-state", "coreblow.json"),
      oauthDir: path.join(tmpRoot, "coreblow-oauth"),
    });

    expect(plan.configInsideState).toBe(true);
    expect(plan.oauthInsideState).toBe(false);
    expect(new Set(plan.workspaceDirs)).toEqual(
      new Set([
        path.join(tmpRoot, "coreblow-workspace-1"),
        path.join(tmpRoot, "coreblow-workspace-2"),
      ]),
    );
  });
});

describe("applyAgentDefaultPrimaryModel", () => {
  it("does not mutate when already set", () => {
    const cfg = { agents: { defaults: { model: { primary: "a/b" } } } } as CoreBlowConfig;
    const result = applyAgentDefaultPrimaryModel({ cfg, model: "a/b" });
    expect(result.changed).toBe(false);
    expect(result.next).toBe(cfg);
  });

  it("normalizes legacy models", () => {
    const cfg = { agents: { defaults: { model: { primary: "legacy" } } } } as CoreBlowConfig;
    const result = applyAgentDefaultPrimaryModel({
      cfg,
      model: "a/b",
      legacyModels: new Set(["legacy"]),
    });
    expect(result.changed).toBe(false);
    expect(result.next).toBe(cfg);
  });
});

describe("cleanup path removals", () => {
  function createRuntimeMock() {
    return {
      log: vi.fn(),
      error: vi.fn(),
    } as unknown as RuntimeEnv & {
      log: Mock;
      error: Mock;
    };
  }

  it("removes state and only linked paths outside state", async () => {
    const runtime = createRuntimeMock();
    const tmpRoot = path.join(path.parse(process.cwd()).root, "tmp", "coreblow-cleanup");
    await removeStateAndLinkedPaths(
      {
        stateDir: path.join(tmpRoot, "state"),
        configPath: path.join(tmpRoot, "state", "coreblow.json"),
        oauthDir: path.join(tmpRoot, "oauth"),
        configInsideState: true,
        oauthInsideState: false,
      },
      runtime,
      { dryRun: true },
    );

    const joinedLogs = runtime.log.mock.calls
      .map(([line]) => line.replaceAll("\\", "/"))
      .join("\n");
    expect(joinedLogs).toContain("/tmp/coreblow-cleanup/state");
    expect(joinedLogs).toContain("/tmp/coreblow-cleanup/oauth");
    expect(joinedLogs).not.toContain("coreblow.json");
  });

  it("removes every workspace directory", async () => {
    const runtime = createRuntimeMock();
    const workspaces = ["/tmp/coreblow-workspace-1", "/tmp/coreblow-workspace-2"];

    await removeWorkspaceDirs(workspaces, runtime, { dryRun: true });

    const logs = runtime.log.mock.calls.map(([line]) => line);
    expect(logs).toContain("[dry-run] remove /tmp/coreblow-workspace-1");
    expect(logs).toContain("[dry-run] remove /tmp/coreblow-workspace-2");
  });
});

describe("safety guards", () => {
  it("blocks empty, root, home, /Users, /Applications, and system directories", () => {
    const fakeHome = "/tmp/fake-home-user";
    expect(isUnsafeRemovalTarget("", { homeDir: fakeHome })).toBe(true);
    expect(isUnsafeRemovalTarget("/", { homeDir: fakeHome })).toBe(true);
    expect(isUnsafeRemovalTarget(fakeHome, { homeDir: fakeHome })).toBe(true);
    expect(isUnsafeRemovalTarget("/Users", { homeDir: fakeHome })).toBe(true);
    expect(isUnsafeRemovalTarget("/home", { homeDir: fakeHome })).toBe(true);
    expect(isUnsafeRemovalTarget("/Applications", { homeDir: fakeHome })).toBe(true);
    expect(isUnsafeRemovalTarget("/System", { homeDir: fakeHome })).toBe(true);
    expect(isUnsafeRemovalTarget("/usr", { homeDir: fakeHome })).toBe(true);
    expect(isUnsafeRemovalTarget("C:\\Windows", { homeDir: "C:\\Users\\demo" })).toBe(true);
    expect(isUnsafeRemovalTarget("C:\\Program Files", { homeDir: "C:\\Users\\demo" })).toBe(true);
    expect(isUnsafeRemovalTarget("/tmp/fake-home-user/.coreblow", { homeDir: fakeHome })).toBe(
      false,
    );
  });

  it("refuses COREBLOW_STATE_DIR pointing to $HOME", () => {
    const fakeHome = "/tmp/fake-home-state";
    const check = assertSafeStateDir(fakeHome, { homeDir: fakeHome });
    expect(check.safe).toBe(false);
    expect(check.reason).toContain("Refusing to remove unsafe state directory");
  });

  it("protects workspaces outside ~/.coreblow* or containing .git", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coreblow-ws-guard-"));
    try {
      const homeDir = path.join(tmpRoot, "home");
      const safeWs = path.join(homeDir, ".coreblow", "workspace");
      const siblingWs = path.join(homeDir, ".coreblow-dev", "workspace");
      const gitWs = path.join(homeDir, ".coreblow", "git-project");
      const outsideWs = path.join(homeDir, "projects", "my-app");
      await fs.mkdir(safeWs, { recursive: true });
      await fs.mkdir(siblingWs, { recursive: true });
      await fs.mkdir(path.join(gitWs, ".git"), { recursive: true });
      await fs.mkdir(outsideWs, { recursive: true });

      expect(await classifyWorkspaceSafety(safeWs, { homeDir, stateDir: path.join(homeDir, ".coreblow") })).toEqual({
        safe: true,
      });
      expect(await classifyWorkspaceSafety(siblingWs, { homeDir, stateDir: path.join(homeDir, ".coreblow") })).toEqual({
        safe: true,
      });

      const gitResult = await classifyWorkspaceSafety(gitWs, {
        homeDir,
        stateDir: path.join(homeDir, ".coreblow"),
      });
      expect(gitResult.safe).toBe(false);
      expect(gitResult.reason).toContain(".git");

      const outsideResult = await classifyWorkspaceSafety(outsideWs, {
        homeDir,
        stateDir: path.join(homeDir, ".coreblow"),
      });
      expect(outsideResult.safe).toBe(false);
      expect(outsideResult.reason).toContain("outside");
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
