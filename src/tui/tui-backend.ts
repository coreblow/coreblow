import type {
  SessionsListParams,
  SessionsPatchParams,
  SessionsPatchResult,
} from "../gateway/protocol/index.js";
import type { ResponseUsageMode, SessionInfo, SessionScope, TuiOptions } from "./tui-types.js";

export type TuiPermissionMode = "manual" | "acceptEdits" | "plan" | "auto";

export type TuiSessionPatchParams = SessionsPatchParams & {
  permissionMode?: TuiPermissionMode | null;
  persona?: string | null;
};

export type ChatSideResultPayload = {
  kind?: string;
  runId?: string;
  sessionKey?: string;
  question?: string;
  text?: string;
  isError?: boolean;
};

export type ChatSendOptions = {
  sessionKey: string;
  sessionId?: string | null;
  message: string;
  thinking?: string;
  deliver?: boolean;
  timeoutMs?: number;
  runId?: string;
};

export type TuiEvent = {
  event: string;
  payload?: unknown;
  seq?: number;
};

export type TuiSessionList = {
  ts: number;
  path: string;
  count: number;
  totalCount?: number;
  limitApplied?: number;
  hasMore?: boolean;
  defaults?: {
    model?: string | null;
    modelProvider?: string | null;
    contextTokens?: number | null;
    thinkingLevels?: Array<{ id: string; label: string }>;
  };
  sessions: Array<
    Pick<
      SessionInfo,
      | "thinkingLevel"
      | "fastMode"
      | "verboseLevel"
      | "reasoningLevel"
      | "model"
      | "contextTokens"
      | "inputTokens"
      | "outputTokens"
      | "totalTokens"
      | "modelProvider"
      | "displayName"
    > & {
      key: string;
      sessionId?: string;
      updatedAt?: number | null;
      sendPolicy?: string;
      responseUsage?: ResponseUsageMode;
      label?: string;
      provider?: string;
      groupChannel?: string;
      space?: string;
      subject?: string;
      chatType?: string;
      origin?: {
        label?: string;
        provider?: string;
        surface?: string;
      };
      lastChannel?: string;
      lastProvider?: string;
      lastTo?: string;
      lastAccountId?: string;
      derivedTitle?: string;
      lastMessagePreview?: string;
    }
  >;
};

export type TuiAgentsList = {
  defaultId: string;
  mainKey: string;
  scope: SessionScope;
  agents: Array<{
    id: string;
    name?: string;
  }>;
};

export type TuiModelChoice = {
  id: string;
  name: string;
  provider: string;
  source?: string;
  contextWindow?: number;
  reasoning?: boolean;
};

export type GoalContractSummary = {
  id: string;
  sessionId: string;
  objective: string;
  acceptanceCriteria: string[];
  gateCommands: string[];
  status: "active" | "paused" | "waiting" | "completed" | "cancelled";
  iterations: number;
  maxIterations: number;
  waitPid: number | null;
  pauseReason: string | null;
};

export type GoalDraftSummary = {
  objective: string;
  acceptanceCriteria: string[];
  gateCommands: string[];
};

export type TuiBackend = {
  connection: {
    url: string;
    token?: string;
    password?: string;
  };
  startupNotice?: string;
  lastDisconnectReason?: string;
  isConnected?: () => boolean;
  onEvent?: (evt: TuiEvent) => void;
  onConnected?: () => void;
  onDisconnected?: (reason: string) => void;
  onGap?: (info: { expected: number; received: number }) => void;
  start: () => void;
  stop: () => void;
  sendChat: (opts: ChatSendOptions) => Promise<{ runId: string }>;
  abortChat: (opts: {
    sessionKey: string;
    runId: string;
  }) => Promise<{ ok: boolean; aborted: boolean }>;
  loadHistory: (opts: { sessionKey: string; limit?: number }) => Promise<unknown>;
  listSessions: (opts?: SessionsListParams) => Promise<TuiSessionList>;
  listAgents: () => Promise<TuiAgentsList>;
  patchSession: (opts: TuiSessionPatchParams) => Promise<SessionsPatchResult>;
  resetSession: (key: string, reason?: "new" | "reset") => Promise<unknown>;
  setPermissionMode?: (
    sessionKey: string,
    mode: TuiPermissionMode | null,
  ) => TuiPermissionMode | undefined;
  getPermissionMode?: (sessionKey: string) => TuiPermissionMode | undefined;
  setPersona?: (sessionKey: string, persona: string | null) => string | undefined;
  getPersona?: (sessionKey: string) => string | undefined;
  goalExecuteCommand?: (opts: { sessionId: string; rawArgs: string }) => Promise<string>;
  getStatus?: () => Promise<unknown>;
  getGatewayStatus: () => Promise<unknown>;
  listModels: () => Promise<TuiModelChoice[]>;
  goalGet?: (opts: {
    sessionId: string;
    id?: string;
  }) => Promise<{ contract: GoalContractSummary | null }>;
  goalDraft?: (opts: { objective: string }) => Promise<GoalDraftSummary>;
  goalSet?: (opts: {
    sessionId: string;
    objective: string;
    acceptanceCriteria?: string[];
    gateCommands?: string[];
    maxIterations?: number;
  }) => Promise<{ contract: GoalContractSummary }>;
  goalWait?: (opts: {
    sessionId: string;
    pid: number;
  }) => Promise<{ contract: GoalContractSummary | null }>;
  goalCancel?: (opts: {
    sessionId: string;
    id?: string;
  }) => Promise<{ contract: GoalContractSummary | null }>;
  resolveExecApproval?: (opts: {
    id: string;
    decision: "allow-once" | "allow-always" | "deny";
  }) => Promise<unknown>;
};

