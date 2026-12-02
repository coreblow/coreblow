import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  isProviderConfigured,
  saveProviderSetup,
  type ProviderSetupParams,
} from "../../cli/setup-state.js";
import { loadConfig } from "../../config/config.js";
import type { CoreBlowConfig } from "../../config/types.js";
import { FirstRunWizard } from "./FirstRunWizard.js";

function createWizardHarness(
  props: {
    onComplete?: (setup: ProviderSetupParams) => void;
    onCancel?: () => void;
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
  });

  afterEach(() => {
    process.env = { ...originalEnv };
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
    // Move down 5 times to "Custom OpenAI-Compatible Endpoint" (index 5)
    for (let i = 0; i < 5; i += 1) {
      await h.send("\x1b[B", 15);
    }
    expect(h.lastChunk()).toContain("Custom OpenAI-Compatible Endpoint");

    // Enter Custom credentials step
    await h.send("\r");
    const initialCredScreen = h.lastChunk();
    expect(initialCredScreen).toContain("Base URL (COREBLOW_CUSTOM_BASE_URL):");
    expect(initialCredScreen).toContain("API Key (optional, COREBLOW_CUSTOM_API_KEY):");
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
    await h.send("\r");
    expect(h.lastChunk()).toContain("3. Enter Model ID for Custom OpenAI-Compatible Endpoint");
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
    for (let i = 0; i < 5; i += 1) {
      await h.send("\x1b[B", 15);
    }
    await h.send("\r"); // -> custom credentials
    await h.send("http://127.0.0.1:11434/v1");
    await h.send("\r"); // -> apiKey (empty)
    await h.send("\r"); // -> model ID step allowed with empty apiKey
    expect(h.lastChunk()).toContain("3. Enter Model ID for Custom OpenAI-Compatible Endpoint");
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
});
