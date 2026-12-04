import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@mariozechner/pi-coding-agent";
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { loadConfig, type CoreBlowConfig } from "../config/config.js";
import {
  resolveMainSessionKey,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  updateSessionStore,
  type SessionEntry,
} from "../config/sessions.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  deleteUnifiedSession,
  getUnifiedSession,
  listUnifiedSessions,
  type SessionSurface,
  type UnifiedSessionMessage,
  type UnifiedSessionRecord,
} from "../sessions/unified-session-store.js";
import { archiveSessionTranscriptsForSession } from "./session-reset-service.js";
import {
  listSessionsFromStore,
  loadCombinedSessionStoreForGateway,
  migrateAndPruneGatewaySessionStoreKey,
  readSessionMessages,
  resolveGatewaySessionStoreTarget,
  resolveSessionStoreKey,
  type GatewaySessionRow,
} from "./session-utils.js";

const SAFE_SESSION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function isSafeSessionFileId(value: string): boolean {
  return SAFE_SESSION_ID_RE.test(value) && !value.includes("..") && !value.includes("/");
}

/**
 * Resolves a Desktop/Unified session ID into its canonical Gateway session key.
 * If the ID is already a canonical key (e.g. `agent:main:main`, `main`, `global`),
 * it is canonicalized directly; otherwise it is scoped under `agent:<default>:desktop:<id>`.
 */
export function resolveDesktopCanonicalSessionKey(
  cfg: CoreBlowConfig,
  sessionId: string,
): string {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    const defaultAgentId = normalizeAgentId(resolveDefaultAgentId(cfg));
    return `agent:${defaultAgentId}:desktop:${randomUUID()}`;
  }
  const lowered = trimmed.toLowerCase();
  if (
    lowered.startsWith("agent:") ||
    lowered === "main" ||
    lowered === "global" ||
    lowered === "unknown"
  ) {
    return resolveSessionStoreKey({ cfg, sessionKey: trimmed });
  }
  const defaultAgentId = normalizeAgentId(resolveDefaultAgentId(cfg));
  return `agent:${defaultAgentId}:desktop:${lowered}`;
}

function inferSurfaceFromGatewayRow(row: GatewaySessionRow): SessionSurface {
  const originSurface = row.origin?.surface?.toLowerCase() ?? "";
  const keyLower = row.key.toLowerCase();
  if (originSurface === "desktop" || keyLower.includes(":desktop:")) {
    return "desktop";
  }
  if (keyLower.includes(":cron:")) {
    return "cron";
  }
  if (originSurface === "cli" || keyLower.includes(":cli:")) {
    return "cli";
  }
  if (row.channel && row.channel.toLowerCase() !== "webchat") {
    return "channel";
  }
  return "web";
}

function extractTextFromTranscriptContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (typeof record.text === "string" && record.text.length > 0) {
      parts.push(record.text);
    }
  }
  return parts.join("\n").trim();
}

function normalizeTranscriptMessagesToUnified(
  rawMessages: unknown[],
  fallbackTimestamp: number,
): UnifiedSessionMessage[] {
  const normalized: UnifiedSessionMessage[] = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const raw = rawMessages[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const msg = raw as Record<string, unknown>;
    const rawRole = typeof msg.role === "string" ? msg.role.toLowerCase() : "";
    if (rawRole !== "user" && rawRole !== "assistant" && rawRole !== "system") {
      continue;
    }
    const content = extractTextFromTranscriptContent(msg.content);
    if (!content.trim()) continue;
    const meta =
      msg.__coreblow && typeof msg.__coreblow === "object" && !Array.isArray(msg.__coreblow)
        ? (msg.__coreblow as Record<string, unknown>)
        : undefined;
    const id =
      typeof meta?.id === "string" && meta.id.trim()
        ? meta.id.trim()
        : typeof msg.id === "string" && msg.id.trim()
          ? msg.id.trim()
          : `gw_msg_${i + 1}`;
    const rawTs = msg.timestamp;
    const createdAt =
      typeof rawTs === "number" && Number.isFinite(rawTs)
        ? rawTs
        : typeof rawTs === "string" && Number.isFinite(Date.parse(rawTs))
          ? Date.parse(rawTs)
          : fallbackTimestamp + i;
    normalized.push({
      id,
      role: rawRole,
      content,
      createdAt,
    });
  }
  return normalized;
}