export type GatewayProbeResult = {
  reachable: boolean;
  foreignHttpResponder: boolean;
};

/**
 * Probe a Gateway HTTP endpoint and verify it is a genuine CoreBlow Gateway
 * (`X-CoreBlow-Service: gateway` header).
 */
export async function probeGatewayIdentity(
  rawUrl: string,
  timeoutMs = 800,
): Promise<GatewayProbeResult> {
  try {
    const httpUrl = rawUrl.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:");
    const urlObj = new URL(httpUrl);
    urlObj.pathname = "/healthz";
    const res = await fetch(urlObj.toString(), {
      signal: AbortSignal.timeout(timeoutMs),
    });

    const serviceHeader = res.headers.get("x-coreblow-service")?.trim().toLowerCase();
    if (res.status >= 200 && res.status < 500 && serviceHeader === "gateway") {
      return { reachable: true, foreignHttpResponder: false };
    }

    return { reachable: false, foreignHttpResponder: true };
  } catch {
    return { reachable: false, foreignHttpResponder: false };
  }
}

export async function isGatewayReachable(rawUrl: string, timeoutMs = 800): Promise<boolean> {
  const probe = await probeGatewayIdentity(rawUrl, timeoutMs);
  return probe.reachable;
}

export async function resolveTuiBackend(opts: TuiOptions = {}): Promise<TuiBackend> {
  if (opts.backend) {
    return opts.backend;
  }
  if (opts.local === true) {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    return new EmbeddedTuiBackend();
  }

  const hasExplicitUrl = Boolean(opts.url?.trim());

  try {
    const { GatewayChatClient, resolveGatewayConnection } = await import("./gateway-chat.js");
    const connection = await resolveGatewayConnection({
      url: opts.url,
      token: opts.token,
      password: opts.password,
    });

    // When an explicit --url target is supplied, never silently fall back to local embedded mode.
    if (hasExplicitUrl) {
      return new GatewayChatClient(connection);
    }

    const probe = await probeGatewayIdentity(connection.url, 800);
    if (!probe.reachable) {
      const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
      const embedded = new EmbeddedTuiBackend();
      if (probe.foreignHttpResponder) {
        embedded.startupNotice = `Port in ${connection.url} is occupied by a non-CoreBlow service; running in local embedded mode.`;
      }
      return embedded;
    }

    const client = new GatewayChatClient(connection);
    let firstDisconnectReason: string | undefined;
    const handshakeFailure = new Promise<never>((_resolve, reject) => {
      client.onDisconnected = (reason) => {
        if (!client.isConnected()) {
          firstDisconnectReason = reason;
          reject(new Error(reason));
        }
      };
    });

    client.start();
    try {
      await Promise.race([client.waitForReady(1500), handshakeFailure]);
      client.onDisconnected = undefined;
      return client;
    } catch (err) {
      const reason =
        firstDisconnectReason ??
        client.lastDisconnectReason ??
        (err instanceof Error ? err.message : String(err));
      client.onDisconnected = undefined;
      client.stop();
      const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
      const embedded = new EmbeddedTuiBackend();
      embedded.startupNotice = `Gateway handshake at ${connection.url} failed (${reason}); running in local embedded mode.`;
      return embedded;
    }
  } catch (err) {
    if (hasExplicitUrl) {
      throw err;
    }
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    return new EmbeddedTuiBackend();
  }
}
