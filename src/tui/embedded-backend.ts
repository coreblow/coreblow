import { randomUUID } from "node:crypto";
import { agentCommandFromIngress } from "../agents/agent-command.js";
import type { AgentStreamParams } from "../agents/command/types.js";
import { PersonaEngine } from "../agents/persona-engine.js";
import {
  maybeEvaluateGoalContinuation,
  type GoalContinuationDecision,
} from "../auto-reply/reply/goal-continuation.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import type { SessionsPatchParams, SessionsPatchResult } from "../gateway/protocol/index.js";
import { onAgentEvent, type AgentEventPayload } from "../infra/agent-events.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import { defaultRuntime } from "../runtime.js";
import { VERSION } from "../version.js";
import type {
  ChatSendOptions,
  GoalContractSummary,
  GoalDraftSummary,
  TuiAgentsList,
  TuiBackend,
  TuiEvent,
  TuiModelChoice,
  TuiSessionList,
} from "./tui-backend.js";

export type EmbeddedPermissionMode = "manual" | "acceptEdits" | "plan" | "auto";

export type EmbeddedSessionState = {
  sessionId: string;
  model?: string;
  modelProvider?: string;
  thinkingLevel?: string;
  verboseLevel?: string;
  reasoningLevel?: string;
  fastMode?: boolean;
  label?: string;
  permissionMode?: EmbeddedPermissionMode;
  persona?: string;
  resetEpoch: number;
  updatedAt: number;
};

export type EmbeddedSessionPatchParams = SessionsPatchParams & {
  permissionMode?: EmbeddedPermissionMode | null;
  persona?: string | null;
};

export type EmbeddedSessionResetResult = {
  ok: true;
  key: string;
  reason: "new" | "reset";
  sessionId: string;
  resetEpoch: number;
  entry: {
    sessionId: string;
    updatedAt: number;
  };
};

export type EmbeddedGoalContinuationEvaluator = (
  params: Parameters<typeof maybeEvaluateGoalContinuation>[0],
) => Promise<GoalContinuationDecision>;

export type EmbeddedTuiBackendOptions = {
  maxGoalContinuationsPerTurn?: number;
  goalContinuationEvaluator?: EmbeddedGoalContinuationEvaluator;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  goalsDbPath?: string;
};

const DEFAULT_MAX_GOAL_CONTINUATIONS_PER_TURN = 20;

const PLAN_MODE_SYSTEM_PROMPT =
  "[Permission mode: plan] Stay strictly read-only. Inspect files and propose a clear plan, but do not edit files or execute state-mutating commands until plan mode is exited.";

type LocalRunState = {
  sessionKey: string;
  controller: AbortController;
  buffer: string;
  isBtw: boolean;
  question?: string;
  finalSent: boolean;
};

type ActiveGoalLoopState = {
  rootRunId: string;
  currentRunId: string;
  controller: AbortController;
};

type SingleTurnResult =
  | { ok: true; aborted: boolean; payloads: ReplyPayload[]; text: string }
  | { ok: false };

const silentRuntime = {
  log: (..._args: unknown[]) => undefined,
  error: (..._args: unknown[]) => undefined,
  exit: (code: number): never => {
    throw new Error(`embedded tui runtime exit ${String(code)}`);
  },
};

function resolveBtwQuestion(message: string): string | undefined {
  const match = /^\/(?:btw|side)(?::|\s)+(.*)$/i.exec(message.trim());
  const question = match?.[1]?.trim();
  return question ? question : undefined;
}

