import { randomUUID } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { Box, Text, useInput, useApp } from "ink";
import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { syncBundledSkills } from "../../agents/skills/bundled-sync.js";
import { recordTerminalSessionBreadcrumb } from "../../cli/session-resume.js";
import { mutatePersistedConfig, saveDefaultModelConfig } from "../../cli/setup-state.js";
import { loadConfig } from "../../config/config.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import { DEFAULT_GATEWAY_PORT } from "../../config/paths.js";
import {
  executeCommandOnBackend,
  formatBackendBadge,
  type ExecutionBackendConfig,
} from "../../execution/execution-backend.js";
import { setEmbeddedExecApprovalHandler } from "../../infra/embedded-exec-approval.js";
import { type SandboxMode } from "../../security/os-sandbox.js";
import { getSqliteSession, isSqliteAvailable } from "../../sessions/sqlite-session-store.js";
import { getUnifiedSession } from "../../sessions/unified-session-store.js";
import { VERSION } from "../../version.js";
import {
  buildSlashHelpDocument,
  loadInstalledSkillsMetadata,
  resolveCanonicalSlashCommand,
  SLASH_CATEGORY_LABELS,
  type InstalledSkillMetadata,
} from "../slash-registry.js";
import type { ChatSideResultPayload, TuiBackend, TuiModelChoice } from "../tui-backend.js";
import { extractTextFromMessage } from "../tui-formatters.js";
import type { TuiOptions } from "../tui-types.js";
import { ApprovalModal, type ApprovalDecision } from "./ApprovalModal.js";
import { BackendModal } from "./BackendModal.js";
import { BotsModal } from "./BotsModal.js";
import {
  applyChatDeltaMessage,
  applyChatFinalMessage,
  isMatchingChatSessionKey,
  type ChatStreamPayload,
} from "./chat-stream-events.js";
import { CommandPaletteModal } from "./CommandPaletteModal.js";
import { expandContextReferences } from "./context-expander.js";
import type { ContextTelemetryStats } from "./context-telemetry.js";
import { CronModal } from "./CronModal.js";
import { DiffView } from "./DiffView.js";
import { FirstRunWizard } from "./FirstRunWizard.js";
import { HelpView } from "./HelpView.js";
import {
  cyclePermissionMode,
  getVisibleSlashWindow,
  collapsePastedText,
  expandPastedChips,
  filterSlashCommands,
  isSlashPopupActive,
  parseShellEscape,
  isDangerousShellCommand,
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
import {
  InputHistoryRing,
  PromptQueueManager,
  SessionLoopManager,
  type SessionLoopTickContext,
} from "./session-history-store.js";
import { SessionPickerModal } from "./SessionPickerModal.js";
import { SkillsModal, type SkillsModalTab } from "./SkillsModal.js";
import {
  applyChatSideResultMessage,
  dispatchSlashCommand,
  evaluateEmbeddedExecPermission,
  executeRewindAction,
  formatApprovalSteeringPrompt,
  formatMessageTimestamp,
  formatPendingImagesBlock,
  nextTuiMessageId,
  type BackgroundTaskEntry,
  type ReasoningDisplayMode,
  type TuiMessageItem,
  type TuiModalName,
} from "./slash-dispatch.js";
import { StatusBar } from "./StatusBar.js";
import { getInkPalette, subscribeSkinChange } from "./theme.js";
import { settleRunningToolCallMessages, upsertToolCallMessage } from "./tool-call-events.js";
import { ToolRow } from "./ToolRow.js";
import type {
  ApprovalsPolicyMode,
  AutoPruneMode,
  BusySubmitMode,
  TuiImageAttachment,
  TuiStatusbarConfig,
  VoiceUiMode,
} from "./tui-new-commands.js";
import { parseSquadMention, executeWarRoomTurn } from "./warroom-cli.js";
import { WelcomeHero } from "./WelcomeHero.js";

export type MessageItem = TuiMessageItem;

export interface CoreBlowAppProps {
  backend: TuiBackend;
  opts: TuiOptions;
  needsSetup?: boolean;
}

type ExtendedConfigShape = {
  uiMode?: "basic" | "pro";
  sandbox?: { mode?: SandboxMode; enabled?: boolean };
  executionBackend?: ExecutionBackendConfig;
};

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

function normalizeMessageRole(raw: string): MessageItem["role"] {
  if (
    raw === "user" ||
    raw === "assistant" ||
    raw === "system" ||
    raw === "tool" ||
    raw === "error"
  ) {
    return raw;
  }
  return "user";
}

export const CoreBlowApp: React.FC<CoreBlowAppProps> = ({ backend, opts, needsSetup = false }) => {
  const { exit } = useApp();
  const cfg = loadConfig();
  const extCfg = cfg as unknown as ExtendedConfigShape;

  const initialModalState: TuiModalName =
    opts.initialModal && opts.initialModal !== "none"
      ? (opts.initialModal as TuiModalName)
      : needsSetup
        ? "setup"
        : "none";

  const [modal, setModal] = useState<TuiModalName>(initialModalState);
  const [setupInitialProvider, setSetupInitialProvider] = useState<string | undefined>(undefined);
  const [skillsInitialTab, setSkillsInitialTab] = useState<SkillsModalTab>("installed");
  const [uiMode, setUiMode] = useState<"basic" | "pro">(extCfg.uiMode || "pro");
  const [sandboxMode, setSandboxMode] = useState<SandboxMode>(
    extCfg.sandbox?.mode || (extCfg.sandbox?.enabled ? "regular" : "off"),
  );
  const [skinVersion, setSkinVersion] = useState(0);
  const palette = getInkPalette();

  const isEmbeddedBackend = backend.connection.url.includes("embedded");
  const [disconnectReason, setDisconnectReason] = useState<string | null>(
    () => backend.lastDisconnectReason ?? null,
  );

  const initialSessionKey = useMemo(
    () => resolveInitialTuiSessionKey(opts.session),
    [opts.session],
  );
  const sessionKeyRef = useRef(initialSessionKey);
  const [sessionTitle, setSessionTitle] = useState<string>(initialSessionKey);

  const [messages, setMessages] = useState<MessageItem[]>(() => {
    const initiallyReady = isEmbeddedBackend || Boolean(backend.isConnected?.());
    const initText = initiallyReady
      ? `CoreBlow v${VERSION} ready · Type / for commands, @ for context, ! for local shell, Ctrl+K palette, Ctrl+P sessions.`
      : `Connecting to CoreBlow Gateway (${backend.connection.url}) · Type / for commands, Ctrl+C to cancel.`;
    return [{ id: "init", role: "system", text: initText, createdAt: Date.now() }];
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
  const reasoningEffortRef = useRef(reasoningEffort);
  useEffect(() => {
    reasoningEffortRef.current = reasoningEffort;
  }, [reasoningEffort]);

  const [reasoningDisplayMode, setReasoningDisplayMode] = useState<ReasoningDisplayMode>("show");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("manual");
  const permissionModeRef = useRef<PermissionMode>("manual");
  const [approvalsMode, setApprovalsMode] = useState<ApprovalsPolicyMode>("manual");
  const approvalsModeRef = useRef<ApprovalsPolicyMode>("manual");
  useEffect(() => {
    approvalsModeRef.current = approvalsMode;
  }, [approvalsMode]);

  const [isBusy, setIsBusy] = useState(false);
  const isBusyRef = useRef(false);
  useEffect(() => {
    isBusyRef.current = isBusy;
  }, [isBusy]);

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
  const activeRunIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeRunIdRef.current = activeRunId;
  }, [activeRunId]);

  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [showTimestamps, setShowTimestamps] = useState(false);
  const [statusbarConfig, setStatusbarConfig] = useState<TuiStatusbarConfig>({
    enabled: true,
    battery: false,
    indicator: "unicode",
  });
  const [footerEnabled, setFooterEnabled] = useState(true);
  const [busyMode, setBusyMode] = useState<BusySubmitMode>("queue");
  const busyModeRef = useRef<BusySubmitMode>("queue");
  useEffect(() => {
    busyModeRef.current = busyMode;
  }, [busyMode]);

  const [autopruneMode, setAutopruneMode] = useState<AutoPruneMode>("off");
  const [voiceMode, setVoiceMode] = useState<VoiceUiMode>("off");
  const [memoryApprovalEnabled, setMemoryApprovalEnabled] = useState(true);
  const [disabledTools, setDisabledTools] = useState<Set<string>>(() => new Set());
  const [pendingImages, setPendingImages] = useState<TuiImageAttachment[]>([]);
  const pendingImagesRef = useRef<TuiImageAttachment[]>([]);
  useEffect(() => {
    pendingImagesRef.current = pendingImages;
  }, [pendingImages]);

  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTaskEntry[]>([]);
  const [telemetryStats, setTelemetryStats] = useState<ContextTelemetryStats>({
    compactionsCount: 0,
    compactedTokensSaved: 0,
    totalDurationMs: 0,
    totalOutputTokens: 0,
  });
  const turnStartMsRef = useRef<number | null>(null);

  const [diffString, setDiffString] = useState("");
  const [terminalColumns, setTerminalColumns] = useState(process.stdout.columns || 80);
  const [terminalRows, setTerminalRows] = useState(process.stdout.rows || 24);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [pendingApproval, setPendingApproval] = useState<{
    approvalId?: string;
    tool: string;
    target: string;
    description?: string;
  } | null>(null);
  const toolStartTimesRef = useRef<Map<string, number>>(new Map());
  const approvalResolveRef = useRef<((decision: ApprovalDecision) => void) | null>(null);

  // Input history, draft stash, pasted chips, prompt queue, and recurring loop
  const inputHistoryRef = useRef(new InputHistoryRing(200));
  const draftStackRef = useRef(new DraftStashStack());
  const pastedChipsRef = useRef(new Map<string, string>());
  const promptQueueRef = useRef(new PromptQueueManager());
  const sessionLoopRef = useRef(new SessionLoopManager());
  const [draftCount, setDraftCount] = useState(0);
  const [queueCount, setQueueCount] = useState(0);
  const [loopActive, setLoopActive] = useState(false);

  const syncQueueCount = useCallback(() => {
    setQueueCount(promptQueueRef.current.size);
  }, []);

  const syncLoopActive = useCallback(() => {
    setLoopActive(sessionLoopRef.current.getStatus().active);
  }, []);

  // Dispose recurring loop timer cleanly on unmount
  useEffect(() => {
    const loop = sessionLoopRef.current;
    return () => {
      loop.dispose();
    };
  }, []);

  // Subscribe to runtime skin changes so palette re-renders immediately
  useEffect(() => {
    return subscribeSkinChange(() => {
      setSkinVersion((v) => v + 1);
    });
  }, []);

  const appendMessage = useCallback((role: MessageItem["role"], text: string) => {
    setMessages((prev) => [
      ...prev,
      { id: nextTuiMessageId(role), role, text, createdAt: Date.now() },
    ]);
  }, []);

  const syncPermissionMode = useCallback(
    (nextMode: PermissionMode) => {
      permissionModeRef.current = nextMode;
      setPermissionMode(nextMode);
      backend.setPermissionMode?.(sessionKeyRef.current, nextMode);
      void backend
        .patchSession?.({ key: sessionKeyRef.current, permissionMode: nextMode })
        ?.catch(() => {});
    },
    [backend],
  );

  // Enforce active permissionMode & approvalsMode in embedded exec approval handler
  useEffect(() => {
    if (!isEmbeddedBackend) {
      return;
    }
    setEmbeddedExecApprovalHandler(async (req) => {
      const evaluation = evaluateEmbeddedExecPermission({
        permissionMode: permissionModeRef.current,
        approvalsMode: approvalsModeRef.current,
        req,
      });
      if (evaluation.action === "allow") {
        return evaluation.decision;
      }
      if (evaluation.action === "deny") {
        appendMessage("system", evaluation.reason);
        return "deny";
      }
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
  }, [isEmbeddedBackend, appendMessage]);

  const triggerRedraw = useCallback(() => {
    if (process.stdout.isTTY && !process.env.VITEST) {
      process.stdout.write("\x1b[2J\x1b[H");
    }
    setTerminalColumns(process.stdout.columns || 80);
    setTerminalRows(process.stdout.rows || 24);
    setSkinVersion((v) => v + 1);
  }, []);

  useEffect(() => {
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      if (resizeTimer) {
        clearTimeout(resizeTimer);
      }
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (process.stdout.isTTY && !process.env.VITEST) {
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

  // Lazily sync bundled skills (when state dir is isolated or outside Vitest) and scan SKILL.md frontmatter without blocking first paint
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) {
        return;
      }
      const workspaceDir = loadConfig().agents?.defaults?.workspace?.trim() || process.cwd();
      const refreshSkills = () => {
        try {
          const skills = loadInstalledSkillsMetadata({ workspaceDir });
          if (!cancelled) {
            setInstalledSkills(skills);
          }
        } catch {
          // Best-effort skill scan
        }
      };
      refreshSkills();

      if (!process.env.VITEST || process.env.COREBLOW_STATE_DIR) {
        void syncBundledSkills()
          .then((syncRes) => {
            if (!cancelled && (syncRes.synced.length > 0 || syncRes.updated.length > 0)) {
              refreshSkills();
            }
          })
          .catch(() => undefined);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const [backendConfig, setBackendConfig] = useState<ExecutionBackendConfig>({
    type: opts.backendType || extCfg.executionBackend?.type || "local",
    target: opts.backendTarget || extCfg.executionBackend?.target,
  });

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
    setScrollOffset(0);
    recordTerminalSessionBreadcrumb({ sessionId, cwd: process.cwd() });
    try {
      const rec = isSqliteAvailable() ? getSqliteSession(sessionId) : getUnifiedSession(sessionId);
      if (rec && Array.isArray(rec.messages) && rec.messages.length > 0) {
        const lastExchanges = rec.messages.slice(-6);
        const recapTitle = rec.title || rec.id;
        setSessionTitle(recapTitle);
        const recapMessages: MessageItem[] = [
          {
            id: nextTuiMessageId("recap_header"),
            role: "system",
            text: `── Previous Conversation Recap (${recapTitle}) ──`,
            createdAt: Date.now(),
          },
          ...lastExchanges.map((m) => ({
            id: m.id || nextTuiMessageId("recap"),
            role: normalizeMessageRole(m.role),
            text: m.content,
            createdAt: m.createdAt || Date.now(),
          })),
          {
            id: nextTuiMessageId("recap_footer"),
            role: "system",
            text: `Resumed session ${recapTitle}. Enter a prompt to continue.`,
            createdAt: Date.now(),
          },
        ];
        setMessages(recapMessages);
        if (rec.model) {
          setActiveModel(rec.model);
        }
      } else {
        setSessionTitle(sessionId);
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
                  text: `CoreBlow v${VERSION} ready · Type / for commands, @ for context, ! for local shell, Ctrl+K palette, Ctrl+P sessions.`,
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

  const abortActiveTurn = useCallback(() => {
    const runId = activeRunIdRef.current;
    if (runId) {
      void backend.abortChat({ sessionKey: sessionKeyRef.current, runId }).catch(() => {});
      activeRunIdRef.current = null;
      setActiveRunId(null);
      isBusyRef.current = false;
      setIsBusy(false);
      setStatusMsg(null);
      appendMessage("system", "Turn aborted.");
    }
  }, [backend, appendMessage]);

  const enqueueSteeringPrompt = useCallback(
    (promptText: string) => {
      const added = promptQueueRef.current.enqueue(promptText);
      if (added && promptQueueRef.current.size > 1) {
        promptQueueRef.current.move(promptQueueRef.current.size, 1);
      }
      syncQueueCount();
    },
    [syncQueueCount],
  );

  const sendPromptText = useCallback(
    async (
      promptText: string,
      sendOpts?: { displayText?: string; statusLabel?: string; bypassBusyPolicy?: boolean },
    ) => {
      const trimmed = promptText.trim();
      if (!trimmed) {
        return;
      }

      if (isBusyRef.current && !sendOpts?.bypassBusyPolicy) {
        const mode = busyModeRef.current;
        if (mode === "queue") {
          promptQueueRef.current.enqueue(trimmed);
          syncQueueCount();
          appendMessage(
            "system",
            `Queued prompt #${promptQueueRef.current.size}: "${trimmed.slice(0, 80)}${trimmed.length > 80 ? "…" : ""}"`,
          );
          return;
        }
        if (mode === "steer") {
          enqueueSteeringPrompt(trimmed);
          appendMessage(
            "system",
            `Queued steering prompt for active turn: "${trimmed.slice(0, 80)}${trimmed.length > 80 ? "…" : ""}"`,
          );
          return;
        }
        if (mode === "interrupt") {
          abortActiveTurn();
        }
      }

      const attachedBlock = formatPendingImagesBlock(pendingImagesRef.current);
      if (attachedBlock) {
        pendingImagesRef.current = [];
        setPendingImages([]);
      }
      const finalMessage = `${attachedBlock}${trimmed}`;

      setScrollOffset(0);
      appendMessage("user", sendOpts?.displayText ?? trimmed);
      isBusyRef.current = true;
      setIsBusy(true);
      setStatusMsg(sendOpts?.statusLabel ?? "Thinking...");
      turnStartMsRef.current = Date.now();

      try {
        const res = await backend.sendChat({
          sessionKey: sessionKeyRef.current,
          message: finalMessage,
          thinking: reasoningEffortRef.current,
          deliver: opts.deliver,
        });
        activeRunIdRef.current = res.runId;
        setActiveRunId(res.runId);
      } catch (err) {
        isBusyRef.current = false;
        setIsBusy(false);
        setStatusMsg(null);
        turnStartMsRef.current = null;
        const errText = String(err);
        const isDisconnected = /gateway not connected/i.test(errText);
        const effectiveReason = disconnectReason ?? backend.lastDisconnectReason;
        const displayErr = isDisconnected
          ? `Send failed: Gateway not connected${effectiveReason ? ` (${effectiveReason})` : ""}. Check \`coreblow gateway status\` or run \`coreblow tui --local\`.`
          : `Send failed: ${errText}`;
        appendMessage("error", displayErr);
      }
    },
    [
      abortActiveTurn,
      appendMessage,
      backend,
      disconnectReason,
      enqueueSteeringPrompt,
      opts.deliver,
      syncQueueCount,
    ],
  );

  const sendPromptTextRef = useRef(sendPromptText);
  useEffect(() => {
    sendPromptTextRef.current = sendPromptText;
  }, [sendPromptText]);

  const drainNextQueuedPrompt = useCallback(() => {
    if (isBusyRef.current || promptQueueRef.current.size === 0) {
      return;
    }
    const next = promptQueueRef.current.dequeue();
    syncQueueCount();
    if (!next) {
      return;
    }
    queueMicrotask(() => {
      void sendPromptTextRef.current(next.prompt, {
        displayText: next.prompt,
        statusLabel: "Running queued prompt...",
        bypassBusyPolicy: true,
      });
    });
  }, [syncQueueCount]);

  // Subscribe to backend events (including `chat`, `chat.side_result`, `agent`, `exec.approval.requested`)
  useEffect(() => {
    backend.onEvent = (evt) => {
      if (evt.event === "chat.side_result") {
        const payload = evt.payload as ChatSideResultPayload | undefined;
        if (!payload || !isMatchingChatSessionKey(payload.sessionKey, sessionKeyRef.current)) {
          return;
        }
        const sideRunId =
          typeof payload.runId === "string" && payload.runId.trim()
            ? payload.runId.trim()
            : undefined;
        setMessages(
          (prev) => applyChatSideResultMessage(prev, payload, sessionKeyRef.current).messages,
        );
        if (!sideRunId || sideRunId === activeRunIdRef.current) {
          isBusyRef.current = false;
          setIsBusy(false);
          activeRunIdRef.current = null;
          setActiveRunId(null);
          setStatusMsg(null);
          drainNextQueuedPrompt();
        }
        return;
      }

      if (evt.event === "chat") {
        const payload = evt.payload as ChatStreamPayload | undefined;
        if (!payload || !isMatchingChatSessionKey(payload.sessionKey, sessionKeyRef.current)) {
          return;
        }
        if (payload.state === "delta") {
          setMessages((prev) =>
            applyChatDeltaMessage(prev, payload, Date.now(), (msg) => ({
              ...msg,
              createdAt: Date.now(),
            })),
          );
        } else if (payload.state === "final" || payload.state === "aborted") {
          isBusyRef.current = false;
          setIsBusy(false);
          activeRunIdRef.current = null;
          setActiveRunId(null);
          setStatusMsg(null);
          const settleStatus = payload.state === "aborted" ? "error" : "success";
          const durationMs =
            turnStartMsRef.current !== null ? Math.max(1, Date.now() - turnStartMsRef.current) : 0;
          turnStartMsRef.current = null;

          const payloadAssistantText =
            payload.state === "final" && payload.message != null
              ? extractTextFromMessage(payload.message)
              : "";

          setMessages((prev) => {
            const settled = settleRunningToolCallMessages(
              prev,
              settleStatus,
              toolStartTimesRef.current,
            );
            return payload.state === "final"
              ? applyChatFinalMessage(settled, payload, Date.now(), (msg) => ({
                  ...msg,
                  createdAt: Date.now(),
                }))
              : settled;
          });

          if (payload.state === "final" && durationMs > 0 && payloadAssistantText) {
            const outputTokens = Math.max(1, Math.ceil(payloadAssistantText.length / 3.8));
            setTelemetryStats((prev) => ({
              ...prev,
              lastDurationMs: durationMs,
              lastOutputTokens: outputTokens,
              totalDurationMs: (prev.totalDurationMs ?? 0) + durationMs,
              totalOutputTokens: (prev.totalOutputTokens ?? 0) + outputTokens,
            }));
          }

          // Check active `/loop --until <condition>` against latest assistant reply
          const loopStatus = sessionLoopRef.current.getStatus();
          if (
            payload.state === "final" &&
            loopStatus.active &&
            loopStatus.untilCondition &&
            payloadAssistantText.toLowerCase().includes(loopStatus.untilCondition.toLowerCase())
          ) {
            sessionLoopRef.current.stop();
            syncLoopActive();
            appendMessage(
              "system",
              `Session loop stopped: matched --until condition "${loopStatus.untilCondition}".`,
            );
          }

          drainNextQueuedPrompt();
        } else if (payload.state === "error") {
          isBusyRef.current = false;
          setIsBusy(false);
          activeRunIdRef.current = null;
          setActiveRunId(null);
          setStatusMsg(null);
          turnStartMsRef.current = null;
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
              id: nextTuiMessageId("err"),
              role: "error",
              text,
              createdAt: Date.now(),
            },
          ]);
          drainNextQueuedPrompt();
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
          typeof payload?.request?.sessionKey === "string" ? payload.request.sessionKey : undefined;
        if (
          approvalId &&
          (!reqSessionKey || isMatchingChatSessionKey(reqSessionKey, sessionKeyRef.current))
        ) {
          const command =
            typeof payload.request?.command === "string" ? payload.request.command : approvalId;
          const cwd = typeof payload.request?.cwd === "string" ? payload.request.cwd : undefined;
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
  }, [
    activeModel,
    appendMessage,
    backend,
    cfg.models?.providers,
    drainNextQueuedPrompt,
    syncLoopActive,
  ]);

  const onLoopTick = useCallback(
    async (tickCtx: SessionLoopTickContext) => {
      syncLoopActive();
      const label =
        tickCtx.maxRuns !== null
          ? `[Loop ${tickCtx.runNumber}/${tickCtx.maxRuns}]`
          : `[Loop #${tickCtx.runNumber}]`;
      if (isBusyRef.current) {
        promptQueueRef.current.enqueue(tickCtx.prompt);
        syncQueueCount();
        appendMessage("system", `${label} Busy — queued tick prompt.`);
        return;
      }
      await sendPromptTextRef.current(tickCtx.prompt, {
        displayText: `${label} ${tickCtx.prompt}`,
        statusLabel: `${label} running...`,
        bypassBusyPolicy: true,
      });
    },
    [appendMessage, syncLoopActive, syncQueueCount],
  );

  const handleSlashCommand = useCallback(
    async (cmdText: string) => {
      await dispatchSlashCommand(cmdText, {
        backend,
        isEmbeddedBackend,
        backendBadge,
        sessionKey: sessionKeyRef.current,
        setSessionKey: (nextKey) => {
          sessionKeyRef.current = nextKey;
        },
        sessionTitle,
        setSessionTitle,
        messages,
        setMessages,
        appendMessage,
        activeModel,
        setActiveModel,
        modelsList,
        setModelsList,
        reasoningEffort,
        setReasoningEffort,
        reasoningDisplayMode,
        setReasoningDisplayMode,
        permissionMode,
        syncPermissionMode,
        approvalsMode,
        setApprovalsMode,
        uiMode,
        setUiMode,
        sandboxMode,
        toolsExpanded,
        setToolsExpanded,
        showTimestamps,
        setShowTimestamps,
        statusbarConfig,
        setStatusbarConfig,
        footerEnabled,
        setFooterEnabled,
        busyMode,
        setBusyMode,
        autopruneMode,
        setAutopruneMode,
        voiceMode,
        setVoiceMode,
        memoryApprovalEnabled,
        setMemoryApprovalEnabled,
        disabledTools,
        setDisabledTools,
        installedSkills,
        setInstalledSkills,
        setSkillsInitialTab,
        inputVal,
        setInputVal: (text) => {
          setInputVal(text);
          updateCursorPos(text.length);
        },
        setModal,
        setSetupInitialProvider,
        setDiffString,
        isBusy,
        setIsBusy: (busy) => {
          isBusyRef.current = busy;
          setIsBusy(busy);
        },
        setStatusMsg,
        setActiveRunId: (id) => {
          activeRunIdRef.current = id;
          setActiveRunId(id);
        },
        abortActiveTurn,
        resumeSessionRecord,
        sendPromptText,
        enqueueSteeringPrompt,
        promptQueue: promptQueueRef.current,
        syncQueueCount,
        sessionLoop: sessionLoopRef.current,
        syncLoopActive,
        onLoopTick,
        backgroundTasks,
        addBackgroundTask: (task) => {
          setBackgroundTasks((prev) => [...prev.slice(-19), task]);
        },
        telemetryStats,
        recordCompaction: (savedTokens) => {
          setTelemetryStats((prev) => ({
            ...prev,
            compactionsCount: (prev.compactionsCount ?? 0) + 1,
            compactedTokensSaved: (prev.compactedTokensSaved ?? 0) + Math.max(0, savedTokens),
          }));
        },
        resetTelemetry: () => {
          setTelemetryStats({
            compactionsCount: 0,
            compactedTokensSaved: 0,
            totalDurationMs: 0,
            totalOutputTokens: 0,
          });
        },
        attachImage: (attachment) => {
          setPendingImages((prev) => {
            const next = [...prev, attachment];
            pendingImagesRef.current = next;
            return next;
          });
        },
        clearPendingImages: () => {
          pendingImagesRef.current = [];
          setPendingImages([]);
        },
        triggerRedraw,
        deliver: opts.deliver,
        exit,
      });
    },
    [
      abortActiveTurn,
      activeModel,
      appendMessage,
      approvalsMode,
      autopruneMode,
      backend,
      backendBadge,
      backgroundTasks,
      busyMode,
      disabledTools,
      enqueueSteeringPrompt,
      exit,
      footerEnabled,
      inputVal,
      installedSkills,
      isBusy,
      isEmbeddedBackend,
      memoryApprovalEnabled,
      messages,
      modelsList,
      onLoopTick,
      opts.deliver,
      permissionMode,
      reasoningDisplayMode,
      reasoningEffort,
      resumeSessionRecord,
      sandboxMode,
      sendPromptText,
      sessionTitle,
      showTimestamps,
      statusbarConfig,
      syncLoopActive,
      syncPermissionMode,
      syncQueueCount,
      telemetryStats,
      toolsExpanded,
      triggerRedraw,
      uiMode,
      updateCursorPos,
      voiceMode,
    ],
  );

  const handleSubmit = useCallback(
    async (overrideRawText?: string) => {
      let rawText = (overrideRawText ?? inputVal).trim();
      if (!rawText) return;

      // Expand any paste chips back to original full content
      if (pastedChipsRef.current.size > 0) {
        rawText = expandPastedChips(rawText, pastedChipsRef.current);
        pastedChipsRef.current.clear();
      }

      inputHistoryRef.current.push(rawText);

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
        setScrollOffset(0);
        appendMessage("user", rawText);
        isBusyRef.current = true;
        setIsBusy(true);
        setStatusMsg(`War Room specialist [@${squadCheck.role}] working...`);

        try {
          const squadRes = await executeWarRoomTurn({
            role: squadCheck.role || "lead",
            prompt: squadCheck.cleanPrompt,
            sessionId: sessionKeyRef.current,
          });
          isBusyRef.current = false;
          setIsBusy(false);
          setStatusMsg(null);
          appendMessage("assistant", squadRes.response);
        } catch (err) {
          isBusyRef.current = false;
          setIsBusy(false);
          setStatusMsg(null);
          appendMessage("error", `War Room turn failed: ${String(err)}`);
        }
        return;
      }

      // 3. Local shell escape (!command)
      const shellParsed = parseShellEscape(rawText);
      if (shellParsed.isShell) {
        const danger = isDangerousShellCommand(shellParsed.command);
        if (danger.dangerous) {
          appendMessage("user", `!${shellParsed.command}`);
          appendMessage("error", danger.reason || "Dangerous shell command blocked.");
          return;
        }

        appendMessage("user", `!${shellParsed.command}`);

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

          appendMessage(
            "tool",
            `! ${shellParsed.command} ${statusIcon} [${badge}]\n${out || "(no output)"}`,
          );
        } catch (err) {
          appendMessage(
            "error",
            `Execution failed on [${formatBackendBadge(effectiveBackend.type, effectiveBackend.target)}]: ${String(err)}`,
          );
        }
        return;
      }

      // 4. Context references (@file, @diff, etc.)
      const contextRes = expandContextReferences(rawText);
      if (contextRes.refused) {
        appendMessage("error", contextRes.refused);
        return;
      }

      if (contextRes.warnings.length > 0) {
        for (const w of contextRes.warnings) {
          appendMessage("system", w);
        }
      }

      await sendPromptText(contextRes.expanded, {
        displayText: rawText,
        statusLabel: "Thinking...",
      });
    },
    [
      appendMessage,
      backendConfig,
      handleSlashCommand,
      inputVal,
      sandboxMode,
      sendPromptText,
      updateCursorPos,
    ],
  );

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

  const visibleMessageLimit = Math.max(12, terminalRows - 10);
  const maxScrollOffset = Math.max(0, messages.length - visibleMessageLimit);
  const clampedScrollOffset = Math.min(scrollOffset, maxScrollOffset);
  const visibleMessages = useMemo(() => {
    const endIdx = messages.length - clampedScrollOffset;
    const startIdx = Math.max(0, endIdx - visibleMessageLimit);
    return messages.slice(startIdx, endIdx);
  }, [messages, clampedScrollOffset, visibleMessageLimit]);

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
          updateCursorPos(0);
          setSlashSelectedIndex(0);
          setSlashPopupDismissed(false);
          inputHistoryRef.current.resetNavigation();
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
      // Shift+Tab: cycle permission mode and enforce it in backend + approval handler
      if (key.tab && (key.shift || input === "\x1b[Z")) {
        syncPermissionMode(cyclePermissionMode(permissionModeRef.current));
        return;
      }

      // Transcript scrolling: PageUp/PageDown or Shift+Up/Shift+Down
      if (key.pageUp || (key.shift && key.upArrow)) {
        const step = Math.max(3, Math.floor(visibleMessageLimit / 2));
        setScrollOffset((prev) => Math.min(maxScrollOffset, prev + step));
        return;
      }
      if (key.pageDown || (key.shift && key.downArrow)) {
        const step = Math.max(3, Math.floor(visibleMessageLimit / 2));
        setScrollOffset((prev) => Math.max(0, prev - step));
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
          updateCursorPos(completed.length);
          setSlashSelectedIndex(0);
          setSlashPopupDismissed(false);
          return;
        }
        if (key.escape) {
          setSlashPopupDismissed(true);
          return;
        }
      } else {
        // Input history Up/Down navigation preserving active unsent draft
        if (key.upArrow) {
          const previous = inputHistoryRef.current.navigateUp(inputVal);
          if (previous !== null) {
            setInputVal(previous);
            updateCursorPos(previous.length);
            setSlashSelectedIndex(0);
            setSlashPopupDismissed(true);
          }
          return;
        }
        if (key.downArrow) {
          const next = inputHistoryRef.current.navigateDown();
          if (next !== null) {
            setInputVal(next);
            updateCursorPos(next.length);
            setSlashSelectedIndex(0);
            setSlashPopupDismissed(true);
          }
          return;
        }
      }

      // Ctrl+K: Fuzzy Command Palette
      if (key.ctrl && input === "k") {
        setModal("palette");
        return;
      }

      // Ctrl+P: Sessions modal
      if (key.ctrl && input === "p") {
        setModal("sessions");
        return;
      }

      // Ctrl+G: External $EDITOR prompt compose (`/prompt`)
      if (key.ctrl && input === "g") {
        void handleSlashCommand("/prompt");
        return;
      }

      // Alt+V: Clipboard image attach (`/paste`)
      if (key.meta && (input === "v" || input === "V")) {
        void handleSlashCommand("/paste");
        return;
      }

      // Ctrl+S: Draft stash stack
      if (key.ctrl && input === "s") {
        if (inputVal.trim().length > 0) {
          const count = draftStackRef.current.push(inputVal);
          setInputVal("");
          updateCursorPos(0);
          setSlashSelectedIndex(0);
          setSlashPopupDismissed(false);
          setDraftCount(count);
          setStatusMsg(`Draft stashed (📌 ${count}).`);
        } else {
          const popped = draftStackRef.current.pop();
          if (popped) {
            setInputVal(popped);
            updateCursorPos(popped.length);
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

      // Multi-line / newline shortcuts: Ctrl+J or Alt+Enter (meta+return)
      if (
        (key.ctrl && input === "j") ||
        (key.meta && (key.return || input === "\r" || input === "\n"))
      ) {
        const pos = cursorPosRef.current;
        setInputVal((prev) => prev.slice(0, pos) + "\n" + prev.slice(pos));
        updateCursorPos(pos + 1);
        return;
      }

      if (key.return || (!key.ctrl && !key.meta && (input === "\r" || input === "\n"))) {
        const pos = cursorPosRef.current;
        if (pos > 0 && inputVal[pos - 1] === "\\") {
          setInputVal((prev) => prev.slice(0, pos - 1) + "\n" + prev.slice(pos));
          updateCursorPos(pos);
          return;
        }
        if (inputVal.endsWith("\\")) {
          const nextPos = inputVal.length;
          setInputVal((prev) => prev.slice(0, -1) + "\n");
          updateCursorPos(nextPos);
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

  const hasTurns =
    messages.some((m) => m.role === "user" || m.role === "assistant") || messages.length > 1;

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
          borderColor={palette.border}
        >
          <Box>
            <Text color={palette.accent}>◆ </Text>
            <Text bold color={palette.text}>
              CoreBlow v{VERSION}
            </Text>
            <Text color={palette.dim}> · {shortenCwd()}</Text>
            {uiMode === "pro" && sandboxMode !== "off" && (
              <Text color={palette.link}> · [sandbox:{sandboxMode}]</Text>
            )}
          </Box>
          <Box>
            {uiMode === "pro" && draftCount > 0 && (
              <Text color={palette.accentSoft}>📌 {draftCount} · </Text>
            )}
            {uiMode === "pro" && (
              <Text bold color={backendBadge === "Local" ? palette.accentSoft : palette.success}>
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
          {clampedScrollOffset > 0 && (
            <Box marginBottom={0}>
              <Text color={palette.accentSoft}>
                ↑ Scrolled up {clampedScrollOffset} message(s) · PageDown / Shift+↓ to jump back
              </Text>
            </Box>
          )}
          {visibleMessages.map((msg) => {
            const tsPrefix = showTimestamps ? `${formatMessageTimestamp(msg.createdAt)} ` : "";
            if (msg.role === "user") {
              return (
                <Box key={msg.id} marginY={0}>
                  {tsPrefix ? <Text color={palette.dim}>{tsPrefix}</Text> : null}
                  <Text bold color={palette.accent}>
                    coreblow ❯{" "}
                  </Text>
                  <Text color={palette.text}>{msg.text}</Text>
                </Box>
              );
            }
            if (msg.role === "assistant") {
              return (
                <Box key={msg.id} marginY={0}>
                  {tsPrefix ? <Text color={palette.dim}>{tsPrefix}</Text> : null}
                  <Text color={palette.text}>{msg.text}</Text>
                </Box>
              );
            }
            if (msg.role === "tool") {
              if (msg.toolCall) {
                return <ToolRow key={msg.id} tool={msg.toolCall} expanded={toolsExpanded} />;
              }
              return (
                <Box key={msg.id} marginY={0}>
                  {tsPrefix ? <Text color={palette.dim}>{tsPrefix}</Text> : null}
                  <Text color={palette.dim}>{msg.text}</Text>
                </Box>
              );
            }
            if (msg.role === "error") {
              return (
                <Box key={msg.id} marginY={0}>
                  {tsPrefix ? <Text color={palette.dim}>{tsPrefix}</Text> : null}
                  <Text bold color={palette.error}>
                    Error: {msg.text}
                  </Text>
                </Box>
              );
            }
            if (msg.helpDoc) {
              return (
                <HelpView
                  key={msg.id}
                  doc={msg.helpDoc}
                  palette={palette}
                  terminalColumns={terminalColumns}
                />
              );
            }
            return (
              <Box key={msg.id} marginY={0}>
                {tsPrefix ? <Text color={palette.dim}>{tsPrefix}</Text> : null}
                <Text color={palette.dim}>{msg.text}</Text>
              </Box>
            );
          })}
        </Box>
      )}

      {/* 3. ModalSlot (exclusive overlay - HIDES StatusBar) */}
      {modal === "palette" && (
        <Box marginY={1}>
          <CommandPaletteModal
            installedSkills={installedSkills}
            onSelect={(cmd) => {
              setModal("none");
              const entry = resolveCanonicalSlashCommand(cmd);
              const needsRequiredArg = Boolean(entry?.argHint?.includes("<") && !entry?.immediate);
              if (needsRequiredArg) {
                const prefill = `${cmd} `;
                setInputVal(prefill);
                updateCursorPos(prefill.length);
                setSlashPopupDismissed(true);
              } else {
                void handleSlashCommand(cmd);
              }
            }}
            onClose={() => setModal("none")}
          />
        </Box>
      )}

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

              appendMessage(
                "system",
                `Model switched to ${normalized} (effort: ${effort})${saveDefault ? " [saved default]" : ""}.`,
              );

              if (saveDefault) {
                void saveDefaultModelConfig({ model: normalized }).catch((err) => {
                  appendMessage(
                    "error",
                    `Failed to save default model: ${err instanceof Error ? err.message : String(err)}`,
                  );
                });
                void backend
                  .patchSession?.({
                    key: sessionKeyRef.current,
                    model: null,
                    thinkingLevel: effort,
                  })
                  ?.catch(() => {});
              } else {
                void backend
                  .patchSession?.({
                    key: sessionKeyRef.current,
                    model: normalized,
                    thinkingLevel: effort,
                  })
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
              appendMessage(
                "system",
                setup.provider === "blank"
                  ? "Setup complete! Minimal workspace defaults saved. Use /auth or /model anytime to configure a provider."
                  : `Setup complete! Configured ${setup.provider} with default model ${setup.model || "coreblow/native"}.`,
              );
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
                const res = executeRewindAction({
                  checkpointId: cpId,
                  mode: rollbackMode,
                  sessionKey: sessionKeyRef.current,
                  sessionTitle,
                  messages,
                  cwd: process.cwd(),
                  model: activeModel || undefined,
                });
                setModal("none");
                if (res.nextSessionKey) {
                  sessionKeyRef.current = res.nextSessionKey;
                }
                if (res.nextTitle) {
                  setSessionTitle(res.nextTitle);
                }
                if (res.nextMessages) {
                  setMessages([
                    ...res.nextMessages,
                    {
                      id: nextTuiMessageId("sys"),
                      role: res.ok ? "system" : "error",
                      text: res.text,
                      createdAt: Date.now(),
                    },
                  ]);
                } else {
                  appendMessage(res.ok ? "system" : "error", res.text);
                }
              } catch (err) {
                setModal("none");
                appendMessage("error", `Rewind failed: ${String(err)}`);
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

      {modal === "skills" && (
        <Box marginY={1}>
          <SkillsModal
            installedSkills={installedSkills}
            workspaceDir={loadConfig().agents?.defaults?.workspace?.trim() || process.cwd()}
            initialTab={skillsInitialTab}
            onInstalledSkillsChange={setInstalledSkills}
            onClose={() => setModal("none")}
          />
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
                appendMessage("system", `OS-level sandbox mode set to [${mode.toUpperCase()}].`);
              } catch (err) {
                appendMessage(
                  "error",
                  `Failed to save sandbox mode: ${err instanceof Error ? err.message : String(err)}`,
                );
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
                  appendMessage(
                    "error",
                    `Failed to save execution backend: ${err instanceof Error ? err.message : String(err)}`,
                  );
                  return;
                }
              }
              appendMessage(
                "system",
                `Execution backend switched to [${formatBackendBadge(newCfg.type, newCfg.target)}]${saveDefault ? " (saved default)" : ""}.`,
              );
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
              const toolName = pendingApproval.tool;
              const toolTarget = pendingApproval.target;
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
              const trimmedComment = comment?.trim();
              if (trimmedComment) {
                const steeringPrompt = formatApprovalSteeringPrompt({
                  tool: toolName,
                  target: toolTarget,
                  decision,
                  comment: trimmedComment,
                });
                if (!isBusyRef.current) {
                  appendMessage(
                    "system",
                    `Approval ${decision} — forwarding steering instruction.`,
                  );
                  void sendPromptText(steeringPrompt, {
                    displayText: steeringPrompt,
                    statusLabel: "Applying approval steering...",
                    bypassBusyPolicy: true,
                  });
                } else if (!isEmbeddedBackend) {
                  appendMessage(
                    "system",
                    `Approval ${decision} — injecting steering into Gateway run.`,
                  );
                  void backend
                    .sendChat({
                      sessionKey: sessionKeyRef.current,
                      message: steeringPrompt,
                      thinking: reasoningEffortRef.current,
                      deliver: opts.deliver,
                    })
                    .catch(() => {
                      enqueueSteeringPrompt(steeringPrompt);
                    });
                } else {
                  enqueueSteeringPrompt(steeringPrompt);
                  appendMessage(
                    "system",
                    `Approval ${decision} — queued steering instruction for active run: "${trimmedComment}".`,
                  );
                }
              } else {
                appendMessage("system", `Approval ${decision}.`);
              }
            }}
          />
        </Box>
      )}

      {modal === "help" && (
        <HelpView
          doc={buildSlashHelpDocument({ installedSkills, surface: "tui" })}
          palette={palette}
          terminalColumns={terminalColumns}
          showCloseHint={true}
        />
      )}

      {/* 4. Bottom-Pinned Rounded Orange Composer & Whisper-Quiet Footer */}
      {modal === "none" && (
        <Box flexDirection="column" marginTop={1}>
          {/* Pending image attachment chips */}
          {pendingImages.length > 0 && (
            <Box paddingX={1} marginBottom={0}>
              <Text color={palette.accentSoft}>
                📎 {pendingImages.length} image(s) attached:{" "}
                {pendingImages.map((img) => path.basename(img.path)).join(", ")} (included on next
                send)
              </Text>
            </Box>
          )}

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
                      <Text color={isSelected ? palette.accent : palette.dim}>
                        {isSelected ? "❯ " : "  "}
                        {m.cmd}
                      </Text>
                      {m.argHint ? <Text color={palette.dim}> {m.argHint}</Text> : null}
                    </Text>
                    <Text color={palette.dim}>
                      {m.desc}{" "}
                      {badge ? (
                        <Text color={m.isSkill ? palette.accentSoft : palette.dim}>{badge}</Text>
                      ) : null}
                    </Text>
                  </Box>
                );
              })}
            </Box>
          )}

          {/* Bottom-Pinned Rounded Orange Composer Box */}
          <Box borderStyle="round" borderColor={palette.accent} paddingX={1} width="100%">
            <Text bold color={palette.accent}>
              ❯{" "}
            </Text>
            {inputVal ? (
              <Text color={palette.text}>
                {inputVal.slice(0, cursorPos)}
                <Text inverse color={palette.accent}>
                  {inputVal[cursorPos] || " "}
                </Text>
                {inputVal.slice(cursorPos + 1)}
              </Text>
            ) : (
              <Text italic color={palette.dim}>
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
            statusbarConfig={statusbarConfig}
            footerEnabled={footerEnabled}
            skinVersion={skinVersion}
            queueCount={queueCount}
            loopActive={loopActive}
          />
        </Box>
      )}
    </Box>
  );
};
