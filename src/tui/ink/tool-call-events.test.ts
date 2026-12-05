import { describe, expect, it } from "vitest";
import {
  extractToolCallTarget,
  settleRunningToolCallMessages,
  upsertToolCallMessage,
  type ToolMessageLike,
} from "./tool-call-events.js";

describe("tool-call-events", () => {
  it("extracts readable target labels from args, names, and meta", () => {
    expect(extractToolCallTarget({ args: { path: "apps/admin/package.json" } })).toBe(
      "apps/admin/package.json",
    );
    expect(extractToolCallTarget({ args: { command: "git status -s" } })).toBe("git status -s");
    expect(extractToolCallTarget({ args: { name: "web_fetch" } })).toBe("web_fetch");
    expect(extractToolCallTarget({ args: { names: ["exec", "web_fetch"] } })).toBe(
      "exec, web_fetch",
    );
    expect(extractToolCallTarget({ meta: "read apps/api/wrangler.toml" })).toBe(
      "read apps/api/wrangler.toml",
    );
  });

  it("updates a single row across start -> update -> result without duplicating spinners", () => {
    const startTimes = new Map<string, number>();
    let messages: ToolMessageLike[] = [];

    messages = upsertToolCallMessage(
      messages,
      {
        stream: "tool",
        data: {
          phase: "start",
          name: "read",
          toolCallId: "call-1",
          args: { path: "~/dnda.my.id/package.json" },
        },
      },
      startTimes,
      1_000,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.id).toBe("tool:call-1");
    expect(messages[0]?.toolCall).toMatchObject({
      id: "call-1",
      name: "read",
      target: "~/dnda.my.id/package.json",
      status: "running",
      durationMs: 0,
    });

    messages = upsertToolCallMessage(
      messages,
      {
        stream: "tool",
        data: {
          phase: "update",
          name: "read",
          toolCallId: "call-1",
          partialResult: "partial output chunk",
        },
      },
      startTimes,
      1_350,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.toolCall).toMatchObject({
      status: "running",
      durationMs: 350,
      outputPreview: "partial output chunk",
    });

    messages = upsertToolCallMessage(
      messages,
      {
        stream: "tool",
        data: {
          phase: "result",
          name: "read",
          toolCallId: "call-1",
          isError: false,
          result: { content: [{ text: '{"name":"dnda-platform"}' }] },
        },
      },
      startTimes,
      2_250,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.toolCall).toMatchObject({
      id: "call-1",
      name: "read",
      target: "~/dnda.my.id/package.json",
      status: "success",
      durationMs: 1_250,
      outputPreview: '{"name":"dnda-platform"}',
    });
    expect(startTimes.size).toBe(0);
  });

  it("marks failed tool calls as error and settles dangling running rows on turn end", () => {
    const startTimes = new Map<string, number>();
    let messages: ToolMessageLike[] = [];

    messages = upsertToolCallMessage(
      messages,
      {
        stream: "tool",
        data: { phase: "start", name: "exec", toolCallId: "call-err", args: { command: "ls" } },
      },
      startTimes,
      5_000,
    );
    messages = upsertToolCallMessage(
      messages,
      {
        stream: "tool",
        data: {
          phase: "result",
          name: "exec",
          toolCallId: "call-err",
          isError: true,
          result: "permission denied",
        },
      },
      startTimes,
      5_420,
    );
    expect(messages[0]?.toolCall).toMatchObject({
      status: "error",
      durationMs: 420,
      outputPreview: "permission denied",
    });

    messages = upsertToolCallMessage(
      messages,
      {
        stream: "tool",
        data: {
          phase: "start",
          name: "web_fetch",
          toolCallId: "call-dangling",
          args: { url: "https://dnda.my.id" },
        },
      },
      startTimes,
      10_000,
    );
    const settled = settleRunningToolCallMessages(messages, "error", startTimes, 12_500);
    expect(settled[1]?.toolCall).toMatchObject({
      status: "error",
      durationMs: 2_500,
    });
    expect(startTimes.size).toBe(0);
  });

  it("marks Approval required tool results as pending_approval instead of false success", () => {
    const startTimes = new Map<string, number>();
    let messages = upsertToolCallMessage<ToolMessageLike>(
      [],
      {
        stream: "tool",
        data: {
          phase: "start",
          name: "exec",
          toolCallId: "call-approval",
          args: { command: "coreblow --help" },
        },
      },
      startTimes,
      1_000,
    );
    messages = upsertToolCallMessage(
      messages,
      {
        stream: "tool",
        data: {
          phase: "result",
          name: "exec",
          toolCallId: "call-approval",
          isError: false,
          result: "Approval required (id 014094c6, full 014094c6-f3bb-4412-91c3-66a1f3f206c6).",
        },
      },
      startTimes,
      1_300,
    );

    expect(messages[0]?.toolCall).toMatchObject({
      name: "exec",
      status: "pending_approval",
      durationMs: 300,
    });
  });
});
