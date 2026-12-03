import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  setRuntimeConfigSnapshot,
  writeConfigFile,
} from "../config/config.js";
import type { CoreBlowConfig } from "../config/types.js";
import { mutatePersistedConfig, saveDefaultModelConfig } from "./setup-state.js";

describe("setup-state mutatePersistedConfig", () => {
  let tempDir: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-setup-state-"));
    process.env.COREBLOW_STATE_DIR = tempDir;
    delete process.env.COREBLOW_CONFIG_PATH;
    clearRuntimeConfigSnapshot();
    clearConfigCache();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists uiMode, sandbox, and executionBackend to coreblow.json even when runtimeConfigSnapshot is active", async () => {
    const initialCfg: CoreBlowConfig = {
      agents: {
        defaults: {
          model: { primary: "custom/ag/test-model" },
        },
      },
      models: {
        providers: {
          custom: {
            baseUrl: "http://127.0.0.1:20128/v1",
            api: "openai-completions",
            models: [
              {
                id: "ag/test-model",
                name: "ag/test-model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
    };
    await writeConfigFile(initialCfg);
    setRuntimeConfigSnapshot(initialCfg, structuredClone(initialCfg));

    await mutatePersistedConfig((draft) => {
      draft.uiMode = "basic";
    });
    await mutatePersistedConfig((draft) => {
      draft.sandbox = { mode: "regular", enabled: true };
    });
    await mutatePersistedConfig((draft) => {
      draft.executionBackend = { type: "sandbox" };
    });

    const configPath = path.join(tempDir, "coreblow.json");
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
    expect(persisted.uiMode).toBe("basic");
    expect(persisted.sandbox).toEqual({ mode: "regular", enabled: true });
    expect(persisted.executionBackend).toEqual({ type: "sandbox" });
    expect(persisted.agents?.defaults?.model).toEqual({ primary: "custom/ag/test-model" });
    expect(persisted.models?.providers?.custom?.baseUrl).toBe("http://127.0.0.1:20128/v1");

    const reloaded = loadConfig();
    expect(reloaded.uiMode).toBe("basic");
    expect(reloaded.sandbox).toEqual({ mode: "regular", enabled: true });
    expect(reloaded.executionBackend).toEqual({ type: "sandbox" });
  });

  it("preserves persisted uiMode when switching default model via saveDefaultModelConfig", async () => {
    await mutatePersistedConfig((draft) => {
      draft.uiMode = "basic";
    });
    await saveDefaultModelConfig({ model: "anthropic/claude-sonnet-4-6" });

    const reloaded = loadConfig();
    expect(reloaded.uiMode).toBe("basic");
    expect(reloaded.agents?.defaults?.model).toEqual({ primary: "anthropic/claude-sonnet-4-6" });
  });
});
