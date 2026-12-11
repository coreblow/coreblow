import {
  compressConversationIfNeeded,
  estimateTotalTokens,
  type ContextMessage,
} from "../../agents/context-compressor.js";
import { PROVIDER_TOKEN_PRICING } from "../../providers/credential-pool.js";
import { inkPalette } from "./theme.js";

export interface ContextMetrics {
  usedTokens: number;
  maxTokens: number;
  percentage: number;
  color: string;
  bar: string;
  formattedUsed: string;
  formattedMax: string;
  costUsd: number;
}

export interface ContextTelemetryStats {
  compactionsCount?: number;
  compactedTokensSaved?: number;
  lastDurationMs?: number;
  lastOutputTokens?: number;
  totalDurationMs?: number;
  totalOutputTokens?: number;
}

export interface ContextCategoryCounts {
  systemPrompt: number;
  rulesAndMemory: number;
  skills: number;
  conversation: number;
  toolOutputs: number;
}

export interface ContextBreakdown {
  systemPromptTokens: number;
  rulesAndMemoryTokens: number;
  skillsTokens: number;
  conversationTokens: number;
  toolOutputsTokens: number;
  totalTokens: number;
  maxTokens: number;
  percentage: number;
  bar: string;
  color: string;
  compactionsCount: number;
  compactedTokensSaved: number;
  tokensPerSecond: number | null;
  messageCount: number;
  averageTokensPerMessage: number;
  categoryCounts: ContextCategoryCounts;
  largestMessage?: {
    role: string;
    tokens: number;
    preview: string;
  };
}

export type MessageRole = "user" | "assistant" | "system" | "tool" | "error";

export interface CompactArgsOptions {
  keepLastTurns?: number;
  focus?: string;
  preview: boolean;
}

export interface CompactHistoryOptions {
  focus?: string;
  maxTokens?: number;
  keepLastTurns?: number;
  preserveRecentCount?: number;
  preview?: boolean;
  dryRun?: boolean;
}

export interface CompactHistoryResult {
  messages: Array<{ id: string; role: MessageRole; text: string }>;
  savedTokens: number;
  compressed: boolean;
  removedMessages: number;
  preview: boolean;
  previewSummary?: string;
  focusKeywords: string[];
  retainedFocusCount: number;
}

const FOCUS_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "about",
  "keep",
  "focus",
  "only",
  "all",
  "our",
  "your",
  "are",
  "was",
  "were",
  "been",
  "have",
  "has",
  "had",
]);

/**
 * Returns color hex according to percentage thresholds:
 * <50%: green, 50-80%: yellow/gold, 80-95%: orange, >=95%: red
 */
export function getContextColor(percentage: number): string {
  if (percentage < 50) return inkPalette.success;
  if (percentage < 80) return inkPalette.accent;
  if (percentage < 95) return inkPalette.accentSoft;
  return inkPalette.error;
}

/**
 * Builds a visual 10-block progress bar [████░░░░░░].
 */
export function buildProgressBar(percentage: number, length = 10): string {
  const clamped = Math.max(0, Math.min(100, percentage));
  const filled = Math.min(length, Math.round((clamped / 100) * length));
  const empty = length - filled;
  return `[${"█".repeat(filled)}${"░".repeat(empty)}]`;
}

/**
 * Formats token count (e.g. 12400 -> "12.4K", 200000 -> "200K").
 */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return k % 1 === 0 ? `${k}K` : `${k.toFixed(1)}K`;
  }
  return String(tokens);
}

/**
 * Calculates estimated USD cost from token counts and provider.
 */
export function estimateCostUsd(
  inputTokens: number,
  outputTokens: number,
  provider = "anthropic",
): number {
  const prov = provider.toLowerCase();
  const pricing = PROVIDER_TOKEN_PRICING[prov] || {
    inputPerMillionUsd: 2.5,
    outputPerMillionUsd: 10.0,
  };
  const cost =
    (inputTokens / 1_000_000) * pricing.inputPerMillionUsd +
    (outputTokens / 1_000_000) * pricing.outputPerMillionUsd;
  return Math.round(cost * 10000) / 10000;
}

/**
 * Computes throughput in tokens per second from stats, or null if unavailable.
 */
