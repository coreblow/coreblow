import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { promisify } from "node:util";
import { Box, Text, useInput, useApp } from "ink";
import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import {
  recordTerminalSessionBreadcrumb,
  resolveSessionByIdOrQuery,
} from "../../cli/session-resume.js";
import { mutatePersistedConfig, saveDefaultModelConfig } from "../../cli/setup-state.js";
import { loadConfig } from "../../config/config.js";
import { DEFAULT_GATEWAY_PORT } from "../../config/paths.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import {
  executeCommandOnBackend,
  formatBackendBadge,
  type ExecutionBackendConfig,
} from "../../execution/execution-backend.js";
import { setEmbeddedExecApprovalHandler } from "../../infra/embedded-exec-approval.js";
import { getCheckpointManager } from "../../security/checkpoint-manager.js";
import { buildSandboxedCommand, type SandboxMode } from "../../security/os-sandbox.js";
import { getSqliteSession, isSqliteAvailable } from "../../sessions/sqlite-session-store.js";
import { getUnifiedSession } from "../../sessions/unified-session-store.js";
import { VERSION } from "../../version.js";
import {
  loadInstalledSkillsMetadata,
  SLASH_CATEGORY_LABELS,
  type InstalledSkillMetadata,
} from "../slash-registry.js";
import type { TuiBackend, TuiModelChoice } from "../tui-backend.js";
import type { TuiOptions } from "../tui-types.js";
import { ApprovalModal, type ApprovalDecision } from "./ApprovalModal.js";
import { BackendModal } from "./BackendModal.js";
import { BotsModal } from "./BotsModal.js";
import { expandContextReferences } from "./context-expander.js";
import {
  calculateContextMetrics,
  compactHistory,
  getContextBreakdown,
} from "./context-telemetry.js";
import { CronModal } from "./CronModal.js";
import { DiffView } from "./DiffView.js";
import { FirstRunWizard } from "./FirstRunWizard.js";
import {
  cyclePermissionMode,
  getPermissionModeBadge,
  getVisibleSlashWindow,
  collapsePastedText,
  expandPastedChips,
  filterSlashCommands,
  isSlashPopupActive,
  parseShellEscape,
  isDangerousShellCommand,
  executeLocalShell,
  resolveTabCompletion,
  stepSlashSelectionIndex,
  DraftStashStack,
  type PermissionMode,
} from "./input-prefixes.js";
import { MemoryModal } from "./MemoryModal.js";
import { normalizeModelId, splitModelRef, type ReasoningEffort } from "./model-picker-utils.js";
import { ModelPickerModal } from "./ModelPickerModal.js";
import { PoolModal } from "./PoolModal.js";
import { RewindModal, type RewindMode } from "./RewindModal.js";
import { SandboxModal } from "./SandboxModal.js";
import { SessionPickerModal } from "./SessionPickerModal.js";
import { StatusBar } from "./StatusBar.js";
import { inkPalette } from "./theme.js";
import {
  applyChatDeltaMessage,
  applyChatFinalMessage,
  isMatchingChatSessionKey,
  type ChatStreamPayload,
} from "./chat-stream-events.js";
import { settleRunningToolCallMessages, upsertToolCallMessage } from "./tool-call-events.js";
import { ToolRow, TurnSummaryRule, type ToolCallItem } from "./ToolRow.js";
import { parseSquadMention, executeWarRoomTurn } from "./warroom-cli.js";
import { WelcomeHero } from "./WelcomeHero.js";

export interface MessageItem {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "error";
  text: string;
  toolCall?: ToolCallItem;
}

export interface CoreBlowAppProps {
  backend: TuiBackend;
  opts: TuiOptions;
  needsSetup?: boolean;
}

type ActiveModal =
  | "none"
  | "model"
  | "setup"
  | "help"
  | "diff"
  | "rewind"
  | "approval"
  | "sessions"
  | "pool"
  | "memory"
  | "sandbox"
  | "cron"
  | "bots"
  | "backend";

const execFileAsync = promisify(execFile);

