import { parseAgentSessionKey } from "../../routing/session-key.js";
import { extractTextFromMessage } from "../tui-formatters.js";

export interface ChatMessageLike {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "error";
  text: string;
}

export interface ChatStreamPayload {
  runId?: unknown;
  sessionKey?: unknown;
  state?: unknown;
  deltaText?: unknown;
  replace?: unknown;
  message?: unknown;
  errorMessage?: unknown;
}

/**
 * Checks whether an incoming chat event belongs to the active TUI session.
 * Non-string or empty session keys pass through; non-empty session keys must match
 * directly or via canonical agent session key equivalence (`agent:main:main` <-> `main`).
 */
export function isMatchingChatSessionKey(
  eventSessionKey: unknown,
  activeSessionKey: string,
): boolean {
  if (typeof eventSessionKey !== "string") {
    return true;
  }
  const normalizedEvent = eventSessionKey.trim().toLowerCase();
  if (!normalizedEvent) {
    return true;
  }
  const normalizedActive = activeSessionKey.trim().toLowerCase();
  if (!normalizedActive) {
    return true;
  }
  if (normalizedEvent === normalizedActive) {
    return true;
  }
  const parsedEvent = parseAgentSessionKey(normalizedEvent);
  const parsedActive = parseAgentSessionKey(normalizedActive);
  if (parsedEvent && parsedActive) {
    return parsedEvent.agentId === parsedActive.agentId && parsedEvent.rest === parsedActive.rest;
  }
  if (parsedEvent) {
    return parsedEvent.rest === normalizedActive;
  }
  if (parsedActive) {
    return normalizedEvent === parsedActive.rest;
  }
  return false;
}

function findLastAssistantMessageIndex<T extends ChatMessageLike>(
  messages: readonly T[],
  runId: string | undefined,
): number {
  if (!runId) {
    return -1;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item && item.role === "assistant" && item.id === runId) {
      return i;
    }
  }
  return -1;
}

function resolveRunId(rawRunId: unknown): string | undefined {
  if (typeof rawRunId !== "string") {
    return undefined;
  }
  const trimmed = rawRunId.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Applies a `"delta"` chat event to the message list.
 * Supports both incremental `deltaText` (`EmbeddedTuiBackend`) and cumulative `message`
 * snapshots (Gateway WebSocket protocol), scanning backwards by `runId` so interleaved
 * tool rows never cause duplicate assistant bubbles.
 */
export function applyChatDeltaMessage<T extends ChatMessageLike>(
  prev: readonly T[],
  payload: ChatStreamPayload | undefined,
  nowMs: number = Date.now(),
  buildFallbackMsg: (msg: ChatMessageLike) => T = (msg) => msg as T,
): T[] {
  if (!payload) {
    return prev as T[];
  }
  const runId = resolveRunId(payload.runId);
  const hasIncrementalDelta = typeof payload.deltaText === "string";

  if (hasIncrementalDelta) {
    const deltaText = payload.deltaText as string;
    if (!deltaText) {
      return prev as T[];
    }
    const existingIdx = findLastAssistantMessageIndex(prev, runId);
    if (existingIdx >= 0) {
      const existing = prev[existingIdx];
      const nextText = payload.replace === true ? deltaText : existing.text + deltaText;
      if (existing.text === nextText) {
        return prev as T[];
      }
      const next = [...prev];
      next[existingIdx] = { ...existing, text: nextText };
      return next;
    }
    return [
      ...prev,
      buildFallbackMsg({
        id: runId ?? String(nowMs),
        role: "assistant",
        text: deltaText,
      }),
    ];
  }

  const cumulativeText = extractTextFromMessage(payload.message);
  if (!cumulativeText) {
    return prev as T[];
  }
  const existingIdx = findLastAssistantMessageIndex(prev, runId);
  if (existingIdx >= 0) {
    const existing = prev[existingIdx];
    if (existing.text === cumulativeText) {
      return prev as T[];
    }
    const next = [...prev];
    next[existingIdx] = { ...existing, text: cumulativeText };
    return next;
  }
  return [
    ...prev,
    buildFallbackMsg({
      id: runId ?? String(nowMs),
      role: "assistant",
      text: cumulativeText,
    }),
  ];
}

/**
 * Synchronizes final assistant text from `payload.message` onto an existing assistant
 * message for `runId` (or appends one if no prior delta was rendered).
 */
export function applyChatFinalMessage<T extends ChatMessageLike>(
  prev: readonly T[],
  payload: ChatStreamPayload | undefined,
  nowMs: number = Date.now(),
  buildFallbackMsg: (msg: ChatMessageLike) => T = (msg) => msg as T,
): T[] {
  if (!payload || payload.message == null) {
    return prev as T[];
  }
  const finalText = extractTextFromMessage(payload.message);
  if (!finalText) {
    return prev as T[];
  }
  const runId = resolveRunId(payload.runId);
  const existingIdx = findLastAssistantMessageIndex(prev, runId);
  if (existingIdx >= 0) {
    const existing = prev[existingIdx];
    if (existing.text === finalText) {
      return prev as T[];
    }
    const next = [...prev];
    next[existingIdx] = { ...existing, text: finalText };
    return next;
  }
  return [
    ...prev,
    buildFallbackMsg({
      id: runId ?? String(nowMs),
      role: "assistant",
      text: finalText,
    }),
  ];
}
