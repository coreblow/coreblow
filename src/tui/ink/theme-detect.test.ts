import { PassThrough } from "node:stream";
import React from "react";
import { render, renderToString, Text } from "ink";
import { describe, expect, it, vi } from "vitest";
import type { TuiBackend } from "../tui-backend.js";
import { CoreBlowApp } from "./CoreBlowApp.js";
import {
  createTuiChalk,
  detectLightMode,
  inkDarkPalette,
  inkLightPalette,
  inkPalette,
  resolveInkPalette,
} from "./theme.js";

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((idx) => {
    const c = Number.parseInt(hex.slice(idx, idx + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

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
    listAgents: vi.fn(async () => ({ defaultId: "main", mainKey: "main", scope: "per-sender" as const, agents: [] })),
    patchSession: vi.fn(async () => ({ ok: true as const, path: "embedded", key: "main", entry: { sessionId: "main", updatedAt: Date.now() } })),
    resetSession: vi.fn(async () => ({ ok: true })),
    getGatewayStatus: vi.fn(async () => ({})),
    listModels: vi.fn(async () => []),
  };
}

const WHITE_ANSI_FG_PATTERN = /\u001b\[(?:37|97|38;2;(?:245;245;244|255;255;255))m/;

describe("theme light/dark detection", () => {
  describe("explicit COREBLOW_THEME override", () => {
    it("returns true when COREBLOW_THEME=light", () => {
      expect(detectLightMode({ COREBLOW_THEME: "light" }, null)).toBe(true);
      expect(detectLightMode({ COREBLOW_THEME: "Light" }, "Dark")).toBe(true);
    });

    it("returns false when COREBLOW_THEME=dark", () => {
      expect(detectLightMode({ COREBLOW_THEME: "dark" }, "Light")).toBe(false);
      expect(detectLightMode({ COREBLOW_THEME: "DARK" }, null)).toBe(false);
    });
  });

  describe("COLORFGBG detection", () => {
    it("returns true for light backgrounds (bg=15 or bg=7)", () => {
      expect(detectLightMode({ COLORFGBG: "0;15" }, null)).toBe(true);
      expect(detectLightMode({ COLORFGBG: "0;7" }, null)).toBe(true);
    });

    it("returns true for 256-color light backgrounds (bg >= 244)", () => {
      expect(detectLightMode({ COLORFGBG: "0;250" }, null)).toBe(true);
      expect(detectLightMode({ COLORFGBG: "0;255" }, null)).toBe(true);
    });

    it("returns false for dark backgrounds (bg=0, bg=8, bg=232)", () => {
      expect(detectLightMode({ COLORFGBG: "15;0" }, "Light")).toBe(false);
      expect(detectLightMode({ COLORFGBG: "15;8" }, null)).toBe(false);
      expect(detectLightMode({ COLORFGBG: "15;232" }, null)).toBe(false);
    });
  });

  describe("macOS AppleInterfaceStyle fallback", () => {
    it("returns false when macOS appearance is Dark", () => {
      expect(detectLightMode({}, "Dark")).toBe(false);
      expect(detectLightMode({}, "dark")).toBe(false);
    });

    it("returns true when macOS appearance is Light", () => {
      expect(detectLightMode({}, "Light")).toBe(true);
      expect(detectLightMode({}, "")).toBe(true);
    });

    it("defaults to false on non-macOS when style is null", () => {
      expect(detectLightMode({}, null)).toBe(false);
    });
  });

  describe("palette contrast values & COREBLOW_THEME resolution", () => {
    it("inherits native terminal foreground (text=undefined) across light, dark, and adaptive themes", () => {
      expect(inkLightPalette.text).toBeUndefined();
      expect(inkLightPalette.userText).toBeUndefined();
      expect(inkDarkPalette.text).toBeUndefined();
      expect(inkDarkPalette.userText).toBeUndefined();

      for (const palette of [
        inkLightPalette,
        inkDarkPalette,
        resolveInkPalette({}, "Dark"),
        resolveInkPalette({ COREBLOW_THEME: "light" }, "Dark"),
        resolveInkPalette({ COREBLOW_THEME: "dark" }, "Light"),
      ]) {
        expect(palette.text).toBeUndefined();
        expect(palette.userText).toBeUndefined();
        expect(createTuiChalk(palette).text("not configured")).toBe("not configured");
        expect(contrastRatio(palette.dim, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(palette.dim, "#18181B")).toBeGreaterThanOrEqual(2.3);
        expect(contrastRatio(palette.border, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(palette.border, "#18181B")).toBeGreaterThanOrEqual(3.5);
        expect(contrastRatio(palette.accent, "#FFFFFF")).toBeGreaterThanOrEqual(3.5);
        expect(contrastRatio(palette.accent, "#18181B")).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(palette.success, "#FFFFFF")).toBeGreaterThanOrEqual(3.2);
        expect(contrastRatio(palette.success, "#18181B")).toBeGreaterThanOrEqual(5.0);
        expect(contrastRatio(palette.error, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(palette.error, "#18181B")).toBeGreaterThanOrEqual(3.5);
        expect(contrastRatio(palette.link, "#FFFFFF")).toBeGreaterThanOrEqual(4.0);
        expect(contrastRatio(palette.link, "#18181B")).toBeGreaterThanOrEqual(4.0);
      }

      const adaptive = resolveInkPalette({}, "Dark");
      expect(contrastRatio(adaptive.dim, "#18181B")).toBeGreaterThanOrEqual(3.5);
    });

    it("preserves explicit COREBLOW_THEME=light and COREBLOW_THEME=dark overrides", () => {
      const light = resolveInkPalette({ COREBLOW_THEME: "light" }, "Dark");
      const dark = resolveInkPalette({ COREBLOW_THEME: "dark" }, "Light");
      expect(light).toEqual(inkLightPalette);
      expect(dark).toEqual(inkDarkPalette);
    });
  });

  describe("Ink ANSI foreground rendering", () => {
    it("emits zero ANSI foreground codes for Text color={inkPalette.text}", () => {
      const rendered = renderToString(
        React.createElement(Text, { color: inkPalette.text }, "hello"),
      );
      const nativeRendered = renderToString(React.createElement(Text, null, "hello"));
      expect(rendered).toBe("hello");
      expect(rendered).toBe(nativeRendered);
    });

    it("emits zero white ANSI foreground codes in composer input and /help descriptions", async () => {
      const composerStreams = createMockStreams();
      const composerInstance = render(
        React.createElement(CoreBlowApp, {
          backend: createMockBackend(),
          opts: {},
        }),
        {
          stdin: composerStreams.stdin as unknown as NodeJS.ReadStream,
          stdout: composerStreams.stdout as unknown as NodeJS.WriteStream,
          patchConsole: false,
          debug: true,
          exitOnCtrlC: false,
        },
      );
      await new Promise((r) => setTimeout(r, 40));
      composerStreams.stdin.write("hello world");
      await new Promise((r) => setTimeout(r, 40));
      const composerOutput = composerStreams.getOutput();
      expect(composerOutput).toContain("hello world");
      expect(composerOutput).not.toMatch(WHITE_ANSI_FG_PATTERN);
      composerInstance.unmount();

      const helpStreams = createMockStreams();
      const helpInstance = render(
        React.createElement(CoreBlowApp, {
          backend: createMockBackend(),
          opts: { initialModal: "help" },
        }),
        {
          stdin: helpStreams.stdin as unknown as NodeJS.ReadStream,
          stdout: helpStreams.stdout as unknown as NodeJS.WriteStream,
          patchConsole: false,
          debug: true,
          exitOnCtrlC: false,
        },
      );
      await new Promise((r) => setTimeout(r, 40));
      const helpOutput = helpStreams.getOutput();
      expect(helpOutput).toContain("Start a fresh session with empty transcript");
      expect(helpOutput).not.toMatch(WHITE_ANSI_FG_PATTERN);
      helpInstance.unmount();
    });
  });
});