export function computeThroughputTokPerSec(stats?: ContextTelemetryStats): number | null {
  if (!stats) {
    return null;
  }
  const durationMs =
    stats.lastDurationMs && stats.lastDurationMs > 0
      ? stats.lastDurationMs
      : stats.totalDurationMs && stats.totalDurationMs > 0
        ? stats.totalDurationMs
        : 0;
  const outputTokens =
    stats.lastDurationMs && stats.lastDurationMs > 0
      ? (stats.lastOutputTokens ?? 0)
      : (stats.totalOutputTokens ?? stats.lastOutputTokens ?? 0);

  if (durationMs <= 0 || outputTokens <= 0) {
    return null;
  }
  return Math.round((outputTokens / (durationMs / 1000)) * 10) / 10;
}

/**
 * Computes context metrics for the active session.
 */
export function calculateContextMetrics(params: {
  usedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  maxTokens?: number;
  provider?: string;
}): ContextMetrics {
  const maxTokens = params.maxTokens && params.maxTokens > 0 ? params.maxTokens : 200_000;
  const input = params.inputTokens ?? Math.round((params.usedTokens ?? 0) * 0.75);
  const output = params.outputTokens ?? Math.round((params.usedTokens ?? 0) * 0.25);
  const usedTokens = params.usedTokens ?? input + output;

  const percentage = Math.round((usedTokens / maxTokens) * 100);
  const color = getContextColor(percentage);
  const bar = buildProgressBar(percentage, 8);
  const costUsd = estimateCostUsd(input, output, params.provider);

  return {
    usedTokens,
    maxTokens,
    percentage,
    color,
    bar,
    formattedUsed: formatTokenCount(usedTokens),
    formattedMax: formatTokenCount(maxTokens),
    costUsd,
  };
}

/**
 * Computes structured context breakdown for /context [all] command.
 */
export function getContextBreakdown(
  messages: ReadonlyArray<{ role: string; text?: string; content?: unknown }>,
  maxTokens = 200_000,
  stats?: ContextTelemetryStats,
): ContextBreakdown {
  const safeMaxTokens =
    Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 200_000;
  let systemTokens = 0;
  let memoryTokens = 0;
  let skillsTokens = 0;
  let conversationTokens = 0;
  let toolTokens = 0;

  const categoryCounts: ContextCategoryCounts = {
    systemPrompt: 0,
    rulesAndMemory: 0,
    skills: 0,
    conversation: 0,
    toolOutputs: 0,
  };

  let largestMessage: ContextBreakdown["largestMessage"];

  for (const m of messages) {
    const raw = typeof m.text === "string" ? m.text : JSON.stringify(m.content ?? "");
    const tokens = Math.ceil(raw.length / 3.8);

    if (!largestMessage || tokens > largestMessage.tokens) {
      const compactPreview = raw.replace(/\s+/g, " ").trim().slice(0, 72);
      largestMessage = {
        role: m.role,
        tokens,
        preview: compactPreview.length < raw.trim().length ? `${compactPreview}…` : compactPreview,
      };
    }

    if (m.role === "system") {
      if (raw.includes("AGENTS.md") || raw.includes("SOUL.md") || raw.includes("Memory:")) {
        memoryTokens += tokens;
        categoryCounts.rulesAndMemory += 1;
      } else if (raw.includes("Skills:") || raw.includes("tool")) {
        skillsTokens += tokens;
        categoryCounts.skills += 1;
      } else {
        systemTokens += tokens;
        categoryCounts.systemPrompt += 1;
      }
    } else if (m.role === "tool") {
      toolTokens += tokens;
      categoryCounts.toolOutputs += 1;
    } else {
      conversationTokens += tokens;
      categoryCounts.conversation += 1;
    }
  }

  const totalTokens = systemTokens + memoryTokens + skillsTokens + conversationTokens + toolTokens;
  const percentage = Math.round((totalTokens / safeMaxTokens) * 100);
  const messageCount = messages.length;
  const averageTokensPerMessage = messageCount > 0 ? Math.round(totalTokens / messageCount) : 0;

  return {
    systemPromptTokens: systemTokens,
    rulesAndMemoryTokens: memoryTokens,
    skillsTokens,
    conversationTokens,
    toolOutputsTokens: toolTokens,
    totalTokens,
    maxTokens: safeMaxTokens,
    percentage,
    bar: buildProgressBar(percentage, 10),
    color: getContextColor(percentage),
    compactionsCount: Math.max(0, stats?.compactionsCount ?? 0),
    compactedTokensSaved: Math.max(0, stats?.compactedTokensSaved ?? 0),
    tokensPerSecond: computeThroughputTokPerSec(stats),
    messageCount,
    averageTokensPerMessage,
    categoryCounts,
    largestMessage,
  };
}

