import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTIONABLE_MODEL_GUIDANCE,
  checkDefaultModelReadiness,
  discoverLiveReadyModels,
} from "./live-model-discovery.js";

describe("live model discovery & readiness", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeEmptyAgentDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-model-disc-"));
    tempDirs.push(dir);
    return dir;
  }

  it("discovers live Ollama tags and excludes unconfigured cloud models", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        models: [
          { name: "gemma4:12b", details: { parameter_size: "12B" } },
          { name: "qwen2.5-coder:7b" },
        ],
      }),
    })) as unknown as typeof fetch;

    const result = await discoverLiveReadyModels({
      config: {},
      env: {},
      agentDir: makeEmptyAgentDir(),
      fetchFn: fetchMock,
    });

    expect(result.ollamaReachable).toBe(true);
    expect(result.providers).toHaveLength(1);
    expect(result.providers[0]?.id).toBe("ollama");
    expect(result.providers[0]?.label).toBe("Ollama (local)");
    expect(result.models.map((m) => m.id)).toEqual([
      "ollama/gemma4:12b",
      "ollama/qwen2.5-coder:7b",
    ]);
    // Static unconfigured providers must NOT pollute the picker
    expect(result.models.some((m) => m.provider === "openai")).toBe(false);
    expect(result.models.some((m) => m.provider === "anthropic")).toBe(false);
  });

  it("silently handles stopped Ollama and includes cloud/custom providers only when configured", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const result = await discoverLiveReadyModels({
      config: {
        models: {
          providers: {
            vllm: {
              baseUrl: "http://127.0.0.1:8000/v1",
              api: "openai-completions",
              models: [
                {
                  id: "llama-3.3-70b",
                  name: "Llama 3.3 70B",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128000,
                  maxTokens: 8192,
                },
              ],
            },
          },
        },
      },
      env: { OPENAI_API_KEY: "test-openai-key" },
      agentDir: makeEmptyAgentDir(),
      fetchFn: fetchMock,
    });

    expect(result.ollamaReachable).toBe(false);
    expect(result.providers.map((p) => p.id)).toEqual(["vllm", "openai"]);
    expect(result.models.some((m) => m.id === "vllm/llama-3.3-70b")).toBe(true);
    expect(result.models.some((m) => m.id === "openai/gpt-4o")).toBe(true);
  });

  it("reports unready default model with actionable guidance and live Ollama suggestions", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        models: [{ name: "gemma4:12b" }],
      }),
    })) as unknown as typeof fetch;

    const readiness = await checkDefaultModelReadiness({
      config: {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-opus-4-6" },
          },
        },
      },
      env: {},
      agentDir: makeEmptyAgentDir(),
      fetchFn: fetchMock,
    });

    expect(readiness.ready).toBe(false);
    expect(readiness.activeModel).toBe("anthropic/claude-opus-4-6");
    expect(readiness.guidance).toBe(ACTIONABLE_MODEL_GUIDANCE);
    expect(readiness.suggestedModels.map((m) => m.id)).toEqual(["ollama/gemma4:12b"]);
  });

  it("returns null model and provider when agents.defaults.model.primary is unconfigured", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        models: [{ name: "gemma4:12b" }],
      }),
    })) as unknown as typeof fetch;

    const readiness = await checkDefaultModelReadiness({
      config: {},
      env: {},
      agentDir: makeEmptyAgentDir(),
      fetchFn: fetchMock,
    });

    expect(readiness.ready).toBe(false);
    expect(readiness.activeModel).toBeNull();
    expect(readiness.provider).toBeNull();
    expect(readiness.reason).toContain("No model configured.");
    expect(readiness.reason).not.toContain("anthropic");
    expect(readiness.reason).not.toContain("claude-opus-4-6");
    expect(readiness.suggestedModels.map((m) => m.id)).toEqual(["ollama/gemma4:12b"]);
  });

  it("prefixes custom/ on slash-namespaced custom provider model ids", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const result = await discoverLiveReadyModels({
      config: {
        models: {
          providers: {
            custom: {
              baseUrl: "http://localhost:20128/v1",
              api: "openai-completions",
              models: [
                {
                  id: "ag/gemini-4-hydrogen-medium",
                  name: "ag/gemini-4-hydrogen-medium",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128000,
                  maxTokens: 8192,
                },
              ],
            },
          },
        },
      },
      env: {},
      agentDir: makeEmptyAgentDir(),
      fetchFn: fetchMock,
    });

    expect(result.providers.map((p) => p.id)).toEqual(["custom"]);
    expect(result.models.map((m) => m.id)).toEqual(["custom/ag/gemini-4-hydrogen-medium"]);
  });

  it("ignores ambient host shell ANTHROPIC_API_KEY on clean install unless configured in CoreBlow or opted in via COREBLOW_IMPORT_SHELL_ENV=1", async () => {
    const stateDir = makeEmptyAgentDir();
    const prevStateDir = process.env.COREBLOW_STATE_DIR;
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevImportShell = process.env.COREBLOW_IMPORT_SHELL_ENV;
    process.env.COREBLOW_STATE_DIR = stateDir;
    process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-shell-other-tool";
    delete process.env.COREBLOW_IMPORT_SHELL_ENV;

    const offlineFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    try {
      // Clean install with ambient shell ANTHROPIC_API_KEY -> 0 providers (all setup needed)
      const clean = await discoverLiveReadyModels({
        config: {},
        agentDir: makeEmptyAgentDir(),
        fetchFn: offlineFetch,
      });
      expect(clean.providers).toEqual([]);
      expect(clean.models).toEqual([]);

      // When saved in CoreBlow's own ~/.coreblow/.env -> discovered cleanly
      fs.writeFileSync(path.join(stateDir, ".env"), "ANTHROPIC_API_KEY=sk-ant-coreblow-saved\n", {
        mode: 0o600,
      });
      const configured = await discoverLiveReadyModels({
        config: {},
        agentDir: makeEmptyAgentDir(),
        fetchFn: offlineFetch,
      });
      expect(configured.providers.map((p) => p.id)).toEqual(["anthropic"]);

      // Remove .env and opt in via COREBLOW_IMPORT_SHELL_ENV=1 -> discovers ambient shell key
      fs.rmSync(path.join(stateDir, ".env"), { force: true });
      process.env.COREBLOW_IMPORT_SHELL_ENV = "1";
      const optedIn = await discoverLiveReadyModels({
        config: {},
        agentDir: makeEmptyAgentDir(),
        fetchFn: offlineFetch,
      });
      expect(optedIn.providers.map((p) => p.id)).toEqual(["anthropic"]);
    } finally {
      if (prevStateDir === undefined) delete process.env.COREBLOW_STATE_DIR;
      else process.env.COREBLOW_STATE_DIR = prevStateDir;
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevImportShell === undefined) delete process.env.COREBLOW_IMPORT_SHELL_ENV;
      else process.env.COREBLOW_IMPORT_SHELL_ENV = prevImportShell;
    }
  });
});
