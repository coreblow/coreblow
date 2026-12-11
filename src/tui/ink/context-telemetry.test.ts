import { describe, expect, it } from "vitest";
import {
  calculateContextMetrics,
  compactHistory,
  computeThroughputTokPerSec,
  formatContextReport,
  getContextBreakdown,
  parseCompactArgs,
  type MessageRole,
} from "./context-telemetry.js";

function makeMsg(id: string, role: MessageRole, text: string) {
  return { id, role, text };
}

describe("context-telemetry", () => {
  it("parses compact args for here [N], focus <topic>, and --preview/--dry-run", () => {
    expect(parseCompactArgs(["here", "3", "--preview"])).toEqual({
      keepLastTurns: 3,
      focus: undefined,
      preview: true,
    });
    expect(parseCompactArgs(["here"])).toEqual({
      keepLastTurns: 2,
      focus: undefined,
      preview: false,
    });
    expect(parseCompactArgs(["focus", "auth", "token", "refresh", "--dry-run"])).toEqual({
      keepLastTurns: undefined,
      focus: "auth token refresh",
      preview: true,
    });
    expect(parseCompactArgs(["database", "migrations"])).toEqual({
      keepLastTurns: undefined,
      focus: "database migrations",
      preview: false,
    });
  });

  it("supports here [N] compaction keeping the last N user turns", () => {
    const messages = [
      makeMsg("s1", "system", "AGENTS.md project rules"),
      makeMsg("u1", "user", "Turn one question about setup " + "x".repeat(300)),
      makeMsg("a1", "assistant", "Turn one answer " + "y".repeat(300)),
      makeMsg("u2", "user", "Turn two question about routing " + "x".repeat(300)),
      makeMsg("a2", "assistant", "Turn two answer " + "y".repeat(300)),
      makeMsg("u3", "user", "Turn three latest question"),
      makeMsg("a3", "assistant", "Turn three latest answer"),
    ];

    const res = compactHistory(messages, { keepLastTurns: 1 });
    expect(res.compressed).toBe(true);
    expect(res.preview).toBe(false);
    expect(res.savedTokens).toBeGreaterThan(0);
    expect(res.messages.some((m) => m.text.includes("AGENTS.md"))).toBe(true);
    expect(res.messages.some((m) => m.text.includes("Turn three latest question"))).toBe(true);
    expect(res.messages.some((m) => m.text.includes("Turn three latest answer"))).toBe(true);
    expect(res.messages.some((m) => m.text.includes("Turn one question"))).toBe(false);
  });

  it("prioritizes and retains messages matching focus keywords during compaction", () => {
    const messages = [
      makeMsg("u1", "user", "Unrelated chatter about weather " + "a".repeat(250)),
      makeMsg("a1", "assistant", "Weather is sunny " + "b".repeat(250)),
      makeMsg("u2", "user", "Critical OAuth token rotation bug in src/auth/refresh.ts"),
      makeMsg("a2", "assistant", "Fix OAuth refresh race using atomic lock in src/auth/refresh.ts"),
      makeMsg("u3", "user", "Another unrelated note " + "c".repeat(250)),
      makeMsg("a3", "assistant", "Noted " + "d".repeat(250)),
      makeMsg("u4", "user", "Final turn prompt"),
      makeMsg("a4", "assistant", "Final turn response"),
    ];

    const res = compactHistory(messages, { keepLastTurns: 1, focus: "OAuth refresh" });
    expect(res.compressed).toBe(true);
    expect(res.focusKeywords).toContain("oauth");
    expect(res.focusKeywords).toContain("refresh");
    expect(res.retainedFocusCount).toBeGreaterThan(0);
    expect(res.messages.some((m) => m.text.includes("OAuth refresh race"))).toBe(true);
    expect(res.messages.some((m) => m.text.includes('focus="OAuth refresh"'))).toBe(true);
  });

  it("supports --preview / --dry-run without mutating messages", () => {
    const messages = [
      makeMsg("u1", "user", "Old message 1 " + "z".repeat(400)),
      makeMsg("a1", "assistant", "Old reply 1 " + "z".repeat(400)),
      makeMsg("u2", "user", "Old message 2 " + "z".repeat(400)),
      makeMsg("a2", "assistant", "Old reply 2 " + "z".repeat(400)),
      makeMsg("u3", "user", "Recent prompt"),
      makeMsg("a3", "assistant", "Recent reply"),
    ];
    const snapshot = messages.map((m) => ({ ...m }));

    const res = compactHistory(messages, { keepLastTurns: 1, preview: true });
    expect(res.preview).toBe(true);
    expect(res.compressed).toBe(true);
    expect(res.previewSummary).toContain("Compaction Preview");
    expect(res.messages).toEqual(snapshot);
    expect(messages).toEqual(snapshot);
  });

  it("formats /context [all] with model-aware limit, compression stats, and throughput", () => {
    const messages = [
      makeMsg("s1", "system", "AGENTS.md rules for CoreBlow"),
      makeMsg("u1", "user", "Explain the scheduler"),
      makeMsg("t1", "tool", "read_file output ".repeat(30)),
      makeMsg("a1", "assistant", "The scheduler runs cron jobs cleanly."),
    ];

    const breakdown = getContextBreakdown(messages, 128_000, {
      compactionsCount: 2,
      compactedTokensSaved: 14_500,
      lastDurationMs: 2_000,
      lastOutputTokens: 120,
    });
    expect(breakdown.maxTokens).toBe(128_000);
    expect(breakdown.compactionsCount).toBe(2);
    expect(breakdown.compactedTokensSaved).toBe(14_500);
    expect(breakdown.tokensPerSecond).toBe(60);
    expect(breakdown.categoryCounts.rulesAndMemory).toBe(1);
    expect(breakdown.categoryCounts.toolOutputs).toBe(1);

    const verboseReport = formatContextReport({
      messages,
      maxTokens: 128_000,
      model: "openai/gpt-4o",
      verbose: true,
      stats: {
        compactionsCount: 2,
        compactedTokensSaved: 14_500,
        lastDurationMs: 2_000,
        lastOutputTokens: 120,
      },
    });
    expect(verboseReport).toContain("128K");
    expect(verboseReport).toContain("openai/gpt-4o");
    expect(verboseReport).toContain("2 compaction(s)");
    expect(verboseReport).toContain("14.5K tokens saved");
    expect(verboseReport).toContain("60.0 tok/s");
    expect(verboseReport).toContain("Largest Entry:");

    expect(computeThroughputTokPerSec({ lastDurationMs: 0, lastOutputTokens: 100 })).toBeNull();
    const metrics = calculateContextMetrics({ usedTokens: 64_000, maxTokens: 128_000 });
    expect(metrics.percentage).toBe(50);
    expect(metrics.formattedMax).toBe("128K");
  });
});
