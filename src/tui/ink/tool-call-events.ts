import type { ToolCallItem } from "./ToolRow.js";

export interface ToolMessageLike {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "error";
  text: string;
  toolCall?: ToolCallItem;
}

type ToolAgentData = {
  phase?: unknown;
  name?: unknown;
  toolCallId?: unknown;
  meta?: unknown;
  isError?: unknown;
  args?: Record<string, unknown>;
  input?: Record<string, unknown>;
  partialResult?: unknown;
  result?: unknown;
  output?: unknown;
};

function sanitizeSingleLine(raw: string, maxLen = 72): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) {
    return single;
  }
  return `${single.slice(0, maxLen - 1)}…`;
}

/**
 * Extracts a concise human-readable target label from tool start/update/result payloads.
 */
export function extractToolCallTarget(data: ToolAgentData | undefined): string {
  if (!data) {
    return "";
  }
  if (typeof data.meta === "string" && data.meta.trim()) {
    return sanitizeSingleLine(data.meta);
  }
  const args = data.args ?? data.input;
  if (args && typeof args === "object") {
    const candidateKeys = ["path", "file_path", "command", "url", "query", "name"] as const;
    for (const key of candidateKeys) {
      const val = args[key];
      if (typeof val === "string" && val.trim()) {
        return sanitizeSingleLine(val);
      }
    }
    if (Array.isArray(args.names) && args.names.length > 0) {
      const joined = args.names
        .map((n) => String(n).trim())
        .filter(Boolean)
        .join(", ");
      if (joined) {
        return sanitizeSingleLine(joined);
      }
    }
  }
  return "";
}

/**
 * Extracts a compact preview string from tool partialResult or result payloads.
 */
export function extractToolOutputPreview(raw: unknown): string | undefined {
  if (raw == null) {
    return undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, 300) : undefined;
  }
  if (typeof raw === "object") {
    const record = raw as { content?: unknown; text?: unknown; error?: unknown };
    if (Array.isArray(record.content)) {
      const joined = record.content
        .map((part) =>
          part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : "",
        )
        .filter(Boolean)
        .join("\n")
        .trim();
      if (joined) {
        return joined.slice(0, 300);
      }
    }
    if (typeof record.text === "string" && record.text.trim()) {
      return record.text.trim().slice(0, 300);
    }
    if (typeof record.error === "string" && record.error.trim()) {
      return record.error.trim().slice(0, 300);
    }
    try {
      const serialized = JSON.stringify(raw);
      return serialized && serialized !== "{}" ? serialized.slice(0, 300) : undefined;
    } catch {
      return undefined;
    }
  }
  return String(raw).slice(0, 300);
}

