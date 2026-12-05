import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readConfigFileSnapshot, writeConfigFile } from "../../config/config.js";
import type { RuntimeEnv } from "../../runtime.js";
import { listRemovableModelItems, modelsRemoveCommand } from "./remove.js";

function createTestRuntime() {
  const logs: string[] = [];
  const runtime: RuntimeEnv = {
    log: (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    },
    error: (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    },
    exit: ((code?: number) => {
      throw new Error(`exit(${code ?? 0})`);
    }) as RuntimeEnv["exit"],
  };
  return { runtime, logs };
}

describe("modelsRemoveCommand (src/commands/models/remove.ts)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;

  beforeEach(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-models-remove-test-"));
    prevStateDir = process.env.COREBLOW_STATE_DIR;
    prevConfigPath = process.env.COREBLOW_CONFIG_PATH;
    process.env.COREBLOW_STATE_DIR = stateDir;
    process.env.COREBLOW_CONFIG_PATH = path.join(stateDir, "coreblow.json");

    await writeConfigFile({
      agents: {
        defaults: {
          model: {
            primary: "openrouter/nvidia/nemotron:free",
            fallbacks: ["groq/llama-3.3-70b-versatile"],
          },
          models: {
            "openrouter/nvidia/nemotron:free": { alias: "nemo" },
            "groq/llama-3.3-70b-versatile": {},
          },
        },
      },
    });
  });

  afterEach(() => {
    if (prevStateDir === undefined) {
      delete process.env.COREBLOW_STATE_DIR;
    } else {
      process.env.COREBLOW_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.COREBLOW_CONFIG_PATH;
    } else {
      process.env.COREBLOW_CONFIG_PATH = prevConfigPath;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("lists saved models, fallbacks, and aliases and removes them cleanly", async () => {
    const snapBefore = await readConfigFileSnapshot();
    const items = listRemovableModelItems(snapBefore.config);
    expect(items.map((i) => i.id)).toEqual([
      "model:openrouter/nvidia/nemotron:free",
      "model:groq/llama-3.3-70b-versatile",
      "fallback:groq/llama-3.3-70b-versatile",
      "alias:nemo",
    ]);

    // Refuses non-TTY without --yes
    await expect(
      modelsRemoveCommand({ target: "alias:nemo", isTTY: false }, createTestRuntime().runtime),
    ).rejects.toThrow(/--yes/);

    // Remove alias
    await modelsRemoveCommand(
      { target: "alias:nemo", yes: true, isTTY: false },
      createTestRuntime().runtime,
    );
    let snap = await readConfigFileSnapshot();
    expect(snap.config.agents?.defaults?.models?.["openrouter/nvidia/nemotron:free"]?.alias).toBeUndefined();

    // Remove fallback
    await modelsRemoveCommand(
      { target: "fallback:groq/llama-3.3-70b-versatile", yes: true, isTTY: false },
      createTestRuntime().runtime,
    );
    snap = await readConfigFileSnapshot();
    expect(
      typeof snap.config.agents?.defaults?.model === "object"
        ? snap.config.agents.defaults.model.fallbacks
        : undefined,
    ).toEqual([]);

    // Remove primary saved model -> clears primary and hints `coreblow model`
    const { runtime, logs } = createTestRuntime();
    await modelsRemoveCommand(
      { target: "openrouter/nvidia/nemotron:free", yes: true, isTTY: false },
      runtime,
    );
    snap = await readConfigFileSnapshot();
    expect(snap.config.agents?.defaults?.models?.["openrouter/nvidia/nemotron:free"]).toBeUndefined();
    expect(snap.config.agents?.defaults?.model).toBeUndefined();
    expect(logs.join("\n")).toContain("coreblow model");
  });
});
