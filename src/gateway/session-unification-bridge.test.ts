import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CoreBlowConfig } from "../config/config.js";
import { updateSessionStore } from "../config/sessions.js";
import {
  appendTurnToUnifiedSession,
  getUnifiedSession,
} from "../sessions/unified-session-store.js";
import {
  deleteMergedUnifiedSession,
  getMergedUnifiedSession,
  listMergedUnifiedSessions,
  resolveDesktopCanonicalSessionKey,
  syncUnifiedSessionToCanonicalGateway,
} from "./session-unification-bridge.js";
import {
  listSessionsFromStore,
  loadCombinedSessionStoreForGateway,
  readSessionMessages,
} from "./session-utils.js";

describe("Gateway ↔ Desktop Session Unification Bridge", () => {
  let tempDir: string;
  let unifiedStorePath: string;
  let canonicalStorePath: string;
  let cfg: CoreBlowConfig;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-session-unification-"));
    unifiedStorePath = path.join(tempDir, "unified", "sessions-store.json");
    canonicalStorePath = path.join(tempDir, "canonical", "sessions.json");
    cfg = {
      session: {
        store: canonicalStorePath,
      },
    } as CoreBlowConfig;
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  it("mirrors a Desktop turn into the canonical Gateway store and JSONL transcript", async () => {
    const record = appendTurnToUnifiedSession({
      sessionId: "desktop_sess_alpha",
      prompt: "Audit CoreBlow plugins sync",
      reply: "All plugins are synced via ~/.coreblow/coreblow.json.",
      surface: "desktop",
      model: "claude-3-7-sonnet-20250219",
      storePath: unifiedStorePath,
    });

    const synced = await syncUnifiedSessionToCanonicalGateway(record, { cfg });
    expect(synced).not.toBeNull();
    expect(synced?.canonicalKey).toBe(
      resolveDesktopCanonicalSessionKey(cfg, "desktop_sess_alpha"),
    );

    // Web Control UI & CLI read via loadCombinedSessionStoreForGateway + listSessionsFromStore
    const { storePath, store } = loadCombinedSessionStoreForGateway(cfg);
    const listed = listSessionsFromStore({
      cfg,
      storePath,
      store,
      opts: { includeDerivedTitles: true, includeLastMessage: true },
    });

    expect(listed.sessions.length).toBe(1);
    expect(listed.sessions[0].key).toBe(synced?.canonicalKey);
    expect(listed.sessions[0].displayName).toBe("Audit CoreBlow plugins sync");

    // Web Control UI sessions.get reads via readSessionMessages
    const transcript = readSessionMessages(
      synced!.sessionId,
      canonicalStorePath,
      synced!.sessionFile,
    ) as Array<{ role?: string; content?: Array<{ text?: string }> }>;
    expect(transcript.length).toBe(2);
    expect(transcript[0].role).toBe("user");
    expect(transcript[0].content?.[0]?.text).toBe("Audit CoreBlow plugins sync");
    expect(transcript[1].role).toBe("assistant");
    expect(transcript[1].content?.[0]?.text).toBe(
      "All plugins are synced via ~/.coreblow/coreblow.json.",
    );
  });

  it("merges canonical Web/Channel sessions into Desktop list & detail without duplicating mirrored Desktop sessions", async () => {
    // 1. Desktop session mirrored to canonical Gateway store
    const desktopRec = appendTurnToUnifiedSession({
      sessionId: "desktop_sess_shared",
      prompt: "Desktop prompt",
      reply: "Desktop reply",
      surface: "desktop",
      storePath: unifiedStorePath,
    });
    await syncUnifiedSessionToCanonicalGateway(desktopRec, { cfg });

    // 2. Canonical Telegram/Web session created outside Desktop
    const webTranscriptPath = path.join(tempDir, "canonical", "web-session-1.jsonl");
    fs.mkdirSync(path.dirname(webTranscriptPath), { recursive: true });
    fs.writeFileSync(
      webTranscriptPath,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "web-session-1",
          timestamp: new Date(1_700_000_000_000).toISOString(),
        }),
        JSON.stringify({
          type: "message",
          id: "w_msg_1",
          timestamp: new Date(1_700_000_001_000).toISOString(),
          message: {
            role: "user",
            content: [{ type: "text", text: "Hello from Telegram bot" }],
            timestamp: 1_700_000_001_000,
          },
        }),
        JSON.stringify({
          type: "message",
          id: "w_msg_2",
          timestamp: new Date(1_700_000_002_000).toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Hi! Running on CoreBlow Gateway." }],
            timestamp: 1_700_000_002_000,
          },
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    await updateSessionStore(canonicalStorePath, (store) => {
      store["agent:main:telegram:direct:user42"] = {
        sessionId: "web-session-1",
        sessionFile: webTranscriptPath,
        updatedAt: Date.now() + 5000,
        displayName: "Telegram Direct",
        channel: "telegram",
      };
    });

    const merged = listMergedUnifiedSessions({ storePath: unifiedStorePath, cfg });
    // Exactly 2 sessions: no duplicate for desktop_sess_shared
    expect(merged.length).toBe(2);

    const telegramSession = merged.find((s) => s.id === "agent:main:telegram:direct:user42");
    expect(telegramSession).toBeDefined();
    expect(telegramSession?.surface).toBe("channel");
    expect(telegramSession?.title).toBe("Telegram Direct");
    expect(telegramSession?.messages.length).toBe(2);
    expect(telegramSession?.messages[0].content).toBe("Hello from Telegram bot");

    // Detail lookup by canonical key
    const detail = getMergedUnifiedSession("agent:main:telegram:direct:user42", {
      storePath: unifiedStorePath,
      cfg,
    });
    expect(detail?.messages.length).toBe(2);
    expect(detail?.messages[1].content).toBe("Hi! Running on CoreBlow Gateway.");

    // Search filter works across canonical messages
    const filtered = listMergedUnifiedSessions({
      query: "Telegram bot",
      storePath: unifiedStorePath,
      cfg,
    });
    expect(filtered.length).toBe(1);
    expect(filtered[0].id).toBe("agent:main:telegram:direct:user42");
  });

  it("deletes from both stores and protects the canonical main session", async () => {
    const rec = appendTurnToUnifiedSession({
      sessionId: "desktop_sess_delete",
      prompt: "Delete me",
      reply: "Sure",
      surface: "desktop",
      storePath: unifiedStorePath,
    });
    await syncUnifiedSessionToCanonicalGateway(rec, { cfg });

    // Protect main session
    const mainDelete = await deleteMergedUnifiedSession("agent:main:main", {
      storePath: unifiedStorePath,
      cfg,
    });
    expect(mainDelete.deleted).toBe(false);
    expect(mainDelete.protectedMain).toBe(true);

    // Delete normal Desktop session removes both unified and canonical records
    const deleted = await deleteMergedUnifiedSession("desktop_sess_delete", {
      storePath: unifiedStorePath,
      cfg,
    });
    expect(deleted.deleted).toBe(true);
    expect(getUnifiedSession("desktop_sess_delete", unifiedStorePath)).toBeUndefined();

    const { store } = loadCombinedSessionStoreForGateway(cfg);
    expect(Object.keys(store).length).toBe(0);
  });
});
