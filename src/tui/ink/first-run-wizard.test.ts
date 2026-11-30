import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProviderConfigured, saveProviderSetup } from "../../cli/setup-state.js";
import type { CoreBlowConfig } from "../../config/types.js";
import { FirstRunWizard } from "./FirstRunWizard.js";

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

  it("steps back through wizard stages on Esc and calls onCancel on step 1", async () => {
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

    const onCancel = vi.fn();
    const instance = render(
      React.createElement(FirstRunWizard, {
        onComplete: () => {},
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

    await new Promise((r) => setTimeout(r, 30));
    expect(chunks.join("")).toContain("1. Workspace Mode & Theme");

    // Advance step 1 -> step 2 (provider) -> step 3 (credentials)
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 30));
    expect(chunks.join("")).toContain("2. Choose Your Primary LLM Provider");
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 30));
    expect(chunks.join("")).toContain("Enter API Key");

    // Esc from credentials -> provider (does NOT cancel)
    stdin.write("\x1b");
    await new Promise((r) => setTimeout(r, 30));
    expect(onCancel).not.toHaveBeenCalled();

    // Esc from provider -> mode_theme (does NOT cancel)
    stdin.write("\x1b");
    await new Promise((r) => setTimeout(r, 30));
    expect(onCancel).not.toHaveBeenCalled();

    // Esc from mode_theme -> calls onCancel
    stdin.write("\x1b");
    await new Promise((r) => setTimeout(r, 30));
    expect(onCancel).toHaveBeenCalledTimes(1);
    instance.unmount();
  });
});
