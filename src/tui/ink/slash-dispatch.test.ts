import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../../config/config.js";
import { getCheckpointManager } from "../../security/checkpoint-manager.js";
import {
  clearUnifiedSessions,
  getUnifiedSession,
  upsertUnifiedSession,
} from "../../sessions/unified-session-store.js";
import type { TuiBackend } from "../tui-backend.js";
import type { ContextTelemetryStats } from "./context-telemetry.js";
import { CoreBlowApp } from "./CoreBlowApp.js";
import type { PermissionMode } from "./input-prefixes.js";
import type { ReasoningEffort } from "./model-picker-utils.js";
import { PromptQueueManager, SessionLoopManager } from "./session-history-store.js";
import {
  applyChatSideResultMessage,
  dispatchSlashCommand,
  evaluateEmbeddedExecPermission,
  executeRewindAction,
  formatApprovalSteeringPrompt,
  formatMessageTimestamp,
  formatPendingImagesBlock,
  writePlanArtifact,
  type BackgroundTaskEntry,
  type ReasoningDisplayMode,
  type SlashDispatchContext,
  type TuiMessageItem,
  type TuiModalName,
} from "./slash-dispatch.js";
import { getActiveSkin, setActiveSkin } from "./theme.js";
import type {
  ApprovalsPolicyMode,
  AutoPruneMode,
  BusySubmitMode,
  TuiImageAttachment,
  TuiStatusbarConfig,
  VoiceUiMode,
} from "./tui-new-commands.js";

function createMockBackend(url = "local embedded"): TuiBackend & {
  sendChat: ReturnType<typeof vi.fn>;
  abortChat: ReturnType<typeof vi.fn>;
  patchSession: ReturnType<typeof vi.fn>;
  resetSession: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  setPersona: ReturnType<typeof vi.fn>;
  goalGet: ReturnType<typeof vi.fn>;
} {
  return {
    connection: { url },
    start: vi.fn(),
    stop: vi.fn(),
    sendChat: vi.fn(async () => ({ runId: "run_1" })),
    abortChat: vi.fn(async () => ({ ok: true, aborted: true })),
    loadHistory: vi.fn(async () => ({ messages: [] })),
    listSessions: vi.fn(async () => ({ ts: Date.now(), path: url, count: 0, sessions: [] })),
    listAgents: vi.fn(async () => ({
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender" as const,
      agents: [{ id: "main", name: "Main" }],
    })),
    patchSession: vi.fn(async () => ({
      ok: true as const,
      path: url,
      key: "agent:main:tui:00000001",
      entry: { sessionId: "agent:main:tui:00000001", updatedAt: Date.now() },
    })),
    resetSession: vi.fn(async () => ({ ok: true })),
    setPermissionMode: vi.fn((_key, mode) => mode ?? undefined),
    setPersona: vi.fn((_key, persona) => persona ?? undefined),
    getGatewayStatus: vi.fn(async () => ({})),
    listModels: vi.fn(async () => [
      {
        id: "openai/gpt-5.4",
        name: "GPT-5.4",
        provider: "openai",
        contextWindow: 128_000,
      },
    ]),
    goalGet: vi.fn(async () => ({ contract: null })),
  };
}

