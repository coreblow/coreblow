import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  forkSession,
  recordTerminalSessionBreadcrumb,
  renameSession,
  resolveSessionByIdOrQuery,
} from "../../cli/session-resume.js";
import { mutatePersistedConfig, saveDefaultModelConfig } from "../../cli/setup-state.js";
import { loadConfig } from "../../config/config.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import type {
  EmbeddedExecApprovalDecision,
  EmbeddedExecApprovalRequest,
} from "../../infra/embedded-exec-approval.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { getCheckpointManager } from "../../security/checkpoint-manager.js";
import {
  deleteUnifiedSession,
  getUnifiedSession,
  listUnifiedSessions,
  upsertUnifiedSession,
  type UnifiedSessionMessage,
} from "../../sessions/unified-session-store.js";
import { VERSION } from "../../version.js";
import {
  buildSlashHelpDocument,
  formatSlashHelp,
  isGatewayPassthroughCommand,
  loadInstalledSkillsMetadata,
  type InstalledSkillMetadata,
  type SlashHelpDocument,
} from "../slash-registry.js";
import type { ChatSideResultPayload, TuiBackend, TuiModelChoice } from "../tui-backend.js";
import { executeTuiGoalCommand } from "../tui-goal-command.js";
import type { ApprovalDecision } from "./ApprovalModal.js";
import { isMatchingChatSessionKey } from "./chat-stream-events.js";
import {
  calculateContextMetrics,
  compactHistory,
  formatContextReport,
  parseCompactArgs,
  type ContextTelemetryStats,
} from "./context-telemetry.js";
import type { PermissionMode } from "./input-prefixes.js";
import { normalizeModelId, splitModelRef, type ReasoningEffort } from "./model-picker-utils.js";
import type { RewindMode } from "./RewindModal.js";
import type {
  PromptQueueManager,
  SessionLoopManager,
  SessionLoopTickContext,
} from "./session-history-store.js";
import type { SkillsModalTab } from "./SkillsModal.js";
import { getActiveSkin, isValidSkinName, listSkinMetadata, setActiveSkin } from "./theme.js";
import type { ToolCallItem } from "./ToolRow.js";
import {
  handleApprovalsCommand,
  handleAutopruneCommand,
  handleBackupCommand,
  handleBgCommand,
  handleBlueprintCommand,
  handleBranchCommand,
  handleBrowserCommand,
  handleBundlesCommand,
  handleBusyCommand,
  handleDebugCommand,
  handleDiscardCommand,
  handleFooterCommand,
  handleHandoffCommand,
  handleHistoryCommand,
  handleImageCommand,
  handleInitCommand,
  handleInsightsCommand,
  handleJourneyCommand,
  handleLearnCommand,
  handleMemoryCommand,
  handleMoaCommand,
  handlePasteCommand,
  handlePauseCommand,
  handlePersonalityCommand,
  handleProfileCommand,
  handlePromptComposeCommand,
  handleRefineCommand,
  handleReloadCommand,
  handleRetryCommand,
  handleReviewCommand,
  handleRollbackCommand,
  handleStatusbarCommand,
  handleSuggestionsCommand,
  handleTimestampsCommand,
  handleTitleCommand,
  handleToolsCommand,
  handleToolsetsCommand,
  handleUndoCommand,
  handleUpdateCommand,
  handleVoiceCommand,
  handleWakeCommand,
  handleWorktreeCommand,
  type ApprovalsPolicyMode,
  type AutoPruneMode,
  type BusySubmitMode,
  type TuiCommandResult,
  type TuiImageAttachment,
  type TuiStatusbarConfig,
  type VoiceUiMode,
} from "./tui-new-commands.js";
import {
  executeTuiSkillInvokeCommand,
  executeTuiSkillsCommand,
  type TuiSkillsCommandDeps,
} from "./tui-skills-command.js";
import {
  copyAssistantResponse,
  exportTranscriptToFile,
  formatCuratorSummary,
  formatDoctorSummary,
  formatKanbanSummary,
  formatMcpSummary,
  formatTuiStatusReport,
  handlePluginsAction,
  runGitDiffAction,
} from "./tui-slash-actions.js";

export interface TuiMessageItem {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "error";
  text: string;
  createdAt?: number;
  toolCall?: ToolCallItem;
  helpDoc?: SlashHelpDocument;
}

export type TuiModalName =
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
  | "backend"
  | "palette"
  | "skills";

export type ReasoningDisplayMode = "show" | "hide" | "full" | "clamp";

export interface BackgroundTaskEntry {
  id: string;
  sessionKey: string;
  runId: string;
  prompt: string;
  startedAt: number;
}

export interface SlashDispatchContext {
  backend: TuiBackend;
  isEmbeddedBackend: boolean;
  backendBadge: string;
  sessionKey: string;
  setSessionKey: (nextKey: string) => void;
  sessionTitle: string;
  setSessionTitle: (title: string) => void;
  messages: readonly TuiMessageItem[];
  setMessages: (updater: TuiMessageItem[] | ((prev: TuiMessageItem[]) => TuiMessageItem[])) => void;
  appendMessage: (role: TuiMessageItem["role"], text: string) => void;
  activeModel: string;
  setActiveModel: (model: string) => void;
  modelsList: readonly TuiModelChoice[];
  setModelsList: (models: TuiModelChoice[]) => void;
  reasoningEffort: ReasoningEffort;
  setReasoningEffort: (effort: ReasoningEffort) => void;
  reasoningDisplayMode: ReasoningDisplayMode;
  setReasoningDisplayMode: (mode: ReasoningDisplayMode) => void;
  permissionMode: PermissionMode;
  syncPermissionMode: (mode: PermissionMode) => void;
  approvalsMode: ApprovalsPolicyMode;
  setApprovalsMode: (mode: ApprovalsPolicyMode) => void;
  uiMode: "basic" | "pro";
  setUiMode: (mode: "basic" | "pro") => void;
  sandboxMode: string;
  toolsExpanded: boolean;
  setToolsExpanded: (expanded: boolean) => void;
  showTimestamps: boolean;
  setShowTimestamps: (enabled: boolean) => void;
  statusbarConfig: TuiStatusbarConfig;
  setStatusbarConfig: (updater: (prev: TuiStatusbarConfig) => TuiStatusbarConfig) => void;
  footerEnabled: boolean;
  setFooterEnabled: (enabled: boolean) => void;
  busyMode: BusySubmitMode;
  setBusyMode: (mode: BusySubmitMode) => void;
  autopruneMode: AutoPruneMode;
  setAutopruneMode: (mode: AutoPruneMode) => void;
  voiceMode: VoiceUiMode;
  setVoiceMode: (mode: VoiceUiMode) => void;
  memoryApprovalEnabled: boolean;
  setMemoryApprovalEnabled: (enabled: boolean) => void;
  disabledTools: ReadonlySet<string>;
  setDisabledTools: (tools: Set<string>) => void;
  installedSkills: readonly InstalledSkillMetadata[];
  setInstalledSkills: (skills: InstalledSkillMetadata[]) => void;
  setSkillsInitialTab?: (tab: SkillsModalTab) => void;
  skillsDeps?: TuiSkillsCommandDeps;
  inputVal: string;
  setInputVal: (text: string) => void;
  setModal: (modal: TuiModalName) => void;
  setSetupInitialProvider: (provider: string | undefined) => void;
  setDiffString: (diff: string) => void;
  isBusy: boolean;
  setIsBusy: (busy: boolean) => void;
  setStatusMsg: (msg: string | null) => void;
  setActiveRunId: (runId: string | null) => void;
  abortActiveTurn: () => void;
  resumeSessionRecord: (sessionId: string) => void;
  sendPromptText: (
    promptText: string,
    opts?: { displayText?: string; statusLabel?: string; bypassBusyPolicy?: boolean },
  ) => Promise<void>;
  enqueueSteeringPrompt: (promptText: string) => void;
  promptQueue: PromptQueueManager;
  syncQueueCount: () => void;
  sessionLoop: SessionLoopManager;
  syncLoopActive: () => void;
  onLoopTick: (ctx: SessionLoopTickContext) => void | Promise<void>;
  backgroundTasks: readonly BackgroundTaskEntry[];
  addBackgroundTask: (task: BackgroundTaskEntry) => void;
  telemetryStats: ContextTelemetryStats;
  recordCompaction: (savedTokens: number) => void;
  resetTelemetry: () => void;
  attachImage: (attachment: TuiImageAttachment) => void;
  clearPendingImages: () => void;
  triggerRedraw: () => void;
  deliver?: boolean;
  cwd?: string;
  exit: () => void;
  createFreshSessionKey?: () => string;
}

