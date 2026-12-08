import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { discoverLiveReadyModels } from "../../agents/live-model-discovery.js";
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
import {
  FirstRunWizard,
  WIZARD_PROVIDERS,
  fetchCustomEndpointModels,
  fetchProviderLiveModels,
} from "./FirstRunWizard.js";
import { formatSetupCompletionSummary } from "./setup-summary.js";

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, "");
}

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

  const fullOutput = () => chunks.join("");
  const lastChunk = () => chunks[chunks.length - 1] ?? "";
  const plainLastChunk = () => stripAnsi(lastChunk());

  const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) {
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    if (!predicate()) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for wizard UI state. Last rendered chunk:\n${plainLastChunk()}`,
      );
    }
  };

  const send = async (data: string, waitMs = 30) => {
    const beforeCount = chunks.length;
    stdin.write(data);
    const deadline = Date.now() + Math.max(waitMs, 40);
    while (Date.now() < deadline && chunks.length === beforeCount) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, Math.min(waitMs, 20)));
  };

  const sendAndWait = async (data: string, predicate: () => boolean, timeoutMs = 2000) => {
    await waitFor(
      () => stdin.listenerCount("readable") > 0 || stdin.listenerCount("data") > 0,
      timeoutMs,
    );
    stdin.write(data);
    await waitFor(predicate, timeoutMs);
  };

  const selectProvider = async (providerId: string, scope: "all" | "local" = "all") => {
    const list =
      scope === "local"
        ? WIZARD_PROVIDERS.filter((p) => p.category === "local")
        : WIZARD_PROVIDERS;
    const targetIdx = list.findIndex((p) => p.id === providerId);
    expect(targetIdx).toBeGreaterThanOrEqual(0);
    for (let i = 1; i <= targetIdx; i += 1) {
      const expectedLabel = list[i]!.label;
      await sendAndWait("\x1b[B", () => plainLastChunk().includes(`→ (●) ${expectedLabel}`));
    }
  };

  return {
    stdin,
    stdout,
    chunks,
    send,
    sendAndWait,
    waitFor,
    selectProvider,
    fullOutput,
    lastChunk,
    plainLastChunk,
    onComplete,
    onCancel,
    instance,
  };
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
    // Default call (used by bare `coreblow` TUI launch) must ignore ambient shell keys
    process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-shell-ignored";
    expect(isProviderConfigured(undefined, emptyConfig)).toBe(false);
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

  it("steps back through wizard stages on Esc and calls onCancel on entry path screen", async () => {
    const h = createWizardHarness();
    await h.waitFor(() => h.plainLastChunk().includes("How do you want to power CoreBlow?"));
    expect(h.plainLastChunk()).toContain("◉ CoreBlow Setup Wizard");
    expect(h.plainLastChunk()).toContain("→ (●) Use my own API key or subscription");
    expect(h.plainLastChunk()).toContain("(○) Local models or Custom Endpoint");
    expect(h.plainLastChunk()).toContain("(○) Full setup");
    expect(h.plainLastChunk()).toContain("(○) Blank Slate");

    // Advance path -> provider -> credentials (using Enter and Space)
    await h.sendAndWait(" ", () => h.plainLastChunk().includes("Select provider:"));
    expect(h.plainLastChunk()).toContain("Select provider:");
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Enter API Key"));
    expect(h.fullOutput()).toContain("Enter API Key");
    // Standard placeholder should be dim/italic, never bright accent orange for sk-ant-api03-...
    expect(h.lastChunk()).not.toContain("\x1b[38;2;233;84;32msk-ant-api03-...");
    expect(h.lastChunk()).not.toContain("\x1b[38;2;234;88;12msk-ant-api03-...");

    // Esc from credentials -> provider (does NOT cancel)
    await h.sendAndWait("\x1b", () => h.plainLastChunk().includes("Select provider:"));
    expect(h.onCancel).not.toHaveBeenCalled();

    // Esc from provider -> entry path (does NOT cancel)
    await h.sendAndWait("\x1b", () =>
      h.plainLastChunk().includes("How do you want to power CoreBlow?"),
    );
    expect(h.onCancel).not.toHaveBeenCalled();

    // Esc from entry path -> calls onCancel
    await h.sendAndWait("\x1b", () => (h.onCancel as ReturnType<typeof vi.fn>).mock.calls.length === 1);
    expect(h.onCancel).toHaveBeenCalledTimes(1);
    h.instance.unmount();
  });

  it("handles Custom OpenAI-Compatible Endpoint with empty default Base URL, full keyboard editing, optional API Key, and custom Model ID", async () => {
    const onComplete = vi.fn();
    const h = createWizardHarness({ onComplete });
    await h.waitFor(() => h.plainLastChunk().includes("How do you want to power CoreBlow?"));

    // Path 1 -> provider
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select provider:"));
    const customIdx = WIZARD_PROVIDERS.findIndex((p) => p.id === "custom");
    expect(customIdx).toBeGreaterThan(0);
    await h.selectProvider("custom");
    expect(h.plainLastChunk()).toContain("→ (●) Custom OpenAI-Compatible Endpoint");

    // Enter Custom credentials step
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Base URL:"));
    const initialCredScreen = h.plainLastChunk();
    expect(initialCredScreen).toContain("Base URL:");
    expect(initialCredScreen).toContain("API Key:");
    expect(initialCredScreen).not.toContain("COREBLOW_CUSTOM_BASE_URL");
    expect(initialCredScreen).not.toContain("COREBLOW_CUSTOM_API_KEY");
    // Strictly empty default — never pre-filled fake URL
    expect(h.fullOutput()).not.toContain("my-llm.local");

    // Submitting empty Base URL shows validation error and stays in credentials
    await h.sendAndWait("\r", () =>
      h.plainLastChunk().includes("Base URL must be a valid http:// or https:// URL"),
    );
    expect(h.plainLastChunk()).toContain("Base URL must be a valid http:// or https:// URL");

    // Type typo URL, test Backspace deletion and Ctrl+U clear
    await h.sendAndWait("http://bad-urlx", () => h.plainLastChunk().includes("http://bad-urlx"));
    expect(h.plainLastChunk()).toContain("http://bad-urlx");
    await h.sendAndWait(
      "\x7f",
      () =>
        h.plainLastChunk().includes("http://bad-url") &&
        !h.plainLastChunk().includes("http://bad-urlx"),
    );
    expect(h.plainLastChunk()).toContain("http://bad-url");
    await h.sendAndWait("\x15", () => !h.plainLastChunk().includes("http://bad-url"));
    expect(h.plainLastChunk()).not.toContain("http://bad-url");

    // Enter real Base URL and advance to API Key
    await h.sendAndWait("http://localhost:20128/v1", () =>
      h.plainLastChunk().includes("→ Base URL: http://localhost:20128/v1"),
    );
    expect(h.plainLastChunk()).toContain("→ Base URL: http://localhost:20128/v1");
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("→ API Key:"));

    // Edit masked API Key, test Backspace + Ctrl+U, then type final key
    await h.sendAndWait("secret12", () => h.plainLastChunk().includes("••••••••"));
    expect(h.plainLastChunk()).toContain("••••••••");
    expect(h.plainLastChunk()).not.toContain("secret12");
    await h.sendAndWait(
      "\x7f",
      () =>
        h.plainLastChunk().includes("•••••••") && !h.plainLastChunk().includes("••••••••"),
    );
    expect(h.plainLastChunk()).toContain("•••••••");
    await h.sendAndWait("\x15", () => !h.plainLastChunk().includes("•"));
    await h.sendAndWait("sk-custom-token", () =>
      h.plainLastChunk().includes("•".repeat("sk-custom-token".length)),
    );

    // Test Tab / Up / Down field switching & Esc back-one-field behavior
    await h.sendAndWait("\x1b", () => h.plainLastChunk().includes("→ Base URL:"));
    // Esc from apiKey stepped back to baseUrl; press Down to return to apiKey
    await h.sendAndWait("\x1b[B", () => h.plainLastChunk().includes("→ API Key:"));
    await h.sendAndWait("\t", () => h.plainLastChunk().includes("→ Base URL:")); // toggles to baseUrl
    await h.sendAndWait("\t", () => h.plainLastChunk().includes("→ API Key:")); // toggles back to apiKey

    // Enter from apiKey advances to Model ID step
    await h.sendAndWait("\r", () =>
      h.plainLastChunk().includes("Enter Model ID (Custom OpenAI-Compatible Endpoint)"),
    );
    expect(h.plainLastChunk()).toContain("Enter Model ID (Custom OpenAI-Compatible Endpoint)");
    expect(h.plainLastChunk()).not.toContain("custom/default");

    // Empty Model ID cannot be submitted
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Model ID cannot be empty"));
    expect(h.plainLastChunk()).toContain("Model ID cannot be empty");

    // Type typo model ID, Ctrl+U clear, then type real bare model ID
    await h.sendAndWait("wrong-model", () => h.plainLastChunk().includes("wrong-model"));
    await h.sendAndWait("\x15", () => !h.plainLastChunk().includes("wrong-model"));
    await h.sendAndWait("supergratix", () => h.plainLastChunk().includes("supergratix"));
    await h.sendAndWait(
      "\x7f",
      () =>
        h.plainLastChunk().includes("supergrati") &&
        !h.plainLastChunk().includes("supergratix"),
    );
    await h.sendAndWait("s", () => h.plainLastChunk().includes("supergratis"));
    expect(h.plainLastChunk()).toContain("supergratis");

    // Advance to reasoning effort step (default medium) and finish setup
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select reasoning effort:"));
    expect(h.plainLastChunk()).toContain("→ (●) medium");
    expect(h.plainLastChunk()).toContain("← currently in use");
    await h.sendAndWait("\r", () => onComplete.mock.calls.length === 1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "custom",
        baseUrl: "http://localhost:20128/v1",
        apiKey: "sk-custom-token",
        model: "custom/supergratis",
        thinkingDefault: "medium",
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

  it("allows skipping optional API Key for local custom endpoint via Local/Custom fast path", async () => {
    const onComplete = vi.fn();
    const h = createWizardHarness({ onComplete });
    await h.waitFor(() => h.plainLastChunk().includes("How do you want to power CoreBlow?"));

    // Select Path 2: Local models or Custom Endpoint
    await h.sendAndWait("\x1b[B", () =>
      h.plainLastChunk().includes("→ (●) Local models or Custom Endpoint"),
    );
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select local or custom provider:"));
    await h.selectProvider("custom", "local");
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Base URL:"));
    await h.sendAndWait("http://127.0.0.1:11434/v1", () =>
      h.plainLastChunk().includes("→ Base URL: http://127.0.0.1:11434/v1"),
    );
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("→ API Key:")); // -> apiKey (empty)
    await h.sendAndWait("\r", () =>
      h.plainLastChunk().includes("Enter Model ID (Custom OpenAI-Compatible Endpoint)"),
    ); // -> model ID step allowed with empty apiKey
    expect(h.plainLastChunk()).toContain("Enter Model ID (Custom OpenAI-Compatible Endpoint)");
    await h.sendAndWait("qwen2.5-coder", () => h.plainLastChunk().includes("qwen2.5-coder"));
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select reasoning effort:"));
    await h.sendAndWait("\r", () => onComplete.mock.calls.length === 1);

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
    await h.waitFor(() => h.plainLastChunk().includes("How do you want to power CoreBlow?"));

    // Select Local/Custom path -> Custom endpoint
    await h.sendAndWait("\x1b[B", () =>
      h.plainLastChunk().includes("→ (●) Local models or Custom Endpoint"),
    );
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select local or custom provider:"));
    await h.selectProvider("custom", "local");
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Base URL:"));
    await h.sendAndWait("http://localhost:20128/v1", () =>
      h.plainLastChunk().includes("→ Base URL: http://localhost:20128/v1"),
    );
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("→ API Key:"));
    await h.sendAndWait("sk-proxy-123", () =>
      h.plainLastChunk().includes("•".repeat("sk-proxy-123".length)),
    );
    await h.sendAndWait("\r", () =>
      h.plainLastChunk().includes(
        "Select Model from Endpoint (Custom OpenAI-Compatible Endpoint)",
      ),
    );

    expect(h.plainLastChunk()).toContain(
      "Select Model from Endpoint (Custom OpenAI-Compatible Endpoint)",
    );
    expect(h.plainLastChunk()).toContain("gpt-4o-mini");
    expect(h.plainLastChunk()).toContain("ag/gemini-4-hydrogen-medium");

    // Tab switches to manual entry and Tab back switches to fetched list
    await h.sendAndWait("\t", () =>
      h.plainLastChunk().includes("Enter Model ID (Custom OpenAI-Compatible Endpoint)"),
    );
    expect(h.plainLastChunk()).toContain("Enter Model ID (Custom OpenAI-Compatible Endpoint)");
    await h.sendAndWait("\t", () =>
      h.plainLastChunk().includes(
        "Select Model from Endpoint (Custom OpenAI-Compatible Endpoint)",
      ),
    );
    expect(h.plainLastChunk()).toContain(
      "Select Model from Endpoint (Custom OpenAI-Compatible Endpoint)",
    );

    // Select second fetched model ("ag/gemini-4-hydrogen-medium") -> reasoning effort -> finish setup
    await h.sendAndWait("\x1b[B", () =>
      h.plainLastChunk().includes("→ (●) ag/gemini-4-hydrogen-medium"),
    );
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select reasoning effort:"));
    await h.sendAndWait("\r", () => onComplete.mock.calls.length === 1);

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

  it("supports Blank Slate path cleanly without writing fake provider keys", async () => {
    const onComplete = vi.fn();
    const h = createWizardHarness({ onComplete });
    await h.waitFor(() => h.plainLastChunk().includes("How do you want to power CoreBlow?"));

    // Navigate down 3 times to Blank Slate
    await h.sendAndWait("\x1b[B", () =>
      h.plainLastChunk().includes("→ (●) Local models or Custom Endpoint"),
    );
    await h.sendAndWait("\x1b[B", () => h.plainLastChunk().includes("→ (●) Full setup"));
    await h.sendAndWait("\x1b[B", () => h.plainLastChunk().includes("→ (●) Blank Slate"));
    await h.sendAndWait("\r", () => onComplete.mock.calls.length === 1);

    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "blank",
        mode: "pro",
        theme: "auto",
        securityPreset: "coding-safe",
      }),
    );
    const envContent = fs.readFileSync(path.join(tempDir, ".env"), "utf8");
    expect(envContent).not.toContain("BLANK_API_KEY");
    const cfg = loadConfig();
    expect(cfg.gateway?.mode).toBe("local");
    expect(cfg.tools?.exec).toMatchObject({ security: "allowlist", ask: "on-miss" });
    h.instance.unmount();
  });

  it("supports Full setup path including Security Preset and shows currently active badge strictly from CoreBlow state", async () => {
    // Ambient shell key must NOT trigger currently active or configured badges
    process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-shell-should-be-ignored";

    const onComplete = vi.fn();
    const h = createWizardHarness({ onComplete });
    await h.waitFor(() => h.plainLastChunk().includes("How do you want to power CoreBlow?"));

    // Choose Full setup (index 2)
    await h.sendAndWait("\x1b[B", () =>
      h.plainLastChunk().includes("→ (●) Local models or Custom Endpoint"),
    );
    await h.sendAndWait("\x1b[B", () => h.plainLastChunk().includes("→ (●) Full setup"));
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select provider:"));
    expect(h.plainLastChunk()).not.toContain("← currently active");
    expect(h.plainLastChunk()).not.toContain("✓ configured");

    // Pick Anthropic -> API key -> default model -> environment step
    await h.selectProvider("anthropic");
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Enter API Key for Anthropic"));
    await h.sendAndWait("sk-ant-full-setup", () =>
      h.plainLastChunk().includes("•".repeat("sk-ant-full-setup".length)),
    );
    await h.sendAndWait("\r", () =>
      h.plainLastChunk().includes("Select default model for Anthropic:"),
    );
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select reasoning effort:"));
    // Move down once from medium -> high
    await h.sendAndWait("\x1b[B", () => h.plainLastChunk().includes("→ (●) high"));
    await h.sendAndWait("\r", () =>
      h.plainLastChunk().includes("Workspace Mode, Theme & Security Preset:"),
    );

    // Move to Security Preset row (row 2) and cycle to STRICT
    await h.sendAndWait("\x1b[B", () => h.plainLastChunk().includes("→ Terminal Theme"));
    await h.sendAndWait("\x1b[B", () => h.plainLastChunk().includes("→ Security Preset"));
    await h.sendAndWait(" ", () => h.plainLastChunk().includes("Security Preset [◀ STRICT ▶]"));
    await h.sendAndWait("\r", () => onComplete.mock.calls.length === 1);

    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "anthropic",
        apiKey: "sk-ant-full-setup",
        thinkingDefault: "high",
        securityPreset: "strict",
      }),
    );
    const cfg = loadConfig();
    expect(cfg.agents?.defaults?.thinkingDefault).toBe("high");
    expect(cfg.tools?.exec).toMatchObject({ security: "deny", ask: "always" });
    h.instance.unmount();

    // Re-opening wizard now shows "← currently active" on Anthropic from CoreBlow config!
    const hSecond = createWizardHarness();
    await hSecond.waitFor(() =>
      hSecond.plainLastChunk().includes("How do you want to power CoreBlow?"),
    );
    await hSecond.sendAndWait("\r", () => hSecond.plainLastChunk().includes("Select provider:"));
    expect(hSecond.plainLastChunk()).toContain("← currently active");
    hSecond.instance.unmount();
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
    expect(providerIds.length).toBeGreaterThanOrEqual(40);
    expect(providerIds).toContain("google");
    expect(providerIds).not.toContain("gemini");
    expect(providerIds).toContain("fireworks");
    expect(providerIds).toContain("deepinfra");
    expect(providerIds).toContain("nvidia");
    expect(providerIds).toContain("huggingface");
    expect(providerIds).toContain("qwen");
    expect(providerIds).toContain("zai");
    expect(providerIds).toContain("minimax");
    expect(providerIds).toContain("amazon-bedrock");
    expect(providerIds).toContain("microsoft-foundry");
    expect(providerIds).toContain("vercel-ai-gateway");
    expect(providerIds).toContain("lmstudio");
    expect(providerIds).toContain("vllm");
    expect(providerIds).toContain("sglang");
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

  it("auto-syncs live models from Xiaomi MiMo /v1/models in FirstRunWizard and persists provider config for runtime discovery", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === "https://api.xiaomimimo.com/v1/models") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              object: "list",
              data: [
                { id: "mimo-v2-pro" },
                { id: "mimo-v2-omni" },
                { id: "mimo-v2-flash" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onComplete = vi.fn();
    const h = createWizardHarness({ onComplete, initialProviderId: "xiaomi" });
    await h.waitFor(() => h.plainLastChunk().includes("Enter API Key for Xiaomi MiMo"));

    await h.sendAndWait("sk-xiaomi-live-key", () =>
      h.plainLastChunk().includes("•".repeat("sk-xiaomi-live-key".length)),
    );
    await h.sendAndWait("\r", () =>
      h.plainLastChunk().includes("✓ Synced 3 live models from Xiaomi MiMo"),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.xiaomimimo.com/v1/models",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer sk-xiaomi-live-key" }),
      }),
    );
    expect(h.plainLastChunk()).toContain("xiaomi/mimo-v2-pro");
    expect(h.plainLastChunk()).toContain("xiaomi/mimo-v2-omni");
    expect(h.plainLastChunk()).toContain("xiaomi/mimo-v2-flash");

    // Pick second live-synced model (xiaomi/mimo-v2-omni) -> reasoning effort (medium) -> complete
    await h.sendAndWait("\x1b[B", () =>
      h.plainLastChunk().includes("→ (●) xiaomi/mimo-v2-omni"),
    );
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select reasoning effort:"));
    // Test back navigation with left arrow and re-entering reasoning step
    await h.sendAndWait("\x1b[D", () =>
      h.plainLastChunk().includes("Select default model for Xiaomi MiMo:"),
    );
    await h.sendAndWait("\r", () => h.plainLastChunk().includes("Select reasoning effort:"));
    await h.sendAndWait("\r", () => onComplete.mock.calls.length === 1);

    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "xiaomi",
        apiKey: "sk-xiaomi-live-key",
        model: "xiaomi/mimo-v2-omni",
        thinkingDefault: "medium",
        discoveredModels: [
          "xiaomi/mimo-v2-pro",
          "xiaomi/mimo-v2-omni",
          "xiaomi/mimo-v2-flash",
        ],
      }),
    );

    const envContent = fs.readFileSync(path.join(tempDir, ".env"), "utf8");
    expect(envContent).toContain("XIAOMI_API_KEY=sk-xiaomi-live-key");

    const cfg = loadConfig();
    expect(cfg.agents?.defaults?.model).toEqual({ primary: "xiaomi/mimo-v2-omni" });
    expect(cfg.agents?.defaults?.thinkingDefault).toBe("medium");
    expect(cfg.models?.providers?.xiaomi).toMatchObject({
      baseUrl: "https://api.xiaomimimo.com/v1",
      api: "openai-completions",
      apiKey: "sk-xiaomi-live-key",
    });
    const savedModelIds = (cfg.models?.providers?.xiaomi?.models ?? []).map((m) => m.id);
    expect(savedModelIds).toEqual(
      expect.arrayContaining(["mimo-v2-omni", "mimo-v2-pro", "mimo-v2-flash"]),
    );

    const discovery = await discoverLiveReadyModels({
      config: cfg,
      fetchFn: vi.fn().mockRejectedValue(new Error("no local ollama")) as unknown as typeof fetch,
    });
    const xiaomiGroup = discovery.providers.find((g) => g.id === "xiaomi");
    expect(xiaomiGroup).toBeDefined();
    expect(xiaomiGroup?.models.map((m) => m.id)).toEqual(
      expect.arrayContaining([
        "xiaomi/mimo-v2-omni",
        "xiaomi/mimo-v2-pro",
        "xiaomi/mimo-v2-flash",
      ]),
    );
    h.instance.unmount();
  });

  it("supports Anthropic and Google Gemini live model discovery protocols via fetchProviderLiveModels", async () => {
    const anthropicFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [{ id: "claude-sonnet-4-20250514" }, { id: "claude-3-5-haiku-latest" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const anthropicRes = await fetchProviderLiveModels({
      providerId: "anthropic",
      apiKey: "sk-ant-test-key",
      fetchImpl: anthropicFetch as unknown as typeof fetch,
    });
    expect(anthropicRes.models).toEqual([
      "anthropic/claude-sonnet-4-20250514",
      "anthropic/claude-3-5-haiku-latest",
    ]);
    expect(anthropicFetch).toHaveBeenCalledWith(
      "https://api.anthropic.com/v1/models",
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-api-key": "sk-ant-test-key",
          "anthropic-version": "2023-06-01",
        }),
      }),
    );

    const googleFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          models: [
            { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
            { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
            { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const googleRes = await fetchProviderLiveModels({
      providerId: "google",
      apiKey: "AIzaSy-test-key",
      fetchImpl: googleFetch as unknown as typeof fetch,
    });
    expect(googleRes.models).toEqual(["google/gemini-2.5-pro", "google/gemini-2.5-flash"]);
    expect(googleFetch).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models",
      expect.objectContaining({
        headers: expect.objectContaining({ "x-goog-api-key": "AIzaSy-test-key" }),
      }),
    );

    // Xiaomi MiMo Token Plan keys (tp- / ttp-) automatically detect regional token-plan endpoints
    const xiaomiTpFetch = vi.fn().mockImplementation((url: string) => {
      if (url === "https://token-plan-sgp.xiaomimimo.com/v1/models") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: [{ id: "mimo-v2.6-pro" }, { id: "mimo-v2.6-flash" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response("Unauthorized", { status: 401 }));
    });
    const xiaomiTpRes = await fetchProviderLiveModels({
      providerId: "xiaomi",
      apiKey: "tp-test-token-plan-key",
      fetchImpl: xiaomiTpFetch as unknown as typeof fetch,
    });
    expect(xiaomiTpRes.models).toEqual(["xiaomi/mimo-v2.6-pro", "xiaomi/mimo-v2.6-flash"]);
    expect(xiaomiTpRes.resolvedBaseUrl).toBe("https://token-plan-sgp.xiaomimimo.com/v1");
  });

  it("formats rich CoreBlow post-setup completion summary with model, reasoning effort, commands, and macOS tip", () => {
    const macSummary = formatSetupCompletionSummary(
      {
        provider: "xiaomi",
        model: "xiaomi/mimo-v2-flash",
        thinkingDefault: "medium",
        discoveredModels: ["xiaomi/mimo-v2-flash", "xiaomi/mimo-v2-pro"],
        mode: "pro",
        theme: "auto",
        securityPreset: "coding-safe",
      },
      { color: false, platform: "darwin" },
    );
    expect(macSummary).toContain("Default model set to: xiaomi/mimo-v2-flash (via Xiaomi MiMo)");
    expect(macSummary).toContain("Reasoning effort set to: medium");
    expect(macSummary).toContain("✓ Applied recommended defaults:");
    expect(macSummary).toContain("✓ CoreBlow is ready. Model: xiaomi/mimo-v2-flash");
    expect(macSummary).toContain("When you want more:");
    expect(macSummary).toContain("coreblow model");
    expect(macSummary).toContain("coreblow channels");
    expect(macSummary).toContain("coreblow desktop");
    expect(macSummary).toContain("coreblow setup");
    expect(macSummary).toContain("macOS tip:");
    expect(macSummary).toContain("Start chatting:  coreblow");

    const linuxDisabledSummary = formatSetupCompletionSummary(
      {
        provider: "anthropic",
        model: "anthropic/claude-3-7-sonnet",
        thinkingDefault: "off",
      },
      { color: false, platform: "linux" },
    );
    expect(linuxDisabledSummary).toContain("Reasoning effort set to: disabled");
    expect(linuxDisabledSummary).not.toContain("macOS tip:");

    const blankSummary = formatSetupCompletionSummary(
      { provider: "blank" },
      { color: false, platform: "linux" },
    );
    expect(blankSummary).toContain("✓ CoreBlow is ready. (Blank Slate)");
    expect(blankSummary).toContain("Start chatting:  coreblow");
  });
});
