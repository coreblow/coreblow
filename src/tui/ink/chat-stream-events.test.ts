import { describe, expect, it } from "vitest";
import {
  applyChatDeltaMessage,
  applyChatFinalMessage,
  isMatchingChatSessionKey,
  type ChatMessageLike,
} from "./chat-stream-events.js";

describe("chat-stream-events", () => {
  it("replaces Gateway cumulative snapshots across multiple delta flushes with zero duplication", () => {
    let messages: ChatMessageLike[] = [{ id: "u-1", role: "user", text: "apa kelebihan mu" }];
    const runId = "run-gw-1";

    messages = applyChatDeltaMessage(messages, {
      runId,
      sessionKey: "agent:main:main",
      state: "delta",
      message: { role: "assistant", content: [{ type: "text", text: "Tidak" }] },
    });
    expect(messages).toEqual([
      { id: "u-1", role: "user", text: "apa kelebihan mu" },
      { id: runId, role: "assistant", text: "Tidak" },
    ]);

    messages = applyChatDeltaMessage(messages, {
      runId,
      sessionKey: "agent:main:main",
      state: "delta",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Tidak ada benchmark langsung di sini.\n\n1. **Progressive tool disclosure**",
          },
        ],
      },
    });
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual({
      id: runId,
      role: "assistant",
      text: "Tidak ada benchmark langsung di sini.\n\n1. **Progressive tool disclosure**",
    });

    messages = applyChatDeltaMessage(messages, {
      runId,
      sessionKey: "agent:main:main",
      state: "delta",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Tidak ada benchmark langsung di sini.\n\n1. **Progressive tool disclosure**\n2. **Skill + Learned Skills otomatis**",
          },
        ],
      },
    });
    expect(messages).toHaveLength(2);
    const occurrences = messages[1]?.text.split("Tidak ada benchmark langsung di sini.").length - 1;
    expect(occurrences).toBe(1);
    expect(messages[1]?.text).toBe(
      "Tidak ada benchmark langsung di sini.\n\n1. **Progressive tool disclosure**\n2. **Skill + Learned Skills otomatis**",
    );
  });

  it("handles EmbeddedTuiBackend incremental deltaText, replace resets, and <=2 char leading tokens", () => {
    let messages: ChatMessageLike[] = [];
    const runId = "run-emb-1";

    // Empty tool-start delta should remain a no-op even when message is present
    messages = applyChatDeltaMessage(messages, {
      runId,
      sessionKey: "agent:main:main",
      state: "delta",
      deltaText: "",
      message: { role: "assistant", content: [{ type: "text", text: "ignored" }] },
    });
    expect(messages).toEqual([]);

    // First chunk after <=2 char accumulation preserves the leading characters ("Ti" + "dak")
    messages = applyChatDeltaMessage(messages, {
      runId,
      sessionKey: "agent:main:main",
      state: "delta",
      deltaText: "Tid",
    });
    messages = applyChatDeltaMessage(messages, {
      runId,
      sessionKey: "agent:main:main",
      state: "delta",
      deltaText: "ak ada",
    });
    expect(messages).toEqual([{ id: runId, role: "assistant", text: "Tidak ada" }]);

    // Non-prefix update sets replace: true
    messages = applyChatDeltaMessage(messages, {
      runId,
      sessionKey: "agent:main:main",
      state: "delta",
      deltaText: "Revised answer",
      replace: true,
    });
    expect(messages).toEqual([{ id: runId, role: "assistant", text: "Revised answer" }]);
  });

  it("synchronizes final assistant text for both existing delta runs and no-delta short replies", () => {
    const updated = applyChatFinalMessage(
      [{ id: "run-1", role: "assistant", text: "Partial st" }],
      {
        runId: "run-1",
        sessionKey: "agent:main:main",
        state: "final",
        message: { role: "assistant", content: [{ type: "text", text: "Partial stream complete" }] },
      },
    );
    expect(updated).toEqual([{ id: "run-1", role: "assistant", text: "Partial stream complete" }]);

    const created = applyChatFinalMessage(
      [{ id: "u-2", role: "user", text: "hi" }],
      {
        runId: "run-2",
        sessionKey: "agent:main:main",
        state: "final",
        message: { role: "assistant", content: [{ type: "text", text: "OK" }] },
      },
    );
    expect(created).toEqual([
      { id: "u-2", role: "user", text: "hi" },
      { id: "run-2", role: "assistant", text: "OK" },
    ]);
  });

  it("updates existing assistant message in place when a ToolRow sits after it for the same runId", () => {
    const initial: ChatMessageLike[] = [
      { id: "u-1", role: "user", text: "read pkg" },
      { id: "run-tool-1", role: "assistant", text: "Checking file..." },
      { id: "tool-call-1", role: "tool", text: "read package.json" },
    ];

    const afterDelta = applyChatDeltaMessage(initial, {
      runId: "run-tool-1",
      sessionKey: "agent:main:main",
      state: "delta",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Checking file...\nDone reading." }],
      },
    });
    expect(afterDelta).toHaveLength(3);
    expect(afterDelta[1]).toEqual({
      id: "run-tool-1",
      role: "assistant",
      text: "Checking file...\nDone reading.",
    });

    const afterFinal = applyChatFinalMessage(afterDelta, {
      runId: "run-tool-1",
      sessionKey: "agent:main:main",
      state: "final",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Checking file...\nDone reading. Version 2.6.1-beta.2." }],
      },
    });
    expect(afterFinal).toHaveLength(3);
    expect(afterFinal[1]?.text).toBe("Checking file...\nDone reading. Version 2.6.1-beta.2.");
  });

  it("ignores events from mismatched sessionKeys while respecting canonical equivalence", () => {
    expect(isMatchingChatSessionKey("agent:main:other", "agent:main:main")).toBe(false);
    expect(isMatchingChatSessionKey("other-session", "main")).toBe(false);
    expect(isMatchingChatSessionKey("agent:main:main", "main")).toBe(true);
    expect(isMatchingChatSessionKey("main", "agent:main:main")).toBe(true);
    expect(isMatchingChatSessionKey("AGENT:MAIN:MAIN", "agent:main:main")).toBe(true);
    expect(isMatchingChatSessionKey("", "agent:main:main")).toBe(true);
    expect(isMatchingChatSessionKey(undefined, "agent:main:main")).toBe(true);
  });

  it("extracts text across thinking + multiple text blocks instead of only content[0].text", () => {
    const messages = applyChatDeltaMessage([], {
      runId: "run-multipart",
      sessionKey: "agent:main:main",
      state: "delta",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Internal scratchpad reasoning" },
          { type: "text", text: "First answer block" },
          { type: "text", text: "Second answer block" },
        ],
      },
    });

    expect(messages).toEqual([
      {
        id: "run-multipart",
        role: "assistant",
        text: "First answer block\nSecond answer block",
      },
    ]);
  });
});