export function isPendingApprovalToolResult(raw: unknown, preview?: string): boolean {
  if (raw && typeof raw === "object") {
    const rec = raw as { status?: unknown; details?: { status?: unknown } };
    if (rec.status === "approval-pending" || rec.details?.status === "approval-pending") {
      return true;
    }
  }
  if (typeof preview === "string") {
    const trimmed = preview.trim();
    if (/^(?:Approval required|Exec approval is required)\b/i.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Inserts or updates a tool row keyed by `toolCallId` across start -> update -> result phases
 * so the TUI shows one live status row per tool invocation instead of duplicate running spinners.
 */
export function upsertToolCallMessage<T extends ToolMessageLike>(
  prev: readonly T[],
  payload: { stream?: unknown; data?: ToolAgentData } | undefined,
  startTimes: Map<string, number>,
  nowMs: number = Date.now(),
  buildFallbackMsg: (msg: ToolMessageLike) => T = (msg) => msg as T,
): T[] {
  if (payload?.stream !== "tool") {
    return prev as T[];
  }
  const data = payload.data ?? {};
  const toolName = typeof data.name === "string" && data.name.trim() ? data.name.trim() : "tool";
  const phase = typeof data.phase === "string" ? data.phase : undefined;
  const rawCallId =
    typeof data.toolCallId === "string" && data.toolCallId.trim()
      ? data.toolCallId.trim()
      : undefined;

  let existingIndex = -1;
  if (rawCallId) {
    existingIndex = prev.findIndex((m) => m.role === "tool" && m.toolCall?.id === rawCallId);
  } else if (phase === "update" || phase === "result") {
    for (let i = prev.length - 1; i >= 0; i -= 1) {
      const candidate = prev[i];
      if (
        candidate?.role === "tool" &&
        candidate.toolCall?.status === "running" &&
        candidate.toolCall.name === toolName
      ) {
        existingIndex = i;
        break;
      }
    }
  }

  const effectiveId =
    rawCallId ??
    (existingIndex >= 0
      ? prev[existingIndex]!.toolCall!.id
      : `${toolName}:${nowMs}:${prev.length}`);
  const msgId = `tool:${effectiveId}`;
  const target = extractToolCallTarget(data);

  if (phase === "result") {
    const startedAt = startTimes.get(effectiveId);
    startTimes.delete(effectiveId);
    const durationMs = startedAt !== undefined ? Math.max(0, nowMs - startedAt) : undefined;
    const rawResult = data.result ?? data.output;
    const preview = extractToolOutputPreview(rawResult);
    const status: ToolCallItem["status"] = data.isError
      ? "error"
      : isPendingApprovalToolResult(rawResult, preview)
        ? "pending_approval"
        : "success";

    if (existingIndex >= 0) {
      const existing = prev[existingIndex]!;
      const nextTool: ToolCallItem = {
        ...existing.toolCall!,
        name: toolName,
        target: target || existing.toolCall?.target || "",
        status,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(preview !== undefined
          ? { outputPreview: preview }
          : existing.toolCall?.outputPreview
            ? { outputPreview: existing.toolCall.outputPreview }
            : {}),
      };
      const next = [...prev];
      next[existingIndex] = { ...existing, toolCall: nextTool };
      return next;
    }

    return [
      ...prev,
      buildFallbackMsg({
        id: msgId,
        role: "tool",
        text: `› ${toolName}`,
        toolCall: {
          id: effectiveId,
          name: toolName,
          target,
          status,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(preview !== undefined ? { outputPreview: preview } : {}),
        },
      }),
    ];
  }

  if (phase === "update" && existingIndex >= 0) {
    const existing = prev[existingIndex]!;
    const startedAt = startTimes.get(effectiveId);
    const durationMs =
      startedAt !== undefined ? Math.max(0, nowMs - startedAt) : existing.toolCall?.durationMs;
    const preview = extractToolOutputPreview(data.partialResult ?? data.output);
    const next = [...prev];
    next[existingIndex] = {
      ...existing,
      toolCall: {
        ...existing.toolCall!,
        target: target || existing.toolCall?.target || "",
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(preview !== undefined ? { outputPreview: preview } : {}),
      },
    };
    return next;
  }

  if (!startTimes.has(effectiveId)) {
    startTimes.set(effectiveId, nowMs);
  }
  const initialToolCall: ToolCallItem = {
    id: effectiveId,
    name: toolName,
    target,
    status: "running",
    durationMs: 0,
  };

  if (existingIndex >= 0) {
    const existing = prev[existingIndex]!;
    const next = [...prev];
    next[existingIndex] = {
      ...existing,
      toolCall: {
        ...existing.toolCall!,
        ...initialToolCall,
        target: target || existing.toolCall?.target || "",
      },
    };
    return next;
  }

  return [
    ...prev,
    buildFallbackMsg({
      id: msgId,
      role: "tool",
      text: `› ${toolName}`,
      toolCall: initialToolCall,
    }),
  ];
}

/**
 * Settles any still-running tool call rows when a chat turn ends, aborts, or errors
 * so no spinner stays frozen indefinitely.
 */
export function settleRunningToolCallMessages<T extends ToolMessageLike>(
  prev: readonly T[],
  outcome: "success" | "error",
  startTimes: Map<string, number>,
  nowMs: number = Date.now(),
): T[] {
  let changed = false;
  const next = prev.map((msg) => {
    if (msg.role === "tool" && msg.toolCall?.status === "running") {
      changed = true;
      const startedAt = startTimes.get(msg.toolCall.id);
      const durationMs =
        startedAt !== undefined ? Math.max(0, nowMs - startedAt) : (msg.toolCall.durationMs ?? 0);
      return {
        ...msg,
        toolCall: {
          ...msg.toolCall,
          status: outcome,
          durationMs,
        },
      };
    }
    return msg;
  });
  startTimes.clear();
  return changed ? next : (prev as T[]);
}