function writeUnifiedTranscriptJsonl(params: {
  transcriptPath: string;
  sessionId: string;
  record: UnifiedSessionRecord;
}): void {
  const dir = path.dirname(params.transcriptPath);
  fs.mkdirSync(dir, { recursive: true });
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: params.sessionId,
    timestamp: new Date(params.record.createdAt || Date.now()).toISOString(),
    cwd: params.record.cwd ?? process.cwd(),
  };
  const lines = [JSON.stringify(header)];
  for (const msg of params.record.messages) {
    const entry = {
      type: "message",
      id: msg.id,
      timestamp: new Date(msg.createdAt || Date.now()).toISOString(),
      message: {
        role: msg.role,
        content: [{ type: "text", text: msg.content }],
        timestamp: msg.createdAt || Date.now(),
      },
    };
    lines.push(JSON.stringify(entry));
  }
  fs.writeFileSync(params.transcriptPath, `${lines.join("\n")}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
}

/**
 * Mirrors a Desktop/Unified session record into the canonical Gateway session store
 * (`sessions.json` + JSONL transcript) so Web Control UI (`sessions.list` / `sessions.get`)
 * and CLI see Desktop conversations immediately.
 */
export async function syncUnifiedSessionToCanonicalGateway(
  record: UnifiedSessionRecord,
  options?: { cfg?: CoreBlowConfig },
): Promise<{ canonicalKey: string; sessionId: string; sessionFile: string } | null> {
  const cfg = options?.cfg ?? loadConfig();
  const canonicalKey = resolveDesktopCanonicalSessionKey(cfg, record.id);
  const target = resolveGatewaySessionStoreTarget({ cfg, key: canonicalKey });
  const now = record.updatedAt || Date.now();

  let resolvedSessionId = "";
  let resolvedSessionFile = "";
  let hadExistingTranscript = false;

  await updateSessionStore(target.storePath, (store) => {
    const existing = store[target.canonicalKey];
    const sessionId =
      existing?.sessionId ||
      (isSafeSessionFileId(record.id) ? record.id : randomUUID());
    const transcriptPath = resolveSessionFilePath(
      sessionId,
      existing?.sessionFile ? { sessionFile: existing.sessionFile } : undefined,
      resolveSessionFilePathOptions({
        storePath: target.storePath,
        agentId: target.agentId,
      }),
    );
    hadExistingTranscript = fs.existsSync(transcriptPath);
    const nextEntry: SessionEntry = {
      ...existing,
      sessionId,
      sessionFile: transcriptPath,
      updatedAt: Math.max(existing?.updatedAt ?? 0, now),
      displayName: record.title || existing?.displayName,
      label: record.title || existing?.label,
      model: record.model || existing?.model,
      origin: existing?.origin ?? {
        surface: record.surface || "desktop",
        label: record.title || "CoreBlow Desktop",
      },
    };
    store[target.canonicalKey] = nextEntry;
    resolvedSessionId = sessionId;
    resolvedSessionFile = transcriptPath;
  });

  if (!resolvedSessionFile) {
    return null;
  }

  // Only overwrite JSONL transcript when creating a new file or when record carries messages
  if (!hadExistingTranscript || record.messages.length > 0) {
    writeUnifiedTranscriptJsonl({
      transcriptPath: resolvedSessionFile,
      sessionId: resolvedSessionId,
      record,
    });
  }

  return {
    canonicalKey: target.canonicalKey,
    sessionId: resolvedSessionId,
    sessionFile: resolvedSessionFile,
  };
}

function buildUnifiedRecordFromGatewayRow(params: {
  cfg: CoreBlowConfig;
  row: GatewaySessionRow;
  entry?: SessionEntry;
  storePath: string;
}): UnifiedSessionRecord {
  const { cfg, row, entry, storePath } = params;
  const updatedAt = row.updatedAt ?? Date.now();
  const createdAt = row.startedAt ?? updatedAt;
  const title =
    row.displayName?.trim() ||
    row.label?.trim() ||
    row.derivedTitle?.trim() ||
    row.subject?.trim() ||
    row.key;
  const model =
    row.modelProvider && row.model
      ? `${row.modelProvider}/${row.model}`
      : row.model;

  let messages: UnifiedSessionMessage[] = [];
  if (entry?.sessionId) {
    try {
      const target = resolveGatewaySessionStoreTarget({
        cfg,
        key: row.key,
        scanLegacyKeys: false,
      });
      const rawMessages = readSessionMessages(
        entry.sessionId,
        target.storePath || storePath,
        entry.sessionFile,
      );
      messages = normalizeTranscriptMessagesToUnified(rawMessages, createdAt);
    } catch {
      messages = [];
    }
  }

  return {
    id: row.key,
    title,
    createdAt,
    updatedAt,
    model,
    surface: inferSurfaceFromGatewayRow(row),
    messages,
  };
}

/**
 * Lists sessions merged from both the Desktop Unified Session Store and the canonical
 * Gateway session store (`sessions.json` + JSONL transcripts), deduplicated by canonical key
 * and sessionId and sorted by `updatedAt` descending.
 */
export function listMergedUnifiedSessions(options?: {
  query?: string;
  limit?: number;
  storePath?: string;
  cfg?: CoreBlowConfig;
}): UnifiedSessionRecord[] {
  const cfg = options?.cfg ?? loadConfig();
  const unified = listUnifiedSessions({ storePath: options?.storePath });
  const mergedByKey = new Map<string, UnifiedSessionRecord>();
  const seenSessionIds = new Set<string>();

  for (const rec of unified) {
    const canonicalKey = resolveDesktopCanonicalSessionKey(cfg, rec.id).toLowerCase();
    mergedByKey.set(canonicalKey, rec);
    seenSessionIds.add(rec.id.toLowerCase());
  }

  try {
    const { storePath, store } = loadCombinedSessionStoreForGateway(cfg);
    const listed = listSessionsFromStore({
      cfg,
      storePath,
      store,
      opts: {
        includeDerivedTitles: true,
        includeLastMessage: true,
      },
    });
    for (const row of listed.sessions) {
      const rowKeyLower = row.key.toLowerCase();
      const rowSessionIdLower = row.sessionId?.toLowerCase();
      const existing = mergedByKey.get(rowKeyLower);

      if (existing) {
        // If the canonical Gateway session was updated more recently (e.g. from Web UI),
        // refresh the merged record with the newer transcript messages.
        if ((row.updatedAt ?? 0) > existing.updatedAt) {
          const fromGateway = buildUnifiedRecordFromGatewayRow({
            cfg,
            row,
            entry: store[row.key],
            storePath,
          });
          mergedByKey.set(rowKeyLower, {
            ...existing,
            title: fromGateway.title || existing.title,
            updatedAt: fromGateway.updatedAt,
            model: fromGateway.model || existing.model,
            messages:
              fromGateway.messages.length >= existing.messages.length
                ? fromGateway.messages
                : existing.messages,
          });
        }
        continue;
      }

      if (rowSessionIdLower && seenSessionIds.has(rowSessionIdLower)) {
        continue;
      }

      const converted = buildUnifiedRecordFromGatewayRow({
        cfg,
        row,
        entry: store[row.key],
        storePath,
      });
      mergedByKey.set(rowKeyLower, converted);
      if (rowSessionIdLower) {
        seenSessionIds.add(rowSessionIdLower);
      }
    }
  } catch {
    // Graceful fallback to unified-only list if canonical store is unavailable
  }

  let results = Array.from(mergedByKey.values());
  const query = options?.query?.trim().toLowerCase();
  if (query) {
    results = results.filter((s) => {
      if (s.id.toLowerCase().includes(query)) return true;
      if (s.title.toLowerCase().includes(query)) return true;
      return s.messages.some((m) => m.content.toLowerCase().includes(query));
    });
  }

  results.sort((a, b) => b.updatedAt - a.updatedAt);

  if (typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0) {
    results = results.slice(0, Math.floor(options.limit));
  }

  return results;
}

/**
 * Retrieves a single session by ID or canonical Gateway key from either the Desktop Unified
 * Session Store or the canonical Gateway session store (with full JSONL transcript messages).
 */
export function getMergedUnifiedSession(
  id: string,
  options?: { storePath?: string; cfg?: CoreBlowConfig },
): UnifiedSessionRecord | undefined {
  const targetId = id.trim();
  if (!targetId) return undefined;

  const cfg = options?.cfg ?? loadConfig();
  const unified = getUnifiedSession(targetId, options?.storePath);

  let gatewayRecord: UnifiedSessionRecord | undefined;
  try {
    const { storePath, store } = loadCombinedSessionStoreForGateway(cfg);
    const listed = listSessionsFromStore({
      cfg,
      storePath,
      store,
      opts: {
        includeDerivedTitles: true,
        includeLastMessage: true,
      },
    });
    const canonicalFromId = resolveDesktopCanonicalSessionKey(cfg, targetId).toLowerCase();
    const targetLower = targetId.toLowerCase();
    const matchedRow = listed.sessions.find(
      (row) =>
        row.key.toLowerCase() === targetLower ||
        row.key.toLowerCase() === canonicalFromId ||
        row.sessionId?.toLowerCase() === targetLower,
    );
    if (matchedRow) {
      gatewayRecord = buildUnifiedRecordFromGatewayRow({
        cfg,
        row: matchedRow,
        entry: store[matchedRow.key],
        storePath,
      });
    }
  } catch {
    // Fallback to unified record if canonical store read fails
  }

  if (unified && gatewayRecord) {
    if (gatewayRecord.updatedAt > unified.updatedAt && gatewayRecord.messages.length >= unified.messages.length) {
      return {
        ...unified,
        title: gatewayRecord.title || unified.title,
        updatedAt: gatewayRecord.updatedAt,
        model: gatewayRecord.model || unified.model,
        messages: gatewayRecord.messages,
      };
    }
    return unified;
  }

  return unified ?? gatewayRecord;
}

/**
 * Deletes a session from both the Desktop Unified Session Store and the canonical
 * Gateway session store, while protecting the canonical `main` session from deletion.
 */
export async function deleteMergedUnifiedSession(
  id: string,
  options?: { storePath?: string; cfg?: CoreBlowConfig },
): Promise<{ deleted: boolean; protectedMain?: boolean }> {
  const targetId = id.trim();
  if (!targetId) {
    return { deleted: false };
  }

  const cfg = options?.cfg ?? loadConfig();
  const mainKey = resolveMainSessionKey(cfg);
  const candidateCanonicalKey = resolveDesktopCanonicalSessionKey(cfg, targetId);

  if (candidateCanonicalKey.toLowerCase() === mainKey.toLowerCase()) {
    return { deleted: false, protectedMain: true };
  }

  const deletedUnified = deleteUnifiedSession(targetId, options?.storePath);
  let deletedCanonical = false;

  try {
    const { store } = loadCombinedSessionStoreForGateway(cfg);
    let keyToDelete: string | undefined;
    const targetLower = targetId.toLowerCase();
    const candidateLower = candidateCanonicalKey.toLowerCase();
    for (const [key, entry] of Object.entries(store)) {
      if (
        key.toLowerCase() === targetLower ||
        key.toLowerCase() === candidateLower ||
        entry?.sessionId?.toLowerCase() === targetLower
      ) {
        keyToDelete = key;
        break;
      }
    }

    if (keyToDelete && keyToDelete.toLowerCase() !== mainKey.toLowerCase()) {
      const target = resolveGatewaySessionStoreTarget({ cfg, key: keyToDelete });
      let removedEntry: SessionEntry | undefined;
      deletedCanonical = await updateSessionStore(target.storePath, (storeMap) => {
        const { primaryKey, entry } = migrateAndPruneGatewaySessionStoreKey({
          cfg,
          key: keyToDelete!,
          store: storeMap,
        });
        removedEntry = entry;
        if (storeMap[primaryKey]) {
          delete storeMap[primaryKey];
          return true;
        }
        return false;
      });
      if (deletedCanonical && removedEntry?.sessionId) {
        archiveSessionTranscriptsForSession({
          sessionId: removedEntry.sessionId,
          storePath: target.storePath,
          sessionFile: removedEntry.sessionFile,
          agentId: target.agentId,
          reason: "deleted",
        });
      }
    }
  } catch {
    // Non-fatal if canonical delete fails
  }

  return { deleted: deletedUnified || deletedCanonical };
}
