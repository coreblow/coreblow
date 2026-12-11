import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreBlowConfig } from "../config/config.js";
import { DEFAULT_GATEWAY_PORT } from "../config/paths.js";
import { autoDiscoverRuntimeEndpoints, runCoreBlowReActLoop } from "./coreblow-react-engine.js";

describe("autoDiscoverRuntimeEndpoints custom & configured provider precedence", () => {
  const originalEnv: Record<string, string | undefined> = {};
  const trackedKeys = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GROQ_API_KEY",
    "OPENROUTER_API_KEY",
    "NVIDIA_API_KEY",
    "COREBLOW_CUSTOM_BASE_URL",
    "COREBLOW_CUSTOM_API_KEY",
    "COREBLOW_STATE_DIR",
    "COREBLOW_CONFIG_PATH",
  ];
  let tempDir = "";

  beforeEach(() => {
    for (const key of trackedKeys) {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-custom-endpoint-test-"));
    process.env.COREBLOW_STATE_DIR = tempDir;
    process.env.COREBLOW_CONFIG_PATH = path.join(tempDir, "coreblow.json");
  });

  afterEach(() => {
    for (const key of trackedKeys) {
      const prev = originalEnv[key];
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("routes configured custom/* primary to COREBLOW_CUSTOM_BASE_URL even when ANTHROPIC_API_KEY is set", async () => {
    const cfg: CoreBlowConfig = {
      agents: {
        defaults: {
          model: { primary: "custom/deepseek-v4.1-flash-uncensored" },
        },
      },
    };
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: "sk-ant-ambient-unrelated",
      OPENAI_API_KEY: "sk-openai-ambient-unrelated",
      COREBLOW_CUSTOM_BASE_URL: "https://custom-llm.example.com/v1/",
      COREBLOW_CUSTOM_API_KEY: "sk-custom-secret",
    };

    const discovered = await autoDiscoverRuntimeEndpoints({
      config: cfg,
      env,
      requestedModel: "custom/deepseek-v4.1-flash-uncensored",
    });

    expect(discovered).toEqual({
      providerUrl: "https://custom-llm.example.com/v1",
      model: "deepseek-v4.1-flash-uncensored",
      apiKey: "sk-custom-secret",
      source: "Environment (COREBLOW_CUSTOM_BASE_URL)",
    });
  });

  it("routes configured agents.defaults.model.primary custom/* via cfg.models.providers.custom when requestedModel is omitted or placeholder", async () => {
    const cfg: CoreBlowConfig = {
      agents: {
        defaults: {
          model: { primary: "custom/ag/gemini-4-hydrogen-medium" },
        },
      },
      models: {
        providers: {
          custom: {
            baseUrl: "http://127.0.0.1:20128/v1",
            apiKey: "sk-config-custom",
            models: [
              {
                id: "ag/gemini-4-hydrogen-medium",
                name: "AG Gemini 4",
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
    };
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: "sk-ant-ambient",
    };

    const discovered = await autoDiscoverRuntimeEndpoints({
      config: cfg,
      env,
      requestedModel: "coreblow/native",
    });

    expect(discovered).toEqual({
      providerUrl: "http://127.0.0.1:20128/v1",
      model: "ag/gemini-4-hydrogen-medium",
      apiKey: "sk-config-custom",
      source: "Config (custom)",
    });
  });

  it("prefers explicitly configured cfg.models.providers primary (e.g. nvidia) over ambient ANTHROPIC_API_KEY", async () => {
    const cfg: CoreBlowConfig = {
      agents: {
        defaults: {
          model: { primary: "nvidia/nemotron-3-super-120b-a12b" },
        },
      },
      models: {
        providers: {
          nvidia: {
            baseUrl: "https://integrate.api.nvidia.com/v1",
            apiKey: "${NVIDIA_API_KEY}",
            models: [
              {
                id: "nvidia/nemotron-3-super-120b-a12b",
                name: "NVIDIA Nemotron 3 Super 120B",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 262144,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    };
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: "sk-ant-ambient",
      NVIDIA_API_KEY: "nvapi-test-key",
    };

    const discovered = await autoDiscoverRuntimeEndpoints({
      config: cfg,
      env,
    });

    expect(discovered).toEqual({
      providerUrl: "https://integrate.api.nvidia.com/v1",
      model: "nvidia/nemotron-3-super-120b-a12b",
      apiKey: "nvapi-test-key",
      source: "Config (nvidia)",
    });
  });

  it("prefers configured built-in primary provider (openai) over ambient ANTHROPIC_API_KEY", async () => {
    const cfg: CoreBlowConfig = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-4o-mini" },
        },
      },
    };
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: "sk-ant-ambient",
      OPENAI_API_KEY: "sk-openai-real",
    };

    const discovered = await autoDiscoverRuntimeEndpoints({
      config: cfg,
      env,
    });

    expect(discovered).toEqual({
      providerUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-openai-real",
      source: "OpenAI",
    });
  });

  it("rejects self-loop gateway URLs in COREBLOW_CUSTOM_BASE_URL", async () => {
    const env: NodeJS.ProcessEnv = {
      COREBLOW_CUSTOM_BASE_URL: `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}/v1`,
      ANTHROPIC_API_KEY: "sk-ant-fallback",
    };

    const discovered = await autoDiscoverRuntimeEndpoints({
      config: {},
      env,
    });

    expect(discovered?.providerUrl).toBe("https://api.anthropic.com/v1");
    expect(discovered?.apiKey).toBe("sk-ant-fallback");
  });

  it("routes headless ReAct loop end-to-end to custom endpoint when ANTHROPIC_API_KEY is in env", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-should-not-win";
    process.env.COREBLOW_CUSTOM_BASE_URL = "https://custom-gateway.example.test/v1";
    process.env.COREBLOW_CUSTOM_API_KEY = "sk-custom-live";
    fs.writeFileSync(
      process.env.COREBLOW_CONFIG_PATH!,
      JSON.stringify({
        agents: {
          defaults: {
            model: { primary: "custom/deepseek-v4.1-flash-uncensored" },
          },
        },
      }),
      "utf8",
    );

    const capturedCalls: Array<{ url: string; headers: Record<string, string>; body: unknown }> =
      [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedCalls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "hello from custom" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const res = await runCoreBlowReActLoop({
      prompt: "Say hello",
      sessionId: "headless-custom-test",
      model: "custom/deepseek-v4.1-flash-uncensored",
      defaultCwd: tempDir,
      maxTurns: 2,
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    expect(res.ok).toBe(true);
    expect(res.reply).toBe("hello from custom");
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.url).toBe("https://custom-gateway.example.test/v1/chat/completions");
    expect(capturedCalls[0]?.headers.Authorization).toBe("Bearer sk-custom-live");
    expect((capturedCalls[0]?.body as { model?: string })?.model).toBe(
      "deepseek-v4.1-flash-uncensored",
    );
  });
});
