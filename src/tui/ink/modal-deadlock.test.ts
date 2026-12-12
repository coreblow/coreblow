import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import type { TuiBackend } from "../tui-backend.js";
import { CoreBlowApp } from "./CoreBlowApp.js";

function createMockStreams() {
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
  stdout.on("data", (chunk) => {
    chunks.push(chunk.toString("utf8"));
  });

  return {
    stdin,
    stdout,
    getOutput: () => chunks.join(""),
  };
}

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
    listModels: vi.fn(async () => [
      { id: "anthropic/claude-3-5-sonnet", name: "Claude 3.5 Sonnet", provider: "anthropic" },
    ]),
  };
}

describe("CoreBlowApp modal deadlocks & global shortcuts", () => {
  it.each(["\x1b", "q", "\r"])(
    "renders borderless aligned /help panel and closes on %j",
    async (keySeq) => {
      const { stdin, stdout, getOutput } = createMockStreams();
      const instance = render(
        React.createElement(CoreBlowApp, {
          backend: createMockBackend(),
          opts: { initialModal: "help" },
        }),
        {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          patchConsole: false,
          debug: true,
          exitOnCtrlC: false,
        },
      );

      await new Promise((r) => setTimeout(r, 40));
      const helpOutput = getOutput();
      const normalizedHelp = helpOutput.replace(/\s+/g, " ");
      expect(helpOutput).toContain("CoreBlow · Available Commands");
      expect(helpOutput).not.toContain("╭");
      expect(helpOutput).not.toContain("╰");
      expect(helpOutput).toContain("── Session ──");
      expect(helpOutput).toContain("── Background & Automation ──");
      expect(helpOutput).toContain("/export");
      expect(normalizedHelp).toContain("(usage: /export [md|json|html] [path] [redact])");
      expect(helpOutput).toContain("/btw");
      expect(normalizedHelp).toContain("(usage: /btw <question>)");
      expect(helpOutput).toContain("/goal");
      expect(helpOutput).toContain("/plan");
      expect(helpOutput).toContain("Skill Commands:");

      stdin.write(keySeq);
      await new Promise((r) => setTimeout(r, 40));
      expect(getOutput()).toContain("Type a message, /command");
      instance.unmount();
    },
  );

  it("closes active modal on Ctrl+C and exits on repeat Ctrl+C", async () => {
    const { stdin, stdout, getOutput } = createMockStreams();
    let exited = false;
    const instance = render(
      React.createElement(CoreBlowApp, {
        backend: createMockBackend(),
        opts: { initialModal: "sessions" },
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );
    void instance.waitUntilExit().then(() => {
      exited = true;
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain("CoreBlow Sessions");

    // First Ctrl+C closes modal instead of being swallowed
    stdin.write("\x03");
    await new Promise((r) => setTimeout(r, 40));
    expect(exited).toBe(false);
    expect(getOutput()).toContain("Type a message, /command");

    // Second Ctrl+C exits cleanly
    stdin.write("\x03");
    await new Promise((r) => setTimeout(r, 40));
    expect(exited).toBe(true);
  });

  it("exits cleanly on Ctrl+D even while a modal is open", async () => {
    const { stdin, stdout } = createMockStreams();
    let exited = false;
    const instance = render(
      React.createElement(CoreBlowApp, {
        backend: createMockBackend(),
        opts: { initialModal: "help" },
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );
    void instance.waitUntilExit().then(() => {
      exited = true;
    });

    await new Promise((r) => setTimeout(r, 40));
    stdin.write("\x04");
    await new Promise((r) => setTimeout(r, 40));
    expect(exited).toBe(true);
  });

  it("shows status hint instead of exiting when Ctrl+D is pressed with non-empty or whitespace input", async () => {
    const { stdin, stdout, getOutput } = createMockStreams();
    let exited = false;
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
    void instance.waitUntilExit().then(() => {
      exited = true;
    });

    await new Promise((r) => setTimeout(r, 40));
    stdin.write("draft text");
    await new Promise((r) => setTimeout(r, 40));
    stdin.write("\x04");
    await new Promise((r) => setTimeout(r, 40));
    expect(exited).toBe(false);
    expect(getOutput()).toContain("Press Ctrl+C to clear input, then Ctrl+D to exit.");

    // Clear draft with Ctrl+C, then verify whitespace-only input also triggers the hint
    stdin.write("\x03");
    await new Promise((r) => setTimeout(r, 40));
    expect(exited).toBe(false);
    stdin.write("   ");
    await new Promise((r) => setTimeout(r, 40));
    stdin.write("\x04");
    await new Promise((r) => setTimeout(r, 40));
    expect(exited).toBe(false);
    expect(getOutput()).toContain("Press Ctrl+C to clear input, then Ctrl+D to exit.");

    // Clear with Ctrl+C then empty Ctrl+D exits cleanly
    stdin.write("\x03");
    await new Promise((r) => setTimeout(r, 40));
    stdin.write("\x04");
    await new Promise((r) => setTimeout(r, 40));
    expect(exited).toBe(true);
  });

  it("clears isBusy when backend emits chat state=aborted", async () => {
    const { stdin, stdout, getOutput } = createMockStreams();
    const backend = createMockBackend();
    const instance = render(
      React.createElement(CoreBlowApp, {
        backend,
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

    await new Promise((r) => setTimeout(r, 40));
    // Submit a prompt to enter isBusy=true
    stdin.write("hello");
    await new Promise((r) => setTimeout(r, 20));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 40));

    // Emit backend aborted event
    backend.onEvent?.({ event: "chat", payload: { runId: "run_1", state: "aborted" } });
    await new Promise((r) => setTimeout(r, 40));

    expect(getOutput()).not.toContain("Ctrl+C to interrupt");
    instance.unmount();
  });

  it("handles rejecting listModels and abortChat without unhandled rejections and refreshes on connect", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const { stdin, stdout } = createMockStreams();
      const backend = createMockBackend();
      let listAttempt = 0;
      backend.listModels = vi.fn(async () => {
        listAttempt += 1;
        if (listAttempt === 1) {
          throw new Error("gateway not connected");
        }
        return [{ id: "openai/gpt-5.4", name: "GPT-5.4", provider: "openai" }];
      });
      backend.abortChat = vi.fn(async () => {
        throw new Error("gateway not connected");
      });

      const instance = render(
        React.createElement(CoreBlowApp, {
          backend,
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

      await new Promise((r) => setTimeout(r, 40));
      expect(backend.listModels).toHaveBeenCalledTimes(1);

      // Trigger Gateway hello-ok connect callback -> should safely reload models
      backend.onConnected?.();
      await new Promise((r) => setTimeout(r, 40));
      expect(backend.listModels).toHaveBeenCalledTimes(2);

      // Submit prompt to set activeRunId, then abort via Esc while abortChat rejects
      stdin.write("test abort");
      await new Promise((r) => setTimeout(r, 20));
      stdin.write("\r");
      await new Promise((r) => setTimeout(r, 40));
      stdin.write("\x1b");
      await new Promise((r) => setTimeout(r, 40));

      expect(backend.abortChat).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
      instance.unmount();
      expect(backend.onConnected).toBeUndefined();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("tracks Gateway connecting -> connected state and surfaces disconnect reason on send failure", async () => {
    const { stdin, stdout, getOutput } = createMockStreams();
    let connected = false;
    const backend = createMockBackend();
    backend.connection = { url: "ws://127.0.0.1:18790" };
    backend.isConnected = () => connected;
    backend.sendChat = vi.fn(async () => {
      throw new Error("gateway not connected");
    });

    const instance = render(
      React.createElement(CoreBlowApp, {
        backend,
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

    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain("Connecting to CoreBlow Gateway (ws://127.0.0.1:18790)");

    connected = true;
    backend.onConnected?.();
    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain("Type a message, /command");

    connected = false;
    backend.onDisconnected?.("unauthorized token");
    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain("Gateway disconnected (unauthorized token)");

    stdin.write("halo");
    await new Promise((r) => setTimeout(r, 20));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain("Send failed: Gateway not connected (unauthorized token)");
    expect(getOutput()).toContain("coreblow tui --local");

    instance.unmount();
  });

  it("renders SkillsModal cleanly and closes on Esc without deadlocking", async () => {
    const { stdin, stdout, getOutput } = createMockStreams();
    const instance = render(
      React.createElement(CoreBlowApp, {
        backend: createMockBackend(),
        opts: { initialModal: "skills" },
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );

    await new Promise((r) => setTimeout(r, 50));
    expect(getOutput()).toContain("CoreBlow Skills Hub");

    stdin.write("\x1b");
    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain("Type a message, /command");
    instance.unmount();
  });
});