function createHarness(opts: {
  backendUrl?: string;
  cwd: string;
  initialMessages?: TuiMessageItem[];
  initialSessionKey?: string;
  reasoningEffort?: ReasoningEffort;
  isBusy?: boolean;
}) {
  const backend = createMockBackend(opts.backendUrl ?? "local embedded");
  const isEmbeddedBackend = backend.connection.url.includes("embedded");
  const promptQueue = new PromptQueueManager();
  const sessionLoop = new SessionLoopManager();

  const state = {
    sessionKey: opts.initialSessionKey ?? "agent:main:tui:11111111",
    sessionTitle: opts.initialSessionKey ?? "agent:main:tui:11111111",
    messages: [...(opts.initialMessages ?? [])] as TuiMessageItem[],
    activeModel: "openai/gpt-5.4",
    modelsList: [
      { id: "openai/gpt-5.4", name: "GPT-5.4", provider: "openai", contextWindow: 128_000 },
    ],
    reasoningEffort: (opts.reasoningEffort ?? "off") as ReasoningEffort,
    reasoningDisplayMode: "show" as ReasoningDisplayMode,
    permissionMode: "manual" as PermissionMode,
    approvalsMode: "manual" as ApprovalsPolicyMode,
    uiMode: "pro" as "basic" | "pro",
    toolsExpanded: false,
    showTimestamps: false,
    statusbarConfig: { enabled: true, battery: false, indicator: "unicode" } as TuiStatusbarConfig,
    footerEnabled: true,
    busyMode: "queue" as BusySubmitMode,
    autopruneMode: "off" as AutoPruneMode,
    voiceMode: "off" as VoiceUiMode,
    memoryApprovalEnabled: true,
    disabledTools: new Set<string>(),
    installedSkills: [
      {
        name: "release-notes",
        cmd: "/release-notes",
        desc: "Draft release notes from commits",
        source: "workspace",
      },
    ] as Array<{ name: string; cmd: string; desc: string; source: "bundled" | "workspace" }>,
    inputVal: "",
    modal: "none" as TuiModalName,
    diffString: "",
    isBusy: opts.isBusy ?? false,
    statusMsg: null as string | null,
    activeRunId: null as string | null,
    backgroundTasks: [] as BackgroundTaskEntry[],
    telemetryStats: {
      compactionsCount: 0,
      compactedTokensSaved: 0,
    } as ContextTelemetryStats,
    attachedImages: [] as TuiImageAttachment[],
    exited: false,
    redrawCount: 0,
    sentPrompts: [] as Array<{ prompt: string; displayText?: string }>,
    steeringPrompts: [] as string[],
    resumedSessionId: null as string | null,
    abortedCount: 0,
  };

  let freshSeq = 0;

  const ctx: SlashDispatchContext = {
    backend,
    isEmbeddedBackend,
    backendBadge: isEmbeddedBackend ? "Local" : "Gateway :18790 [Local]",
    get sessionKey() {
      return state.sessionKey;
    },
    setSessionKey: (k) => {
      state.sessionKey = k;
    },
    get sessionTitle() {
      return state.sessionTitle;
    },
    setSessionTitle: (t) => {
      state.sessionTitle = t;
    },
    get messages() {
      return state.messages;
    },
    setMessages: (updater) => {
      state.messages = typeof updater === "function" ? updater(state.messages) : updater;
    },
    appendMessage: (role, text) => {
      state.messages = [
        ...state.messages,
        { id: `m_${state.messages.length + 1}`, role, text, createdAt: Date.now() },
      ];
    },
    get activeModel() {
      return state.activeModel;
    },
    setActiveModel: (m) => {
      state.activeModel = m;
    },
    get modelsList() {
      return state.modelsList;
    },
    setModelsList: (models) => {
      state.modelsList = models.map((m) => ({
        ...m,
        contextWindow: m.contextWindow ?? 200_000,
      }));
    },
    get reasoningEffort() {
      return state.reasoningEffort;
    },
    setReasoningEffort: (e) => {
      state.reasoningEffort = e;
    },
    get reasoningDisplayMode() {
      return state.reasoningDisplayMode;
    },
    setReasoningDisplayMode: (d) => {
      state.reasoningDisplayMode = d;
    },
    get permissionMode() {
      return state.permissionMode;
    },
    syncPermissionMode: (mode) => {
      state.permissionMode = mode;
      backend.setPermissionMode(state.sessionKey, mode);
      void backend.patchSession({ key: state.sessionKey, permissionMode: mode });
    },
    get approvalsMode() {
      return state.approvalsMode;
    },
    setApprovalsMode: (m) => {
      state.approvalsMode = m;
    },
    get uiMode() {
      return state.uiMode;
    },
    setUiMode: (m) => {
      state.uiMode = m;
    },
    sandboxMode: "off",
    get toolsExpanded() {
      return state.toolsExpanded;
    },
    setToolsExpanded: (v) => {
      state.toolsExpanded = v;
    },
    get showTimestamps() {
      return state.showTimestamps;
    },
    setShowTimestamps: (v) => {
      state.showTimestamps = v;
    },
    get statusbarConfig() {
      return state.statusbarConfig;
    },
    setStatusbarConfig: (updater) => {
      state.statusbarConfig = updater(state.statusbarConfig);
    },
    get footerEnabled() {
      return state.footerEnabled;
    },
    setFooterEnabled: (v) => {
      state.footerEnabled = v;
    },
    get busyMode() {
      return state.busyMode;
    },
    setBusyMode: (m) => {
      state.busyMode = m;
    },
    get autopruneMode() {
      return state.autopruneMode;
    },
    setAutopruneMode: (m) => {
      state.autopruneMode = m;
    },
    get voiceMode() {
      return state.voiceMode;
    },
    setVoiceMode: (m) => {
      state.voiceMode = m;
    },
    get memoryApprovalEnabled() {
      return state.memoryApprovalEnabled;
    },
    setMemoryApprovalEnabled: (v) => {
      state.memoryApprovalEnabled = v;
    },
    get disabledTools() {
      return state.disabledTools;
    },
    setDisabledTools: (tools) => {
      state.disabledTools = tools;
    },
    get installedSkills() {
      return state.installedSkills;
    },
    setInstalledSkills: (skills) => {
      state.installedSkills = [...skills];
    },
    get inputVal() {
      return state.inputVal;
    },
    setInputVal: (t) => {
      state.inputVal = t;
    },
    setModal: (m) => {
      state.modal = m;
    },
    setSetupInitialProvider: () => {},
    setDiffString: (d) => {
      state.diffString = d;
    },
    get isBusy() {
      return state.isBusy;
    },
    setIsBusy: (b) => {
      state.isBusy = b;
    },
    setStatusMsg: (m) => {
      state.statusMsg = m;
    },
    setActiveRunId: (id) => {
      state.activeRunId = id;
    },
    abortActiveTurn: () => {
      state.abortedCount += 1;
      state.isBusy = false;
    },
    resumeSessionRecord: (id) => {
      state.resumedSessionId = id;
    },
    sendPromptText: async (prompt, sendOpts) => {
      state.sentPrompts.push({ prompt, displayText: sendOpts?.displayText });
    },
    enqueueSteeringPrompt: (prompt) => {
      state.steeringPrompts.push(prompt);
      const added = promptQueue.enqueue(prompt);
      if (added && promptQueue.size > 1) {
        promptQueue.move(promptQueue.size, 1);
      }
    },
    promptQueue,
    syncQueueCount: () => {},
    sessionLoop,
    syncLoopActive: () => {},
    onLoopTick: async (tick) => {
      state.sentPrompts.push({ prompt: tick.prompt, displayText: `[Loop #${tick.runNumber}]` });
    },
    get backgroundTasks() {
      return state.backgroundTasks;
    },
    addBackgroundTask: (task) => {
      state.backgroundTasks = [...state.backgroundTasks, task];
    },
    get telemetryStats() {
      return state.telemetryStats;
    },
    recordCompaction: (savedTokens) => {
      state.telemetryStats = {
        ...state.telemetryStats,
        compactionsCount: (state.telemetryStats.compactionsCount ?? 0) + 1,
        compactedTokensSaved: (state.telemetryStats.compactedTokensSaved ?? 0) + savedTokens,
      };
    },
    resetTelemetry: () => {
      state.telemetryStats = { compactionsCount: 0, compactedTokensSaved: 0 };
    },
    attachImage: (attachment) => {
      state.attachedImages.push(attachment);
    },
    clearPendingImages: () => {
      state.attachedImages = [];
    },
    triggerRedraw: () => {
      state.redrawCount += 1;
    },
    cwd: opts.cwd,
    exit: () => {
      state.exited = true;
    },
    createFreshSessionKey: () => {
      freshSeq += 1;
      return `agent:main:tui:aaaa000${freshSeq}`;
    },
  };

  return { backend, ctx, state, promptQueue, sessionLoop };
}