function shortenCwd(cwd: string = process.cwd()): string {
  const home = process.env.HOME || "";
  if (home && cwd.startsWith(home)) {
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

/**
 * Resolves the initial TUI session key.
 * Launches start in a clean, isolated TUI session by default so interactive chats
 * never inherit stale background history; pass `--session` or use `Ctrl+P` to resume.
 */
export function resolveInitialTuiSessionKey(requestedSession?: string): string {
  const trimmed = requestedSession?.trim();
  if (trimmed) {
    return trimmed;
  }
  return `agent:main:tui:${randomUUID().slice(0, 8)}`;
}

export function mapTuiApprovalDecisionForGateway(
  decision: ApprovalDecision,
): "allow-once" | "allow-always" | "deny" {
  if (decision === "allow_always") {
    return "allow-always";
  }
  if (decision === "allow_once" || decision === "allow_session") {
    return "allow-once";
  }
  return "deny";
}

function mapThinkingDefaultToEffort(raw?: string): ReasoningEffort {
  if (raw === "low" || raw === "minimal") {
    return "low";
  }
  if (raw === "medium") {
    return "medium";
  }
  if (raw === "high") {
    return "high";
  }
  if (raw === "xhigh" || raw === "adaptive" || raw === "max") {
    return "max";
  }
  return "off";
}

export const CoreBlowApp: React.FC<CoreBlowAppProps> = ({ backend, opts, needsSetup = false }) => {
  const { exit } = useApp();
  const cfg = loadConfig();

  const initialModalState: ActiveModal =
    opts.initialModal && opts.initialModal !== "none"
      ? (opts.initialModal as ActiveModal)
      : needsSetup
        ? "setup"
        : "none";

  const [modal, setModal] = useState<ActiveModal>(initialModalState);
  const [setupInitialProvider, setSetupInitialProvider] = useState<string | undefined>(undefined);
  const [uiMode, setUiMode] = useState<"basic" | "pro">((cfg as any).uiMode || "pro");
  const [sandboxMode, setSandboxMode] = useState<SandboxMode>(
    (cfg as any).sandbox?.mode || ((cfg as any).sandbox?.enabled ? "regular" : "off"),
  );

  const isEmbeddedBackend = backend.connection.url.includes("embedded");
  const [disconnectReason, setDisconnectReason] = useState<string | null>(
    () => backend.lastDisconnectReason ?? null,
  );

  const [messages, setMessages] = useState<MessageItem[]>(() => {
    const initiallyReady = isEmbeddedBackend || Boolean(backend.isConnected?.());
    const initText = initiallyReady
      ? `CoreBlow v${VERSION} ready · Type / for commands, @ for context, ! for local shell, Ctrl+P for sessions.`
      : `Connecting to CoreBlow Gateway (${backend.connection.url}) · Type / for commands, Ctrl+C to cancel.`;
    return [{ id: "init", role: "system", text: initText }];
  });
  const [inputVal, setInputVal] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const cursorPosRef = useRef(0);
  const updateCursorPos = useCallback((next: number | ((prev: number) => number)) => {
    setCursorPos((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      cursorPosRef.current = resolved;
      return resolved;
    });
  }, []);
  useEffect(() => {
    cursorPosRef.current = cursorPos;
  }, [cursorPos]);
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const [slashPopupDismissed, setSlashPopupDismissed] = useState(false);
  const [activeModel, setActiveModel] = useState<string>(
    opts.model?.trim() || resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model) || "",
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() =>
    mapThinkingDefaultToEffort(cfg.agents?.defaults?.thinkingDefault),
  );
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("manual");
  const [isBusy, setIsBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(() => {
    if (!isEmbeddedBackend && !backend.isConnected?.()) {
      return `Connecting to CoreBlow Gateway (${backend.connection.url})...`;
    }
    return backend.startupNotice ?? null;
  });
  const [lastCtrlCAt, setLastCtrlCAt] = useState(0);
  const [lastEscAt, setLastEscAt] = useState(0);
  const [modelsList, setModelsList] = useState<TuiModelChoice[]>([]);
  const [installedSkills, setInstalledSkills] = useState<InstalledSkillMetadata[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [diffString, setDiffString] = useState("");
  const [terminalColumns, setTerminalColumns] = useState(process.stdout.columns || 80);
  const [terminalRows, setTerminalRows] = useState(process.stdout.rows || 24);
  const [pendingApproval, setPendingApproval] = useState<{
    approvalId?: string;
    tool: string;
    target: string;
    description?: string;
  } | null>(null);
  const toolStartTimesRef = useRef<Map<string, number>>(new Map());
  const approvalResolveRef = useRef<((decision: ApprovalDecision) => void) | null>(null);

  useEffect(() => {
    if (!isEmbeddedBackend) {
      return;
    }
    setEmbeddedExecApprovalHandler(async (req) => {
      return await new Promise<ApprovalDecision>((resolve) => {
        approvalResolveRef.current?.("deny");
        approvalResolveRef.current = resolve;
        setPendingApproval({
          tool: req.tool,
          target: req.command,
          description: req.description ?? `Working directory: ${req.workdir}`,
        });
        setModal("approval");
      });
    });
    return () => {
      const pendingResolve = approvalResolveRef.current;
      approvalResolveRef.current = null;
      pendingResolve?.("deny");
      setEmbeddedExecApprovalHandler(null);
    };
  }, [isEmbeddedBackend]);

  useEffect(() => {
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      if (resizeTimer) {
        clearTimeout(resizeTimer);
      }
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (process.stdout.isTTY && !process.env.VITEST) {
          // Clear wrapped/stale frames before Ink redraws at the new terminal size
          process.stdout.write("\x1b[2J\x1b[H");
        }
        setTerminalColumns(process.stdout.columns || 80);
        setTerminalRows(process.stdout.rows || 24);
      }, 60);
    };
    process.stdout.on("resize", onResize);
    return () => {
      if (resizeTimer) {
        clearTimeout(resizeTimer);
      }
      process.stdout.off("resize", onResize);
    };
  }, []);

  // Lazily scan bundled + workspace SKILL.md frontmatter without blocking first paint or loading extensions
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) {
        return;
      }
      try {
        const workspaceDir = loadConfig().agents?.defaults?.workspace?.trim() || process.cwd();
        const skills = loadInstalledSkillsMetadata({ workspaceDir });
        if (!cancelled) {
          setInstalledSkills(skills);
        }
      } catch {}
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const [backendConfig, setBackendConfig] = useState<ExecutionBackendConfig>({
    type: opts.backendType || (cfg as any).executionBackend?.type || "local",
    target: opts.backendTarget || (cfg as any).executionBackend?.target,
  });

  // Stashed drafts and pasted chips
  const draftStackRef = useRef(new DraftStashStack());
  const pastedChipsRef = useRef(new Map<string, string>());
  const sessionKeyRef = useRef(resolveInitialTuiSessionKey(opts.session));
  const [draftCount, setDraftCount] = useState(0);

  // Determine backend badge
  const executionBadge = formatBackendBadge(backendConfig.type, backendConfig.target);
  const backendBadge = (() => {
    if (backend.connection.url.includes("embedded")) {
      return executionBadge;
    }
    try {
      const parsedUrl = new URL(backend.connection.url);
      if (
        parsedUrl.hostname === "127.0.0.1" ||
        parsedUrl.hostname === "localhost" ||
        parsedUrl.hostname === "::1" ||
        parsedUrl.hostname === "[::1]"
      ) {
        return `Gateway :${parsedUrl.port || String(DEFAULT_GATEWAY_PORT)} [${executionBadge}]`;
      }
    } catch {
      // Ignore unparseable backend URLs and fall back to remote label
    }
    return `Remote Node [${executionBadge}]`;
  })();

  // Resume / Load previous conversation recap
  const resumeSessionRecord = useCallback((sessionId: string) => {
    sessionKeyRef.current = sessionId;
    recordTerminalSessionBreadcrumb({ sessionId, cwd: process.cwd() });
    try {
      const rec = isSqliteAvailable() ? getSqliteSession(sessionId) : getUnifiedSession(sessionId);
      if (rec && Array.isArray(rec.messages) && rec.messages.length > 0) {
        const lastExchanges = rec.messages.slice(-6);
        const recapTitle = rec.title || rec.id;
        const recapMessages: MessageItem[] = [
          {
            id: `recap_header_${Date.now()}`,
            role: "system",
            text: `── Previous Conversation Recap (${recapTitle}) ──`,
          },
          ...lastExchanges.map((m) => ({
            id: m.id || String(Date.now() + Math.random()),
            role: (m.role === "assistant" ? "assistant" : "user") as any,
            text: m.content,
          })),
          {
            id: `recap_footer_${Date.now()}`,
            role: "system",
            text: `Resumed session ${recapTitle}. Enter a prompt to continue.`,
          },
        ];
        setMessages(recapMessages);
        if (rec.model) {
          setActiveModel(rec.model);
        }
      }
    } catch {
      // Best-effort
    }
  }, []);

  // Initial resume on startup if opts.session is passed
  useEffect(() => {
    if (opts.session && opts.session !== "agent:main:main") {
      resumeSessionRecord(opts.session);
    }
  }, [opts.session, resumeSessionRecord]);

  // Load models from backend safely on mount and refresh once Gateway handshake completes
  useEffect(() => {
    let cancelled = false;
    const loadModels = () => {
      void backend
        .listModels()
        .then((res) => {
          if (!cancelled && Array.isArray(res) && res.length > 0) {
            setModelsList(res);
          }
        })
        .catch(() => {});
    };

    loadModels();

    const prevOnConnected = backend.onConnected;
    const prevOnDisconnected = backend.onDisconnected;
    backend.onConnected = () => {
      prevOnConnected?.();
      if (!cancelled) {
        setDisconnectReason(null);
        setStatusMsg(null);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === "init"
              ? {
                  ...m,
                  text: `CoreBlow v${VERSION} ready · Type / for commands, @ for context, ! for local shell, Ctrl+P for sessions.`,
                }
              : m,
          ),
        );
        loadModels();
      }
    };
    backend.onDisconnected = (reason: string) => {
      prevOnDisconnected?.(reason);
      if (!cancelled) {
        const cleanReason = reason?.trim() || "connection closed";
        setDisconnectReason(cleanReason);
        setIsBusy(false);
        setStatusMsg(
          `Gateway disconnected (${cleanReason}). Use \`coreblow tui --local\` or check \`coreblow gateway status\`.`,
        );
      }
    };

    return () => {
      cancelled = true;
      backend.onConnected = prevOnConnected;
      backend.onDisconnected = prevOnDisconnected;
    };
  }, [backend]);

  // Subscribe to backend events
  useEffect(() => {
    backend.onEvent = (evt) => {
      if (evt.event === "chat") {
        const payload = evt.payload as ChatStreamPayload | undefined;
        if (!payload || !isMatchingChatSessionKey(payload.sessionKey, sessionKeyRef.current)) {
          return;
        }
        if (payload.state === "delta") {
          setMessages((prev) => applyChatDeltaMessage(prev, payload));
        } else if (payload.state === "final" || payload.state === "aborted") {
          setIsBusy(false);
          setActiveRunId(null);
          setStatusMsg(null);
          const settleStatus = payload.state === "aborted" ? "error" : "success";
          setMessages((prev) => {
            const settled = settleRunningToolCallMessages(
              prev,
              settleStatus,
              toolStartTimesRef.current,
            );
            return payload.state === "final"
              ? applyChatFinalMessage(settled, payload)
              : settled;
          });
        } else if (payload.state === "error") {
          setIsBusy(false);
          setActiveRunId(null);
          setStatusMsg(null);
          const rawErr = String(payload.errorMessage || "Unknown error");
          const needsAuthHint =
            /(api key|auth|credential|unauthorized|no api key found)/i.test(rawErr) &&
            !rawErr.includes("coreblow model");
          const isEndpointUnreachable =
            /(timed out|timeout|econnrefused|fetch failed|0 bytes|enotfound|econnreset|socket hang up)/i.test(
              rawErr,
            );
          const providerId = activeModel.includes("/") ? activeModel.split("/")[0] : "";
          const configuredBaseUrl = providerId
            ? (cfg.models?.providers as Record<string, { baseUrl?: string }> | undefined)?.[
                providerId
              ]?.baseUrl
            : undefined;
          const text = needsAuthHint
            ? `${rawErr}\nRun \`coreblow model\` to select an active model or \`coreblow onboard\` to configure a provider.`
            : isEndpointUnreachable && configuredBaseUrl
              ? `${rawErr}\nProvider endpoint unreachable (${configuredBaseUrl}). Verify the endpoint is responding or run \`coreblow model\` to switch.`
              : isEndpointUnreachable
                ? `${rawErr}\nModel endpoint timed out or refused connection. Verify your provider baseUrl or run \`coreblow model\`.`
                : rawErr;
          setMessages((prev) => [
            ...settleRunningToolCallMessages(prev, "error", toolStartTimesRef.current),
            {
              id: String(Date.now()),
              role: "error",
              text,
            },
          ]);
        }
      } else if (evt.event === "agent") {
        const payload = evt.payload as { stream?: unknown; data?: Record<string, unknown> };
        if (payload?.stream === "tool") {
          setMessages((prev) => upsertToolCallMessage(prev, payload, toolStartTimesRef.current));
        }
      } else if (evt.event === "exec.approval.requested") {
        const payload = evt.payload as {
          id?: unknown;
          request?: {
            command?: unknown;
            cwd?: unknown;
            host?: unknown;
            sessionKey?: unknown;
          };
        };
        const approvalId = typeof payload?.id === "string" ? payload.id.trim() : "";
        const reqSessionKey =
          typeof payload?.request?.sessionKey === "string"
            ? payload.request.sessionKey
            : undefined;
        if (
          approvalId &&
          (!reqSessionKey || isMatchingChatSessionKey(reqSessionKey, sessionKeyRef.current))
        ) {
          const command =
            typeof payload.request?.command === "string" ? payload.request.command : approvalId;
          const cwd =
            typeof payload.request?.cwd === "string" ? payload.request.cwd : undefined;
          setPendingApproval({
            approvalId,
            tool: "exec",
            target: command,
            description: cwd ? `Working directory: ${cwd}` : "Gateway exec approval request",
          });
          setModal("approval");
        }
      }
    };
  }, [backend]);

  const abortActiveTurn = useCallback(() => {
    if (activeRunId) {
      void backend
        .abortChat({ sessionKey: sessionKeyRef.current, runId: activeRunId })
        .catch(() => {});
      setActiveRunId(null);
      setIsBusy(false);
      setMessages((prev) => [
        ...prev,
        { id: String(Date.now()), role: "system", text: "Turn aborted." },
      ]);
    }
  }, [backend, activeRunId]);

  const handleSlashCommand = useCallback(
    async (cmdText: string) => {
      const [cmd, ...args] = cmdText.trim().split(/\s+/);
      const command = cmd?.toLowerCase();

      switch (command) {
        case "/exit":
        case "/quit":
          exit();
          break;
        case "/help":
          setModal("help");
          break;
        case "/model":
        case "/models":
          setSetupInitialProvider(undefined);
          setModal("model");
          break;
        case "/setup":
          setSetupInitialProvider(undefined);
          setModal("setup");
          break;
        case "/chat": {
          setMessages([]);
          try {
            await backend.resetSession(sessionKeyRef.current, "reset");
          } catch {}
          break;
        }
        case "/agent": {
          const lines = [
            "── CoreBlow War Room Squad ──",
            "  • @lead — Lead Architect & Orchestrator",
            "  • @coder — Implementation & Shortest Diffs",
            "  • @researcher — Documentation & API Contracts",
            "  • @auditor — Security & Vulnerability Auditor",
            "  • @verifier — Test & Verification Gatekeeper",
            "  • @all — Broadcast to full squad",
          ];
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: lines.join("\n") },
          ]);
          break;
        }
        case "/tool": {
          const lines = [
            "── CoreBlow Autonomous Toolsets ──",
            "  • File Ops: read_file, write_file, patch, multi_patch",
            "  • Shell: bash, sandbox-exec / bwrap isolation",
            "  • Checkpoints: create_checkpoint, rollback, rewind",
            "  • Sessions: sessions_list, sessions_history, sessions_send",
            "  • Web & Search: web_search, web_fetch",
          ];
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: lines.join("\n") },
          ]);
          break;
        }
        case "/rewind":
          setModal("rewind");
          break;
        case "/auth":
        case "/keys":
        case "/pool":
          setModal("pool");
          break;
        case "/memory":
          setModal("memory");
          break;
        case "/sandbox":
          setModal("sandbox");
          break;
        case "/cron":
        case "/schedule":
          setModal("cron");
          break;
        case "/goal": {
          try {
            const { executeTuiGoalCommand } = await import("../tui-goal-command.js");
            const summary = await executeTuiGoalCommand({
              client: backend,
              sessionKey: sessionKeyRef.current,
              rawArgs: args.join(" "),
            });
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "system", text: summary },
            ]);
          } catch (err) {
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "error", text: `Goal failed: ${String(err)}` },
            ]);
          }
          break;
        }
        case "/bots":
        case "/channels":
          setModal("bots");
          break;
        case "/backend":
          setModal("backend");
          break;
        case "/mode": {
          const target = args[0]?.toLowerCase();
          const nextMode =
            target === "basic" || target === "pro" ? target : uiMode === "pro" ? "basic" : "pro";
          setUiMode(nextMode);
          try {
            await mutatePersistedConfig((draft) => {
              draft.uiMode = nextMode;
            });
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "system",
                text: `UI mode changed to [${nextMode.toUpperCase()}].`,
              },
            ]);
          } catch (err) {
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "error",
                text: `Failed to save UI mode: ${err instanceof Error ? err.message : String(err)}`,
              },
            ]);
          }
          break;
        }
        case "/diff": {
          try {
            const { stdout } = await execFileAsync("git", ["diff"], {
              encoding: "utf8",
              timeout: 5000,
            });
            setDiffString(stdout || "");
            setModal("diff");
          } catch (err) {
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "error",
                text: `Failed to inspect git diff: ${String(err)}`,
              },
            ]);
          }
          break;
        }
        case "/context": {
          const breakdown = getContextBreakdown(messages);
          const lines = [
            `── CoreBlow Context Breakdown (${breakdown.totalTokens} tokens) ──`,
            `  • System Prompt: ${breakdown.systemPromptTokens} tokens`,
            `  • Project Rules & Memory: ${breakdown.rulesAndMemoryTokens} tokens`,
            `  • Skills Definitions: ${breakdown.skillsTokens} tokens`,
            `  • Conversation History: ${breakdown.conversationTokens} tokens`,
            `  • Tool Outputs: ${breakdown.toolOutputsTokens} tokens`,
            `  • Window Usage: ${breakdown.bar} ${breakdown.percentage}% of ${breakdown.maxTokens} limit`,
          ];
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: lines.join("\n") },
          ]);
          break;
        }
        case "/compact": {
          const focus = args.join(" ");
          const res = compactHistory(messages, { focus });
          if (res.compressed) {
            setMessages([
              ...res.messages,
              {
                id: String(Date.now()),
                role: "system",
                text: `History compacted successfully (saved ~${res.savedTokens} tokens). Preserved project rules (AGENTS.md/SOUL.md) and active memory.`,
              },
            ]);
          } else {
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "system",
                text: "History already within safe token limits; no compaction needed.",
              },
            ]);
          }
          break;
        }
        case "/usage":
        case "/cost": {
          const estimatedTokens = messages.reduce(
            (acc, m) => acc + Math.ceil(m.text.length / 3.8),
            0,
          );
          const metrics = calculateContextMetrics({
            usedTokens: estimatedTokens,
            provider: activeModel ? splitModelRef(activeModel).provider : undefined,
          });
          const lines = [
            `── Session Usage & Estimated Cost ──`,
            `  • Total Tokens: ${metrics.formattedUsed} (${metrics.usedTokens} tokens)`,
            `  • Estimated Cost: $${metrics.costUsd.toFixed(4)} USD`,
            `  • Active Context Window: ${metrics.formattedMax} (${metrics.percentage}% used)`,
          ];
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: lines.join("\n") },
          ]);
          break;
        }
        case "/clear":
        case "/new":
        case "/reset": {
          setMessages([
            {
              id: String(Date.now()),
              role: "system",
              text:
                command === "/clear"
                  ? "Session cleared. Started fresh turn."
                  : "Started a fresh session.",
            },
          ]);
          try {
            await backend.resetSession(sessionKeyRef.current, "reset");
          } catch {}
          break;
        }
        case "/version": {
          setMessages((prev) => [
            ...prev,
            {
              id: String(Date.now()),
              role: "system",
              text: `CoreBlow v${VERSION} (${process.platform}/${process.arch}, Node ${process.version})`,
            },
          ]);
          break;
        }
        case "/status": {
          const { formatTuiStatusReport } = await import("./tui-slash-actions.js");
          const report = await formatTuiStatusReport({
            activeModel,
            reasoningEffort,
            backend,
            backendBadge,
            sessionKey: sessionKeyRef.current,
            messageCount: messages.length,
            sandboxMode,
            uiMode,
          });
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: report },
          ]);
          break;
        }
        case "/effort":
        case "/reasoning": {
          const level = args[0]?.trim().toLowerCase();
          const validLevels: readonly ReasoningEffort[] = ["off", "low", "medium", "high", "max"];
          if (!level) {
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "system",
                text: `Current reasoning effort: ${reasoningEffort}. Usage: /effort <off|low|medium|high|max>`,
              },
            ]);
            break;
          }
          if (!validLevels.includes(level as ReasoningEffort)) {
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "error",
                text: `Invalid reasoning effort "${level}". Choose one of: off, low, medium, high, max.`,
              },
            ]);
            break;
          }
          setReasoningEffort(level as ReasoningEffort);
          setMessages((prev) => [
            ...prev,
            {
              id: String(Date.now()),
              role: "system",
              text: `Reasoning effort set to [${level}].`,
            },
          ]);
          break;
        }
        case "/copy": {
          const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
          if (!lastAssistant?.text.trim()) {
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "system",
                text: "No assistant reply yet to copy.",
              },
            ]);
            break;
          }
          const { copyTextToClipboard } = await import("./tui-slash-actions.js");
          const copied = copyTextToClipboard(lastAssistant.text);
          setMessages((prev) => [
            ...prev,
            {
              id: String(Date.now()),
              role: copied.ok ? "system" : "error",
              text: copied.ok
                ? `Copied last assistant reply (${lastAssistant.text.length} chars) to clipboard via ${copied.method}.`
                : `Clipboard copy unavailable (${copied.error}). Use /export md to save instead.`,
            },
          ]);
          break;
        }
        case "/export": {
          const { exportTranscriptToFile } = await import("./tui-slash-actions.js");
          const res = await exportTranscriptToFile({
            messages,
            args,
            sessionKey: sessionKeyRef.current,
          });
          setMessages((prev) => [
            ...prev,
            {
              id: String(Date.now()),
              role: res.ok ? "system" : "error",
              text: res.message,
            },
          ]);
          break;
        }
        case "/btw": {
          const question = args.join(" ").trim();
          if (!question) {
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "system",
                text: "Usage: /btw <side question>",
              },
            ]);
            break;
          }
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "user", text: `/btw ${question}` },
          ]);
          setIsBusy(true);
          setStatusMsg("Answering /btw side question...");
          try {
            const res = await backend.sendChat({
              sessionKey: sessionKeyRef.current,
              message: `/btw ${question}`,
              thinking: reasoningEffort !== "off" ? reasoningEffort : undefined,
              deliver: opts.deliver,
            });
            setActiveRunId(res.runId);
          } catch (err) {
            setIsBusy(false);
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "error", text: `/btw failed: ${String(err)}` },
            ]);
          }
          break;
        }
        case "/plan": {
          const objective = args.join(" ").trim();
          if (!objective) {
            setPermissionMode("plan");
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "system",
                text: "Plan mode enabled. Provide an objective (`/plan <task>`) to outline an implementation plan.",
              },
            ]);
            break;
          }
          setPermissionMode("plan");
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "user", text: `/plan ${objective}` },
          ]);
          setIsBusy(true);
          setStatusMsg("Drafting plan...");
          try {
            const res = await backend.sendChat({
              sessionKey: sessionKeyRef.current,
              message: `Create a concise step-by-step implementation plan before editing files:\n\n${objective}`,
              thinking: reasoningEffort !== "off" ? reasoningEffort : undefined,
              deliver: opts.deliver,
            });
            setActiveRunId(res.runId);
          } catch (err) {
            setIsBusy(false);
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "error", text: `Plan failed: ${String(err)}` },
            ]);
          }
          break;
        }
        case "/kanban": {
          try {
            const { formatKanbanSummary } = await import("./tui-slash-actions.js");
            const summary = formatKanbanSummary(args.join(" "));
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "system", text: summary },
            ]);
          } catch (err) {
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "error", text: `Kanban failed: ${String(err)}` },
            ]);
          }
          break;
        }
        case "/skills": {
          const { formatSkillsSummary } = await import("./tui-slash-actions.js");
          const latestSkills =
            installedSkills.length > 0
              ? installedSkills
              : loadInstalledSkillsMetadata({
                  workspaceDir: loadConfig().agents?.defaults?.workspace?.trim() || process.cwd(),
                });
          if (installedSkills.length === 0 && latestSkills.length > 0) {
            setInstalledSkills(latestSkills);
          }
          const summary = formatSkillsSummary(latestSkills, args.join(" "));
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: summary },
          ]);
          break;
        }
        case "/curator": {
          try {
            const { formatCuratorSummary } = await import("./tui-slash-actions.js");
            const summary = await formatCuratorSummary(args.join(" "));
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "system", text: summary },
            ]);
          } catch (err) {
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "error", text: `Curator failed: ${String(err)}` },
            ]);
          }
          break;
        }
        case "/mcp": {
          const { formatMcpSummary } = await import("./tui-slash-actions.js");
          const summary = await formatMcpSummary();
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: summary },
          ]);
          break;
        }
        case "/plugins": {
          const { formatPluginsSummary } = await import("./tui-slash-actions.js");
          const summary = formatPluginsSummary();
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: summary },
          ]);
          break;
        }
        case "/doctor": {
          const { formatDoctorSummary } = await import("./tui-slash-actions.js");
          const summary = await formatDoctorSummary(installedSkills.length);
          setMessages((prev) => [
            ...prev,
            { id: String(Date.now()), role: "system", text: summary },
          ]);
          break;
        }
        case "/rollback": {
          try {
            const res = getCheckpointManager().rollbackCheckpoint(args[0], sessionKeyRef.current);
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "system", text: res.message },
            ]);
          } catch (err) {
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "error", text: `Rollback failed: ${String(err)}` },
            ]);
          }
          break;
        }
        case "/desktop": {
          try {
            const { launchDesktopApp } = await import("../../cli/desktop-cli.js");
            const res = launchDesktopApp({ sessionId: sessionKeyRef.current });
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "system",
                text: res.launched
                  ? `CoreBlow Studio launched (${res.strategy}). Handed off session ${sessionKeyRef.current}.`
                  : "Could not launch desktop app.",
              },
            ]);
          } catch (err) {
            setMessages((prev) => [
              ...prev,
              {
                id: String(Date.now()),
                role: "error",
                text: `Desktop launch failed: ${String(err)}`,
              },
            ]);
          }
          break;
        }
        case "/sessions":
        case "/resume": {
          if (args.length > 0) {
            const q = args.join(" ");
            const found = resolveSessionByIdOrQuery(q);
            if (found) {
              resumeSessionRecord(found.id);
              break;
            }
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "error", text: `Session not found matching "${q}"` },
            ]);
            break;
          }
          setModal("sessions");
          break;
        }
        default: {
          const matchedSkill = installedSkills.find((s) => s.cmd === command);
          if (matchedSkill) {
            const task = args.join(" ").trim();
            setMessages((prev) => [
              ...prev,
              { id: String(Date.now()), role: "user", text: cmdText.trim() },
            ]);
            setIsBusy(true);
            setStatusMsg(`Running skill ${matchedSkill.cmd}...`);
            try {
              const res = await backend.sendChat({
                sessionKey: sessionKeyRef.current,
                message: task
                  ? `Use skill "${matchedSkill.name}": ${task}`
                  : `Load and follow skill "${matchedSkill.name}" (${matchedSkill.desc}).`,
                thinking: reasoningEffort !== "off" ? reasoningEffort : undefined,
                deliver: opts.deliver,
              });
              setActiveRunId(res.runId);
            } catch (err) {
              setIsBusy(false);
              setMessages((prev) => [
                ...prev,
                {
                  id: String(Date.now()),
                  role: "error",
                  text: `Skill send failed: ${String(err)}`,
                },
              ]);
            }
            break;
          }
          setMessages((prev) => [
            ...prev,
            {
              id: String(Date.now()),
              role: "system",
              text: `Unknown slash command: ${command}. Type /help.`,
            },
          ]);
        }
      }
    },
    [
      backend,
      backendBadge,
      exit,
      installedSkills,
      messages,
      activeModel,
      opts.deliver,
      reasoningEffort,
      resumeSessionRecord,
      sandboxMode,
      uiMode,
    ],
  );

  const handleSubmit = useCallback(async (overrideRawText?: string) => {
    let rawText = (overrideRawText ?? inputVal).trim();
    if (!rawText) return;

    // Expand any paste chips back to original full content
    if (pastedChipsRef.current.size > 0) {
      rawText = expandPastedChips(rawText, pastedChipsRef.current);
      pastedChipsRef.current.clear();
    }

    setInputVal("");
    updateCursorPos(0);
    setSlashSelectedIndex(0);
    setSlashPopupDismissed(false);

    // 1. Slash command
    if (rawText.startsWith("/")) {
      await handleSlashCommand(rawText);
      return;
    }

    // 2. War Room squad mention (@lead, @coder, @researcher, @auditor, @verifier, @all)
    const squadCheck = parseSquadMention(rawText);
    if (squadCheck.isSquad) {
      setMessages((prev) => [...prev, { id: String(Date.now()), role: "user", text: rawText }]);
      setIsBusy(true);
      setStatusMsg(`War Room specialist [@${squadCheck.role}] working...`);

      try {
        const squadRes = await executeWarRoomTurn({
          role: squadCheck.role || "lead",
          prompt: squadCheck.cleanPrompt,
          sessionId: sessionKeyRef.current,
        });
        setIsBusy(false);
        setMessages((prev) => [
          ...prev,
          {
            id: String(Date.now()),
            role: "assistant",
            text: squadRes.response,
          },
        ]);
      } catch (err) {
        setIsBusy(false);
        setMessages((prev) => [
          ...prev,
          { id: String(Date.now()), role: "error", text: `War Room turn failed: ${String(err)}` },
        ]);
      }
      return;
    }

    // 3. Local shell escape (!command)
    const shellParsed = parseShellEscape(rawText);
    if (shellParsed.isShell) {
      const danger = isDangerousShellCommand(shellParsed.command);
      if (danger.dangerous) {
        setMessages((prev) => [
          ...prev,
          { id: String(Date.now()), role: "user", text: `!${shellParsed.command}` },
          {
            id: String(Date.now() + 1),
            role: "error",
            text: danger.reason || "Dangerous shell command blocked.",
          },
        ]);
        return;
      }

      setMessages((prev) => [
        ...prev,
        { id: String(Date.now()), role: "user", text: `!${shellParsed.command}` },
      ]);

      const effectiveBackend: ExecutionBackendConfig =
        sandboxMode !== "off" && backendConfig.type === "local"
          ? { ...backendConfig, type: "sandbox" }
          : backendConfig;

      try {
        const execResult = await executeCommandOnBackend(shellParsed.command, effectiveBackend, {
          cwd: process.cwd(),
        });
        const out = (
          execResult.stdout + (execResult.stderr ? `\n${execResult.stderr}` : "")
        ).trim();
        const statusIcon = execResult.exitCode === 0 ? "✓" : `✗ [${execResult.exitCode}]`;
        const badge = formatBackendBadge(execResult.backend, execResult.target);

        setMessages((prev) => [
          ...prev,
          {
            id: String(Date.now()),
            role: "tool",
            text: `! ${shellParsed.command} ${statusIcon} [${badge}]\n${out || "(no output)"}`,
          },
        ]);
      } catch (err) {
        setMessages((prev) => [
          ...prev,
          {
            id: String(Date.now()),
            role: "error",
            text: `Execution failed on [${formatBackendBadge(effectiveBackend.type, effectiveBackend.target)}]: ${String(err)}`,
          },
        ]);
      }
      return;
    }

    // 4. Context references (@file, @diff, etc.)
    const contextRes = expandContextReferences(rawText);
    if (contextRes.refused) {
      setMessages((prev) => [
        ...prev,
        { id: String(Date.now()), role: "error", text: contextRes.refused! },
      ]);
      return;
    }

    if (contextRes.warnings.length > 0) {
      for (const w of contextRes.warnings) {
        setMessages((prev) => [...prev, { id: String(Date.now()), role: "system", text: w }]);
      }
    }

    const textToSend = contextRes.expanded;

    setMessages((prev) => [...prev, { id: String(Date.now()), role: "user", text: rawText }]);

    setIsBusy(true);
    setStatusMsg("Thinking...");

    try {
      const res = await backend.sendChat({
        sessionKey: sessionKeyRef.current,
        message: textToSend,
        thinking: reasoningEffort !== "off" ? reasoningEffort : undefined,
        deliver: opts.deliver,
      });
      setActiveRunId(res.runId);
    } catch (err) {
      setIsBusy(false);
      setStatusMsg(null);
      const errText = String(err);
      const isDisconnected = /gateway not connected/i.test(errText);
      const effectiveReason = disconnectReason ?? backend.lastDisconnectReason;
      const displayErr = isDisconnected
        ? `Send failed: Gateway not connected${effectiveReason ? ` (${effectiveReason})` : ""}. Check \`coreblow gateway status\` or run \`coreblow tui --local\`.`
        : `Send failed: ${errText}`;
      setMessages((prev) => [...prev, { id: String(Date.now()), role: "error", text: displayErr }]);
    }
  }, [
    inputVal,
    backend,
    opts.deliver,
    reasoningEffort,
    handleSlashCommand,
    sandboxMode,
    disconnectReason,
  ]);

  // Autocomplete matching for slash commands + lazily discovered installed skills
  const slashMatches = useMemo(
    () => (inputVal.startsWith("/") ? filterSlashCommands(inputVal, installedSkills) : []),
    [inputVal, installedSkills],
  );
  const slashPopupOpen = isSlashPopupActive(inputVal, slashMatches, slashPopupDismissed);
  const visibleSlashWindow = useMemo(
    () => getVisibleSlashWindow(slashMatches, slashSelectedIndex, 7),
    [slashMatches, slashSelectedIndex],
  );

  // Global shortcuts active across all states (modals + composer)
  useInput(
    (input, key) => {
      if (key.ctrl && input === "d") {
        if (inputVal.length > 0) {
          setStatusMsg("Press Ctrl+C to clear input, then Ctrl+D to exit.");
          return;
        }
        exit();
        return;
      }

      if (key.ctrl && input === "c") {
        const now = Date.now();
        if (modal !== "none") {
          if (modal === "approval") {
            const pendingResolve = approvalResolveRef.current;
            approvalResolveRef.current = null;
            pendingResolve?.("deny");
            setPendingApproval(null);
          }
          setModal("none");
          setStatusMsg("Closed modal. Press Ctrl+C again to exit.");
          setLastCtrlCAt(now);
          return;
        }
        if (inputVal.length > 0) {
          setInputVal("");
          setCursorPos(0);
          setSlashSelectedIndex(0);
          setSlashPopupDismissed(false);
          setStatusMsg("Cleared input. Press Ctrl+C again to exit.");
          setLastCtrlCAt(now);
          return;
        }
        if (lastCtrlCAt > 0 && now - lastCtrlCAt <= 1500) {
          exit();
          return;
        }
        setStatusMsg("Press Ctrl+C again to exit.");
        setLastCtrlCAt(now);
        return;
      }

      if (modal === "help" && (key.escape || key.return || input === "q" || input === "Q")) {
        setModal("none");
        return;
      }
    },
    { isActive: true },
  );

  // Main input handler when no modal is active
  useInput(
    (input, key) => {
      // Shift+Tab: cycle permission mode
      if (key.tab && (key.shift || input === "\x1b[Z")) {
        setPermissionMode((prev) => cyclePermissionMode(prev));
        return;
      }

      // Slash autocomplete navigation (Up/Down/Tab/Esc)
      if (slashPopupOpen) {
        if (key.downArrow) {
          setSlashSelectedIndex((prev) => stepSlashSelectionIndex(prev, 1, slashMatches.length));
          return;
        }
        if (key.upArrow) {
          setSlashSelectedIndex((prev) => stepSlashSelectionIndex(prev, -1, slashMatches.length));
          return;
        }
        if (key.tab) {
          const completed = resolveTabCompletion(
            inputVal,
            slashMatches,
            visibleSlashWindow.activeIndex,
          );
          setInputVal(completed);
          setCursorPos(completed.length);
          setSlashSelectedIndex(0);
          setSlashPopupDismissed(false);
          return;
        }
        if (key.escape) {
          setSlashPopupDismissed(true);
          return;
        }
      }

      // Ctrl+P: Sessions modal
      if (key.ctrl && input === "p") {
        setModal("sessions");
        return;
      }

      // Ctrl+S: Draft stash stack
      if (key.ctrl && input === "s") {
        if (inputVal.trim().length > 0) {
          const count = draftStackRef.current.push(inputVal);
          setInputVal("");
          setCursorPos(0);
          setSlashSelectedIndex(0);
          setSlashPopupDismissed(false);
          setDraftCount(count);
          setStatusMsg(`Draft stashed (📌 ${count}).`);
        } else {
          const popped = draftStackRef.current.pop();
          if (popped) {
            setInputVal(popped);
            setCursorPos(popped.length);
            setSlashSelectedIndex(0);
            setSlashPopupDismissed(false);
            setDraftCount(draftStackRef.current.count());
            setStatusMsg("Draft restored from stash.");
          }
        }
        return;
      }

      // Ctrl+O: Toggle tool output expand/collapse
      if (key.ctrl && input === "o") {
        setToolsExpanded((prev) => !prev);
        return;
      }

      if (key.ctrl && input === "l") {
        setSetupInitialProvider(undefined);
        setModal("model");
        return;
      }

      // Esc & Double-Esc rewind
      if (key.escape) {
        const now = Date.now();
        if (inputVal.length === 0) {
          if (lastEscAt > 0 && now - lastEscAt <= 800) {
            setModal("rewind");
            setLastEscAt(0);
            return;
          }
          setLastEscAt(now);
        }
        if (isBusy) {
          abortActiveTurn();
        }
        return;
      }

      // Multi-line / newline shortcuts: Ctrl+J or \ + Enter
      if (key.ctrl && input === "j") {
        const pos = cursorPosRef.current;
        setInputVal((prev) => prev.slice(0, pos) + "\n" + prev.slice(pos));
        updateCursorPos(pos + 1);
        return;
      }

      if (key.return || (!key.ctrl && !key.meta && (input === "\r" || input === "\n"))) {
        if (inputVal.endsWith("\\")) {
          setInputVal((prev) => prev.slice(0, -1) + "\n");
          return;
        }
        if (slashPopupOpen) {
          const selected = slashMatches[visibleSlashWindow.activeIndex];
          if (selected) {
            setInputVal("");
            updateCursorPos(0);
            setSlashSelectedIndex(0);
            setSlashPopupDismissed(false);
            void handleSlashCommand(selected.cmd);
            return;
          }
        }
        void handleSubmit();
        return;
      }

      if (key.backspace || key.delete) {
        const pos = cursorPosRef.current;
        if (pos > 0) {
          setInputVal((prev) => prev.slice(0, pos - 1) + prev.slice(pos));
          updateCursorPos(Math.max(0, pos - 1));
          setSlashSelectedIndex(0);
          setSlashPopupDismissed(false);
        }
        return;
      }

      if (key.leftArrow) {
        updateCursorPos((prev) => Math.max(0, prev - 1));
        return;
      }

      if (key.rightArrow) {
        updateCursorPos((prev) => Math.min(inputVal.length, prev + 1));
        return;
      }

      // Detect large paste burst
      if (input && !key.ctrl && !key.meta) {
        // Submit single-line chunks that arrive with a trailing CR (e.g., fast PTY writes).
        if (
          input.length > 1 &&
          input.endsWith("\r") &&
          !input.slice(0, -1).includes("\r") &&
          !input.includes("\n")
        ) {
          const lineTail = input.slice(0, -1);
          const combined =
            inputVal.slice(0, cursorPosRef.current) +
            lineTail +
            inputVal.slice(cursorPosRef.current);
          void handleSubmit(combined);
          return;
        }
        setSlashSelectedIndex(0);
        setSlashPopupDismissed(false);
        const pos = cursorPosRef.current;
        const collapsed = collapsePastedText(input, pastedChipsRef.current.size);
        if (collapsed.isChip && collapsed.chipLabel) {
          pastedChipsRef.current.set(collapsed.chipLabel, collapsed.fullContent);
          setInputVal((prev) => prev.slice(0, pos) + collapsed.displayText + prev.slice(pos));
          updateCursorPos(pos + collapsed.displayText.length);
          return;
        }

        setInputVal((prev) => prev.slice(0, pos) + input + prev.slice(pos));
        updateCursorPos(pos + input.length);
      }
    },
    { isActive: modal === "none" },
  );

  const estimatedTokens = useMemo(() => {
    return messages.reduce((acc, m) => acc + Math.ceil(m.text.length / 3.8), 0);
  }, [messages]);

  const hasTurns = messages.some((m) => m.role === "user" || m.role === "assistant");
  const modelShortName = activeModel
    ? activeModel.split("/").pop() || activeModel
    : "not configured";

  return (
    <Box flexDirection="column" paddingX={1} paddingY={0}>
      {/* 1. HeaderBar (active state only) */}
      {hasTurns && (
        <Box
          justifyContent="space-between"
          paddingX={1}
          paddingY={0}
          borderStyle="single"
          borderBottom
          borderColor={inkPalette.border}
        >
          <Box>
            <Text color={inkPalette.accent}>◆ </Text>
            <Text bold color={inkPalette.text}>
              CoreBlow v{VERSION}
            </Text>
            <Text color={inkPalette.dim}> · {shortenCwd()}</Text>
            {uiMode === "pro" && sandboxMode !== "off" && (
              <Text color={inkPalette.link}> · [sandbox:{sandboxMode}]</Text>
            )}
          </Box>
          <Box>
            {uiMode === "pro" && draftCount > 0 && (
              <Text color={inkPalette.accentSoft}>📌 {draftCount} · </Text>
            )}
            {uiMode === "pro" && (
              <Text
                bold
                color={backendBadge === "Local" ? inkPalette.accentSoft : inkPalette.success}
              >
                [{backendBadge}]
              </Text>
            )}
          </Box>
        </Box>
      )}

      {/* 2. Middle Content Area: WelcomeHero (idle) OR TranscriptView (active) */}
      {modal === "none" && !hasTurns && (
        <WelcomeHero
          model={activeModel}
          uiMode={uiMode}
          backendBadge={backendBadge}
          columns={terminalColumns}
          rows={terminalRows}
          sessionKey={sessionKeyRef.current}
          skills={installedSkills}
        />
      )}

      {modal === "none" && hasTurns && (
        <Box flexDirection="column" flexGrow={1} marginY={1}>
          {messages.slice(-12).map((msg) => {
            if (msg.role === "user") {
              return (
                <Box key={msg.id} marginY={0}>
                  <Text bold color={inkPalette.accent}>
                    coreblow ❯{" "}
                  </Text>
                  <Text color={inkPalette.text}>{msg.text}</Text>
                </Box>
              );
            }
            if (msg.role === "assistant") {
              return (
                <Box key={msg.id} marginY={0}>
                  <Text color={inkPalette.text}>{msg.text}</Text>
                </Box>
              );
            }
            if (msg.role === "tool") {
              if (msg.toolCall) {
                return <ToolRow key={msg.id} tool={msg.toolCall} expanded={toolsExpanded} />;
              }
              return (
                <Box key={msg.id} marginY={0}>
                  <Text color={inkPalette.dim}>{msg.text}</Text>
                </Box>
              );
            }
            if (msg.role === "error") {
              return (
                <Box key={msg.id} marginY={0}>
                  <Text bold color={inkPalette.error}>
                    Error: {msg.text}
                  </Text>
                </Box>
              );
            }
            return (
              <Box key={msg.id} marginY={0}>
                <Text color={inkPalette.dim}>{msg.text}</Text>
              </Box>
            );
          })}
        </Box>
      )}

      {/* 3. ModalSlot (exclusive overlay - HIDES StatusBar) */}
      {modal === "model" && (
        <Box marginY={1}>
          <ModelPickerModal
            models={modelsList}
            showCanonicalProviders={true}
            currentModel={activeModel || "not configured"}
            currentEffort={reasoningEffort}
            onConfigureProvider={(providerId) => {
              setSetupInitialProvider(providerId);
              setModal("setup");
            }}
            onSelect={(newModel, effort, saveDefault) => {
              const nextProvider = splitModelRef(newModel).provider;
              const normalized = normalizeModelId(nextProvider, newModel);

              setActiveModel(normalized);
              setReasoningEffort(effort);
              setModal("none");

              setMessages((prev) => [
                ...prev,
                {
                  id: String(Date.now()),
                  role: "system",
                  text: `Model switched to ${normalized} (effort: ${effort})${saveDefault ? " [saved default]" : ""}.`,
                },
              ]);

              if (saveDefault) {
                void saveDefaultModelConfig({ model: normalized }).catch((err) => {
                  setMessages((prev) => [
                    ...prev,
                    {
                      id: String(Date.now()),
                      role: "error",
                      text: `Failed to save default model: ${err instanceof Error ? err.message : String(err)}`,
                    },
                  ]);
                });
                void backend
                  .patchSession?.({ key: sessionKeyRef.current, model: null })
                  ?.catch(() => {});
              } else {
                void backend
                  .patchSession?.({ key: sessionKeyRef.current, model: normalized })
                  ?.catch(() => {});
              }
            }}
            onClose={() => setModal("none")}
          />
        </Box>
      )}

      {modal === "setup" && (
        <Box marginY={1}>
          <FirstRunWizard
            initialProviderId={setupInitialProvider}
            onComplete={(setup) => {
              setSetupInitialProvider(undefined);
              if (setup.model) {
                setActiveModel(setup.model);
              }
              if (setup.thinkingDefault) {
                setReasoningEffort(mapThinkingDefaultToEffort(setup.thinkingDefault));
              }
              setModal("none");
              setMessages((prev) => [
                ...prev,
                {
                  id: String(Date.now()),
                  role: "system",
                  text:
                    setup.provider === "blank"
                      ? "Setup complete! Minimal workspace defaults saved. Use /auth or /model anytime to configure a provider."
                      : `Setup complete! Configured ${setup.provider} with default model ${setup.model || "coreblow/native"}.`,
                },
              ]);
              void backend
                .patchSession?.({ key: sessionKeyRef.current, model: null })
                ?.catch(() => {});
              void backend
                .listModels()
                .then((res) => {
                  if (Array.isArray(res) && res.length > 0) {
                    setModelsList(res);
                  }
                })
                .catch(() => {});
            }}
            onCancel={() => {
              setSetupInitialProvider(undefined);
              setModal("none");
            }}
          />
        </Box>
      )}

      {modal === "diff" && (
        <Box marginY={1}>
          <DiffView diff={diffString} onClose={() => setModal("none")} />
        </Box>
      )}

      {modal === "rewind" && (
        <Box marginY={1}>
          <RewindModal
            sessionId={sessionKeyRef.current}
            onRollback={(cpId, rollbackMode: RewindMode) => {
              try {
                const res = getCheckpointManager().rollbackCheckpoint(cpId, sessionKeyRef.current);
                setModal("none");
                setMessages((prev) => [
                  ...prev,
                  {
                    id: String(Date.now()),
                    role: "system",
                    text: `${res.message} (mode: ${rollbackMode})`,
                  },
                ]);
              } catch (err) {
                setModal("none");
                setMessages((prev) => [
                  ...prev,
                  { id: String(Date.now()), role: "error", text: `Rewind failed: ${String(err)}` },
                ]);
              }
            }}
            onClose={() => setModal("none")}
          />
        </Box>
      )}

      {modal === "sessions" && (
        <Box marginY={1}>
          <SessionPickerModal
            onSelect={(selectedId) => {
              setModal("none");
              resumeSessionRecord(selectedId);
            }}
            onClose={() => setModal("none")}
          />
        </Box>
      )}

      {modal === "pool" && (
        <Box marginY={1}>
          <PoolModal
            onClose={() => setModal("none")}
            onAddKey={() => {
              setSetupInitialProvider(undefined);
              setModal("setup");
            }}
          />
        </Box>
      )}

      {modal === "memory" && (
        <Box marginY={1}>
          <MemoryModal onClose={() => setModal("none")} />
        </Box>
      )}

      {modal === "sandbox" && (
        <Box marginY={1}>
          <SandboxModal
            currentMode={sandboxMode}
            onSelectMode={async (mode) => {
              setSandboxMode(mode);
              setModal("none");
              try {
                await mutatePersistedConfig((draft) => {
                  const existingSandbox =
                    draft.sandbox && typeof draft.sandbox === "object" ? draft.sandbox : {};
                  draft.sandbox = {
                    ...existingSandbox,
                    mode,
                    enabled: mode !== "off",
                  };
                });
                setMessages((prev) => [
                  ...prev,
                  {
                    id: String(Date.now()),
                    role: "system",
                    text: `OS-level sandbox mode set to [${mode.toUpperCase()}].`,
                  },
                ]);
              } catch (err) {
                setMessages((prev) => [
                  ...prev,
                  {
                    id: String(Date.now()),
                    role: "error",
                    text: `Failed to save sandbox mode: ${err instanceof Error ? err.message : String(err)}`,
                  },
                ]);
              }
            }}
            onClose={() => setModal("none")}
          />
        </Box>
      )}

      {modal === "cron" && (
        <Box marginY={1}>
          <CronModal onClose={() => setModal("none")} />
        </Box>
      )}

      {modal === "bots" && (
        <Box marginY={1}>
          <BotsModal onClose={() => setModal("none")} />
        </Box>
      )}

      {modal === "backend" && (
        <Box marginY={1}>
          <BackendModal
            currentConfig={backendConfig}
            onSelectBackend={async (newCfg, saveDefault) => {
              setBackendConfig(newCfg);
              setModal("none");
              if (saveDefault) {
                try {
                  await mutatePersistedConfig((draft) => {
                    draft.executionBackend = newCfg;
                  });
                } catch (err) {
                  setMessages((prev) => [
                    ...prev,
                    {
                      id: String(Date.now()),
                      role: "error",
                      text: `Failed to save execution backend: ${err instanceof Error ? err.message : String(err)}`,
                    },
                  ]);
                  return;
                }
              }
              setMessages((prev) => [
                ...prev,
                {
                  id: String(Date.now()),
                  role: "system",
                  text: `Execution backend switched to [${formatBackendBadge(newCfg.type, newCfg.target)}]${saveDefault ? " (saved default)" : ""}.`,
                },
              ]);
            }}
            onClose={() => setModal("none")}
          />
        </Box>
      )}

      {modal === "approval" && pendingApproval && (
        <Box marginY={1}>
          <ApprovalModal
            tool={pendingApproval.tool}
            commandOrPath={pendingApproval.target}
            description={pendingApproval.description}
            onDecision={(decision: ApprovalDecision, comment?: string) => {
              const pendingResolve = approvalResolveRef.current;
              const gatewayApprovalId = pendingApproval.approvalId;
              approvalResolveRef.current = null;
              setModal("none");
              setPendingApproval(null);
              pendingResolve?.(decision);
              if (gatewayApprovalId && backend.resolveExecApproval) {
                const gatewayDecision = mapTuiApprovalDecisionForGateway(decision);
                void backend
                  .resolveExecApproval({ id: gatewayApprovalId, decision: gatewayDecision })
                  .catch(() => {});
              }
              setMessages((prev) => [
                ...prev,
                {
                  id: String(Date.now()),
                  role: "system",
                  text: `Approval ${decision}${comment ? ` with steering: "${comment}"` : ""}.`,
                },
              ]);
            }}
          />
        </Box>
      )}

      {modal === "help" && (
        <Box flexDirection="column" paddingX={1} paddingY={1} marginY={1} width="100%">
          <Text bold color={inkPalette.accent}>
            CoreBlow Slash Commands ({installedSkills.length} installed skills)
          </Text>
          <Box flexDirection="column" marginY={1}>
            {filterSlashCommands("").map((c) => (
              <Box key={c.cmd} flexDirection="row">
                <Box
                  width={Math.min(38, Math.max(24, terminalColumns - 30))}
                  flexShrink={0}
                  marginRight={2}
                >
                  <Text>
                    <Text bold color={inkPalette.accent}>
                      {c.cmd}
                    </Text>
                    {c.argHint ? <Text color={inkPalette.dim}> {c.argHint}</Text> : null}
                  </Text>
                </Box>
                <Box flexGrow={1} flexShrink={1}>
                  <Text>
                    {c.category ? (
                      <Text
                        color={inkPalette.dim}
                      >{`[${SLASH_CATEGORY_LABELS[c.category]}] `}</Text>
                    ) : null}
                    <Text color={inkPalette.text}>{c.desc}</Text>
                  </Text>
                </Box>
              </Box>
            ))}
          </Box>
          <Text color={inkPalette.dim}>
            Type /skills to list skills · Esc, q, or Enter to close.
          </Text>
        </Box>
      )}

      {/* 4. Bottom-Pinned Rounded Orange Composer & Whisper-Quiet Footer */}
      {modal === "none" && (
        <Box flexDirection="column" marginTop={1}>
          {/* Autocomplete suggestions rendered borderless ABOVE the composer */}
          {slashPopupOpen && (
            <Box flexDirection="column" paddingX={1} marginBottom={0}>
              {visibleSlashWindow.items.map((m, idx) => {
                const absoluteIdx = visibleSlashWindow.windowStart + idx;
                const isSelected = absoluteIdx === visibleSlashWindow.activeIndex;
                const badge = m.isSkill
                  ? "[skill]"
                  : m.category
                    ? `[${SLASH_CATEGORY_LABELS[m.category]}]`
                    : "";
                return (
                  <Box key={m.cmd} justifyContent="space-between">
                    <Text>
                      <Text color={isSelected ? inkPalette.accent : inkPalette.dim}>
                        {isSelected ? "❯ " : "  "}
                        {m.cmd}
                      </Text>
                      {m.argHint ? <Text color={inkPalette.dim}> {m.argHint}</Text> : null}
                    </Text>
                    <Text color={inkPalette.dim}>
                      {m.desc}{" "}
                      {badge ? (
                        <Text color={m.isSkill ? inkPalette.accentSoft : inkPalette.dim}>
                          {badge}
                        </Text>
                      ) : null}
                    </Text>
                  </Box>
                );
              })}
            </Box>
          )}

          {/* Bottom-Pinned Rounded Orange Composer Box */}
          <Box borderStyle="round" borderColor={inkPalette.accent} paddingX={1} width="100%">
            <Text bold color={inkPalette.accent}>
              ❯{" "}
            </Text>
            {inputVal ? (
              <Text color={inkPalette.text}>
                {inputVal.slice(0, cursorPos)}
                <Text inverse color={inkPalette.accent}>
                  {inputVal[cursorPos] || " "}
                </Text>
                {inputVal.slice(cursorPos + 1)}
              </Text>
            ) : (
              <Text italic color={inkPalette.dim}>
                Type a message, /command, @file, or !shell...
              </Text>
            )}
          </Box>

          {/* Whisper-Quiet Borderless 1-Line Footer */}
          <StatusBar
            model={activeModel}
            provider={activeModel ? splitModelRef(activeModel).provider : undefined}
            permissionMode={permissionMode}
            backendBadge={backendBadge}
            uiMode={uiMode}
            usedTokens={estimatedTokens}
            isBusy={isBusy}
            statusMsg={statusMsg}
            columns={terminalColumns}
          />
        </Box>
      )}
    </Box>
  );
};