function payloadText(parts: unknown): string {
  if (!Array.isArray(parts)) {
    return "";
  }
  return parts
    .map((part) => {
      if (!part || typeof part !== "object") {
        return "";
      }
      const payload = part as { text?: unknown };
      return typeof payload.text === "string" ? payload.text.trim() : "";
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

function extractReplyPayloads(rawPayloads: unknown, fallbackText: string): ReplyPayload[] {
  if (Array.isArray(rawPayloads)) {
    const normalized: ReplyPayload[] = [];
    for (const part of rawPayloads) {
      if (part && typeof part === "object") {
        const candidate = part as { text?: unknown };
        if (typeof candidate.text === "string") {
          normalized.push({ text: candidate.text });
        }
      }
    }
    if (normalized.length > 0) {
      return normalized;
    }
  }
  return fallbackText ? [{ text: fallbackText }] : [];
}

function timeoutSecondsFromMs(timeoutMs?: number): string | undefined {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return undefined;
  }
  return String(Math.max(0, Math.ceil(timeoutMs / 1000)));
}

function buildAssistantMessage(text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  };
}

function resolveDeltaPayload(text: string, previousText: string | undefined) {
  if (previousText === undefined) {
    return { deltaText: text };
  }
  if (!text.startsWith(previousText)) {
    return { deltaText: text, replace: true as const };
  }
  return { deltaText: text.slice(previousText.length) };
}

function splitModelProviderAndId(rawModel: string): {
  modelProvider?: string;
  modelId: string;
} {
  const slashIdx = rawModel.indexOf("/");
  if (slashIdx <= 0 || slashIdx === rawModel.length - 1) {
    return { modelId: rawModel };
  }
  return {
    modelProvider: rawModel.slice(0, slashIdx).trim(),
    modelId: rawModel.slice(slashIdx + 1).trim(),
  };
}

export class EmbeddedTuiBackend implements TuiBackend {
  readonly connection = { url: "local embedded" };
  startupNotice?: string;

  onEvent?: (evt: TuiEvent) => void;
  onConnected?: () => void;
  onDisconnected?: (reason: string) => void;
  onGap?: (info: { expected: number; received: number }) => void;

  private readonly options: EmbeddedTuiBackendOptions;
  private readonly personaEngine = new PersonaEngine();
  private readonly sessionStates = new Map<string, EmbeddedSessionState>();
  private readonly runs = new Map<string, LocalRunState>();
  private readonly activeGoalLoops = new Map<string, ActiveGoalLoopState>();
  private unsubscribe?: () => void;
  private stopped = false;
  private previousRuntimeLog?: typeof defaultRuntime.log;
  private previousRuntimeError?: typeof defaultRuntime.error;

  constructor(options: EmbeddedTuiBackendOptions = {}) {
    this.options = options;
  }

  isConnected(): boolean {
    return Boolean(this.unsubscribe);
  }

  start() {
    if (this.unsubscribe) {
      return;
    }
    this.stopped = false;
    setEmbeddedMode(true);
    this.previousRuntimeLog = defaultRuntime.log;
    this.previousRuntimeError = defaultRuntime.error;
    defaultRuntime.log = silentRuntime.log;
    defaultRuntime.error = silentRuntime.error;
    this.unsubscribe = onAgentEvent((evt) => {
      this.handleAgentEvent(evt);
    });
    queueMicrotask(() => {
      this.onConnected?.();
    });
  }

  stop() {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const loop of this.activeGoalLoops.values()) {
      loop.controller.abort();
    }
    this.activeGoalLoops.clear();
    for (const run of this.runs.values()) {
      run.controller.abort();
    }
    this.runs.clear();
    defaultRuntime.log = this.previousRuntimeLog ?? defaultRuntime.log;
    defaultRuntime.error = this.previousRuntimeError ?? defaultRuntime.error;
    this.previousRuntimeLog = undefined;
    this.previousRuntimeError = undefined;
    setEmbeddedMode(false);
  }

  getSessionState(sessionKey: string): Readonly<EmbeddedSessionState> | undefined {
    const state = this.sessionStates.get(sessionKey);
    return state ? { ...state } : undefined;
  }

  getPermissionMode(sessionKey: string): EmbeddedPermissionMode | undefined {
    return this.sessionStates.get(sessionKey)?.permissionMode;
  }

  setPermissionMode(
    sessionKey: string,
    mode: EmbeddedPermissionMode | null,
  ): EmbeddedPermissionMode | undefined {
    const state = this.ensureSessionState(sessionKey);
    if (mode === null) {
      delete state.permissionMode;
    } else {
      state.permissionMode = mode;
    }
    state.updatedAt = Date.now();
    return state.permissionMode;
  }

  getPersona(sessionKey: string): string | undefined {
    return this.sessionStates.get(sessionKey)?.persona;
  }

  setPersona(sessionKey: string, persona: string | null): string | undefined {
    const state = this.ensureSessionState(sessionKey);
    if (persona === null) {
      delete state.persona;
    } else {
      const trimmed = persona.trim();
      if (!trimmed) {
        delete state.persona;
      } else {
        state.persona = trimmed;
      }
    }
    state.updatedAt = Date.now();
    return state.persona;
  }

  async sendChat(opts: ChatSendOptions): Promise<{ runId: string }> {
    const runId = opts.runId ?? randomUUID();
    const question = resolveBtwQuestion(opts.message);
    const controller = new AbortController();
    this.runs.set(runId, {
      sessionKey: opts.sessionKey,
      controller,
      buffer: "",
      isBtw: Boolean(question),
      question,
      finalSent: false,
    });

    void this.runTurnWithGoalLoop({
      runId,
      sessionKey: opts.sessionKey,
      sessionId: opts.sessionId ?? undefined,
      message: opts.message,
      thinking: opts.thinking,
      deliver: opts.deliver,
      timeoutMs: opts.timeoutMs,
      controller,
    });

    return { runId };
  }

  async abortChat(opts: { sessionKey: string; runId: string }) {
    let aborted = false;
    const run = this.runs.get(opts.runId);
    if (run && run.sessionKey === opts.sessionKey) {
      run.controller.abort();
      aborted = true;
    }
    const loop = this.activeGoalLoops.get(opts.sessionKey);
    if (loop && (loop.rootRunId === opts.runId || loop.currentRunId === opts.runId)) {
      loop.controller.abort();
      const activeStep = this.runs.get(loop.currentRunId);
      if (activeStep && activeStep.sessionKey === opts.sessionKey) {
        activeStep.controller.abort();
      }
      aborted = true;
    }
    return { ok: true, aborted };
  }

  async loadHistory(opts: { sessionKey: string; limit?: number }) {
    const state = this.sessionStates.get(opts.sessionKey);
    const lookupKey = state && state.resetEpoch > 0 ? state.sessionId : opts.sessionKey;
    try {
      const { getSqliteSession, isSqliteAvailable } =
        await import("../sessions/sqlite-session-store.js");
      let session = isSqliteAvailable() ? getSqliteSession(lookupKey) : undefined;
      if (!session) {
        const { getUnifiedSession } = await import("../sessions/unified-session-store.js");
        session = getUnifiedSession(lookupKey);
      }
      if (session && Array.isArray(session.messages)) {
        const messages = session.messages.map((m) => ({
          role: m.role,
          content: [{ type: "text", text: m.content }],
          timestamp: m.createdAt || Date.now(),
        }));
        return { messages: messages.slice(-(opts.limit ?? 200)) };
      }
    } catch {
      // Best-effort load from local session store
    }
    return { messages: [] };
  }

  async listSessions(opts?: { limit?: number }): Promise<TuiSessionList> {
    try {
      const { listSqliteSessions, isSqliteAvailable } =
        await import("../sessions/sqlite-session-store.js");
      let sessions = isSqliteAvailable() ? listSqliteSessions({ limit: opts?.limit ?? 50 }) : [];
      if (sessions.length === 0) {
        const { listUnifiedSessions } = await import("../sessions/unified-session-store.js");
        sessions = listUnifiedSessions({ limit: opts?.limit ?? 50 });
      }
      return {
        ts: Date.now(),
        path: "local embedded",
        count: sessions.length,
        sessions: sessions.map((s) => ({
          key: s.id,
          sessionId: s.id,
          updatedAt: s.updatedAt || s.createdAt,
          model: s.model,
          derivedTitle: s.title,
          lastMessagePreview:
            s.messages && s.messages.length > 0
              ? s.messages[s.messages.length - 1]?.content?.slice(0, 80)
              : undefined,
        })),
      };
    } catch {
      return {
        ts: Date.now(),
        path: "local embedded",
        count: 0,
        sessions: [],
      };
    }
  }

  async listAgents(): Promise<TuiAgentsList> {
    return {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "main" }],
    };
  }

  async patchSession(opts: EmbeddedSessionPatchParams): Promise<SessionsPatchResult> {
    const state = this.ensureSessionState(opts.key);

    if (opts.model === null) {
      delete state.model;
      delete state.modelProvider;
    } else if (typeof opts.model === "string") {
      const trimmed = opts.model.trim();
      if (!trimmed) {
        delete state.model;
        delete state.modelProvider;
      } else {
        state.model = trimmed;
        const parsed = splitModelProviderAndId(trimmed);
        if (parsed.modelProvider) {
          state.modelProvider = parsed.modelProvider;
        } else {
          delete state.modelProvider;
        }
      }
    }

    if (opts.thinkingLevel === null) {
      delete state.thinkingLevel;
    } else if (typeof opts.thinkingLevel === "string") {
      const trimmed = opts.thinkingLevel.trim().toLowerCase();
      if (!trimmed) {
        delete state.thinkingLevel;
      } else {
        state.thinkingLevel = trimmed;
      }
    }

    if (opts.verboseLevel === null) {
      delete state.verboseLevel;
    } else if (typeof opts.verboseLevel === "string") {
      const trimmed = opts.verboseLevel.trim().toLowerCase();
      if (!trimmed) {
        delete state.verboseLevel;
      } else {
        state.verboseLevel = trimmed;
      }
    }

    if (opts.reasoningLevel === null) {
      delete state.reasoningLevel;
    } else if (typeof opts.reasoningLevel === "string") {
      const trimmed = opts.reasoningLevel.trim().toLowerCase();
      if (!trimmed) {
        delete state.reasoningLevel;
      } else {
        state.reasoningLevel = trimmed;
      }
    }

    if (opts.fastMode === null) {
      delete state.fastMode;
    } else if (typeof opts.fastMode === "boolean") {
      state.fastMode = opts.fastMode;
    }

    if (opts.label === null) {
      delete state.label;
    } else if (typeof opts.label === "string") {
      const trimmed = opts.label.trim();
      if (!trimmed) {
        delete state.label;
      } else {
        state.label = trimmed;
      }
    }

    if (opts.permissionMode === null) {
      delete state.permissionMode;
    } else if (opts.permissionMode !== undefined) {
      state.permissionMode = opts.permissionMode;
    }

    if (opts.persona === null) {
      delete state.persona;
    } else if (typeof opts.persona === "string") {
      const trimmed = opts.persona.trim();
      if (!trimmed) {
        delete state.persona;
      } else {
        state.persona = trimmed;
      }
    }

    state.updatedAt = Date.now();

    const parsedModel = state.model ? splitModelProviderAndId(state.model) : undefined;
    const entry: SessionsPatchResult["entry"] = {
      sessionId: state.sessionId,
      updatedAt: state.updatedAt,
      ...(state.label ? { label: state.label } : {}),
      ...(state.thinkingLevel ? { thinkingLevel: state.thinkingLevel } : {}),
      ...(state.verboseLevel ? { verboseLevel: state.verboseLevel } : {}),
      ...(state.reasoningLevel ? { reasoningLevel: state.reasoningLevel } : {}),
      ...(state.fastMode !== undefined ? { fastMode: state.fastMode } : {}),
      ...(state.modelProvider
        ? { modelProvider: state.modelProvider, providerOverride: state.modelProvider }
        : {}),
      ...(parsedModel ? { model: parsedModel.modelId, modelOverride: state.model } : {}),
    };

    return {
      ok: true as const,
      path: "local embedded",
      key: opts.key,
      entry,
      ...(parsedModel
        ? {
            resolved: {
              ...(state.modelProvider ? { modelProvider: state.modelProvider } : {}),
              model: parsedModel.modelId,
            },
          }
        : {}),
    };
  }

  async resetSession(
    key: string,
    reason: "new" | "reset" = "reset",
  ): Promise<EmbeddedSessionResetResult> {
    const activeLoop = this.activeGoalLoops.get(key);
    if (activeLoop) {
      activeLoop.controller.abort();
      this.activeGoalLoops.delete(key);
    }
    for (const run of this.runs.values()) {
      if (run.sessionKey === key) {
        run.controller.abort();
      }
    }

    const previous = this.sessionStates.get(key);
    const previousSessionId = previous?.sessionId;
    const nextEpoch = (previous?.resetEpoch ?? 0) + 1;
    const nextSessionId = randomUUID();
    const updatedAt = Date.now();

    const nextState: EmbeddedSessionState = {
      ...previous,
      sessionId: nextSessionId,
      resetEpoch: nextEpoch,
      updatedAt,
    };
    if (reason === "new") {
      delete nextState.label;
    }
    this.sessionStates.set(key, nextState);

    try {
      const { deleteUnifiedSession } = await import("../sessions/unified-session-store.js");
      deleteUnifiedSession(key);
      if (reason === "reset" && previousSessionId && previousSessionId !== key) {
        deleteUnifiedSession(previousSessionId);
      }
    } catch {
      // Best-effort cleanup of local session store
    }

    return {
      ok: true as const,
      key,
      reason,
      sessionId: nextSessionId,
      resetEpoch: nextEpoch,
      entry: {
        sessionId: nextSessionId,
        updatedAt,
      },
    };
  }

  async getStatus(): Promise<unknown> {
    return {
      runtimeVersion: VERSION,
      mode: "embedded",
      providerSummary: [
        "Local Embedded CoreBlow ReAct engine",
        `Active workspace: ${process.cwd()}`,
      ],
    };
  }

  async getGatewayStatus(): Promise<unknown> {
    return this.getStatus();
  }

  private async withGoalStore<T>(
    fn: (store: import("../agents/goals/index.js").GoalContractStore) => T,
  ): Promise<T> {
    const { GoalContractStore } = await import("../agents/goals/index.js");
    const store = new GoalContractStore(this.options.env, this.options.goalsDbPath);
    try {
      return fn(store);
    } finally {
      store.close();
    }
  }

  async goalGet(opts: {
    sessionId: string;
    id?: string;
  }): Promise<{ contract: GoalContractSummary | null }> {
    const id = typeof opts.id === "string" ? opts.id.trim() : "";
    const sessionId = typeof opts.sessionId === "string" ? opts.sessionId.trim() : "";
    return this.withGoalStore((store) => ({
      contract: id ? store.getById(id) : sessionId ? store.getLatestForSession(sessionId) : null,
    }));
  }

  async goalDraft(opts: { objective: string }): Promise<GoalDraftSummary> {
    const objective = typeof opts.objective === "string" ? opts.objective.trim() : "";
    if (!objective) {
      throw new Error("objective required");
    }
    const { draftGoalContractText } = await import("../agents/goals/index.js");
    return draftGoalContractText(objective);
  }

  async goalSet(opts: {
    sessionId: string;
    objective: string;
    acceptanceCriteria?: string[];
    gateCommands?: string[];
    maxIterations?: number;
  }): Promise<{ contract: GoalContractSummary }> {
    const sessionId = typeof opts.sessionId === "string" ? opts.sessionId.trim() : "main";
    const objective = typeof opts.objective === "string" ? opts.objective.trim() : "";
    if (!objective) {
      throw new Error("objective required");
    }
    return this.withGoalStore((store) => ({
      contract: store.createOrReplaceForSession({
        sessionId: sessionId || "main",
        objective,
        acceptanceCriteria: opts.acceptanceCriteria,
        gateCommands: opts.gateCommands,
        maxIterations: opts.maxIterations,
      }),
    }));
  }

  async goalWait(opts: {
    sessionId: string;
    pid: number;
  }): Promise<{ contract: GoalContractSummary | null }> {
    const sessionId = typeof opts.sessionId === "string" ? opts.sessionId.trim() : "main";
    if (!Number.isInteger(opts.pid) || opts.pid <= 0) {
      throw new Error("valid pid required");
    }
    return this.withGoalStore((store) => {
      const latest = store.getLatestForSession(sessionId || "main");
      if (!latest) {
        return { contract: null };
      }
      return { contract: store.update(latest.id, { status: "waiting", waitPid: opts.pid }) };
    });
  }

  async goalCancel(opts: {
    sessionId: string;
    id?: string;
  }): Promise<{ contract: GoalContractSummary | null }> {
    const sessionId = typeof opts.sessionId === "string" ? opts.sessionId.trim() : "main";
    const id = typeof opts.id === "string" ? opts.id.trim() : "";
    return this.withGoalStore((store) => {
      const target = id ? store.getById(id) : store.getLatestForSession(sessionId || "main");
      if (!target) {
        return { contract: null };
      }
      return { contract: store.update(target.id, { status: "cancelled" }) };
    });
  }

  async goalExecuteCommand(opts: { sessionId: string; rawArgs: string }): Promise<string> {
    const { executeGoalCommand, GoalContractStore } = await import("../agents/goals/index.js");
    return executeGoalCommand({
      rawArgs: opts.rawArgs,
      sessionId: opts.sessionId,
      resolveStore: () => new GoalContractStore(this.options.env, this.options.goalsDbPath),
    });
  }

  async listModels(): Promise<TuiModelChoice[]> {
    try {
      const { discoverLiveReadyModels } = await import("../agents/live-model-discovery.js");
      const discovery = await discoverLiveReadyModels();
      return discovery.models;
    } catch {
      return [];
    }
  }

  private ensureSessionState(sessionKey: string): EmbeddedSessionState {
    const existing = this.sessionStates.get(sessionKey);
    if (existing) {
      return existing;
    }
    const created: EmbeddedSessionState = {
      sessionId: sessionKey,
      resetEpoch: 0,
      updatedAt: Date.now(),
    };
    this.sessionStates.set(sessionKey, created);
    return created;
  }

  private getResetEpoch(sessionKey: string): number {
    return this.sessionStates.get(sessionKey)?.resetEpoch ?? 0;
  }

  private buildSessionPromptAndStreamParams(state: EmbeddedSessionState | undefined): {
    extraSystemPrompt?: string;
    streamParams?: AgentStreamParams;
  } {
    if (!state) {
      return {};
    }
    const promptParts: string[] = [];
    const streamParams: AgentStreamParams = {};

    if (state.permissionMode === "plan") {
      promptParts.push(PLAN_MODE_SYSTEM_PROMPT);
    }

    if (state.persona && state.persona.toLowerCase() !== "default") {
      const builtin =
        this.personaEngine.get(state.persona.toLowerCase()) ??
        this.personaEngine.get(state.persona);
      if (builtin) {
        promptParts.push(builtin.systemPrompt);
        if (builtin.guardrails?.blockedTopics?.length) {
          promptParts.push(`Avoid discussing: ${builtin.guardrails.blockedTopics.join(", ")}`);
        }
        if (typeof builtin.temperature === "number") {
          streamParams.temperature = builtin.temperature;
        }
        if (typeof builtin.maxTokens === "number") {
          streamParams.maxTokens = builtin.maxTokens;
        }
      } else {
        promptParts.push(`[Active persona] ${state.persona}`);
      }
    }

    if (typeof state.fastMode === "boolean") {
      streamParams.fastMode = state.fastMode;
    }

    return {
      ...(promptParts.length > 0 ? { extraSystemPrompt: promptParts.join("\n\n") } : {}),
      ...(Object.keys(streamParams).length > 0 ? { streamParams } : {}),
    };
  }

  private emit(event: string, payload?: unknown) {
    this.onEvent?.({ event, payload });
  }

  private handleAgentEvent(evt: AgentEventPayload) {
    const run = this.runs.get(evt.runId);
    if (!run) {
      return;
    }
    if (run.isBtw) {
      return;
    }

    if (evt.stream === "tool" && run.buffer === "") {
      this.emit("chat", {
        runId: evt.runId,
        sessionKey: run.sessionKey,
        state: "delta",
        deltaText: "",
        message: buildAssistantMessage(""),
      });
    }

    this.emit("agent", {
      runId: evt.runId,
      stream: evt.stream,
      data: evt.data,
    });

    if (evt.stream === "assistant") {
      const text = typeof evt.data.text === "string" ? evt.data.text : "";
      if (!text || text.length <= 2) {
        return;
      }
      const previous = run.buffer || undefined;
      run.buffer = text;
      this.emit("chat", {
        runId: evt.runId,
        sessionKey: run.sessionKey,
        state: "delta",
        ...resolveDeltaPayload(text, previous),
        message: buildAssistantMessage(text),
      });
      return;
    }

    if (evt.stream === "lifecycle" && evt.data.phase === "end") {
      this.emitFinal(evt.runId, run, {
        stopReason: typeof evt.data.stopReason === "string" ? evt.data.stopReason : undefined,
      });
    }
  }

  private emitFinal(
    runId: string,
    run: LocalRunState,
    opts: { text?: string; stopReason?: string } = {},
  ) {
    if (run.finalSent) {
      return;
    }
    run.finalSent = true;
    const text = opts.text ?? run.buffer;
    const payload: Record<string, unknown> = {
      runId,
      sessionKey: run.sessionKey,
      state: "final",
    };
    if (opts.stopReason) {
      payload.stopReason = opts.stopReason;
    }
    if (text) {
      payload.message = buildAssistantMessage(text);
    }
    this.emit("chat", payload);
    this.runs.delete(runId);
  }

  private async runSingleTurn(params: {
    runId: string;
    sessionKey: string;
    sessionId?: string;
    message: string;
    thinking?: string;
    deliver?: boolean;
    timeoutMs?: number;
    controller: AbortController;
  }): Promise<SingleTurnResult> {
    const run = this.runs.get(params.runId);
    if (!run) {
      return { ok: false };
    }
    const state = this.sessionStates.get(params.sessionKey);
    const explicitThinking = params.thinking?.trim();
    const effectiveThinking =
      explicitThinking && explicitThinking.length > 0 ? explicitThinking : state?.thinkingLevel;
    const effectiveSessionId =
      params.sessionId?.trim() || (state && state.resetEpoch > 0 ? state.sessionId : undefined);
    const { extraSystemPrompt, streamParams } = this.buildSessionPromptAndStreamParams(state);

    try {
      const result = await agentCommandFromIngress({
        message: params.message,
        sessionKey: params.sessionKey,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(state?.model ? { model: state.model } : {}),
        ...(effectiveThinking !== undefined ? { thinking: effectiveThinking } : {}),
        ...(state?.verboseLevel ? { verbose: state.verboseLevel } : {}),
        ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
        ...(streamParams ? { streamParams } : {}),
        deliver: params.deliver,
        timeout: timeoutSecondsFromMs(params.timeoutMs),
        runId: params.runId,
        messageChannel: "tui",
        channel: "tui",
        senderIsOwner: true,
        allowModelOverride: true,
        abortSignal: params.controller.signal,
      });
      const rawPayloads = (result as { payloads?: unknown } | undefined)?.payloads;
      const text = payloadText(rawPayloads);
      const aborted =
        params.controller.signal.aborted ||
        (result as { meta?: { aborted?: unknown } } | undefined)?.meta?.aborted === true;

      if (run.isBtw) {
        this.emit("chat.side_result", {
          kind: "btw",
          runId: params.runId,
          sessionKey: params.sessionKey,
          question: run.question ?? params.message,
          text,
        });
        this.emit("chat", {
          runId: params.runId,
          sessionKey: params.sessionKey,
          state: "final",
        });
        this.runs.delete(params.runId);
        return { ok: false };
      }
      if (!run.finalSent) {
        this.emitFinal(params.runId, run, { text });
      }
      return {
        ok: true,
        aborted,
        payloads: extractReplyPayloads(rawPayloads, text),
        text,
      };
    } catch (error) {
      if (params.controller.signal.aborted) {
        this.emit("chat", {
          runId: params.runId,
          sessionKey: params.sessionKey,
          state: "aborted",
        });
      } else {
        this.emit("chat", {
          runId: params.runId,
          sessionKey: params.sessionKey,
          state: "error",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
      this.runs.delete(params.runId);
      return { ok: false };
    }
  }

  private async runTurnWithGoalLoop(params: {
    runId: string;
    sessionKey: string;
    sessionId?: string;
    message: string;
    thinking?: string;
    deliver?: boolean;
    timeoutMs?: number;
    controller: AbortController;
  }): Promise<void> {
    const initialResetEpoch = this.getResetEpoch(params.sessionKey);
    const loopController = new AbortController();
    const onInitialAbort = () => loopController.abort();
    if (params.controller.signal.aborted) {
      loopController.abort();
    } else {
      params.controller.signal.addEventListener("abort", onInitialAbort, { once: true });
    }

    const previousLoop = this.activeGoalLoops.get(params.sessionKey);
    if (previousLoop) {
      previousLoop.controller.abort();
    }
    const loopState: ActiveGoalLoopState = {
      rootRunId: params.runId,
      currentRunId: params.runId,
      controller: loopController,
    };
    this.activeGoalLoops.set(params.sessionKey, loopState);

    try {
      const initialResult = await this.runSingleTurn(params);
      if (!initialResult.ok || initialResult.aborted || loopController.signal.aborted) {
        return;
      }

      const evaluator = this.options.goalContinuationEvaluator ?? maybeEvaluateGoalContinuation;
      const maxContinuations = Math.max(
        0,
        this.options.maxGoalContinuationsPerTurn ?? DEFAULT_MAX_GOAL_CONTINUATIONS_PER_TURN,
      );
      let lastPayloads = initialResult.payloads;
      let continuationCount = 0;

      while (!this.stopped && !loopController.signal.aborted) {
        if (this.getResetEpoch(params.sessionKey) !== initialResetEpoch) {
          break;
        }
        const state = this.sessionStates.get(params.sessionKey);
        const effectiveSessionId =
          params.sessionId?.trim() || (state && state.resetEpoch > 0 ? state.sessionId : undefined);

        let decision: GoalContinuationDecision;
        try {
          decision = await evaluator({
            sessionKey: params.sessionKey,
            sessionId: effectiveSessionId,
            payloads: lastPayloads,
            isHeartbeat: false,
            workspaceDir: this.options.workspaceDir ?? process.cwd(),
            env: this.options.env,
            dbPath: this.options.goalsDbPath,
          });
        } catch {
          break;
        }

        if (
          this.stopped ||
          loopController.signal.aborted ||
          this.getResetEpoch(params.sessionKey) !== initialResetEpoch
        ) {
          break;
        }

        if (decision.action === "none") {
          break;
        }

        if (decision.action !== "continue") {
          this.emit("chat", {
            runId: `${params.runId}:goal-summary`,
            sessionKey: params.sessionKey,
            state: "final",
            message: buildAssistantMessage(decision.summaryText),
          });
          break;
        }

        if (continuationCount >= maxContinuations) {
          this.emit("chat", {
            runId: `${params.runId}:goal-cap`,
            sessionKey: params.sessionKey,
            state: "final",
            message: buildAssistantMessage(
              `[CoreFlow /goal paused]: Reached embedded turn continuation cap (${maxContinuations}).`,
            ),
          });
          break;
        }

        continuationCount += 1;
        const stepRunId = `${params.runId}:goal:${continuationCount}`;
        const stepController = new AbortController();
        const onLoopAbort = () => stepController.abort();
        loopController.signal.addEventListener("abort", onLoopAbort, { once: true });

        loopState.currentRunId = stepRunId;
        this.runs.set(stepRunId, {
          sessionKey: params.sessionKey,
          controller: stepController,
          buffer: "",
          isBtw: false,
          finalSent: false,
        });

        let stepResult: SingleTurnResult;
        try {
          stepResult = await this.runSingleTurn({
            runId: stepRunId,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            message: decision.continuationUserMessage,
            thinking: params.thinking,
            deliver: params.deliver,
            timeoutMs: params.timeoutMs,
            controller: stepController,
          });
        } finally {
          loopController.signal.removeEventListener("abort", onLoopAbort);
        }

        if (!stepResult.ok || stepResult.aborted || loopController.signal.aborted) {
          break;
        }
        lastPayloads = stepResult.payloads;
      }
    } finally {
      params.controller.signal.removeEventListener("abort", onInitialAbort);
      if (this.activeGoalLoops.get(params.sessionKey) === loopState) {
        this.activeGoalLoops.delete(params.sessionKey);
      }
    }
  }
}