describe("slash-dispatch integration & Wave 2 CoreBlowApp wiring", () => {
  let tempDir: string;
  let workspaceDir: string;
  const originalEnv = { ...process.env };
  const originalSkin = getActiveSkin();
  const activeInstances: Array<{ unmount: () => void }> = [];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-slash-state-"));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-slash-ws-"));
    process.env.COREBLOW_STATE_DIR = tempDir;
    delete process.env.COREBLOW_CONFIG_PATH;
    clearRuntimeConfigSnapshot();
    clearConfigCache();
  });

  afterEach(() => {
    for (const inst of activeInstances) {
      inst.unmount();
    }
    activeInstances.length = 0;
    setActiveSkin(originalSkin);
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("forwards Gateway passthrough & unknown commands to Gateway, while guarding embedded mode", async () => {
    const gw = createHarness({ backendUrl: "ws://127.0.0.1:18790", cwd: workspaceDir });
    await dispatchSlashCommand("/fast on", gw.ctx);
    expect(gw.backend.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: gw.state.sessionKey,
        message: "/fast on",
        thinking: "off",
      }),
    );

    await dispatchSlashCommand("/custom-gateway-cmd arg1", gw.ctx);
    expect(gw.backend.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({ message: "/custom-gateway-cmd arg1" }),
    );

    const emb = createHarness({ backendUrl: "local embedded", cwd: workspaceDir });
    await dispatchSlashCommand("/fast on", emb.ctx);
    expect(emb.state.messages.at(-1)?.text).toContain("requires a connected CoreBlow Gateway");

    await dispatchSlashCommand("/definitely-not-a-command", emb.ctx);
    expect(emb.state.messages.at(-1)?.text).toContain(
      "Unknown slash command: /definitely-not-a-command",
    );

    // Installed skill executes via sendPromptText
    await dispatchSlashCommand("/release-notes v2.0", emb.ctx);
    expect(emb.state.sentPrompts.at(-1)?.prompt).toContain('Use skill "release-notes": v2.0');
  });

  it("handles /btw sending explicit thinking='off' and renders chat.side_result cleanly", async () => {
    const h = createHarness({ cwd: workspaceDir, reasoningEffort: "off" });
    await dispatchSlashCommand("/btw what port is gateway on?", h.ctx);

    expect(h.backend.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "/btw what port is gateway on?",
        thinking: "off",
      }),
    );

    const applied = applyChatSideResultMessage(
      h.state.messages,
      {
        kind: "btw",
        runId: "run_1",
        sessionKey: h.state.sessionKey,
        question: "what port is gateway on?",
        text: "Default Gateway port is 18790.",
      },
      h.state.sessionKey,
    );
    expect(applied.matched).toBe(true);
    expect(applied.messages.at(-1)?.role).toBe("assistant");
    expect(applied.messages.at(-1)?.text).toContain("Default Gateway port is 18790.");

    // Duplicate runId is ignored
    const deduped = applyChatSideResultMessage(
      applied.messages,
      {
        kind: "btw",
        runId: "run_1",
        sessionKey: h.state.sessionKey,
        question: "what port is gateway on?",
        text: "Default Gateway port is 18790.",
      },
      h.state.sessionKey,
    );
    expect(deduped.messages.length).toBe(applied.messages.length);

    // Mismatched sessionKey is ignored
    const wrongSession = applyChatSideResultMessage(
      applied.messages,
      {
        kind: "btw",
        runId: "run_other",
        sessionKey: "agent:main:tui:99999999",
        text: "Should not appear",
      },
      h.state.sessionKey,
    );
    expect(wrongSession.matched).toBe(false);
    expect(wrongSession.messages.length).toBe(applied.messages.length);
  });

  it("rotates session ID and applies optional title on /new [name], /reset, and /clear", async () => {
    const h = createHarness({ cwd: workspaceDir });
    const initialKey = h.state.sessionKey;

    await dispatchSlashCommand("/new Sprint Planning", h.ctx);
    expect(h.backend.resetSession).toHaveBeenCalledWith(initialKey, "new");
    expect(h.state.sessionKey).not.toBe(initialKey);
    expect(h.state.sessionKey).toMatch(/^agent:main:tui:[a-f0-9]{8}$/);
    expect(h.state.sessionTitle).toBe("Sprint Planning");
    expect(h.backend.patchSession).toHaveBeenCalledWith(
      expect.objectContaining({ key: h.state.sessionKey, label: "Sprint Planning" }),
    );
    expect(h.state.messages[0]?.text).toContain("Sprint Planning");

    const secondKey = h.state.sessionKey;
    await dispatchSlashCommand("/clear", h.ctx);
    expect(h.backend.resetSession).toHaveBeenCalledWith(secondKey, "reset");
    expect(h.state.sessionKey).not.toBe(secondKey);
  });

  it("enforces permissionMode across auto, acceptEdits, plan, and manual modes", async () => {
    const mutatingExec = { tool: "exec", command: "rm -rf dist", workdir: workspaceDir };
    const readOnlyExec = { tool: "exec", command: "git status", workdir: workspaceDir };
    const writeEdit = { tool: "write_file", command: "src/app.ts", workdir: workspaceDir };

    expect(
      evaluateEmbeddedExecPermission({
        permissionMode: "auto",
        approvalsMode: "manual",
        req: mutatingExec,
      }),
    ).toEqual({ action: "allow", decision: "allow_session" });

    const planBlocked = evaluateEmbeddedExecPermission({
      permissionMode: "plan",
      approvalsMode: "manual",
      req: mutatingExec,
    });
    expect(planBlocked.action).toBe("deny");
    expect(
      evaluateEmbeddedExecPermission({
        permissionMode: "plan",
        approvalsMode: "manual",
        req: readOnlyExec,
      }),
    ).toEqual({ action: "allow", decision: "allow_once" });

    expect(
      evaluateEmbeddedExecPermission({
        permissionMode: "acceptEdits",
        approvalsMode: "manual",
        req: writeEdit,
      }),
    ).toEqual({ action: "allow", decision: "allow_session" });
    expect(
      evaluateEmbeddedExecPermission({
        permissionMode: "acceptEdits",
        approvalsMode: "manual",
        req: mutatingExec,
      }),
    ).toEqual({ action: "prompt" });

    expect(
      evaluateEmbeddedExecPermission({
        permissionMode: "manual",
        approvalsMode: "manual",
        req: writeEdit,
      }),
    ).toEqual({ action: "prompt" });

    // /yolo and /plan sync permissionMode to backend
    const h = createHarness({ cwd: workspaceDir });
    await dispatchSlashCommand("/yolo", h.ctx);
    expect(h.state.permissionMode).toBe("auto");
    expect(h.backend.setPermissionMode).toHaveBeenCalledWith(h.state.sessionKey, "auto");

    await dispatchSlashCommand("/plan Refactor auth middleware", h.ctx);
    expect(h.state.permissionMode).toBe("plan");
    const planFile = path.join(workspaceDir, ".coreblow", "plans", "refactor-auth-middleware.md");
    expect(fs.existsSync(planFile)).toBe(true);
    expect(fs.readFileSync(planFile, "utf8")).toContain("Refactor auth middleware");
    expect(h.state.sentPrompts.at(-1)?.prompt).toContain("read-only");
  });

  it("handles all 4 /rewind modes (code, conversation, both, fork)", () => {
    clearUnifiedSessions();
    const checkpointDir = path.join(tempDir, "checkpoints");
    const targetFile = path.join(workspaceDir, "demo.ts");
    fs.writeFileSync(targetFile, "export const v = 1;\n", "utf8");

    const mgr = getCheckpointManager(checkpointDir);
    const sessionKey = "agent:main:tui:22222222";
    const cp = mgr.createCheckpoint(targetFile, "write_file", sessionKey);
    const cpTime = cp.createdAt;
    fs.writeFileSync(targetFile, "export const v = 2;\n", "utf8");

    const baseMessages: TuiMessageItem[] = [
      { id: "m1", role: "user", text: "first prompt", createdAt: cpTime - 2000 },
      { id: "m2", role: "assistant", text: "first reply", createdAt: cpTime - 1000 },
      { id: "m3", role: "user", text: "edit demo.ts", createdAt: cpTime + 50 },
      { id: "m4", role: "assistant", text: "edited demo.ts", createdAt: cpTime + 100 },
    ];

    // 1. conversation only — files untouched
    const convRes = executeRewindAction({
      checkpointId: cp.id,
      mode: "conversation",
      sessionKey,
      messages: baseMessages,
      checkpointDir,
      cwd: workspaceDir,
    });
    expect(convRes.ok).toBe(true);
    expect(convRes.nextMessages?.length).toBe(2);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("export const v = 2;\n");

    // 2. code only — restores file, no message truncation
    const codeRes = executeRewindAction({
      checkpointId: cp.id,
      mode: "code",
      sessionKey,
      messages: baseMessages,
      checkpointDir,
      cwd: workspaceDir,
    });
    expect(codeRes.ok).toBe(true);
    expect(codeRes.nextMessages).toBeUndefined();
    expect(fs.readFileSync(targetFile, "utf8")).toBe("export const v = 1;\n");

    // 3. both — restores file AND truncates conversation (using a fresh checkpoint)
    const cpBoth = mgr.createCheckpoint(targetFile, "write_file", sessionKey);
    fs.writeFileSync(targetFile, "export const v = 3;\n", "utf8");
    const bothMessages: TuiMessageItem[] = [
      { id: "m1", role: "user", text: "first prompt", createdAt: cpBoth.createdAt - 2000 },
      { id: "m2", role: "assistant", text: "first reply", createdAt: cpBoth.createdAt - 1000 },
      { id: "m3", role: "user", text: "edit demo.ts again", createdAt: cpBoth.createdAt + 50 },
      {
        id: "m4",
        role: "assistant",
        text: "edited demo.ts again",
        createdAt: cpBoth.createdAt + 100,
      },
    ];
    const bothRes = executeRewindAction({
      checkpointId: cpBoth.id,
      mode: "both",
      sessionKey,
      messages: bothMessages,
      checkpointDir,
      cwd: workspaceDir,
    });
    expect(bothRes.ok).toBe(true);
    expect(bothRes.nextMessages?.length).toBe(2);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("export const v = 1;\n");

    // 4. fork — forks session and switches to forked ID
    const cpFork = mgr.createCheckpoint(targetFile, "write_file", sessionKey);
    const forkMessages: TuiMessageItem[] = [
      { id: "m1", role: "user", text: "first prompt", createdAt: cpFork.createdAt - 2000 },
      { id: "m2", role: "assistant", text: "first reply", createdAt: cpFork.createdAt - 1000 },
      { id: "m3", role: "user", text: "fork point", createdAt: cpFork.createdAt + 50 },
      { id: "m4", role: "assistant", text: "after fork", createdAt: cpFork.createdAt + 100 },
    ];
    const forkRes = executeRewindAction({
      checkpointId: cpFork.id,
      mode: "fork",
      sessionKey,
      sessionTitle: "Main Work",
      messages: forkMessages,
      checkpointDir,
      cwd: workspaceDir,
    });
    expect(forkRes.ok).toBe(true);
    expect(forkRes.nextSessionKey).toBeTruthy();
    expect(forkRes.nextSessionKey).not.toBe(sessionKey);
    expect(forkRes.nextTitle).toContain("Main Work");
    expect(forkRes.nextMessages?.length).toBe(2);
  });

  it("supports /compact preview, focus, telemetry tracking for /context, and Gateway sync", async () => {
    const longMessages: TuiMessageItem[] = [];
    for (let i = 1; i <= 14; i += 1) {
      longMessages.push({
        id: `u_${i}`,
        role: "user",
        text:
          i === 3
            ? "Fix oauth token refresh bug in src/auth/token.ts"
            : `User message #${i} with filler text`,
      });
      longMessages.push({
        id: `a_${i}`,
        role: "assistant",
        text: `Assistant response #${i} with details and explanation`,
      });
    }

    const gw = createHarness({
      backendUrl: "ws://127.0.0.1:18790",
      cwd: workspaceDir,
      initialMessages: longMessages,
    });

    // Preview does not mutate messages or forward to Gateway
    await dispatchSlashCommand("/compact focus oauth --preview", gw.ctx);
    expect(gw.state.messages.length).toBe(longMessages.length + 1);
    expect(gw.state.messages.at(-1)?.text).toContain("Compaction Preview");
    expect(gw.backend.sendChat).not.toHaveBeenCalled();

    // Real compaction reduces history, records stats, and forwards to Gateway
    await dispatchSlashCommand("/compress focus oauth here 2", gw.ctx);
    expect(gw.state.messages.length).toBeLessThan(longMessages.length);
    expect(gw.state.telemetryStats.compactionsCount).toBe(1);
    expect(gw.backend.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({ message: "/compact focus oauth here 2" }),
    );

    // /context all shows compression stats
    await dispatchSlashCommand("/ctx all", gw.ctx);
    expect(gw.state.messages.at(-1)?.text).toContain("1 compaction(s)");
  });

  it("handles /effort off, --global persistence, display modes, and /model <arg>", async () => {
    const h = createHarness({ cwd: workspaceDir, reasoningEffort: "high" });

    await dispatchSlashCommand("/effort off", h.ctx);
    expect(h.state.reasoningEffort).toBe("off");
    expect(h.backend.patchSession).toHaveBeenCalledWith({
      key: h.state.sessionKey,
      thinkingLevel: "off",
    });

    await dispatchSlashCommand("/effort max --global", h.ctx);
    expect(h.state.reasoningEffort).toBe("max");
    const saved = JSON.parse(fs.readFileSync(path.join(tempDir, "coreblow.json"), "utf8")) as {
      agents?: { defaults?: { thinkingDefault?: string } };
    };
    expect(saved.agents?.defaults?.thinkingDefault).toBe("xhigh");

    await dispatchSlashCommand("/reasoning clamp", h.ctx);
    expect(h.state.reasoningDisplayMode).toBe("clamp");

    // Direct /model <arg> without opening modal
    await dispatchSlashCommand("/model anthropic/claude-3-7-sonnet --session", h.ctx);
    expect(h.state.modal).toBe("none");
    expect(h.state.activeModel).toBe("anthropic/claude-3-7-sonnet");
    expect(h.backend.patchSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "anthropic/claude-3-7-sonnet" }),
    );

    // Bare /model opens modal
    await dispatchSlashCommand("/model", h.ctx);
    expect(h.state.modal).toBe("model");
  });

  it("handles /help <filter|page|skills>, /exit --delete, /queue, /steer, /loop, and UI/tool toggles", async () => {
    const h = createHarness({
      cwd: workspaceDir,
      initialMessages: [
        { id: "u1", role: "user", text: "hi" },
        { id: "a1", role: "assistant", text: "first answer" },
        { id: "u2", role: "user", text: "more" },
        { id: "a2", role: "assistant", text: "second answer" },
      ],
    });

    // /help bare (structured HelpView doc), filter, & skills
    await dispatchSlashCommand("/help", h.ctx);
    expect(h.state.messages.at(-1)?.helpDoc?.mode).toBe("all");
    expect(h.state.messages.at(-1)?.helpDoc?.sections).toHaveLength(7);
    await dispatchSlashCommand("/help rewind", h.ctx);
    expect(h.state.messages.at(-1)?.helpDoc?.mode).toBe("filter");
    expect(h.state.messages.at(-1)?.text).toContain("/rewind");
    await dispatchSlashCommand("/help skills", h.ctx);
    expect(h.state.messages.at(-1)?.helpDoc?.mode).toBe("skills");
    expect(h.state.messages.at(-1)?.text).toContain("/release-notes");

    // /queue CRUD
    await dispatchSlashCommand("/q run tests", h.ctx);
    await dispatchSlashCommand("/q update docs", h.ctx);
    expect(h.promptQueue.size).toBe(2);
    await dispatchSlashCommand("/q move 2 1", h.ctx);
    expect(h.promptQueue.peek()?.prompt).toBe("update docs");
    await dispatchSlashCommand("/q rm 2", h.ctx);
    expect(h.promptQueue.size).toBe(1);

    // /steer while busy queues at front
    h.state.isBusy = true;
    await dispatchSlashCommand("/steer focus on unit tests first", h.ctx);
    expect(h.promptQueue.peek()?.prompt).toBe("focus on unit tests first");
    h.state.isBusy = false;

    // /loop lifecycle + cleanup
    await dispatchSlashCommand("/loop 10m check CI --times 2 --later", h.ctx);
    expect(h.sessionLoop.getStatus().active).toBe(true);
    await dispatchSlashCommand("/loop pause", h.ctx);
    expect(h.sessionLoop.getStatus().paused).toBe(true);
    await dispatchSlashCommand("/loop resume", h.ctx);
    expect(h.sessionLoop.getStatus().paused).toBe(false);
    await dispatchSlashCommand("/loop stop", h.ctx);
    expect(h.sessionLoop.getStatus().active).toBe(false);

    // UI toggles: /skin, /timestamps, /statusbar, /footer, /busy, /autoprune, /voice, /verbose, /palette, /redraw
    await dispatchSlashCommand("/skin ocean", h.ctx);
    expect(getActiveSkin()).toBe("ocean");
    await dispatchSlashCommand("/ts on", h.ctx);
    expect(h.state.showTimestamps).toBe(true);
    await dispatchSlashCommand("/sb battery on", h.ctx);
    expect(h.state.statusbarConfig.battery).toBe(true);
    await dispatchSlashCommand("/footer off", h.ctx);
    expect(h.state.footerEnabled).toBe(false);
    await dispatchSlashCommand("/busy interrupt", h.ctx);
    expect(h.state.busyMode).toBe("interrupt");
    await dispatchSlashCommand("/autoprune later", h.ctx);
    expect(h.state.autopruneMode).toBe("later");
    await dispatchSlashCommand("/voice tts", h.ctx);
    expect(h.state.voiceMode).toBe("tts");
    await dispatchSlashCommand("/verbose all", h.ctx);
    expect(h.state.toolsExpanded).toBe(true);
    await dispatchSlashCommand("/palette", h.ctx);
    expect(h.state.modal).toBe("palette");
    await dispatchSlashCommand("/redraw", h.ctx);
    expect(h.state.redrawCount).toBe(1);

    // /personality, /tools, /toolsets, /bg, /agents, /goal, /save html redact, /history, /undo
    await dispatchSlashCommand("/personality coder", h.ctx);
    expect(h.backend.setPersona).toHaveBeenCalledWith(h.state.sessionKey, "coder");
    await dispatchSlashCommand("/tools disable exec", h.ctx);
    expect(h.state.disabledTools.has("exec")).toBe(true);
    await dispatchSlashCommand("/toolsets coding", h.ctx);
    expect(h.state.messages.at(-1)?.text).toContain("Toolset Profile: coding");
    await dispatchSlashCommand("/bg run full lint", h.ctx);
    expect(h.state.backgroundTasks.length).toBe(1);
    await dispatchSlashCommand("/agents", h.ctx);
    expect(h.state.messages.at(-1)?.text).toContain("Background Tasks (1)");
    await dispatchSlashCommand("/goal status", h.ctx);
    expect(h.state.messages.at(-1)?.text).toContain("No active or recent /goal contract");
    await dispatchSlashCommand("/save html transcript.html redact", h.ctx);
    expect(fs.existsSync(path.join(workspaceDir, "transcript.html"))).toBe(true);

    // /exit --delete removes session record and calls exit
    upsertUnifiedSession({
      id: h.state.sessionKey,
      title: "Temp Session",
      surface: "cli",
      messages: [],
    });
    expect(getUnifiedSession(h.state.sessionKey)).toBeDefined();
    await dispatchSlashCommand("/exit --delete", h.ctx);
    expect(getUnifiedSession(h.state.sessionKey)).toBeUndefined();
    expect(h.backend.resetSession).toHaveBeenCalledWith(h.state.sessionKey, "reset");
    expect(h.state.exited).toBe(true);
  });

  it("formats timestamps, pending image attachments, approval steering prompts, and plan artifacts", () => {
    expect(formatMessageTimestamp(new Date(2026, 0, 1, 9, 5).getTime())).toBe("[09:05]");

    const block = formatPendingImagesBlock([
      {
        path: "/tmp/screenshot.png",
        mimeType: "image/png",
        sizeBytes: 2048,
        source: "clipboard",
        temporary: true,
      },
    ]);
    expect(block).toContain("[Attached Image: screenshot.png");
    expect(block).toContain("mime=image/png");

    const steering = formatApprovalSteeringPrompt({
      tool: "exec",
      target: "npm test",
      decision: "deny",
      comment: "Run pnpm vitest on auth.test.ts only",
    });
    expect(steering).toContain("denied");
    expect(steering).toContain("Run pnpm vitest on auth.test.ts only");

    const plan = writePlanArtifact({ task: "Add OAuth2 PKCE", cwd: workspaceDir });
    expect(plan.ok).toBe(true);
    expect(plan.relativePath).toBe(path.join(".coreblow", "plans", "add-oauth2-pkce.md"));
  });

  it("renders /btw side_result, Ctrl+K CommandPaletteModal, and Up/Down history in CoreBlowApp", async () => {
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
    stdout.columns = 120;
    stdout.rows = 36;
    stdout.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

    const backend = createMockBackend("local embedded");
    const instance = render(
      React.createElement(CoreBlowApp, {
        backend,
        opts: { session: "agent:main:tui:cafebabe" },
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );
    activeInstances.push(instance);

    const send = async (data: string, waitMs = 45) => {
      stdin.write(data);
      await new Promise((r) => setTimeout(r, waitMs));
    };

    await new Promise((r) => setTimeout(r, 40));

    // Submit /btw and emit chat.side_result
    await send("/btw quick check");
    await send("\r", 60);
    backend.onEvent?.({
      event: "chat.side_result",
      payload: {
        kind: "btw",
        runId: "run_1",
        sessionKey: "agent:main:tui:cafebabe",
        question: "quick check",
        text: "Side answer rendered visibly!",
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(chunks.join("")).toContain("Side answer rendered visibly!");

    // Press Up arrow to recall previous submitted command from InputHistoryRing
    await send("\x1b[A", 50);
    expect(chunks.join("")).toContain("/btw quick check");

    // Clear input with Ctrl+C then open CommandPaletteModal with Ctrl+K
    await send("\x03", 40);
    await send("\x0b", 60);
    expect(chunks.join("")).toContain("CoreBlow Command Palette");
  });

  it("handles /skills modal, search, inspect, install hot-reload, pending, tap, and /skill invocation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-slash-skills-"));
    try {
      const harness = createHarness({ cwd: tmpDir });
      harness.state.installedSkills = [
        { name: "github", cmd: "/github", desc: "GitHub workflows", source: "bundled" },
      ];
      let lastSkillsTab: string | undefined;
      const setInstalledSkillsSpy = vi.fn(harness.ctx.setInstalledSkills);
      const ctx: SlashDispatchContext = {
        ...harness.ctx,
        setInstalledSkills: setInstalledSkillsSpy,
        setSkillsInitialTab: (tab) => {
          lastSkillsTab = tab;
        },
        skillsDeps: {
          searchCoreHub: vi.fn(async () => [
            {
              score: 10,
              slug: "docker-ops",
              displayName: "Docker Ops",
              summary: "Container debugging",
              version: "1.1.0",
              tapName: "corehub",
            },
          ]),
          inspectCoreHub: vi.fn(async () => ({
            ok: true as const,
            slug: "docker-ops",
            version: "1.1.0",
            detail: {
              skill: { slug: "docker-ops", displayName: "Docker Ops", createdAt: 1, updatedAt: 2 },
              latestVersion: { version: "1.1.0", createdAt: 2 },
            },
            readmeExcerpt: "# Docker Ops\nInspect containers.",
            files: ["SKILL.md"],
            scanSummary: { scannedFiles: 1, critical: 0, warn: 0, info: 0, findings: [] },
            alreadyInstalled: false,
            installedVersion: null,
          })),
          installCoreHub: vi.fn(async () => ({
            ok: true as const,
            slug: "docker-ops",
            version: "1.1.0",
            targetDir: path.join(tmpDir, "skills", "docker-ops"),
            detail: {
              skill: { slug: "docker-ops", displayName: "Docker Ops", createdAt: 1, updatedAt: 2 },
              latestVersion: { version: "1.1.0", createdAt: 2 },
            },
            scanSummary: { scannedFiles: 1, critical: 0, warn: 0, info: 0, findings: [] },
          })),
          restoreBundled: vi.fn(async () => ({
            ok: true as const,
            slug: "github",
            targetDir: path.join(tmpDir, "state", "skills", "github"),
            sha256: "abc123",
          })),
          listPending: vi.fn(async () => []),
          listTaps: vi.fn(async () => []),
        },
      };

      // Bare /skills opens modal on installed tab
      await dispatchSlashCommand("/skills", ctx);
      expect(harness.state.modal).toBe("skills");
      expect(lastSkillsTab).toBe("installed");

      // /skills browse opens modal on corehub tab
      await dispatchSlashCommand("/skills browse", ctx);
      expect(lastSkillsTab).toBe("corehub");

      // /skills search combines local + CoreHub results
      await dispatchSlashCommand("/skills search docker", ctx);
      expect(harness.state.messages.at(-1)?.text).toContain("Available on CoreHub");
      expect(harness.state.messages.at(-1)?.text).toContain("docker-ops");

      // /skills inspect shows AST verdict and SKILL.md preview
      await dispatchSlashCommand("/skills inspect docker-ops", ctx);
      expect(harness.state.messages.at(-1)?.text).toContain("CLEAN");
      expect(harness.state.messages.at(-1)?.text).toContain("Inspect containers.");

      // /skills install triggers immediate setInstalledSkills hot-reload
      setInstalledSkillsSpy.mockClear();
      await dispatchSlashCommand("/skills install docker-ops", ctx);
      expect(setInstalledSkillsSpy).toHaveBeenCalledTimes(1);
      expect(harness.state.messages.at(-1)?.text).toContain('Installed "docker-ops"@1.1.0');

      // /skills reset github --restore triggers restore + hot-reload
      setInstalledSkillsSpy.mockClear();
      await dispatchSlashCommand("/skills reset github --restore", ctx);
      expect(setInstalledSkillsSpy).toHaveBeenCalledTimes(1);
      expect(harness.state.messages.at(-1)?.text).toContain('Restored bundled skill "github"');

      // /skills tap list displays built-in CoreHub
      await dispatchSlashCommand("/skills tap list", ctx);
      expect(harness.state.messages.at(-1)?.text).toContain("corehub (built-in)");

      // /skill github invokes installed skill directly
      await dispatchSlashCommand("/skill github triage open PRs", ctx);
      expect(harness.state.sentPrompts.at(-1)?.prompt).toContain(
        'Execute the installed CoreBlow skill "github"',
      );
      expect(harness.state.sentPrompts.at(-1)?.displayText).toBe("/skill github triage open PRs");

      // /skill unknown-skill suggests CoreHub inspect/install
      await dispatchSlashCommand("/skill docker-ops check logs", ctx);
      expect(harness.state.messages.at(-1)?.role).toBe("error");
      expect(harness.state.messages.at(-1)?.text).toContain("/skills install docker-ops");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