let messageIdCounter = 0;

export function nextTuiMessageId(prefix = "msg"): string {
  messageIdCounter += 1;
  return `${prefix}_${Date.now()}_${messageIdCounter}`;
}

export function createFreshTuiSessionKey(): string {
  return `agent:main:tui:${randomUUID().slice(0, 8)}`;
}

export function formatMessageTimestamp(ts?: number): string {
  const date = new Date(typeof ts === "number" && Number.isFinite(ts) ? ts : Date.now());
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `[${hh}:${mm}]`;
}

export function formatPendingImagesBlock(images: readonly TuiImageAttachment[]): string {
  if (images.length === 0) {
    return "";
  }
  const lines = images.map(
    (img) =>
      `[Attached Image: ${path.basename(img.path)} | path=${img.path} | mime=${img.mimeType} | size=${img.sizeBytes} bytes | source=${img.source}]`,
  );
  return `${lines.join("\n")}\n\n`;
}

export function formatApprovalSteeringPrompt(params: {
  tool: string;
  target: string;
  decision: ApprovalDecision;
  comment: string;
}): string {
  const trimmed = params.comment.trim();
  const actionLabel = params.decision === "deny" ? "denied" : `approved (${params.decision})`;
  return `[Approval steering — ${params.tool} "${params.target}" was ${actionLabel}]: ${trimmed}`;
}

/**
 * Applies a `chat.side_result` (`/btw`) event onto the transcript messages list.
 */
export function applyChatSideResultMessage<T extends TuiMessageItem>(
  prev: readonly T[],
  payload: ChatSideResultPayload | undefined,
  activeSessionKey: string,
  nowMs: number = Date.now(),
): { matched: boolean; messages: T[]; runId?: string } {
  if (!payload || !isMatchingChatSessionKey(payload.sessionKey, activeSessionKey)) {
    return { matched: false, messages: prev as T[] };
  }
  const runId =
    typeof payload.runId === "string" && payload.runId.trim() ? payload.runId.trim() : undefined;
  const question = typeof payload.question === "string" ? payload.question.trim() : "";
  const rawText = typeof payload.text === "string" ? payload.text.trim() : "";
  const isError = payload.isError === true;

  const header = question ? `[/btw: ${question}]` : "[/btw]";
  const formattedText = rawText ? `${header}\n${rawText}` : `${header} (no response)`;
  const msgId = runId ? `btw_${runId}` : nextTuiMessageId("btw");

  if (prev.some((m) => m.id === msgId)) {
    return { matched: true, messages: prev as T[], runId };
  }

  const entry = {
    id: msgId,
    role: isError ? ("error" as const) : ("assistant" as const),
    text: formattedText,
    createdAt: nowMs,
  } as T;

  return {
    matched: true,
    messages: [...prev, entry],
    runId,
  };
}

const READ_ONLY_TOOLS = new Set([
  "read",
  "read_file",
  "list_dir",
  "ls",
  "glob",
  "grep",
  "search",
  "find_files",
  "web_fetch",
  "web_search",
  "sessions_list",
  "sessions_history",
]);

const WORKSPACE_EDIT_TOOLS = new Set([
  "write",
  "write_file",
  "edit",
  "edit_file",
  "patch",
  "apply_patch",
  "multi_patch",
  "create_file",
  "mkdir",
]);

const READ_ONLY_SHELL_PREFIXES = [
  "git status",
  "git diff",
  "git log",
  "git show",
  "git branch",
  "ls",
  "pwd",
  "cat ",
  "head ",
  "tail ",
  "rg ",
  "grep ",
  "find ",
  "wc ",
  "which ",
  "stat ",
];

function isReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/[><|;&`$()]/.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  return READ_ONLY_SHELL_PREFIXES.some(
    (prefix) => lower === prefix.trim() || lower.startsWith(prefix),
  );
}

/**
 * Evaluates an embedded execution approval request against active `permissionMode`
 * and `/approvals` policy so mode switches are truly enforced at runtime.
 */
export function evaluateEmbeddedExecPermission(params: {
  permissionMode: PermissionMode;
  approvalsMode: ApprovalsPolicyMode;
  req: EmbeddedExecApprovalRequest;
}):
  | { action: "allow"; decision: EmbeddedExecApprovalDecision }
  | { action: "deny"; decision: "deny"; reason: string }
  | { action: "prompt" } {
  const { permissionMode, approvalsMode, req } = params;
  const toolLower = req.tool.trim().toLowerCase();

  if (permissionMode === "auto" || approvalsMode === "off") {
    return { action: "allow", decision: "allow_session" };
  }

  if (permissionMode === "plan") {
    if (READ_ONLY_TOOLS.has(toolLower) || isReadOnlyShellCommand(req.command)) {
      return { action: "allow", decision: "allow_once" };
    }
    return {
      action: "deny",
      decision: "deny",
      reason: `Blocked mutating ${req.tool} ("${req.command}") in [plan] mode. Switch mode with Shift+Tab or /yolo.`,
    };
  }

  if (permissionMode === "acceptEdits" || approvalsMode === "smart") {
    if (
      READ_ONLY_TOOLS.has(toolLower) ||
      WORKSPACE_EDIT_TOOLS.has(toolLower) ||
      isReadOnlyShellCommand(req.command)
    ) {
      return { action: "allow", decision: "allow_session" };
    }
    return { action: "prompt" };
  }

  return { action: "prompt" };
}

function toUnifiedMessages(messages: readonly TuiMessageItem[]): UnifiedSessionMessage[] {
  const now = Date.now();
  return messages
    .filter((m) => m.role === "user" || m.role === "assistant" || m.role === "system")
    .map((m, idx) => ({
      id: m.id,
      role: m.role as "user" | "assistant" | "system",
      content: m.text,
      createdAt: m.createdAt ?? now + idx,
    }));
}

function ensureSessionPersistedForFork(params: {
  sessionKey: string;
  title?: string;
  messages: readonly TuiMessageItem[];
  cwd?: string;
  model?: string;
}): void {
  const existing = getUnifiedSession(params.sessionKey);
  if (existing) {
    return;
  }
  upsertUnifiedSession({
    id: params.sessionKey,
    title: params.title || params.sessionKey,
    cwd: params.cwd ?? process.cwd(),
    model: params.model,
    surface: "cli",
    messages: toUnifiedMessages(params.messages),
  });
}

function truncateMessagesForCheckpoint(
  messages: readonly TuiMessageItem[],
  checkpointCreatedAt?: number,
): { truncated: TuiMessageItem[]; removedCount: number } {
  if (messages.length === 0) {
    return { truncated: [], removedCount: 0 };
  }
  if (typeof checkpointCreatedAt === "number" && Number.isFinite(checkpointCreatedAt)) {
    const cutIdx = messages.findIndex(
      (m) => typeof m.createdAt === "number" && m.createdAt >= checkpointCreatedAt,
    );
    if (cutIdx > 0) {
      return {
        truncated: messages.slice(0, cutIdx),
        removedCount: messages.length - cutIdx,
      };
    }
  }
  // Fallback: truncate back to the last user turn
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      return {
        truncated: messages.slice(0, i),
        removedCount: messages.length - i,
      };
    }
  }
  return { truncated: [...messages], removedCount: 0 };
}

/**
 * Executes all 4 `/rewind` (`RewindModal`) modes: `code`, `conversation`, `both`, `fork`.
 */
export function executeRewindAction(params: {
  checkpointId: string;
  mode: RewindMode;
  sessionKey: string;
  sessionTitle?: string;
  messages: readonly TuiMessageItem[];
  checkpointDir?: string;
  cwd?: string;
  model?: string;
}): {
  ok: boolean;
  text: string;
  nextMessages?: TuiMessageItem[];
  nextSessionKey?: string;
  nextTitle?: string;
} {
  const mgr = getCheckpointManager(params.checkpointDir);
  const checkpoints = mgr.listCheckpoints(params.sessionKey);
  const targetCp = checkpoints.find((cp) => cp.id === params.checkpointId);

  if (params.mode === "code") {
    const res = mgr.rollbackCheckpoint(params.checkpointId, params.sessionKey);
    return {
      ok: res.success,
      text: `${res.message} (mode: code)`,
    };
  }

  if (params.mode === "conversation") {
    const { truncated, removedCount } = truncateMessagesForCheckpoint(
      params.messages,
      targetCp?.createdAt,
    );
    return {
      ok: true,
      nextMessages: truncated,
      text: `Rewound conversation transcript (removed ${removedCount} message(s), mode: conversation). Files untouched.`,
    };
  }

  if (params.mode === "both") {
    const res = mgr.rollbackCheckpoint(params.checkpointId, params.sessionKey);
    const { truncated, removedCount } = truncateMessagesForCheckpoint(
      params.messages,
      targetCp?.createdAt,
    );
    return {
      ok: res.success,
      nextMessages: truncated,
      text: `${res.message} Rewound conversation (removed ${removedCount} message(s), mode: both).`,
    };
  }

  // mode === "fork"
  const { truncated } = truncateMessagesForCheckpoint(params.messages, targetCp?.createdAt);
  ensureSessionPersistedForFork({
    sessionKey: params.sessionKey,
    title: params.sessionTitle,
    messages: truncated,
    cwd: params.cwd,
    model: params.model,
  });
  const labelSuffix = targetCp ? `rewind ${path.basename(targetCp.filePath)}` : "rewind fork";
  const forked = forkSession(
    params.sessionKey,
    params.sessionTitle ? `${params.sessionTitle} (${labelSuffix})` : undefined,
  );
  recordTerminalSessionBreadcrumb({ sessionId: forked.id, cwd: params.cwd ?? process.cwd() });
  return {
    ok: true,
    nextMessages: truncated,
    nextSessionKey: forked.id,
    nextTitle: forked.title,
    text: `Forked session into ${forked.id} ("${forked.title}") at checkpoint ${params.checkpointId} (mode: fork).`,
  };
}

/**
 * Writes a persistent plan file under `.coreblow/plans/<slug>.md` for `/plan <task>`.
 */
export function writePlanArtifact(params: { task: string; cwd?: string }): {
  ok: boolean;
  filePath?: string;
  relativePath?: string;
  error?: string;
} {
  const cwd = path.resolve(params.cwd ?? process.cwd());
  const plansDir = path.join(cwd, ".coreblow", "plans");
  const slugBase = params.task
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const slug = slugBase || `plan-${Date.now().toString(36)}`;
  const filePath = path.join(plansDir, `${slug}.md`);

  try {
    fs.mkdirSync(plansDir, { recursive: true });
    const content = [
      `# Plan: ${params.task}`,
      ``,
      `- Created: ${new Date().toISOString()}`,
      `- Permission Mode: plan (read-only until approved)`,
      ``,
      `## Objective`,
      ``,
      params.task,
      ``,
      `## Implementation Steps`,
      ``,
      `_Pending agent plan draft..._`,
      ``,
    ].join("\n");
    fs.writeFileSync(filePath, content, "utf8");
    return {
      ok: true,
      filePath,
      relativePath: path.relative(cwd, filePath),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function resolveActiveModelMaxTokens(
  activeModel: string,
  modelsList: readonly TuiModelChoice[],
): number {
  const normalized = activeModel.trim().toLowerCase();
  if (normalized) {
    const found = modelsList.find(
      (m) =>
        m.id.toLowerCase() === normalized || `${m.provider}/${m.id}`.toLowerCase() === normalized,
    );
    if (found?.contextWindow && found.contextWindow > 0) {
      return found.contextWindow;
    }
  }
  return 200_000;
}

async function applyCommandResult(res: TuiCommandResult, ctx: SlashDispatchContext): Promise<void> {
  if (res.action) {
    switch (res.action.type) {
      case "set_title": {
        ctx.setSessionTitle(res.action.title);
        try {
          renameSession(ctx.sessionKey, res.action.title);
        } catch {
          // Session may not be persisted on disk yet; best-effort rename
        }
        try {
          await ctx.backend.patchSession({ key: ctx.sessionKey, label: res.action.title });
        } catch {
          // Best-effort backend sync
        }
        break;
      }
      case "branch_session": {
        try {
          ensureSessionPersistedForFork({
            sessionKey: ctx.sessionKey,
            title: ctx.sessionTitle,
            messages: ctx.messages,
            cwd: ctx.cwd,
            model: ctx.activeModel || undefined,
          });
          const forked = forkSession(ctx.sessionKey, res.action.name);
          ctx.setSessionKey(forked.id);
          ctx.setSessionTitle(forked.title);
          recordTerminalSessionBreadcrumb({
            sessionId: forked.id,
            cwd: ctx.cwd ?? process.cwd(),
          });
          ctx.appendMessage(
            "system",
            `Branched session into ${forked.id} ("${forked.title}")${res.action.here ? " from current turn" : ""}.`,
          );
        } catch (err) {
          ctx.appendMessage(
            "error",
            `Branch failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
      case "undo_messages": {
        const nextList: TuiMessageItem[] = res.action.remainingMessages.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          createdAt: Date.now(),
        }));
        ctx.setMessages([
          ...nextList,
          { id: nextTuiMessageId("sys"), role: "system", text: res.text, createdAt: Date.now() },
        ]);
        return;
      }
      case "discard_messages": {
        const nextList: TuiMessageItem[] = res.action.trimmedMessages.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          createdAt: Date.now(),
        }));
        ctx.setMessages([
          ...nextList,
          { id: nextTuiMessageId("sys"), role: "system", text: res.text, createdAt: Date.now() },
        ]);
        return;
      }
      case "retry_prompt": {
        const trimmed: TuiMessageItem[] = res.action.trimmedMessages.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          createdAt: Date.now(),
        }));
        ctx.setMessages(trimmed);
        await ctx.sendPromptText(res.action.prompt, {
          displayText: res.action.prompt,
          statusLabel: "Retrying prompt...",
          bypassBusyPolicy: true,
        });
        return;
      }
      case "set_composer_text": {
        ctx.setInputVal(res.action.text);
        break;
      }
      case "set_persona": {
        const personaVal = res.action.personaId === "default" ? null : res.action.personaId;
        ctx.backend.setPersona?.(ctx.sessionKey, personaVal);
        try {
          await ctx.backend.patchSession({ key: ctx.sessionKey, persona: personaVal });
        } catch {
          // Best-effort sync
        }
        break;
      }
      case "set_disabled_tools": {
        ctx.setDisabledTools(new Set(res.action.disabledTools));
        break;
      }
      case "set_approvals_mode": {
        ctx.setApprovalsMode(res.action.mode);
        const mappedPerm: PermissionMode =
          res.action.mode === "off"
            ? "auto"
            : res.action.mode === "smart"
              ? "acceptEdits"
              : "manual";
        ctx.syncPermissionMode(mappedPerm);
        break;
      }
      case "update_statusbar": {
        const patch = res.action.patch;
        ctx.setStatusbarConfig((prev) => ({ ...prev, ...patch }));
        break;
      }
      case "set_timestamps": {
        ctx.setShowTimestamps(res.action.enabled);
        break;
      }
      case "set_footer": {
        ctx.setFooterEnabled(res.action.enabled);
        break;
      }
      case "set_busy_mode": {
        ctx.setBusyMode(res.action.mode);
        break;
      }
      case "set_autoprune": {
        ctx.setAutopruneMode(res.action.mode);
        break;
      }
      case "set_voice_mode": {
        ctx.setVoiceMode(res.action.mode);
        break;
      }
      case "set_memory_approval": {
        ctx.setMemoryApprovalEnabled(res.action.enabled);
        break;
      }
      case "reload_subsystem": {
        if (res.action.target === "all" || res.action.target === "skills") {
          try {
            const workspaceDir =
              loadConfig().agents?.defaults?.workspace?.trim() || ctx.cwd || process.cwd();
            ctx.setInstalledSkills(loadInstalledSkillsMetadata({ workspaceDir }));
          } catch {
            // Best-effort reload
          }
        }
        try {
          const models = await ctx.backend.listModels();
          if (Array.isArray(models) && models.length > 0) {
            ctx.setModelsList(models);
          }
        } catch {
          // Best-effort refresh
        }
        break;
      }
      case "attach_image": {
        ctx.attachImage(res.action.attachment);
        break;
      }
      case "spawn_background": {
        const bgSessionKey = `agent:main:bg:${randomUUID().slice(0, 8)}`;
        try {
          const sent = await ctx.backend.sendChat({
            sessionKey: bgSessionKey,
            message: res.action.prompt,
            thinking: ctx.reasoningEffort,
            deliver: ctx.deliver,
          });
          ctx.addBackgroundTask({
            id: `bg_${Date.now().toString(36)}`,
            sessionKey: bgSessionKey,
            runId: sent.runId,
            prompt: res.action.prompt,
            startedAt: Date.now(),
          });
          ctx.appendMessage(
            "system",
            `Started background task (${bgSessionKey}, run=${sent.runId}): "${res.action.prompt.slice(0, 90)}${res.action.prompt.length > 90 ? "…" : ""}"`,
          );
        } catch (err) {
          ctx.appendMessage(
            "error",
            `Background task failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
    }
  }

  ctx.appendMessage(res.isError ? "error" : "system", res.text);

  if (res.sendPrompt && !res.isError) {
    await ctx.sendPromptText(res.sendPrompt, {
      displayText: res.sendPrompt,
      statusLabel: "Running command prompt...",
    });
  }
}

/**
 * Unified Ink TUI slash-command dispatcher covering all local commands, modals,
 * skill invocations, and Gateway passthrough commands.
 */
export async function dispatchSlashCommand(
  cmdText: string,
  ctx: SlashDispatchContext,
): Promise<void> {
  const trimmed = cmdText.trim();
  const [rawCmd, ...args] = trimmed.split(/\s+/);
  const command = rawCmd?.toLowerCase() ?? "";
  const cwd = ctx.cwd ?? process.cwd();

  switch (command) {
    case "/exit":
    case "/quit": {
      const shouldDelete = args.some((a) => {
        const l = a.trim().toLowerCase();
        return l === "--delete" || l === "-d";
      });
      if (shouldDelete) {
        try {
          deleteUnifiedSession(ctx.sessionKey);
        } catch {
          // Best-effort deletion
        }
        try {
          await ctx.backend.resetSession(ctx.sessionKey, "reset");
        } catch {
          // Best-effort reset
        }
      }
      ctx.sessionLoop.dispose();
      ctx.exit();
      return;
    }

    case "/help": {
      const helpOpts = {
        filter: args.join(" ").trim() || undefined,
        installedSkills: ctx.installedSkills,
        surface: "tui" as const,
      };
      const helpDoc = buildSlashHelpDocument(helpOpts);
      const helpText = formatSlashHelp(helpOpts);
      ctx.setMessages((prev) => [
        ...prev,
        {
          id: nextTuiMessageId("sys"),
          role: "system",
          text: helpText,
          helpDoc,
          createdAt: Date.now(),
        },
      ]);
      return;
    }

    case "/palette": {
      ctx.setModal("palette");
      return;
    }

    case "/model":
    case "/models": {
      if (args.length === 0) {
        ctx.setSetupInitialProvider(undefined);
        ctx.setModal("model");
        return;
      }
      const tokens = args.map((a) => a.trim()).filter(Boolean);
      const isGlobal = tokens.some((t) => t === "--global" || t === "--default");
      const positional = tokens.filter(
        (t) => t !== "--global" && t !== "--default" && t !== "--session",
      );
      const targetArg = positional.join(" ").trim();
      if (!targetArg) {
        ctx.setSetupInitialProvider(undefined);
        ctx.setModal("model");
        return;
      }
      if (targetArg.toLowerCase() === "reset") {
        const fallbackModel =
          resolveAgentModelPrimaryValue(loadConfig().agents?.defaults?.model) || "";
        ctx.setActiveModel(fallbackModel);
        try {
          await ctx.backend.patchSession({ key: ctx.sessionKey, model: null });
        } catch {
          // Best-effort
        }
        ctx.appendMessage(
          "system",
          `Session model override cleared. Active model: ${fallbackModel || "default"}.`,
        );
        return;
      }
      const parsed = splitModelRef(targetArg);
      const normalized = normalizeModelId(parsed.provider, targetArg);
      ctx.setActiveModel(normalized);
      if (isGlobal) {
        try {
          await saveDefaultModelConfig({ model: normalized });
          await ctx.backend.patchSession({ key: ctx.sessionKey, model: null });
          ctx.appendMessage("system", `Model switched to ${normalized} [saved global default].`);
        } catch (err) {
          ctx.appendMessage(
            "error",
            `Failed to save default model: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        try {
          await ctx.backend.patchSession({ key: ctx.sessionKey, model: normalized });
        } catch {
          // Best-effort backend sync
        }
        ctx.appendMessage("system", `Model switched to ${normalized} [session].`);
      }
      return;
    }

    case "/setup": {
      ctx.setSetupInitialProvider(undefined);
      ctx.setModal("setup");
      return;
    }

    case "/chat":
    case "/clear":
    case "/new":
    case "/reset": {
      const oldSessionKey = ctx.sessionKey;
      const reason: "new" | "reset" = command === "/new" ? "new" : "reset";
      const optionalName = command === "/new" ? args.join(" ").trim() : "";
      try {
        await ctx.backend.resetSession(oldSessionKey, reason);
      } catch {
        // Best-effort backend reset
      }
      const nextKey = (ctx.createFreshSessionKey ?? createFreshTuiSessionKey)();
      ctx.setSessionKey(nextKey);
      ctx.setSessionTitle(optionalName || nextKey);
      ctx.resetTelemetry();
      ctx.clearPendingImages();
      if (optionalName) {
        try {
          await ctx.backend.patchSession({ key: nextKey, label: optionalName });
        } catch {
          // Best-effort title sync
        }
        try {
          upsertUnifiedSession({
            id: nextKey,
            title: optionalName,
            cwd,
            model: ctx.activeModel || undefined,
            surface: "cli",
            messages: [],
          });
        } catch {
          // Best-effort store sync
        }
      }
      // Carry active permission mode onto the fresh session
      ctx.syncPermissionMode(ctx.permissionMode);
      const notice =
        command === "/clear"
          ? `Session cleared. Started fresh session ${nextKey}.`
          : optionalName
            ? `Started fresh session "${optionalName}" (${nextKey}).`
            : `Started fresh session ${nextKey}.`;
      ctx.setMessages([
        { id: nextTuiMessageId("sys"), role: "system", text: notice, createdAt: Date.now() },
      ]);
      return;
    }

    case "/redraw": {
      ctx.triggerRedraw();
      ctx.appendMessage("system", "Viewport redrawn.");
      return;
    }

    case "/history": {
      const res = handleHistoryCommand({ messages: ctx.messages, args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/save":
    case "/export": {
      const res = await exportTranscriptToFile({
        messages: ctx.messages,
        args,
        cwd,
        sessionKey: ctx.sessionKey,
      });
      ctx.appendMessage(res.ok ? "system" : "error", res.message);
      return;
    }

    case "/retry": {
      const res = handleRetryCommand({ messages: ctx.messages });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/prompt":
    case "/compose": {
      const res = handlePromptComposeCommand({ initialText: ctx.inputVal });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/undo": {
      const res = handleUndoCommand({ messages: ctx.messages, args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/rewind": {
      if (args.length === 0) {
        ctx.setModal("rewind");
        return;
      }
      const sub = args[0]?.trim().toLowerCase() ?? "";
      const checkpoints = getCheckpointManager().listCheckpoints(ctx.sessionKey);
      if (checkpoints.length === 0) {
        ctx.appendMessage("system", "No checkpoints recorded for this session yet.");
        return;
      }
      let mode: RewindMode = "both";
      let indexRaw = args[0] ?? "1";
      if (sub === "fork") {
        mode = "fork";
        indexRaw = args[1] ?? "1";
      } else if (sub === "code" || sub === "conversation" || sub === "both") {
        mode = sub;
        indexRaw = args[1] ?? "1";
      }
      const idx = /^\d+$/.test(indexRaw) ? Math.max(0, Number.parseInt(indexRaw, 10) - 1) : -1;
      const cp = idx >= 0 ? checkpoints[idx] : checkpoints.find((c) => c.id === indexRaw);
      if (!cp) {
        ctx.appendMessage(
          "error",
          `Checkpoint "${indexRaw}" not found. Use /rewind to pick interactively.`,
        );
        return;
      }
      const result = executeRewindAction({
        checkpointId: cp.id,
        mode,
        sessionKey: ctx.sessionKey,
        sessionTitle: ctx.sessionTitle,
        messages: ctx.messages,
        cwd,
        model: ctx.activeModel || undefined,
      });
      if (result.nextSessionKey) {
        ctx.setSessionKey(result.nextSessionKey);
      }
      if (result.nextTitle) {
        ctx.setSessionTitle(result.nextTitle);
      }
      if (result.nextMessages) {
        ctx.setMessages([
          ...result.nextMessages,
          {
            id: nextTuiMessageId("sys"),
            role: result.ok ? "system" : "error",
            text: result.text,
            createdAt: Date.now(),
          },
        ]);
      } else {
        ctx.appendMessage(result.ok ? "system" : "error", result.text);
      }
      return;
    }

    case "/title": {
      const res = handleTitleCommand({
        args,
        currentTitle: ctx.sessionTitle,
        sessionKey: ctx.sessionKey,
      });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/handoff": {
      const res = handleHandoffCommand({
        args,
        sessionKey: ctx.sessionKey,
        activeModel: ctx.activeModel,
        messages: ctx.messages,
      });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/branch":
    case "/fork": {
      const res = handleBranchCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/worktree": {
      const res = handleWorktreeCommand({ args, cwd });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/rollback": {
      const res = handleRollbackCommand({ args, sessionId: ctx.sessionKey });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/backup": {
      const res = await handleBackupCommand({ args, cwd });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/stop": {
      let didStopLoop = false;
      if (ctx.sessionLoop.getStatus().active) {
        ctx.sessionLoop.stop();
        ctx.syncLoopActive();
        didStopLoop = true;
      }
      if (ctx.isBusy) {
        ctx.abortActiveTurn();
      } else if (!ctx.isEmbeddedBackend) {
        try {
          await ctx.backend.sendChat({
            sessionKey: ctx.sessionKey,
            message: "/stop",
            thinking: ctx.reasoningEffort,
            deliver: ctx.deliver,
          });
          ctx.appendMessage("system", "Sent /stop to Gateway.");
        } catch (err) {
          ctx.appendMessage(
            "error",
            `Stop failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (didStopLoop) {
        ctx.appendMessage("system", "Stopped active session loop.");
      } else {
        ctx.appendMessage("system", "No active generation run to stop.");
      }
      return;
    }

    case "/discard": {
      const res = handleDiscardCommand({ messages: ctx.messages });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/pause": {
      const res = handlePauseCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/review": {
      const res = handleReviewCommand({ args, cwd });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/plan": {
      const objective = args.join(" ").trim();
      ctx.syncPermissionMode("plan");
      if (!objective) {
        ctx.appendMessage(
          "system",
          "Plan mode enabled (mutating exec blocked). Provide a task (`/plan <task>`) to create `.coreblow/plans/<slug>.md` and draft a plan.",
        );
        return;
      }
      const artifact = writePlanArtifact({ task: objective, cwd });
      const planHint =
        artifact.ok && artifact.relativePath
          ? `Plan file initialized at ${artifact.relativePath}.`
          : `Plan file could not be written (${artifact.error ?? "unknown error"}).`;
      ctx.appendMessage("system", `Plan mode enabled. ${planHint}`);
      await ctx.sendPromptText(
        `Create a concise step-by-step implementation plan (read-only; do not edit source files yet)${artifact.relativePath ? ` for ${artifact.relativePath}` : ""}:\n\n${objective}`,
        {
          displayText: `/plan ${objective}`,
          statusLabel: "Drafting plan...",
        },
      );
      return;
    }

    case "/sessions":
    case "/resume": {
      if (args.length === 0) {
        ctx.setModal("sessions");
        return;
      }
      const firstLower = args[0]?.toLowerCase() ?? "";
      if (firstLower === "all" || firstLower === "full") {
        const list = listUnifiedSessions({ limit: firstLower === "full" ? 50 : 20 });
        if (list.length === 0) {
          ctx.appendMessage("system", "No saved sessions found.");
          return;
        }
        const lines = list.map(
          (s, i) =>
            `  ${i + 1}. ${s.id} — "${s.title}" (${s.messages.length} msgs, ${new Date(s.updatedAt || s.createdAt).toLocaleDateString()})`,
        );
        ctx.appendMessage("system", `── Saved Sessions (${list.length}) ──\n${lines.join("\n")}`);
        return;
      }
      if (firstLower === "search") {
        const q = args.slice(1).join(" ").trim();
        if (!q) {
          ctx.appendMessage("error", "Usage: /resume search <query>");
          return;
        }
        const matches = listUnifiedSessions({ query: q, limit: 15 });
        if (matches.length === 0) {
          ctx.appendMessage("system", `No sessions matching "${q}".`);
          return;
        }
        const lines = matches.map(
          (s, i) => `  ${i + 1}. ${s.id} — "${s.title}" (${s.messages.length} msgs)`,
        );
        ctx.appendMessage(
          "system",
          `── Sessions Matching "${q}" (${matches.length}) ──\n${lines.join("\n")}`,
        );
        return;
      }
      const q = args.join(" ");
      const found = resolveSessionByIdOrQuery(q);
      if (found) {
        ctx.resumeSessionRecord(found.id);
        return;
      }
      ctx.appendMessage("error", `Session not found matching "${q}".`);
      return;
    }

    case "/desktop": {
      try {
        const { launchDesktopApp } = await import("../../cli/desktop-cli.js");
        const res = launchDesktopApp({ sessionId: ctx.sessionKey });
        ctx.appendMessage(
          "system",
          res.launched
            ? `CoreBlow Studio launched (${res.strategy}). Handed off session ${ctx.sessionKey}.`
            : "Could not launch desktop app.",
        );
      } catch (err) {
        ctx.appendMessage("error", `Desktop launch failed: ${String(err)}`);
      }
      return;
    }

    case "/context":
    case "/ctx": {
      const verbose = args[0]?.trim().toLowerCase() === "all";
      const maxTokens = resolveActiveModelMaxTokens(ctx.activeModel, ctx.modelsList);
      const report = formatContextReport({
        messages: ctx.messages,
        maxTokens,
        model: ctx.activeModel || undefined,
        verbose,
        stats: ctx.telemetryStats,
      });
      ctx.appendMessage("system", report);
      return;
    }

    case "/compact":
    case "/compress": {
      const parsed = parseCompactArgs(args);
      const maxTokens = resolveActiveModelMaxTokens(ctx.activeModel, ctx.modelsList);
      const res = compactHistory(ctx.messages, {
        focus: parsed.focus,
        keepLastTurns: parsed.keepLastTurns,
        preview: parsed.preview,
        maxTokens,
      });

      if (parsed.preview) {
        ctx.appendMessage(
          "system",
          res.previewSummary ?? "Preview: history already within safe token limits.",
        );
        return;
      }

      if (res.compressed) {
        ctx.recordCompaction(res.savedTokens);
        const focusNote = parsed.focus
          ? ` (focus: "${parsed.focus}", retained ${res.retainedFocusCount} focus msg(s))`
          : "";
        const nextMessages: TuiMessageItem[] = [
          ...res.messages.map((m) => ({
            id: m.id,
            role: m.role,
            text: m.text,
            createdAt: Date.now(),
          })),
          {
            id: nextTuiMessageId("sys"),
            role: "system",
            text: `History compacted successfully (saved ~${res.savedTokens} tokens${focusNote}). Preserved project rules (AGENTS.md/SOUL.md) and active memory.`,
            createdAt: Date.now(),
          },
        ];
        ctx.setMessages(nextMessages);
      } else {
        ctx.appendMessage(
          "system",
          "History already within safe token limits; no local compaction needed.",
        );
      }

      if (!ctx.isEmbeddedBackend) {
        try {
          const gwCmd = `/compact${args.length > 0 ? ` ${args.join(" ")}` : ""}`;
          await ctx.backend.sendChat({
            sessionKey: ctx.sessionKey,
            message: gwCmd,
            thinking: ctx.reasoningEffort,
            deliver: ctx.deliver,
          });
        } catch {
          // Best-effort Gateway transcript compaction sync
        }
      }
      return;
    }

    case "/usage":
    case "/cost": {
      const sub = args[0]?.trim().toLowerCase();
      if (sub === "reset") {
        const force = args.some((a) => a.trim().toLowerCase() === "--force");
        if (!force && (ctx.telemetryStats.compactionsCount ?? 0) === 0 && ctx.messages.length > 2) {
          ctx.resetTelemetry();
          ctx.appendMessage("system", "Reset session usage & throughput telemetry counters.");
          return;
        }
        ctx.resetTelemetry();
        ctx.appendMessage(
          "system",
          `Reset session usage & compaction telemetry counters${force ? " (--force)" : ""}.`,
        );
        return;
      }
      const estimatedTokens = ctx.messages.reduce(
        (acc, m) => acc + Math.ceil(m.text.length / 3.8),
        0,
      );
      const maxTokens = resolveActiveModelMaxTokens(ctx.activeModel, ctx.modelsList);
      const metrics = calculateContextMetrics({
        usedTokens: estimatedTokens,
        maxTokens,
        provider: ctx.activeModel ? splitModelRef(ctx.activeModel).provider : undefined,
      });
      const lines = [
        `── Session Usage & Estimated Cost ──`,
        `  • Total Tokens: ${metrics.formattedUsed} (${metrics.usedTokens} tokens)`,
        `  • Estimated Cost: $${metrics.costUsd.toFixed(4)} USD`,
        `  • Active Context Window: ${metrics.formattedMax} (${metrics.percentage}% used)`,
        `  • Compactions: ${ctx.telemetryStats.compactionsCount ?? 0} (~${ctx.telemetryStats.compactedTokensSaved ?? 0} tokens saved)`,
      ];
      ctx.appendMessage("system", lines.join("\n"));
      return;
    }

    case "/status": {
      const report = await formatTuiStatusReport({
        activeModel: ctx.activeModel,
        reasoningEffort: ctx.reasoningEffort,
        backend: ctx.backend,
        backendBadge: ctx.backendBadge,
        sessionKey: ctx.sessionKey,
        messageCount: ctx.messages.length,
        sandboxMode: ctx.sandboxMode,
        uiMode: ctx.uiMode,
      });
      ctx.appendMessage("system", report);
      return;
    }

    case "/bg": {
      const res = handleBgCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/btw": {
      const question = args.join(" ").trim();
      if (!question) {
        ctx.appendMessage("system", "Usage: /btw <side question>");
        return;
      }
      ctx.appendMessage("user", `/btw ${question}`);
      ctx.setIsBusy(true);
      ctx.setStatusMsg("Answering /btw side question...");
      try {
        const res = await ctx.backend.sendChat({
          sessionKey: ctx.sessionKey,
          message: `/btw ${question}`,
          thinking: ctx.reasoningEffort,
          deliver: ctx.deliver,
        });
        ctx.setActiveRunId(res.runId);
      } catch (err) {
        ctx.setIsBusy(false);
        ctx.setStatusMsg(null);
        ctx.appendMessage("error", `/btw failed: ${String(err)}`);
      }
      return;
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
      ctx.appendMessage("system", lines.join("\n"));
      return;
    }

    case "/agents":
    case "/tasks": {
      if (!ctx.isEmbeddedBackend && args.length > 0) {
        await ctx.sendPromptText(trimmed, {
          displayText: trimmed,
          statusLabel: `Forwarding ${command} to Gateway...`,
          bypassBusyPolicy: true,
        });
        return;
      }
      let agentRows: string[] = [];
      try {
        const listed = await ctx.backend.listAgents();
        agentRows = listed.agents.map(
          (a) =>
            `  • ${a.id}${a.name ? ` (${a.name})` : ""}${a.id === listed.defaultId ? " [default]" : ""}`,
        );
      } catch {
        agentRows = ["  • main [default]"];
      }
      const bgRows =
        ctx.backgroundTasks.length > 0
          ? ctx.backgroundTasks.map(
              (t) => `  • ${t.id} (${t.sessionKey}): ${t.prompt.slice(0, 72)}`,
            )
          : ["  • (no background tasks started in this session)"];
      const loopStatus = ctx.sessionLoop.getStatus();
      const lines = [
        `── CoreBlow Agents & Background Tasks ──`,
        `Agents (${agentRows.length}):`,
        ...agentRows,
        `Background Tasks (${ctx.backgroundTasks.length}):`,
        ...bgRows,
        `Session Loop: ${loopStatus.active ? (loopStatus.paused ? "paused" : `running (${loopStatus.intervalLabel})`) : "inactive"}`,
      ];
      ctx.appendMessage("system", lines.join("\n"));
      return;
    }

    case "/journey":
    case "/learning":
    case "/memory-graph": {
      const res = handleJourneyCommand();
      await applyCommandResult(res, ctx);
      return;
    }

    case "/queue":
    case "/q": {
      const res = ctx.promptQueue.handleCommand(args.join(" "));
      ctx.syncQueueCount();
      ctx.appendMessage(res.ok ? "system" : "error", res.text);
      return;
    }

    case "/steer":
    case "/s": {
      const instruction = args.join(" ").trim();
      if (!instruction) {
        ctx.appendMessage("error", "Usage: /steer <prompt>");
        return;
      }
      if (!ctx.isEmbeddedBackend) {
        await ctx.sendPromptText(`/steer ${instruction}`, {
          displayText: `/steer ${instruction}`,
          statusLabel: "Sending steering instruction...",
          bypassBusyPolicy: true,
        });
        return;
      }
      if (ctx.isBusy) {
        ctx.enqueueSteeringPrompt(instruction);
        ctx.appendMessage(
          "system",
          `Queued high-priority steering instruction for active turn: "${instruction}"`,
        );
      } else {
        await ctx.sendPromptText(`[Steering]: ${instruction}`, {
          displayText: `/steer ${instruction}`,
          statusLabel: "Applying steering instruction...",
          bypassBusyPolicy: true,
        });
      }
      return;
    }

    case "/goal": {
      try {
        const summary = await executeTuiGoalCommand({
          client: ctx.backend,
          sessionKey: ctx.sessionKey,
          rawArgs: args.join(" "),
        });
        ctx.appendMessage("system", summary);
      } catch (err) {
        ctx.appendMessage("error", `Goal failed: ${String(err)}`);
      }
      return;
    }

    case "/refine": {
      const res = handleRefineCommand({ args, messages: ctx.messages });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/loop": {
      const res = ctx.sessionLoop.handleCommand(args, ctx.onLoopTick);
      ctx.syncLoopActive();
      ctx.appendMessage(res.ok ? "system" : "error", res.text);
      return;
    }

    case "/moa": {
      const res = handleMoaCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/whoami":
    case "/id": {
      if (!ctx.isEmbeddedBackend) {
        await ctx.sendPromptText(trimmed, {
          displayText: trimmed,
          statusLabel: "Querying Gateway identity...",
          bypassBusyPolicy: true,
        });
        return;
      }
      const user = os.userInfo().username || process.env.USER || "operator";
      const profile = process.env.COREBLOW_PROFILE?.trim() || "default";
      const lines = [
        `── CoreBlow Session Identity ──`,
        `  • Operator: ${user} (${os.hostname()})`,
        `  • Profile: ${profile} · Backend: ${ctx.backendBadge}`,
        `  • Session: ${ctx.sessionKey} ("${ctx.sessionTitle}")`,
        `  • Workspace: ${cwd}`,
        `  • Active Model: ${ctx.activeModel || "not configured"}`,
      ];
      ctx.appendMessage("system", lines.join("\n"));
      return;
    }

    case "/profile": {
      const res = handleProfileCommand();
      await applyCommandResult(res, ctx);
      return;
    }

    case "/diff": {
      const sessionFiles = getCheckpointManager()
        .listCheckpoints(ctx.sessionKey)
        .map((cp) => cp.filePath);
      const res = runGitDiffAction({ args, cwd, sessionFiles });
      if (!res.ok) {
        ctx.appendMessage("error", res.summary);
        return;
      }
      if (res.isStat || !res.diff.trim()) {
        ctx.appendMessage("system", res.summary);
        return;
      }
      ctx.setDiffString(res.diff);
      ctx.setModal("diff");
      return;
    }

    case "/auth":
    case "/keys":
    case "/pool": {
      ctx.setModal("pool");
      return;
    }

    case "/insights": {
      const res = handleInsightsCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/bots":
    case "/channels":
    case "/platforms": {
      if (args.length === 0) {
        ctx.setModal("bots");
        return;
      }
      const sub = args[0]?.trim().toLowerCase() ?? "list";
      const cfg = loadConfig();
      const channelKeys = Object.keys(cfg.channels ?? {}).sort();
      if (sub === "list") {
        const listText =
          channelKeys.length > 0
            ? `── Configured Channels (${channelKeys.length}) ──\n${channelKeys.map((k) => `  • ${k}`).join("\n")}\nRun \`/platforms\` with no arguments to open live status modal.`
            : "No messaging channels configured yet. Run `/bots` to inspect or configure channels.";
        ctx.appendMessage("system", listText);
        return;
      }
      if (sub === "pause" || sub === "resume") {
        const target = args[1]?.trim() || "all channels";
        if (!ctx.isEmbeddedBackend) {
          await ctx.sendPromptText(trimmed, {
            displayText: trimmed,
            statusLabel: `Updating platform ${target}...`,
            bypassBusyPolicy: true,
          });
          return;
        }
        ctx.appendMessage(
          "system",
          `Platform ${sub} requested for ${target}. Connect to CoreBlow Gateway for live multi-channel daemon control, or open \`/bots\`.`,
        );
        return;
      }
      ctx.setModal("bots");
      return;
    }

    case "/copy": {
      const res = copyAssistantResponse({ messages: ctx.messages, args });
      ctx.appendMessage(res.ok ? "system" : "error", res.message);
      return;
    }

    case "/paste": {
      const res = handlePasteCommand();
      await applyCommandResult(res, ctx);
      return;
    }

    case "/image": {
      const res = handleImageCommand({ args, cwd });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/update": {
      const res = await handleUpdateCommand();
      await applyCommandResult(res, ctx);
      return;
    }

    case "/version": {
      ctx.appendMessage(
        "system",
        `CoreBlow v${VERSION} (${process.platform}/${process.arch}, Node ${process.version})`,
      );
      return;
    }

    case "/debug": {
      const sub = args[0]?.trim().toLowerCase() ?? "";
      if (
        !ctx.isEmbeddedBackend &&
        (sub === "show" || sub === "set" || sub === "unset" || sub === "reset")
      ) {
        await ctx.sendPromptText(trimmed, {
          displayText: trimmed,
          statusLabel: "Running Gateway /debug...",
          bypassBusyPolicy: true,
        });
        return;
      }
      const errorCount = ctx.messages.filter((m) => m.role === "error").length;
      const res = handleDebugCommand({ args, errorCount });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/doctor": {
      const summary = await formatDoctorSummary(ctx.installedSkills.length);
      ctx.appendMessage("system", summary);
      return;
    }

    case "/config": {
      if (!ctx.isEmbeddedBackend && args.length > 0) {
        await ctx.sendPromptText(trimmed, {
          displayText: trimmed,
          statusLabel: "Running Gateway /config...",
          bypassBusyPolicy: true,
        });
        return;
      }
      const cfg = loadConfig();
      const summary = [
        `── CoreBlow Configuration Overview ──`,
        `  • Default Model: ${resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model) || "not configured"}`,
        `  • Thinking Default: ${cfg.agents?.defaults?.thinkingDefault || "off"}`,
        `  • UI Mode: ${ctx.uiMode.toUpperCase()} · Sandbox: ${ctx.sandboxMode}`,
        `  • Sections present: ${Object.keys(cfg).sort().join(", ") || "defaults"}`,
        `  • Use \`coreblow config get|set\` in shell or connect to Gateway for live overrides.`,
      ].join("\n");
      ctx.appendMessage("system", redactSensitiveText(summary, { mode: "tools" }));
      return;
    }

    case "/personality": {
      const res = handlePersonalityCommand({ args, sessionKey: ctx.sessionKey });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/statusbar":
    case "/sb": {
      const res = handleStatusbarCommand({ args, current: ctx.statusbarConfig });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/timestamps":
    case "/ts": {
      const res = handleTimestampsCommand({ args, current: ctx.showTimestamps });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/verbose": {
      const val = args[0]?.trim().toLowerCase();
      if (!val || val === "status") {
        ctx.appendMessage(
          "system",
          `Tool verbosity: ${ctx.toolsExpanded ? "ON (expanded)" : "OFF (compact)"}. Usage: /verbose <off|on|new|all|verbose>`,
        );
        return;
      }
      const valid = new Set(["off", "on", "new", "all", "verbose", "full"]);
      if (!valid.has(val)) {
        ctx.appendMessage(
          "error",
          `Invalid verbose level "${val}". Choose: off, on, new, all, verbose.`,
        );
        return;
      }
      const expanded = val !== "off";
      ctx.setToolsExpanded(expanded);
      try {
        await ctx.backend.patchSession({ key: ctx.sessionKey, verboseLevel: val });
      } catch {
        // Best-effort sync
      }
      ctx.appendMessage("system", `Tool verbosity set to [${val}].`);
      return;
    }

    case "/footer": {
      const res = handleFooterCommand({ args, current: ctx.footerEnabled });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/yolo": {
      const val = args[0]?.trim().toLowerCase();
      const nextMode: PermissionMode =
        val === "on"
          ? "auto"
          : val === "off"
            ? "manual"
            : ctx.permissionMode === "auto"
              ? "manual"
              : "auto";
      ctx.syncPermissionMode(nextMode);
      ctx.appendMessage(
        "system",
        nextMode === "auto"
          ? "YOLO mode ON: permission mode set to [auto] (tool and exec approvals auto-approved)."
          : "YOLO mode OFF: permission mode restored to [manual].",
      );
      return;
    }

    case "/approvals": {
      const res = handleApprovalsCommand({ args, currentMode: ctx.approvalsMode });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/effort":
    case "/reasoning": {
      const tokens = args.map((a) => a.trim()).filter(Boolean);
      if (tokens.length === 0) {
        ctx.appendMessage(
          "system",
          `Current reasoning effort: ${ctx.reasoningEffort} (display: ${ctx.reasoningDisplayMode}). Usage: /effort <off|low|medium|high|max|show|hide|full|clamp> [--global]`,
        );
        return;
      }
      const isGlobal = tokens.some((t) => t.toLowerCase() === "--global");
      const positional = tokens.filter(
        (t) => t.toLowerCase() !== "--global" && t.toLowerCase() !== "--session",
      );
      const target = positional[0]?.toLowerCase() ?? "";

      const displayModes: readonly ReasoningDisplayMode[] = ["show", "hide", "full", "clamp"];
      if (displayModes.includes(target as ReasoningDisplayMode)) {
        const nextDisplay = target as ReasoningDisplayMode;
        ctx.setReasoningDisplayMode(nextDisplay);
        const mappedReasoningLevel = nextDisplay === "hide" ? "off" : "on";
        try {
          await ctx.backend.patchSession({
            key: ctx.sessionKey,
            reasoningLevel: mappedReasoningLevel,
          });
        } catch {
          // Best-effort sync
        }
        ctx.appendMessage("system", `Reasoning display mode set to [${nextDisplay}].`);
        return;
      }

      const validLevels: readonly ReasoningEffort[] = ["off", "low", "medium", "high", "max"];
      if (!validLevels.includes(target as ReasoningEffort)) {
        ctx.appendMessage(
          "error",
          `Invalid reasoning option "${target}". Choose effort (off|low|medium|high|max) or display (show|hide|full|clamp).`,
        );
        return;
      }
      const nextEffort = target as ReasoningEffort;
      ctx.setReasoningEffort(nextEffort);
      try {
        await ctx.backend.patchSession({ key: ctx.sessionKey, thinkingLevel: nextEffort });
      } catch {
        // Best-effort backend sync
      }
      if (isGlobal) {
        const persistedThinking = nextEffort === "max" ? "xhigh" : nextEffort;
        try {
          await mutatePersistedConfig((draft) => {
            const agentsObj =
              draft.agents && typeof draft.agents === "object"
                ? (draft.agents as Record<string, unknown>)
                : {};
            const defaultsObj =
              agentsObj.defaults && typeof agentsObj.defaults === "object"
                ? (agentsObj.defaults as Record<string, unknown>)
                : {};
            defaultsObj.thinkingDefault = persistedThinking;
            agentsObj.defaults = defaultsObj;
            draft.agents = agentsObj;
          });
          ctx.appendMessage("system", `Reasoning effort set to [${nextEffort}] [saved global].`);
        } catch (err) {
          ctx.appendMessage(
            "error",
            `Reasoning effort set for session, but failed to persist globally: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        ctx.appendMessage("system", `Reasoning effort set to [${nextEffort}].`);
      }
      return;
    }

    case "/skin": {
      const target = args[0]?.trim().toLowerCase();
      if (!target || target === "list") {
        const current = getActiveSkin();
        const rows = listSkinMetadata().map(
          (s) =>
            `  • ${s.name} (${s.label})${s.name === current ? " [active]" : ""} — ${s.description}`,
        );
        ctx.appendMessage(
          "system",
          `── CoreBlow TUI Skins (active: ${current}) ──\n${rows.join("\n")}\nSwitch with \`/skin <auto|dark|light|ocean|mono>\`.`,
        );
        return;
      }
      if (!isValidSkinName(target)) {
        ctx.appendMessage(
          "error",
          `Unknown skin "${target}". Available skins: ${listSkinMetadata()
            .map((s) => s.name)
            .join(", ")}.`,
        );
        return;
      }
      setActiveSkin(target);
      ctx.appendMessage("system", `Switched TUI skin to [${target}].`);
      return;
    }

    case "/mode": {
      const target = args[0]?.toLowerCase();
      const nextMode =
        target === "basic" || target === "pro" ? target : ctx.uiMode === "pro" ? "basic" : "pro";
      ctx.setUiMode(nextMode);
      try {
        await mutatePersistedConfig((draft) => {
          draft.uiMode = nextMode;
        });
        ctx.appendMessage("system", `UI mode changed to [${nextMode.toUpperCase()}].`);
      } catch (err) {
        ctx.appendMessage(
          "error",
          `Failed to save UI mode: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    case "/voice": {
      const res = handleVoiceCommand({ args, current: ctx.voiceMode });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/wake": {
      const res = await handleWakeCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/busy": {
      const res = handleBusyCommand({ args, current: ctx.busyMode });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/autoprune": {
      const res = handleAutopruneCommand({ args, current: ctx.autopruneMode });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/sandbox": {
      ctx.setModal("sandbox");
      return;
    }

    case "/backend": {
      ctx.setModal("backend");
      return;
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
      ctx.appendMessage("system", lines.join("\n"));
      return;
    }

    case "/tools": {
      const res = handleToolsCommand({ args, disabledTools: ctx.disabledTools });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/toolsets": {
      const res = handleToolsetsCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/skills": {
      const workspaceDir = loadConfig().agents?.defaults?.workspace?.trim() || cwd;
      const latestSkills =
        ctx.installedSkills.length > 0
          ? ctx.installedSkills
          : loadInstalledSkillsMetadata({ workspaceDir });
      if (ctx.installedSkills.length === 0 && latestSkills.length > 0) {
        ctx.setInstalledSkills([...latestSkills]);
      }
      const outcome = await executeTuiSkillsCommand({
        args,
        installedSkills: latestSkills,
        workspaceDir,
        deps: ctx.skillsDeps,
      });
      if (outcome.openModal === "skills") {
        ctx.setSkillsInitialTab?.(outcome.skillsInitialTab ?? "installed");
        ctx.setModal("skills");
        return;
      }
      if (outcome.reloadSkills) {
        ctx.setInstalledSkills(loadInstalledSkillsMetadata({ workspaceDir }));
      }
      if (outcome.text) {
        ctx.appendMessage(outcome.isError ? "error" : "system", outcome.text);
      }
      if (outcome.sendPrompt) {
        await ctx.sendPromptText(outcome.sendPrompt, {
          displayText: outcome.displayText,
        });
      }
      return;
    }

    case "/skill": {
      const workspaceDir = loadConfig().agents?.defaults?.workspace?.trim() || cwd;
      const latestSkills =
        ctx.installedSkills.length > 0
          ? ctx.installedSkills
          : loadInstalledSkillsMetadata({ workspaceDir });
      if (ctx.installedSkills.length === 0 && latestSkills.length > 0) {
        ctx.setInstalledSkills([...latestSkills]);
      }
      const outcome = await executeTuiSkillInvokeCommand({
        args,
        installedSkills: latestSkills,
        workspaceDir,
        deps: ctx.skillsDeps,
      });
      if (outcome.openModal === "skills") {
        ctx.setSkillsInitialTab?.(outcome.skillsInitialTab ?? "installed");
        ctx.setModal("skills");
        return;
      }
      if (outcome.text) {
        ctx.appendMessage(outcome.isError ? "error" : "system", outcome.text);
      }
      if (outcome.sendPrompt) {
        await ctx.sendPromptText(outcome.sendPrompt, {
          displayText: outcome.displayText,
        });
      }
      return;
    }

    case "/memory": {
      if (args.length === 0) {
        ctx.setModal("memory");
        return;
      }
      const res = handleMemoryCommand({
        args,
        approvalEnabled: ctx.memoryApprovalEnabled,
      });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/bundles": {
      const latestSkills =
        ctx.installedSkills.length > 0
          ? ctx.installedSkills
          : loadInstalledSkillsMetadata({
              workspaceDir: loadConfig().agents?.defaults?.workspace?.trim() || cwd,
            });
      const res = handleBundlesCommand({ skills: latestSkills, args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/learn": {
      const res = await handleLearnCommand({ args, cwd });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/init": {
      const res = await handleInitCommand({ args, cwd });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/cron":
    case "/schedule": {
      ctx.setModal("cron");
      return;
    }

    case "/suggestions":
    case "/suggest": {
      const res = handleSuggestionsCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/blueprint":
    case "/bp": {
      const res = handleBlueprintCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/curator": {
      try {
        const summary = await formatCuratorSummary(args.join(" "));
        ctx.appendMessage("system", summary);
      } catch (err) {
        ctx.appendMessage("error", `Curator failed: ${String(err)}`);
      }
      return;
    }

    case "/kanban": {
      try {
        const summary = formatKanbanSummary(args.join(" "));
        ctx.appendMessage("system", summary);
      } catch (err) {
        ctx.appendMessage("error", `Kanban failed: ${String(err)}`);
      }
      return;
    }

    case "/reload": {
      const res = handleReloadCommand({ args });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/browser": {
      const res = await handleBrowserCommand({ args, cwd });
      await applyCommandResult(res, ctx);
      return;
    }

    case "/mcp": {
      const summary = await formatMcpSummary();
      ctx.appendMessage("system", summary);
      return;
    }

    case "/plugins": {
      try {
        const res = await handlePluginsAction(args.join(" "));
        ctx.appendMessage(res.ok ? "system" : "error", res.text);
      } catch (err) {
        ctx.appendMessage("error", `Plugins failed: ${String(err)}`);
      }
      return;
    }

    default: {
      // 1. Installed skill command (`/<skill> [task]`)
      const matchedSkill = ctx.installedSkills.find((s) => s.cmd === command);
      if (matchedSkill) {
        const task = args.join(" ").trim();
        await ctx.sendPromptText(
          task
            ? `Use skill "${matchedSkill.name}": ${task}`
            : `Load and follow skill "${matchedSkill.name}" (${matchedSkill.desc}).`,
          {
            displayText: trimmed,
            statusLabel: `Running skill ${matchedSkill.cmd}...`,
          },
        );
        return;
      }

      // 2. Gateway slash command passthrough when connected to Gateway backend
      if (!ctx.isEmbeddedBackend) {
        ctx.appendMessage("user", trimmed);
        ctx.setIsBusy(true);
        ctx.setStatusMsg(`Running ${command} on Gateway...`);
        try {
          const res = await ctx.backend.sendChat({
            sessionKey: ctx.sessionKey,
            message: trimmed,
            thinking: ctx.reasoningEffort,
            deliver: ctx.deliver,
          });
          ctx.setActiveRunId(res.runId);
        } catch (err) {
          ctx.setIsBusy(false);
          ctx.setStatusMsg(null);
          ctx.appendMessage(
            "error",
            `Gateway command ${command} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }

      // 3. Gateway-only command invoked in local embedded mode
      if (isGatewayPassthroughCommand(command)) {
        ctx.appendMessage(
          "system",
          `Command ${command} requires a connected CoreBlow Gateway (currently running in local embedded mode).`,
        );
        return;
      }

      // 4. Truly unknown command in embedded mode
      ctx.appendMessage("system", `Unknown slash command: ${command}. Type /help or /palette.`);
    }
  }
}
