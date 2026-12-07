import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { validateProviderDiscoveryUrl } from "../../cli/provider-endpoint-discovery.js";
import {
  isProviderConfigured,
  normalizeSetupModelId,
  saveDefaultModelConfig,
  saveProviderSetup,
  type ProviderSetupParams,
} from "../../cli/setup-state.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  loadConfig,
  setRuntimeConfigSnapshot,
  writeConfigFile,
} from "../../config/config.js";
import type { CoreBlowConfig } from "../../config/types.js";
import { FirstRunWizard, WIZARD_PROVIDERS, fetchCustomEndpointModels } from "./FirstRunWizard.js";

function createWizardHarness(
  props: {
    onComplete?: (setup: ProviderSetupParams) => void;
    onCancel?: () => void;
    initialProviderId?: string;
  } = {},
) {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    ref?: () => void;
    unref?: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  const chunks: string[] = [];
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number };
  stdout.columns = 100;
  stdout.rows = 32;
  stdout.on("data", (c) => chunks.push(c.toString("utf8")));

  const onComplete = props.onComplete ?? vi.fn();
  const onCancel = props.onCancel ?? vi.fn();
  const instance = render(
    React.createElement(FirstRunWizard, {
      onComplete,
      onCancel,
      initialProviderId: props.initialProviderId,
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
      debug: true,
      exitOnCtrlC: false,
    },
  );

  const send = async (data: string, waitMs = 30) => {
    stdin.write(data);
    await new Promise((r) => setTimeout(r, waitMs));
  };

  const fullOutput = () => chunks.join("");
  const lastChunk = () => chunks[chunks.length - 1] ?? "";

  return { stdin, stdout, chunks, send, fullOutput, lastChunk, onComplete, onCancel, instance };
}