/**
 * Formats the /context [all] display report with model-aware window limits,
 * compression stats, throughput estimate, and optional verbose category breakdown.
 */
export function formatContextReport(params: {
  messages: ReadonlyArray<{ role: string; text?: string; content?: unknown }>;
  maxTokens?: number;
  model?: string;
  verbose?: boolean;
  stats?: ContextTelemetryStats;
}): string {
  const breakdown = getContextBreakdown(params.messages, params.maxTokens, params.stats);
  const pctOfTotal = (part: number) =>
    breakdown.totalTokens > 0 ? `${Math.round((part / breakdown.totalTokens) * 100)}%` : "0%";

  const modelSuffix = params.model ? ` · ${params.model}` : "";
  const lines = [
    `── CoreBlow Context Breakdown (${formatTokenCount(breakdown.totalTokens)} / ${formatTokenCount(breakdown.maxTokens)} tokens${modelSuffix}) ──`,
    `  • Window Usage: ${breakdown.bar} ${breakdown.percentage}% of ${breakdown.maxTokens.toLocaleString("en-US")} limit`,
    `  • System Prompt: ${breakdown.systemPromptTokens} tokens${params.verbose ? ` (${pctOfTotal(breakdown.systemPromptTokens)}, ${breakdown.categoryCounts.systemPrompt} msgs)` : ""}`,
    `  • Project Rules & Memory: ${breakdown.rulesAndMemoryTokens} tokens${params.verbose ? ` (${pctOfTotal(breakdown.rulesAndMemoryTokens)}, ${breakdown.categoryCounts.rulesAndMemory} msgs)` : ""}`,
    `  • Skills Definitions: ${breakdown.skillsTokens} tokens${params.verbose ? ` (${pctOfTotal(breakdown.skillsTokens)}, ${breakdown.categoryCounts.skills} msgs)` : ""}`,
    `  • Conversation History: ${breakdown.conversationTokens} tokens${params.verbose ? ` (${pctOfTotal(breakdown.conversationTokens)}, ${breakdown.categoryCounts.conversation} msgs)` : ""}`,
    `  • Tool Outputs: ${breakdown.toolOutputsTokens} tokens${params.verbose ? ` (${pctOfTotal(breakdown.toolOutputsTokens)}, ${breakdown.categoryCounts.toolOutputs} msgs)` : ""}`,
    `  • Compression Stats: ${breakdown.compactionsCount} compaction(s) · ~${formatTokenCount(breakdown.compactedTokensSaved)} tokens saved`,
  ];

  if (breakdown.tokensPerSecond !== null) {
    lines.push(`  • Throughput: ${breakdown.tokensPerSecond.toFixed(1)} tok/s`);
  }

  if (params.verbose) {
    lines.push(
      `  • Messages: ${breakdown.messageCount} total · avg ${breakdown.averageTokensPerMessage} tokens/msg`,
    );
    if (breakdown.largestMessage) {
      lines.push(
        `  • Largest Entry: [${breakdown.largestMessage.role}] ${breakdown.largestMessage.tokens} tokens — "${breakdown.largestMessage.preview}"`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * Parses arguments for `/compact` / `/compress`:
 * Supports `here [N]`, `focus <topic>`, `--preview` / `--dry-run`, or a bare focus topic.
 */
export function parseCompactArgs(args: readonly string[]): CompactArgsOptions {
  let keepLastTurns: number | undefined;
  let preview = false;
  const focusTokens: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]?.trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();

    if (lower === "--preview" || lower === "--dry-run" || lower === "-n") {
      preview = true;
      continue;
    }

    if (lower === "here") {
      const next = args[i + 1]?.trim();
      if (next && /^\d+$/.test(next)) {
        keepLastTurns = Math.max(1, Number.parseInt(next, 10));
        i += 1;
      } else {
        keepLastTurns = 2;
      }
      continue;
    }

    if (lower === "focus") {
      const rest = args.slice(i + 1).filter((tok) => {
        const t = tok.trim().toLowerCase();
        if (t === "--preview" || t === "--dry-run" || t === "-n") {
          preview = true;
          return false;
        }
        return Boolean(t);
      });
      focusTokens.push(...rest);
      break;
    }

    focusTokens.push(raw);
  }

  const focus = focusTokens.join(" ").trim() || undefined;
  return {
    keepLastTurns,
    focus,
    preview,
  };
}

function extractFocusKeywords(focus?: string): string[] {
  if (!focus || !focus.trim()) {
    return [];
  }
  const tokens = focus
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !FOCUS_STOPWORDS.has(t));
  return [...new Set(tokens)];
}

function countFocusMatches(text: string, keywords: readonly string[]): number {
  if (keywords.length === 0) return 0;
  const lower = text.toLowerCase();
  let score = 0;
  for (const kw of keywords) {
    if (lower.includes(kw)) {
      score += 1;
    }
  }
  return score;
}

function countMessagesToKeepForTurns<T extends { role: MessageRole }>(
  working: readonly T[],
  keepLastTurns: number,
): number {
  const safeTurns = Math.max(1, Math.floor(keepLastTurns));
  let userTurnsSeen = 0;
  for (let i = working.length - 1; i >= 0; i -= 1) {
    if (working[i]?.role === "user") {
      userTurnsSeen += 1;
      if (userTurnsSeen >= safeTurns) {
        return working.length - i;
      }
    }
  }
  return Math.min(working.length, safeTurns * 2);
}

function isPinnedSystemMessage(msg: { role: MessageRole; text: string }): boolean {
  if (msg.role !== "system") return false;
  return (
    msg.text.includes("AGENTS.md") ||
    msg.text.includes("SOUL.md") ||
    msg.text.includes("Memory:") ||
    msg.text.includes("CONSTRAINTS")
  );
}

/**
 * Compaction handler for `/compact` / `/compress [here [N] | focus <topic> | --preview | --dry-run]`.
 * Preserves project rules, active memory, recent turns, and focus-matching context.
 */
export function compactHistory<T extends { id: string; role: MessageRole; text: string }>(
  messages: readonly T[],
  options?: CompactHistoryOptions,
): CompactHistoryResult {
  const isPreview = Boolean(options?.preview || options?.dryRun);
  const focusKeywords = extractFocusKeywords(options?.focus);
  const baseCopy = messages.map((m) => ({ id: m.id, role: m.role, text: m.text }));

  if (messages.length <= 2) {
    return {
      messages: baseCopy,
      savedTokens: 0,
      compressed: false,
      removedMessages: 0,
      preview: isPreview,
      previewSummary: isPreview
        ? "Preview: conversation has 2 or fewer messages; nothing to compact."
        : undefined,
      focusKeywords,
      retainedFocusCount: 0,
    };
  }

  const leadingSystem: Array<{ id: string; role: MessageRole; text: string }> = [];
  const working: Array<{ id: string; role: MessageRole; text: string }> = [];
  let inLeadingSystem = true;
  for (const m of baseCopy) {
    if (inLeadingSystem && m.role === "system") {
      leadingSystem.push(m);
    } else {
      inLeadingSystem = false;
      working.push(m);
    }
  }

  const preserveCount =
    typeof options?.preserveRecentCount === "number" && options.preserveRecentCount > 0
      ? Math.floor(options.preserveRecentCount)
      : typeof options?.keepLastTurns === "number" && options.keepLastTurns > 0
        ? countMessagesToKeepForTurns(working, options.keepLastTurns)
        : 8;

  const initialContext: ContextMessage[] = baseCopy.map((m) => ({
    role: m.role,
    content: m.text,
  }));
  const initialTokens = estimateTotalTokens(initialContext);

  // If working turns do not exceed preserveCount, fall back to tool-output compression
  if (working.length <= preserveCount) {
    const fallback = compressConversationIfNeeded(initialContext, {
      maxContextTokens: options?.maxTokens ?? 100_000,
      forceAggressive: true,
      preserveRecentCount: preserveCount,
    });
    if (!fallback.compressed) {
      return {
        messages: baseCopy,
        savedTokens: 0,
        compressed: false,
        removedMessages: 0,
        preview: isPreview,
        previewSummary: isPreview
          ? `Preview: ${messages.length} messages (${initialTokens} tokens) already within recent window (${preserveCount}); no compaction needed.`
          : undefined,
        focusKeywords,
        retainedFocusCount: 0,
      };
    }

    const compactedFallback = fallback.messages.map((m, idx) => ({
      id: `compacted_${idx}_${Date.now()}`,
      role: (m.role === "assistant" ||
      m.role === "system" ||
      m.role === "tool" ||
      m.role === "error"
        ? m.role
        : "user") as MessageRole,
      text: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
    }));

    return {
      messages: isPreview ? baseCopy : compactedFallback,
      savedTokens: fallback.savedTokens,
      compressed: true,
      removedMessages: fallback.removedMessages,
      preview: isPreview,
      previewSummary: isPreview
        ? `Preview: would compress verbose tool outputs and save ~${fallback.savedTokens} tokens (${messages.length} -> ${compactedFallback.length} messages).`
        : undefined,
      focusKeywords,
      retainedFocusCount: 0,
    };
  }

  const middle = working.slice(0, working.length - preserveCount);
  const recent = working.slice(working.length - preserveCount);

  // Preserve pinned rules/memory system notes from middle verbatim
  const pinnedMiddle = middle.filter((m) => isPinnedSystemMessage(m));
  const compactableMiddle = middle.filter((m) => !isPinnedSystemMessage(m));

  // Prioritize messages matching focus keywords
  const scoredMiddle = compactableMiddle.map((m, index) => ({
    msg: m,
    index,
    score: countFocusMatches(m.text, focusKeywords),
  }));
  const matchedFocus = scoredMiddle
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index);

  // Retain up to 2 highest-relevance focus messages verbatim (preserving chronological order)
  const retainedFocusEntries = matchedFocus.slice(0, 2).sort((a, b) => a.index - b.index);
  const retainedFocusIds = new Set(retainedFocusEntries.map((entry) => entry.msg.id));
  const retainedFocusMessages = retainedFocusEntries.map((entry) => entry.msg);

  // Build focused summary lines for omitted middle messages
  const omittedCount = compactableMiddle.length - retainedFocusMessages.length;
  const focusHighlights = matchedFocus
    .filter((entry) => !retainedFocusIds.has(entry.msg.id))
    .slice(0, 4)
    .map((entry) => {
      const snippet = entry.msg.text.replace(/\s+/g, " ").trim().slice(0, 140);
      return `  • [${entry.msg.role}] ${snippet}`;
    });

  const fileMatches = new Set<string>();
  for (const m of compactableMiddle) {
    const found = m.text.match(/\b(?:src|docs|extensions|packages|scripts)\/[A-Za-z0-9._/-]+/g);
    if (found) {
      for (const f of found) {
        if (fileMatches.size < 8) {
          fileMatches.add(f);
        }
      }
    }
  }

  const summaryParts: string[] = [
    `[Compressed Turn Summary: ${omittedCount} older message(s) compacted${options?.keepLastTurns ? ` (kept last ${options.keepLastTurns} turn(s))` : ""}${options?.focus ? ` · focus="${options.focus}"` : ""}.`,
  ];
  if (fileMatches.size > 0) {
    summaryParts.push(`Referenced paths: ${[...fileMatches].join(", ")}.`);
  }
  if (focusHighlights.length > 0) {
    summaryParts.push(`Focus highlights:\n${focusHighlights.join("\n")}`);
  }
  summaryParts.push("Earlier context archived to preserve active token budget.]");

  const summaryMessage: { id: string; role: MessageRole; text: string } = {
    id: `compacted_summary_${Date.now()}`,
    role: "assistant",
    text: summaryParts.join("\n"),
  };

  const compactedMessages: Array<{ id: string; role: MessageRole; text: string }> = [
    ...leadingSystem,
    ...pinnedMiddle,
    summaryMessage,
    ...retainedFocusMessages,
    ...recent,
  ];

  const finalTokens = estimateTotalTokens(
    compactedMessages.map((m) => ({ role: m.role, content: m.text })),
  );
  const savedTokens = Math.max(0, initialTokens - finalTokens);
  const removedMessages = Math.max(0, baseCopy.length - compactedMessages.length);

  const previewSummary = isPreview
    ? [
        `── Compaction Preview (dry-run, no changes applied) ──`,
        `  • Messages: ${baseCopy.length} -> ${compactedMessages.length} (${removedMessages} compacted)`,
        `  • Tokens: ~${formatTokenCount(initialTokens)} -> ~${formatTokenCount(finalTokens)} (saves ~${formatTokenCount(savedTokens)} tokens)`,
        `  • Preserved recent: ${recent.length} message(s)${options?.keepLastTurns ? ` (${options.keepLastTurns} turn(s))` : ""}`,
        ...(focusKeywords.length > 0
          ? [
              `  • Focus keywords (${focusKeywords.join(", ")}): ${matchedFocus.length} match(es), ${retainedFocusMessages.length} retained verbatim`,
            ]
          : []),
      ].join("\n")
    : undefined;

  return {
    messages: isPreview ? baseCopy : compactedMessages,
    savedTokens,
    compressed: removedMessages > 0 || savedTokens > 0,
    removedMessages,
    preview: isPreview,
    previewSummary,
    focusKeywords,
    retainedFocusCount: retainedFocusMessages.length,
  };
}
