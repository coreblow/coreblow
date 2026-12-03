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
});