describe("FirstRunWizard setup-state", () => {
  let tempDir: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-test-setup-"));
    process.env.COREBLOW_STATE_DIR = tempDir;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OLLAMA_HOST;
    delete process.env.COREBLOW_CUSTOM_API_KEY;
    delete process.env.COREBLOW_CUSTOM_BASE_URL;
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline test endpoint")));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...originalEnv };
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it("detects unconfigured state when no env, config, or pool keys exist", () => {
    const emptyConfig: CoreBlowConfig = {
      models: { providers: {} },
      agents: { defaults: { model: { primary: "coreblow/native" } } },
    } as any;

    expect(isProviderConfigured({}, emptyConfig)).toBe(false);
  });

  it("detects configured state when ANTHROPIC_API_KEY is present in env", () => {
    const env = { ANTHROPIC_API_KEY: "sk-ant-test-123" };
    expect(isProviderConfigured(env as any, {} as any)).toBe(true);
  });

  it("detects configured state when OPENAI_API_KEY is present in env", () => {
    const env = { OPENAI_API_KEY: "sk-proj-test-123" };
    expect(isProviderConfigured(env as any, {} as any)).toBe(true);
  });

  it("detects configured state when COREBLOW_CUSTOM_BASE_URL or COREBLOW_CUSTOM_API_KEY is present in env", () => {
    expect(
      isProviderConfigured(
        { COREBLOW_CUSTOM_BASE_URL: "http://localhost:20128/v1" } as any,
        {} as any,
      ),
    ).toBe(true);
    expect(
      isProviderConfigured({ COREBLOW_CUSTOM_API_KEY: "sk-custom-123" } as any, {} as any),
    ).toBe(true);
  });

  it("detects configured state when provider has apiKey in config", () => {
    const config: CoreBlowConfig = {
      models: {
        providers: {
          openai: { apiKey: "sk-test" },
        },
      },
    } as any;

    expect(isProviderConfigured({}, config)).toBe(true);
  });

  it("persists provider setup securely to .env with mode 0600", async () => {
    await saveProviderSetup({
      provider: "anthropic",
      apiKey: "sk-ant-persisted-secret",
      model: "anthropic/claude-3-7-sonnet",
      theme: "dark",
      mode: "pro",
    });

    const envFilePath = path.join(tempDir, ".env");
    expect(fs.existsSync(envFilePath)).toBe(true);

    const stats = fs.statSync(envFilePath);
    // 0o600 mode permissions check (rw-------)
    expect(stats.mode & 0o777).toBe(0o600);

    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toContain("ANTHROPIC_API_KEY=sk-ant-persisted-secret");
    expect(content).toContain("COREBLOW_THEME=dark");
    // Atomic write must leave no temporary .env.tmp-* files behind
    const leftoverTmp = fs.readdirSync(tempDir).filter((name) => name.startsWith(".env.tmp-"));
    expect(leftoverTmp).toEqual([]);
  });

  it("persists COREBLOW_CUSTOM_BASE_URL and COREBLOW_CUSTOM_API_KEY without colliding and normalizes custom model", async () => {
    await saveProviderSetup({
      provider: "custom",
      baseUrl: "http://localhost:20128/v1",
      apiKey: "sk-local-custom-999",
      model: "supergratis",
      theme: "dark",
      mode: "pro",
    });

    const envFilePath = path.join(tempDir, ".env");
    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toContain("COREBLOW_CUSTOM_BASE_URL=http://localhost:20128/v1");
    expect(content).toContain("COREBLOW_CUSTOM_API_KEY=sk-local-custom-999");

    const cfg = loadConfig();
    expect(cfg.models?.providers?.custom).toMatchObject({
      baseUrl: "http://localhost:20128/v1",
      apiKey: "sk-local-custom-999",
      api: "openai-completions",
    });
    expect(cfg.agents?.defaults?.model).toEqual({
      primary: "custom/supergratis",
    });
  });

  it("persists custom provider cleanly without COREBLOW_CUSTOM_API_KEY when apiKey is omitted", async () => {
    await saveProviderSetup({
      provider: "custom",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "custom/local-llama",
    });

    const envFilePath = path.join(tempDir, ".env");
    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toContain("COREBLOW_CUSTOM_BASE_URL=http://127.0.0.1:8080/v1");
    expect(content).not.toContain("COREBLOW_CUSTOM_API_KEY=");

    const cfg = loadConfig();
    expect(cfg.models?.providers?.custom).toMatchObject({
      baseUrl: "http://127.0.0.1:8080/v1",
      api: "openai-completions",
    });
    expect(cfg.models?.providers?.custom?.apiKey).toBeUndefined();
    expect(cfg.agents?.defaults?.model).toEqual({
      primary: "custom/local-llama",
    });
  });

  it("prefixes slash-namespaced custom model IDs cleanly and updates existing agent allowlists", async () => {
    await writeConfigFile({
      agents: {
        defaults: {
          models: {
            "openai/gpt-4o": {},
            "custom-localhost-20128/supergratis": {},
          },
        },
      },
    } as CoreBlowConfig);

    expect(normalizeSetupModelId("custom", "ag/gemini-4-hydrogen-medium")).toBe(
      "custom/ag/gemini-4-hydrogen-medium",
    );
    expect(normalizeSetupModelId("custom", "custom/ag/gemini-4-hydrogen-medium")).toBe(
      "custom/ag/gemini-4-hydrogen-medium",
    );

    await saveProviderSetup({
      provider: "custom",
      baseUrl: "http://localhost:20128/v1",
      apiKey: "sk-local-custom",
      model: "ag/gemini-4-hydrogen-medium",
    });

    const cfg = loadConfig();
    expect(cfg.agents?.defaults?.model).toEqual({
      primary: "custom/ag/gemini-4-hydrogen-medium",
    });
    expect(cfg.agents?.defaults?.models).toEqual({
      "openai/gpt-4o": {},
      "custom/ag/gemini-4-hydrogen-medium": {},
    });
    expect(cfg.models?.providers?.custom?.models).toMatchObject([
      {
        id: "ag/gemini-4-hydrogen-medium",
        name: "ag/gemini-4-hydrogen-medium",
      },
    ]);
  });

  it("steps back through wizard stages on Esc and calls onCancel on step 1", async () => {
    const h = createWizardHarness();
    await new Promise((r) => setTimeout(r, 30));
    expect(h.fullOutput()).toContain("1. Workspace Mode & Theme");

    // Advance step 1 -> step 2 (provider) -> step 3 (credentials)
    await h.send("\r");
    expect(h.fullOutput()).toContain("2. Choose Your Primary LLM Provider");
    await h.send("\r");
    expect(h.fullOutput()).toContain("Enter API Key");
    // Standard placeholder should be dim/italic, never bright accent orange for sk-ant-api03-...
    expect(h.lastChunk()).not.toContain("\x1b[38;2;233;84;32msk-ant-api03-...");
    expect(h.lastChunk()).not.toContain("\x1b[38;2;234;88;12msk-ant-api03-...");

    // Esc from credentials -> provider (does NOT cancel)
    await h.send("\x1b");
    expect(h.onCancel).not.toHaveBeenCalled();

    // Esc from provider -> mode_theme (does NOT cancel)
    await h.send("\x1b");
    expect(h.onCancel).not.toHaveBeenCalled();

    // Esc from mode_theme -> calls onCancel
    await h.send("\x1b");
    expect(h.onCancel).toHaveBeenCalledTimes(1);
    h.instance.unmount();
  });

  it("handles Custom OpenAI-Compatible Endpoint with empty default Base URL, full keyboard editing, optional API Key, and custom Model ID", async () => {
    const onComplete = vi.fn();
    const h = createWizardHarness({ onComplete });
    await new Promise((r) => setTimeout(r, 30));

    // Step 1 -> Step 2 (provider)
    await h.send("\r");
    const customIdx = WIZARD_PROVIDERS.findIndex((p) => p.id === "custom");
    expect(customIdx).toBeGreaterThan(0);
    for (let i = 0; i < customIdx; i += 1) {
      await h.send("\x1b[B", 15);
    }
    expect(h.lastChunk()).toContain("Custom OpenAI-Compatible Endpoint");

    // Enter Custom credentials step
    await h.send("\r");
    const initialCredScreen = h.lastChunk();
    expect(initialCredScreen).toContain("Base URL:");
    expect(initialCredScreen).toContain("API Key:");
    expect(initialCredScreen).not.toContain("COREBLOW_CUSTOM_BASE_URL");
    expect(initialCredScreen).not.toContain("COREBLOW_CUSTOM_API_KEY");
    // Strictly empty default — never pre-filled fake URL
    expect(h.fullOutput()).not.toContain("my-llm.local");

    // Submitting empty Base URL shows validation error and stays in credentials
    await h.send("\r");
    expect(h.lastChunk()).toContain("Base URL must be a valid http:// or https:// URL");

    // Type typo URL, test Backspace deletion and Ctrl+U clear
    await h.send("http://bad-urlx");
    expect(h.lastChunk()).toContain("http://bad-urlx");
    await h.send("\x7f");
    expect(h.lastChunk()).toContain("http://bad-url");
    await h.send("\x15");
    expect(h.lastChunk()).not.toContain("http://bad-url");

    // Enter real Base URL and advance to API Key
    await h.send("http://localhost:20128/v1");
    expect(h.lastChunk()).toContain("http://localhost:20128/v1");
    await h.send("\r");

    // Edit masked API Key, test Backspace + Ctrl+U, then type final key
    await h.send("secret12");
    expect(h.lastChunk()).toContain("••••••••");
    expect(h.lastChunk()).not.toContain("secret12");
    await h.send("\x7f");
    expect(h.lastChunk()).toContain("•••••••");
    await h.send("\x15");
    await h.send("sk-custom-token");

    // Test Tab / Up / Down field switching & Esc back-one-field behavior
    await h.send("\x1b");
    // Esc from apiKey stepped back to baseUrl; press Down to return to apiKey
    await h.send("\x1b[B");
    await h.send("\t"); // toggles to baseUrl
    await h.send("\t"); // toggles back to apiKey

    // Enter from apiKey advances to Model ID step
    await h.send("\r", 50);
    expect(h.lastChunk()).toContain("3. Enter Model ID (Custom OpenAI-Compatible Endpoint)");
    expect(h.lastChunk()).not.toContain("custom/default");

    // Empty Model ID cannot be submitted
    await h.send("\r");
    expect(h.lastChunk()).toContain("Model ID cannot be empty");

    // Type typo model ID, Ctrl+U clear, then type real bare model ID
    await h.send("wrong-model");
    await h.send("\x15");
    await h.send("supergratix");
    await h.send("\x7f");
    await h.send("s");
    expect(h.lastChunk()).toContain("supergratis");

    // Finish setup
    await h.send("\r", 80);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "custom",
        baseUrl: "http://localhost:20128/v1",
        apiKey: "sk-custom-token",
        model: "custom/supergratis",
      }),
    );

    const cfg = loadConfig();
    expect(cfg.models?.providers?.custom).toMatchObject({
      baseUrl: "http://localhost:20128/v1",
      apiKey: "sk-custom-token",
      api: "openai-completions",
    });
    expect(cfg.agents?.defaults?.model).toEqual({ primary: "custom/supergratis" });
    h.instance.unmount();
  });

  it("allows skipping optional API Key for local custom endpoint", async () => {
    const onComplete = vi.fn();
    const h = createWizardHarness({ onComplete });
    await new Promise((r) => setTimeout(r, 30));

    await h.send("\r"); // -> provider
    const customIdx = WIZARD_PROVIDERS.findIndex((p) => p.id === "custom");
    for (let i = 0; i < customIdx; i += 1) {
      await h.send("\x1b[B", 15);
    }
    await h.send("\r"); // -> custom credentials
    await h.send("http://127.0.0.1:11434/v1");
    await h.send("\r"); // -> apiKey (empty)
    await h.send("\r", 50); // -> model ID step allowed with empty apiKey
    expect(h.lastChunk()).toContain("3. Enter Model ID (Custom OpenAI-Compatible Endpoint)");
    await h.send("qwen2.5-coder");
    await h.send("\r", 80);

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "custom",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: undefined,
        model: "custom/qwen2.5-coder",
      }),
    );
    h.instance.unmount();
  });

  it("auto-fetches models from Base URL /models, lets user pick or Tab to manual entry, and normalizes custom/ prefix", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: "gpt-4o-mini" }, { id: "ag/gemini-4-hydrogen-medium" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const directResult = await fetchCustomEndpointModels(
      "http://localhost:20128/v1",
      "sk-proxy-123",
      fetchMock as unknown as typeof fetch,
    );
    expect(directResult.models).toEqual(["gpt-4o-mini", "ag/gemini-4-hydrogen-medium"]);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:20128/v1/models",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer sk-proxy-123" }),
      }),
    );

    const onComplete = vi.fn();
    const h = createWizardHarness({ onComplete });
    await new Promise((r) => setTimeout(r, 30));

    await h.send("\r"); // -> provider
    const customIdx = WIZARD_PROVIDERS.findIndex((p) => p.id === "custom");
    for (let i = 0; i < customIdx; i += 1) {
      await h.send("\x1b[B", 15);
    }
    await h.send("\r"); // -> credentials
    await h.send("http://localhost:20128/v1");
    await h.send("\r"); // -> apiKey
    await h.send("sk-proxy-123");
    await h.send("\r", 60); // -> model auto-fetch

    expect(h.lastChunk()).toContain(
      "3. Select Model from Endpoint (Custom OpenAI-Compatible Endpoint)",
    );
    expect(h.lastChunk()).toContain("gpt-4o-mini");
    expect(h.lastChunk()).toContain("ag/gemini-4-hydrogen-medium");

    // Tab switches to manual entry and Tab back switches to fetched list
    await h.send("\t");
    expect(h.lastChunk()).toContain("3. Enter Model ID (Custom OpenAI-Compatible Endpoint)");
    await h.send("\t");
    expect(h.lastChunk()).toContain(
      "3. Select Model from Endpoint (Custom OpenAI-Compatible Endpoint)",
    );

    // Select second fetched model ("ag/gemini-4-hydrogen-medium") and finish setup
    await h.send("\x1b[B", 20);
    await h.send("\r", 80);

    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "custom",
        baseUrl: "http://localhost:20128/v1",
        apiKey: "sk-proxy-123",
        model: "custom/ag/gemini-4-hydrogen-medium",
      }),
    );
    const cfg = loadConfig();
    expect(cfg.agents?.defaults?.model).toEqual({
      primary: "custom/ag/gemini-4-hydrogen-medium",
    });
    h.instance.unmount();
  });

  it("persists /setup updates cleanly without snapshot rollback even when setRuntimeConfigSnapshot is active and removes legacy custom-* entries", async () => {
    const staleConfig: CoreBlowConfig = {
      agents: {
        defaults: {
          model: { primary: "ag/gemini-4-hydrogen-medium" },
          models: {
            "custom-localhost-20128/supergratis": {},
          },
        },
      },
      models: {
        providers: {
          "custom-localhost-20128": {
            baseUrl: "http://localhost:20128/v1",
            apiKey: "old-key",
            api: "openai-completions",
            models: [
              {
                id: "supergratis",
                name: "supergratis",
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

    await writeConfigFile(staleConfig);
    setRuntimeConfigSnapshot(staleConfig, structuredClone(staleConfig));

    await saveProviderSetup({
      provider: "custom",
      baseUrl: "http://localhost:20128/v1",
      apiKey: "sk-new-custom-key",
      model: "ag/gemini-4-hydrogen-medium",
    });

    expect(getRuntimeConfigSnapshot()).toBeNull();

    const diskCfg = JSON.parse(
      fs.readFileSync(path.join(tempDir, "coreblow.json"), "utf8"),
    ) as CoreBlowConfig;
    expect(diskCfg.agents?.defaults?.model).toEqual({
      primary: "custom/ag/gemini-4-hydrogen-medium",
    });
    expect(diskCfg.models?.providers?.["custom-localhost-20128"]).toBeUndefined();
    expect(diskCfg.agents?.defaults?.models).toEqual({
      "custom/ag/gemini-4-hydrogen-medium": {},
    });

    const freshLoaded = loadConfig();
    expect(freshLoaded.agents?.defaults?.model).toEqual({
      primary: "custom/ag/gemini-4-hydrogen-medium",
    });
  });

  it("saveDefaultModelConfig switches default model cleanly while snapshot is active and preserves providers.custom intact", async () => {
    const initialCfg: CoreBlowConfig = {
      agents: {
        defaults: {
          model: { primary: "custom/ag/gemini-4-hydrogen-medium" },
          models: {
            "custom/ag/gemini-4-hydrogen-medium": {},
          },
        },
      },
      models: {
        providers: {
          custom: {
            baseUrl: "http://localhost:20128/v1",
            apiKey: "sk-keep-me",
            api: "openai-completions",
            models: [
              {
                id: "ag/gemini-4-hydrogen-medium",
                name: "ag/gemini-4-hydrogen-medium",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 200000,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    } as CoreBlowConfig;

    await writeConfigFile(initialCfg);
    setRuntimeConfigSnapshot(initialCfg, structuredClone(initialCfg));

    await saveDefaultModelConfig({ model: "anthropic/claude-3-7-sonnet" });

    const reloaded = loadConfig();
    expect(reloaded.agents?.defaults?.model).toEqual({
      primary: "anthropic/claude-3-7-sonnet",
    });
    expect(reloaded.agents?.defaults?.models).toMatchObject({
      "custom/ag/gemini-4-hydrogen-medium": {},
      "anthropic/claude-3-7-sonnet": {},
    });
    // Custom endpoint remains intact and schema-valid
    expect(reloaded.models?.providers?.custom).toMatchObject({
      baseUrl: "http://localhost:20128/v1",
      apiKey: "sk-keep-me",
    });
  });

  it("opens directly to provider credentials when initialProviderId is supplied and exposes canonical KNOWN_AUTH_PROVIDERS", async () => {
    const providerIds = WIZARD_PROVIDERS.map((p) => p.id);
    expect(providerIds).toContain("google");
    expect(providerIds).not.toContain("gemini");
    expect(providerIds).toContain("deepseek");
    expect(providerIds).toContain("groq");
    expect(providerIds).toContain("openrouter");
    expect(providerIds).toContain("ollama");
    expect(providerIds).toContain("custom");

    const hCustom = createWizardHarness({ initialProviderId: "custom" });
    await new Promise((r) => setTimeout(r, 30));
    expect(hCustom.lastChunk()).toContain("Configure Custom OpenAI-Compatible Endpoint");
    expect(hCustom.lastChunk()).toContain("Base URL:");
    hCustom.instance.unmount();

    const hGoogle = createWizardHarness({ initialProviderId: "google" });
    await new Promise((r) => setTimeout(r, 30));
    expect(hGoogle.lastChunk()).toContain("Enter API Key for Google AI (Gemini)");
    hGoogle.instance.unmount();

    // Legacy "gemini" alias still resolves cleanly to canonical "google"
    const hLegacyGemini = createWizardHarness({ initialProviderId: "gemini" });
    await new Promise((r) => setTimeout(r, 30));
    expect(hLegacyGemini.lastChunk()).toContain("Enter API Key for Google AI (Gemini)");
    hLegacyGemini.instance.unmount();
  });

  it("blocks SSRF metadata IPs, non-http(s) schemes, and malicious redirects in provider endpoint discovery while permitting localhost", async () => {
    expect(validateProviderDiscoveryUrl("http://127.0.0.1:11434").ok).toBe(true);
    expect(validateProviderDiscoveryUrl("http://localhost:20128/v1").ok).toBe(true);
    expect(validateProviderDiscoveryUrl("https://api.openai.com/v1").ok).toBe(true);

    for (const bad of [
      "file:///etc/passwd",
      "ftp://example.com/v1",
      "http://user:pass@localhost:11434",
      "http://169.254.169.254/latest/meta-data",
      "http://2852039166/latest/meta-data",
      "http://0.0.0.0:11434",
      "http://[::ffff:169.254.169.254]/v1",
      "http://[fe80::1]/v1",
      "http://[fd00:ec2::254]/latest/meta-data",
      "http://metadata.google.internal/computeMetadata/v1",
    ]) {
      expect(validateProviderDiscoveryUrl(bad).ok).toBe(false);
    }

    // Redirect to IMDS must be rejected before following
    const redirectFetch = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      }),
    );
    const res = await fetchCustomEndpointModels(
      "https://untrusted.example/v1",
      undefined,
      redirectFetch as unknown as typeof fetch,
    );
    expect(res.models).toEqual([]);
    expect(res.error).toContain("Redirect blocked");
    expect(redirectFetch).toHaveBeenCalledTimes(1);
  });
});
