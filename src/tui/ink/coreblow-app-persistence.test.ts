import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as setupState from "../../cli/setup-state.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, loadConfig } from "../../config/config.js";
import type { TuiBackend } from "../tui-backend.js";
import { CoreBlowApp } from "./CoreBlowApp.js";

function createMockBackend(): TuiBackend {
  return {
    connection: { url: "local embedded" },
    start: vi.fn(),
    stop: vi.fn(),
    sendChat: vi.fn(async () => ({ runId: "run_1" })),
    abortChat: vi.fn(async () => ({ ok: true, aborted: true })),
    loadHistory: vi.fn(async () => ({ messages: [] })),
    listSessions: vi.fn(async () => ({ ts: Date.now(), path: "embedded", count: 0, sessions: [] })),
    listAgents: vi.fn(async () => ({
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender" as const,
      agents: [],
    })),
    patchSession: vi.fn(async () => ({
      ok: true as const,
      path: "embedded",
      key: "main",
      entry: { sessionId: "main", updatedAt: Date.now() },
    })),
    resetSession: vi.fn(async () => ({ ok: true })),
    getGatewayStatus: vi.fn(async () => ({})),
    listModels: vi.fn(async () => []),
  };
}

function createAppHarness() {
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
  stdout.columns = 120;
  stdout.rows = 36;
  stdout.on("data", (chunk) => {
    chunks.push(chunk.toString("utf8"));
  });

  const instance = render(
    React.createElement(CoreBlowApp, {
      backend: createMockBackend(),
      opts: {},
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
      debug: true,
      exitOnCtrlC: false,
    },
  );

  const send = async (data: string, waitMs = 45) => {
    stdin.write(data);
    await new Promise((r) => setTimeout(r, waitMs));
  };

  return {
    send,
    output: () => chunks.join(""),
    instance,
  };
}

describe("CoreBlowApp real disk persistence (/mode, /sandbox, /backend)", () => {
  let tempDir: string;
  const originalEnv = { ...process.env };
  const activeInstances: Array<{ unmount: () => void }> = [];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-tui-persist-"));
    process.env.COREBLOW_STATE_DIR = tempDir;
    delete process.env.COREBLOW_CONFIG_PATH;
    clearRuntimeConfigSnapshot();
    clearConfigCache();
  });

  afterEach(() => {
    for (const inst of activeInstances) {
      inst.unmount();
    }
    activeInstances.length = 0;
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists /mode basic, /sandbox selection, and /backend default directly to coreblow.json", async () => {
    const h = createAppHarness();
    activeInstances.push(h.instance);
    await new Promise((r) => setTimeout(r, 40));

    // Enter transcript view so system/error slash confirmations render visibly
    await h.send("hello");
    await h.send("\r", 60);

    // 1. /mode basic
    await h.send("/mode basic");
    await h.send("\r", 120);
    expect(h.output()).toContain("UI mode changed to [BASIC].");
    const afterMode = JSON.parse(
      fs.readFileSync(path.join(tempDir, "coreblow.json"), "utf8"),
    ) as Record<string, any>;
    expect(afterMode.uiMode).toBe("basic");

    // 2. /sandbox -> arrow down to Regular Permissions -> Enter
    await h.send("/sandbox");
    await h.send("\r", 60);
    expect(h.output()).toContain("CoreBlow OS-Level Shell Sandbox");
    await h.send("\x1b[B", 30);
    await h.send("\r", 120);
    expect(h.output()).toContain("OS-level sandbox mode set to [REGULAR].");
    const afterSandbox = JSON.parse(
      fs.readFileSync(path.join(tempDir, "coreblow.json"), "utf8"),
    ) as Record<string, any>;
    expect(afterSandbox.sandbox).toEqual({ mode: "regular", enabled: true });

    // 3. /backend -> arrow down to OS-Level Sandbox -> press 'd' (Save Default)
    await h.send("/backend");
    await h.send("\r", 60);
    expect(h.output()).toContain("CoreBlow Execution Backends");
    await h.send("\x1b[B", 30);
    await h.send("d", 120);
    expect(h.output()).toContain("Execution backend switched to [Sandbox] (saved default).");
    const afterBackend = JSON.parse(
      fs.readFileSync(path.join(tempDir, "coreblow.json"), "utf8"),
    ) as Record<string, any>;
    expect(afterBackend.executionBackend).toEqual({ type: "sandbox" });
    expect(loadConfig().uiMode).toBe("basic");
  });

  it("surfaces persistence errors to the TUI message list instead of swallowing them", async () => {
    vi.spyOn(setupState, "mutatePersistedConfig").mockRejectedValueOnce(
      new Error("EACCES: simulated read-only disk"),
    );

    const h = createAppHarness();
    activeInstances.push(h.instance);
    await new Promise((r) => setTimeout(r, 40));

    // Enter transcript view so role:"error" renders visibly
    await h.send("hello");
    await h.send("\r", 60);

    await h.send("/mode basic");
    await h.send("\r", 100);

    expect(h.output()).toContain("Failed to save UI mode: EACCES: simulated read-only disk");
  });
});
