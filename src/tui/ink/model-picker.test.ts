import { describe, expect, it, vi } from "vitest";
import React from "react";
import { PassThrough } from "node:stream";
import { render, renderToString } from "ink";
import {
  cleanupStaleProviderConfig,
  cycleReasoningEffort,
  normalizeModelId,
  splitModelRef,
} from "./model-picker-utils.js";
import { ModelPickerModal } from "./ModelPickerModal.js";
import type { CoreBlowConfig } from "../../config/types.js";

describe("model-picker-utils", () => {
  describe("normalizeModelId", () => {
    it("avoids duplicate provider prefixes like coreblow/coreblow/native", () => {
      expect(normalizeModelId("coreblow", "coreblow/native")).toBe("coreblow/native");
      expect(normalizeModelId("openai", "openai/gpt-4o")).toBe("openai/gpt-4o");
      expect(normalizeModelId("coreblow", "coreblow/coreblow/native")).toBe("coreblow/native");
    });

    it("prepends provider when missing from model id", () => {
      expect(normalizeModelId("anthropic", "claude-3-7-sonnet")).toBe("anthropic/claude-3-7-sonnet");
      expect(normalizeModelId("ollama", "llama3.3")).toBe("ollama/llama3.3");
    });

    it("handles empty or default inputs gracefully", () => {
      expect(normalizeModelId("", "")).toBe("coreblow/native");
      expect(normalizeModelId("coreblow", "")).toBe("coreblow/native");
    });
  });

  describe("splitModelRef", () => {
    it("splits provider and model cleanly", () => {
      expect(splitModelRef("anthropic/claude-3-7-sonnet")).toEqual({
        provider: "anthropic",
        model: "claude-3-7-sonnet",
      });
      expect(splitModelRef("openrouter/deepseek/deepseek-r1")).toEqual({
        provider: "openrouter",
        model: "deepseek/deepseek-r1",
      });
    });

    it("defaults to coreblow provider if no slash present", () => {
      expect(splitModelRef("native")).toEqual({
        provider: "coreblow",
        model: "native",
      });
      expect(splitModelRef("")).toEqual({
        provider: "coreblow",
        model: "native",
      });
    });
  });

  describe("cleanupStaleProviderConfig", () => {
    it("removes custom baseUrl when switching away from custom provider", () => {
      const cfg: CoreBlowConfig = {
        models: {
          providers: {
            custom: {
              baseUrl: "https://old-custom.local/v1",
              apiKey: "test-key",
            },
            anthropic: {
              apiKey: "ant-key",
            },
          },
        },
      } as any;

      const updated = cleanupStaleProviderConfig("custom", "anthropic", cfg);
      expect(updated.models?.providers?.custom?.baseUrl).toBeUndefined();
      expect(updated.models?.providers?.custom?.apiKey).toBe("test-key");
    });

    it("leaves config intact when switching within the same provider", () => {
      const cfg: CoreBlowConfig = {
        models: {
          providers: {
            openai: {
              apiKey: "test-openai-key",
            },
          },
        },
      } as any;

      const updated = cleanupStaleProviderConfig("openai", "openai", cfg);
      expect(updated).toEqual(cfg);
    });
  });

  describe("cycleReasoningEffort", () => {
    it("cycles effort levels to the right", () => {
      expect(cycleReasoningEffort("off", "right")).toBe("low");
      expect(cycleReasoningEffort("low", "right")).toBe("medium");
      expect(cycleReasoningEffort("medium", "right")).toBe("high");
      expect(cycleReasoningEffort("high", "right")).toBe("max");
      expect(cycleReasoningEffort("max", "right")).toBe("off");
    });

    it("cycles effort levels to the left", () => {
      expect(cycleReasoningEffort("off", "left")).toBe("max");
      expect(cycleReasoningEffort("max", "left")).toBe("high");
      expect(cycleReasoningEffort("high", "left")).toBe("medium");
      expect(cycleReasoningEffort("medium", "left")).toBe("low");
      expect(cycleReasoningEffort("low", "left")).toBe("off");
    });
  });

  describe("ModelPickerModal unconfigured rendering", () => {
    it("displays Current: not configured without fabricating a provider when unconfigured", () => {
      const output = renderToString(
        React.createElement(ModelPickerModal, {
          models: [],
          currentModel: "",
          onSelect: () => {},
          onClose: () => {},
        }),
      );

      expect(output).toContain("Current: not configured");
      expect(output).not.toContain("· coreblow");
      expect(output).not.toContain("claude-opus");
    });

    it("steps back on Esc: clears filter -> returns to provider list -> closes modal", async () => {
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

      const onClose = vi.fn();
      const instance = render(
        React.createElement(ModelPickerModal, {
          models: [
            { id: "anthropic/claude-3-5-sonnet", name: "Claude 3.5 Sonnet", provider: "anthropic" },
            { id: "openai/gpt-4o", name: "GPT-4o", provider: "openai" },
          ],
          onSelect: () => {},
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

      await new Promise((r) => setTimeout(r, 30));
      // Enter provider 1 -> enters model list step
      stdin.write("\r");
      await new Promise((r) => setTimeout(r, 30));
      expect(chunks.join("")).toContain("Filter:");

      // Type filter "c" (avoiding "s" which is the session-select shortcut when filter is empty)
      stdin.write("c");
      await new Promise((r) => setTimeout(r, 20));
      // 1st Esc clears filter, stays in model list
      stdin.write("\x1b");
      await new Promise((r) => setTimeout(r, 30));
      expect(onClose).not.toHaveBeenCalled();

      // 2nd Esc steps back to provider list
      stdin.write("\x1b");
      await new Promise((r) => setTimeout(r, 30));
      expect(onClose).not.toHaveBeenCalled();
      expect(chunks.join("")).toContain("Select an active provider");

      // 3rd Esc closes modal
      stdin.write("\x1b");
      await new Promise((r) => setTimeout(r, 30));
      expect(onClose).toHaveBeenCalledTimes(1);
      instance.unmount();
    });
  });
});
