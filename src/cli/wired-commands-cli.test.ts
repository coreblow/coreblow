import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRuntime } from "../runtime.js";
import { resetTaskFlowRegistryForTests } from "../tasks/task-flow-runtime-internal.js";
import { registerCommitmentsCli } from "./commitments-cli.js";
import { registerPauseCli, registerResumeCli } from "./emergency-stop-cli.js";
import { registerExportTrajectoryCli } from "./export-trajectory-cli.js";
import { registerFlowsCli } from "./flows-cli.js";
import { SUB_CLI_DESCRIPTORS } from "./program/subcli-descriptors.js";

describe("wired partial CLI commands", () => {
  const tempDirs: string[] = [];
  const originalStateDir = process.env.COREBLOW_STATE_DIR;

  const makeTempDir = (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    resetTaskFlowRegistryForTests();
    if (originalStateDir === undefined) {
      delete process.env.COREBLOW_STATE_DIR;
    } else {
      process.env.COREBLOW_STATE_DIR = originalStateDir;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("registers commitments, flows, export-trajectory, pause, and resume in SUB_CLI_DESCRIPTORS", () => {
    const names = new Set(SUB_CLI_DESCRIPTORS.map((entry) => entry.name));
    expect(names.has("commitments")).toBe(true);
    expect(names.has("flows")).toBe(true);
    expect(names.has("export-trajectory")).toBe(true);
    expect(names.has("pause")).toBe(true);
    expect(names.has("resume")).toBe(true);
  });

  it("wires --help cleanly for commitments, flows, export-trajectory, pause, and resume", () => {
    const program = new Command();
    program.name("coreblow");
    registerCommitmentsCli(program);
    registerFlowsCli(program);
    registerExportTrajectoryCli(program);
    registerPauseCli(program);
    registerResumeCli(program);

    const names = program.commands.map((cmd) => cmd.name());
    expect(names).toEqual(["commitments", "flows", "export-trajectory", "pause", "resume"]);
    for (const cmd of program.commands) {
      expect(cmd.helpInformation()).toContain(cmd.name());
    }
  });

  it("emits pure JSON via defaultRuntime.writeJson for commitments list --json", async () => {
    const stateDir = makeTempDir("coreblow-commitments-cli-");
    process.env.COREBLOW_STATE_DIR = stateDir;
    const writeJsonSpy = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});

    const program = new Command();
    registerCommitmentsCli(program);
    await program.parseAsync(["node", "coreblow", "commitments", "list", "--json"]);

    expect(writeJsonSpy).toHaveBeenCalledTimes(1);
    const payload = writeJsonSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.count).toBe(0);
    expect(Array.isArray(payload.commitments)).toBe(true);
  });

  it("emits pure JSON via defaultRuntime.writeJson for flows list --json", async () => {
    resetTaskFlowRegistryForTests();
    const writeJsonSpy = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});

    const program = new Command();
    registerFlowsCli(program);
    await program.parseAsync(["node", "coreblow", "flows", "list", "--json"]);

    expect(writeJsonSpy).toHaveBeenCalledTimes(1);
    const payload = writeJsonSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.count).toBe(0);
    expect(Array.isArray(payload.flows)).toBe(true);
  });

  it("runs export-trajectory --json against a valid temporary session store", async () => {
    const workDir = makeTempDir("coreblow-traj-cli-");
    const sessionFile = path.join(workDir, "sess-1.jsonl");
    const storePath = path.join(workDir, "sessions.json");
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "user", message: { role: "user", content: "hello" } })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      storePath,
      JSON.stringify({ "agent:main:cli": { sessionId: "sess-1", sessionFile } }),
      "utf8",
    );
    const writeJsonSpy = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});

    const program = new Command();
    registerExportTrajectoryCli(program);
    await program.parseAsync([
      "node",
      "coreblow",
      "export-trajectory",
      "--session-key",
      "agent:main:cli",
      "--store",
      storePath,
      "--workspace",
      workDir,
      "--json",
    ]);

    expect(writeJsonSpy).toHaveBeenCalledTimes(1);
    const payload = writeJsonSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.sessionId).toBe("sess-1");
    expect(typeof payload.outputDir).toBe("string");
    expect(fs.existsSync(String(payload.outputDir))).toBe(true);
    expect(Array.isArray(payload.files)).toBe(true);
  });

  it("toggles Emergency Stop pause and resume state with pure JSON output", async () => {
    const stateDir = makeTempDir("coreblow-estop-cli-");
    process.env.COREBLOW_STATE_DIR = stateDir;
    const writeJsonSpy = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});

    const program = new Command();
    registerPauseCli(program);
    registerResumeCli(program);

    await program.parseAsync([
      "node",
      "coreblow",
      "pause",
      "--reason",
      "scheduled maintenance",
      "--json",
    ]);
    const pausedPayload = writeJsonSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(pausedPayload.paused).toBe(true);
    expect(pausedPayload.reason).toBe("scheduled maintenance");

    await program.parseAsync(["node", "coreblow", "resume", "--json"]);
    const resumedPayload = writeJsonSpy.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(resumedPayload.paused).toBe(false);
    expect(typeof resumedPayload.resumedAt).toBe("number");
  });
});
