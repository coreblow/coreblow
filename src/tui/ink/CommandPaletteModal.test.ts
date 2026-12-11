import { PassThrough } from "node:stream";
import { render, renderToString } from "ink";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotChannelStatus } from "../../cli/bots-cli.js";
import type { FileCheckpoint } from "../../security/checkpoint-manager.js";
import { ApprovalModal } from "./ApprovalModal.js";
import { BotsModal, probeGatewayChannelStatus } from "./BotsModal.js";
import { CommandPaletteModal } from "./CommandPaletteModal.js";
import { RewindModal, type RewindMode } from "./RewindModal.js";
import {
  getActiveSkin,
  getInkPalette,
  inkLightPalette,
  inkMonoPalette,
  inkOceanPalette,
  listAvailableSkins,
  setActiveSkin,
  subscribeSkinChange,
} from "./theme.js";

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

async function waitTick(ms = 35): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

afterEach(() => {
  setActiveSkin("auto");
});

describe("CommandPaletteModal", () => {
  it("renders categorized commands, usage hints, and installed skills", () => {
    const output = renderToString(
      React.createElement(CommandPaletteModal, {
        installedSkills: [
          {
            name: "release-check",
            cmd: "/release-check",
            desc: "Verify release checklist",
            source: "workspace",
          },
        ],
        onSelect: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    expect(output).toContain("CoreBlow Command Palette");
    expect(output).toContain("/new");
    expect(output).toContain("[name]");
    expect(output).toContain("[Session]");
  });

  it("fuzzy-filters live typing, navigates with arrows, and selects with Enter", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const { stdin, stdout, getOutput } = createMockStreams();

    const instance = render(
      React.createElement(CommandPaletteModal, {
        installedSkills: [
          {
            name: "git-audit",
            cmd: "/git-audit",
            desc: "Audit git history",
            source: "workspace",
          },
        ],
        onSelect,
        onClose,
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );

    await waitTick();
    // Fuzzy-filter for /rewind via subsequence "rwnd"
    stdin.write("rwnd");
    await waitTick();
    expect(getOutput()).toContain("/rewind");

    // Select highlighted match with Enter
    stdin.write("\r");
    await waitTick();
    expect(onSelect).toHaveBeenCalledWith("/rewind");

    // Clear with Ctrl+U, then filter to "mod" (ranks /mode then /model), move Down and select /model
    stdin.write("\x15");
    await waitTick();
    stdin.write("mod");
    await waitTick();
    stdin.write("\x1b[B"); // Down arrow -> /model
    await waitTick();
    stdin.write("\r");
    await waitTick();
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect.mock.calls[1]?.[0]).toBe("/model");

    // Up arrow moves back to /mode
    stdin.write("\x1b[A"); // Up arrow -> /mode
    await waitTick();
    stdin.write("\r");
    await waitTick();
    expect(onSelect).toHaveBeenCalledTimes(3);
    expect(onSelect.mock.calls[2]?.[0]).toBe("/mode");

    // Backspace updates query, Esc closes
    stdin.write("\x7f");
    await waitTick();
    stdin.write("\x1b");
    await waitTick();
    expect(onClose).toHaveBeenCalledTimes(1);

    instance.unmount();
  });

  it("filters installed skills and handles empty match state cleanly", async () => {
    const onSelect = vi.fn();
    const { stdin, stdout, getOutput } = createMockStreams();

    const instance = render(
      React.createElement(CommandPaletteModal, {
        installedSkills: [
          {
            name: "deploy-guard",
            cmd: "/deploy-guard",
            desc: "Guard production deploys",
            source: "bundled",
          },
        ],
        onSelect,
        onClose: vi.fn(),
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );

    await waitTick();
    stdin.write("dplygrd");
    await waitTick();
    expect(getOutput()).toContain("/deploy-guard");
    expect(getOutput()).toContain("[Skill:bundled]");

    stdin.write("\r");
    await waitTick();
    expect(onSelect).toHaveBeenCalledWith("/deploy-guard");

    // Query with zero matches should not call onSelect on Enter
    stdin.write("\x15");
    await waitTick();
    stdin.write("zzzz-no-match");
    await waitTick();
    expect(getOutput()).toContain("No matching commands or skills");
    stdin.write("\r");
    await waitTick();
    expect(onSelect).toHaveBeenCalledTimes(1);

    instance.unmount();
  });
});

describe("BotsModal live Gateway probe", () => {
  const sampleChannel: BotChannelStatus = {
    id: "telegram",
    name: "Telegram Bot",
    enabled: true,
    configured: true,
    connected: true,
    status: "online",
    loopProtection: "active",
  };

  it("probes /api/corehub/channels and reports live active channel status", async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: true,
          channels: [{ platform: "telegram", enabled: true, status: "active" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const result = await probeGatewayChannelStatus(sampleChannel, "http://127.0.0.1:19496", {
      fetchImpl: mockFetch,
    });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("active");
    expect(result.gatewayOnline).toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      "http://127.0.0.1:19496/api/corehub/channels",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("reports graceful offline and timeout errors when Gateway is unreachable", async () => {
    const offlineFetch = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:19496");
    }) as unknown as typeof fetch;

    const offline = await probeGatewayChannelStatus(sampleChannel, "http://127.0.0.1:19496", {
      fetchImpl: offlineFetch,
    });
    expect(offline.ok).toBe(false);
    expect(offline.status).toBe("offline");
    expect(offline.gatewayOnline).toBe(false);
    expect(offline.error).toContain("ECONNREFUSED");

    const abortFetch = vi.fn(async () => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }) as unknown as typeof fetch;

    const timedOut = await probeGatewayChannelStatus(sampleChannel, "http://127.0.0.1:19496", {
      timeoutMs: 1200,
      fetchImpl: abortFetch,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.status).toBe("timeout");
    expect(timedOut.error).toContain("1200ms");
  });

  it("invokes injected probeChannel callback on pressing 't' in BotsModal", async () => {
    const probeChannel = vi.fn(async () => ({
      ok: true,
      status: "active",
      latencyMs: 12,
      gatewayOnline: true,
    }));
    const { stdin, stdout, getOutput } = createMockStreams();

    const instance = render(
      React.createElement(BotsModal, {
        initialChannels: [sampleChannel],
        probeChannel,
        onClose: vi.fn(),
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );

    await waitTick();
    stdin.write("t");
    await waitTick(60);

    expect(probeChannel).toHaveBeenCalledTimes(1);
    expect(getOutput()).toContain("Telegram Bot: active (12ms)");
    instance.unmount();
  });
});

describe("RewindModal fork mode & ApprovalModal steering comment", () => {
  const sampleCheckpoint: FileCheckpoint = {
    id: "cp_test_1",
    sessionId: "sess_1",
    filePath: "/workspace/src/index.ts",
    existed: true,
    createdAt: Date.now(),
    toolName: "write_file",
  };

  it("supports c (code), m (conversation), Enter (both), and f (fork) modes", async () => {
    const cases: Array<[string, RewindMode]> = [
      ["c", "code"],
      ["m", "conversation"],
      ["\r", "both"],
      ["f", "fork"],
    ];

    for (const [keySeq, expectedMode] of cases) {
      const onRollback = vi.fn();
      const { stdin, stdout, getOutput } = createMockStreams();
      const instance = render(
        React.createElement(RewindModal, {
          initialCheckpoints: [sampleCheckpoint],
          onRollback,
          onClose: vi.fn(),
        }),
        {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          patchConsole: false,
          debug: true,
          exitOnCtrlC: false,
        },
      );

      await waitTick();
      const rendered = getOutput();
      expect(rendered).toContain("code");
      expect(rendered).toContain("conversation");
      expect(rendered).toContain("both");
      expect(rendered).toContain("fork");

      stdin.write(keySeq);
      await waitTick();
      expect(onRollback).toHaveBeenCalledWith("cp_test_1", expectedMode);
      instance.unmount();
    }
  });

  it("passes Tab steering comment string cleanly through ApprovalModal onDecision", async () => {
    const onDecision = vi.fn();
    const { stdin, stdout } = createMockStreams();

    const instance = render(
      React.createElement(ApprovalModal, {
        tool: "exec",
        commandOrPath: "rm -rf build",
        description: "Clean build folder",
        onDecision,
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );

    await waitTick();
    stdin.write("\t"); // Tab enters steering comment input
    await waitTick();
    stdin.write("use pnpm clean instead");
    await waitTick();
    stdin.write("\r"); // Submit selected choice + steering comment
    await waitTick();

    expect(onDecision).toHaveBeenCalledWith("allow_once", "use pnpm clean instead");
    instance.unmount();
  });
});

describe("Runtime skin switcher (theme.ts)", () => {
  it("lists all skins and switches active skin + inkPalette at runtime", () => {
    expect(listAvailableSkins()).toEqual(["auto", "dark", "light", "ocean", "mono"]);

    const events: string[] = [];
    const unsubscribe = subscribeSkinChange((skin) => events.push(skin));

    const ocean = setActiveSkin("ocean");
    expect(getActiveSkin()).toBe("ocean");
    expect(ocean.accent).toBe(inkOceanPalette.accent);
    expect(getInkPalette().border).toBe(inkOceanPalette.border);

    const mono = setActiveSkin("mono");
    expect(getActiveSkin()).toBe("mono");
    expect(mono.accent).toBe(inkMonoPalette.accent);

    const light = setActiveSkin("light");
    expect(getActiveSkin()).toBe("light");
    expect(light.accent).toBe(inkLightPalette.accent);

    expect(events).toEqual(["ocean", "mono", "light"]);
    unsubscribe();
  });
});
