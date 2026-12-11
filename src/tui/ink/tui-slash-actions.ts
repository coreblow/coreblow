import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { KanbanBoardStore, type KanbanTaskStatus } from "../../agents/kanban/kanban-db.js";
import { checkDefaultModelReadiness } from "../../agents/live-model-discovery.js";
import {
  loadCuratorState,
  loadManagedCuratorSkills,
  runConfiguredSkillCurator,
  saveCuratorState,
  saveManagedCuratorSkills,
} from "../../agents/skills/curator.js";
import { mutatePersistedConfig } from "../../cli/setup-state.js";
import { loadConfig } from "../../config/config.js";
import { listConfiguredMcpServers } from "../../config/mcp-config.js";
import { resolveBoundaryPath } from "../../infra/boundary-path.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { listBundledPluginMetadata } from "../../plugins/bundled-plugin-metadata.js";
import { CONFIG_DIR } from "../../utils.js";
import { VERSION } from "../../version.js";
import type { InstalledSkillMetadata } from "../slash-registry.js";
import type { TuiBackend } from "../tui-backend.js";

export type TuiTranscriptMessage = {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "error";
  text: string;
};

export type ExportFormat = "md" | "json" | "html";

export type GitDiffMode = "working" | "staged" | "all" | "session";

export type GitDiffActionResult = {
  ok: boolean;
  diff: string;
  mode: GitDiffMode;
  isStat: boolean;
  summary: string;
  error?: string;
};

export type CopyAssistantResponseResult = {
  ok: boolean;
  message: string;
  copiedChars?: number;
  indexFromEnd?: number;
  method?: string;
};

const VALID_KANBAN_STATUSES = new Set<KanbanTaskStatus>([
  "todo",
  "in_progress",
  "review",
  "done",
  "blocked",
]);

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderStandaloneHtmlTranscript(params: {
  sessionKey: string;
  exportedAt: string;
  redacted: boolean;
  messages: readonly TuiTranscriptMessage[];
}): string {
  const roleBadgeStyle: Record<TuiTranscriptMessage["role"], string> = {
    user: "background:#1e3a5f;color:#93c5fd;",
    assistant: "background:#14532d;color:#86efac;",
    system: "background:#3f3f46;color:#d4d4d8;",
    tool: "background:#451a03;color:#fcd34d;",
    error: "background:#7f1d1d;color:#fca5a5;",
  };

  const rows = params.messages
    .map((msg) => {
      const style = roleBadgeStyle[msg.role] ?? roleBadgeStyle.system;
      return [
        `    <article class="entry role-${escapeHtml(msg.role)}">`,
        `      <header class="entry-head"><span class="badge" style="${style}">${escapeHtml(msg.role.toUpperCase())}</span></header>`,
        `      <pre class="entry-body">${escapeHtml(msg.text)}</pre>`,
        `    </article>`,
      ].join("\n");
    })
    .join("\n");

  return [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `  <meta charset="utf-8" />`,
    `  <meta name="viewport" content="width=device-width, initial-scale=1" />`,
    `  <title>CoreBlow Session Transcript — ${escapeHtml(params.sessionKey)}</title>`,
    `  <style>`,
    `    :root { color-scheme: dark; }`,
    `    body { margin: 0; font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0b0f17; color: #e5e7eb; line-height: 1.55; }`,
    `    main { max-width: 920px; margin: 0 auto; padding: 32px 20px 56px; }`,
    `    .meta { border: 1px solid #1f2937; background: #111827; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px; }`,
    `    .meta h1 { margin: 0 0 8px; font-size: 20px; color: #f9fafb; }`,
    `    .meta p { margin: 4px 0; font-size: 13px; color: #9ca3af; }`,
    `    .entry { border: 1px solid #1f2937; background: #111827; border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }`,
    `    .entry-head { margin-bottom: 8px; }`,
    `    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; }`,
    `    .entry-body { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 13px; color: #f3f4f6; }`,
    `  </style>`,
    `</head>`,
    `<body>`,
    `  <main>`,
    `    <section class="meta">`,
    `      <h1>CoreBlow Session Transcript</h1>`,
    `      <p>Session: <code>${escapeHtml(params.sessionKey)}</code> · CoreBlow v${escapeHtml(VERSION)}</p>`,
    `      <p>Exported: ${escapeHtml(params.exportedAt)} · Entries: ${params.messages.length}${params.redacted ? " · Secrets Redacted" : ""}</p>`,
    `    </section>`,
    rows || `    <p class="empty">No transcript entries.</p>`,
    `  </main>`,
    `</body>`,
    `</html>`,
    ``,
  ].join("\n");
}

/**
 * Copy text to OS clipboard using standard platform utilities with a graceful fallback.
 */
export function copyTextToClipboard(text: string): {
  ok: boolean;
  method?: string;
  error?: string;
} {
  if (!text) {
    return { ok: false, error: "Nothing to copy." };
  }
  const candidates: Array<{ cmd: string; args: string[] }> =
    process.platform === "darwin"
      ? [{ cmd: "pbcopy", args: [] }]
      : process.platform === "win32"
        ? [{ cmd: "clip", args: [] }]
        : [
            { cmd: "wl-copy", args: [] },
            { cmd: "xclip", args: ["-selection", "clipboard"] },
            { cmd: "xsel", args: ["--clipboard", "--input"] },
          ];

  let lastErr = "No system clipboard utility available";
  for (const candidate of candidates) {
    try {
      execFileSync(candidate.cmd, candidate.args, {
        input: text,
        stdio: ["pipe", "ignore", "pipe"],
        timeout: 3000,
      });
      return { ok: true, method: candidate.cmd };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, error: lastErr };
}

/**
 * Selects the Nth-from-last assistant response (1 = last, 2 = second-to-last, etc.).
 */
export function selectAssistantMessageForCopy(
  messages: readonly TuiTranscriptMessage[],
  rawIndex?: string,
):
  | {
      ok: true;
      message: TuiTranscriptMessage;
      indexFromEnd: number;
      totalAssistant: number;
    }
  | { ok: false; error: string } {
  const assistantMessages = messages.filter(
    (m) => m.role === "assistant" && m.text.trim().length > 0,
  );
  if (assistantMessages.length === 0) {
    return { ok: false, error: "No assistant reply yet to copy." };
  }

  let indexFromEnd = 1;
  if (rawIndex !== undefined && rawIndex.trim().length > 0) {
    const trimmed = rawIndex.trim();
    if (!/^\d+$/.test(trimmed)) {
      return {
        ok: false,
        error: `Invalid copy index "${trimmed}". Usage: /copy [number] (1 = last reply, 2 = second-to-last).`,
      };
    }
    indexFromEnd = Number.parseInt(trimmed, 10);
    if (indexFromEnd < 1) {
      return {
        ok: false,
        error: "Copy index must be >= 1 (1 = last assistant reply).",
      };
    }
  }

  if (indexFromEnd > assistantMessages.length) {
    return {
      ok: false,
      error: `Only ${assistantMessages.length} assistant response(s) available; cannot copy #${indexFromEnd}.`,
    };
  }

  const target = assistantMessages[assistantMessages.length - indexFromEnd];
  if (!target) {
    return { ok: false, error: "Unable to resolve requested assistant response." };
  }

  return {
    ok: true,
    message: target,
    indexFromEnd,
    totalAssistant: assistantMessages.length,
  };
}

/**
 * Handler for `/copy [number]` (1 = last, 2 = second-to-last, etc.).
 */
export function copyAssistantResponse(params: {
  messages: readonly TuiTranscriptMessage[];
  args?: readonly string[];
  copyFn?: typeof copyTextToClipboard;
}): CopyAssistantResponseResult {
  const selected = selectAssistantMessageForCopy(params.messages, params.args?.[0]);
  if (!selected.ok) {
    return { ok: false, message: selected.error };
  }
  const copier = params.copyFn ?? copyTextToClipboard;
  const copied = copier(selected.message.text);
  if (!copied.ok) {
    return {
      ok: false,
      message: `Clipboard copy unavailable (${copied.error ?? "unknown error"}). Use /export md to save instead.`,
    };
  }
  const ordinal = selected.indexFromEnd === 1 ? "last" : `#${selected.indexFromEnd}-from-last`;
  return {
    ok: true,
    copiedChars: selected.message.text.length,
    indexFromEnd: selected.indexFromEnd,
    method: copied.method,
    message: `Copied ${ordinal} assistant reply (${selected.message.text.length} chars) to clipboard via ${copied.method}.`,
  };
}

/**
 * Export active TUI transcript to Markdown, JSON, or standalone HTML safely inside `cwd`.
 * Supports `/save` and `/export <json|md|html> [filename] [redact]` plus bare usage help.
 */
export async function exportTranscriptToFile(params: {
  messages: readonly TuiTranscriptMessage[];
  args: readonly string[];
  cwd?: string;
  sessionKey: string;
}): Promise<{
  ok: boolean;
  filePath?: string;
  format?: ExportFormat;
  redacted?: boolean;
  usage?: boolean;
  message: string;
}> {
  const cleanedArgs = params.args.map((a) => a.trim()).filter(Boolean);
  if (
    cleanedArgs.length === 0 ||
    cleanedArgs[0]?.toLowerCase() === "help" ||
    cleanedArgs[0]?.toLowerCase() === "--help"
  ) {
    return {
      ok: true,
      usage: true,
      message: [
        `Usage: /export <md|json|html> [filename] [redact]`,
        `       /save <md|json|html> [filename] [redact]`,
        `  • Formats: md (Markdown), json (structured JSON), html (standalone styled HTML)`,
        `  • Flag: append \`redact\` or \`--redact\` to mask API keys, tokens, and secrets before saving`,
        `  • Example: /save html report.html redact`,
      ].join("\n"),
    };
  }

  let redact = false;
  const positional: string[] = [];
  for (const arg of cleanedArgs) {
    const lower = arg.toLowerCase();
    if (lower === "redact" || lower === "--redact") {
      redact = true;
    } else {
      positional.push(arg);
    }
  }

  const firstLower = positional[0]?.toLowerCase();
  const isExplicitFormat =
    firstLower === "md" ||
    firstLower === "markdown" ||
    firstLower === "json" ||
    firstLower === "html";

  let format: ExportFormat = "md";
  let rawTarget: string | undefined;

  if (isExplicitFormat) {
    format = firstLower === "json" ? "json" : firstLower === "html" ? "html" : "md";
    rawTarget = positional[1];
  } else {
    rawTarget = positional[0];
    if (rawTarget?.toLowerCase().endsWith(".json")) {
      format = "json";
    } else if (
      rawTarget?.toLowerCase().endsWith(".html") ||
      rawTarget?.toLowerCase().endsWith(".htm")
    ) {
      format = "html";
    } else {
      format = "md";
    }
  }

  const cwd = path.resolve(params.cwd ?? process.cwd());
  const exportedAt = new Date().toISOString();
  const stamp = exportedAt.replace(/[:.]/g, "-");
  const defaultFile = `coreblow-session-${stamp}.${format}`;
  const candidateRel = rawTarget && rawTarget.length > 0 ? rawTarget : defaultFile;

  let targetPath: string;
  try {
    const resolved = await resolveBoundaryPath({
      absolutePath: path.resolve(cwd, candidateRel),
      rootPath: cwd,
      boundaryLabel: "working directory",
    });
    targetPath = resolved.canonicalPath;
  } catch (err) {
    return {
      ok: false,
      message: `Export refused: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const preparedMessages: TuiTranscriptMessage[] = redact
    ? params.messages.map((msg) => ({
        ...msg,
        text: redactSensitiveText(msg.text, { mode: "tools" }),
      }))
    : [...params.messages];

  const payload =
    format === "json"
      ? JSON.stringify(
          {
            version: VERSION,
            sessionKey: params.sessionKey,
            exportedAt,
            redacted: redact,
            messages: preparedMessages,
          },
          null,
          2,
        )
      : format === "html"
        ? renderStandaloneHtmlTranscript({
            sessionKey: params.sessionKey,
            exportedAt,
            redacted: redact,
            messages: preparedMessages,
          })
        : [
            `# CoreBlow Session Transcript`,
            ``,
            `- Session: \`${params.sessionKey}\``,
            `- Version: \`v${VERSION}\``,
            `- Exported: \`${exportedAt}\``,
            ...(redact ? [`- Redaction: \`enabled\``] : []),
            ``,
            ...preparedMessages.map((msg) => `## ${msg.role.toUpperCase()}\n\n${msg.text}\n`),
          ].join("\n");

  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, payload, "utf8");
    let canonicalCwd = cwd;
    try {
      canonicalCwd = fs.realpathSync(cwd);
    } catch {
      // Fall back to resolved cwd when realpath is unavailable
    }
    const rel = path.relative(canonicalCwd, targetPath) || path.basename(targetPath);
    return {
      ok: true,
      filePath: targetPath,
      format,
      redacted: redact,
      message: `Exported ${preparedMessages.length} entries (${format.toUpperCase()}${redact ? ", redacted" : ""}) to ${rel}`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `Export failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Safe git diff runner for `/diff [staged|all|session] [--stat] [path...]`.
 * Always invokes `execFileSync("git", argArray)` with `--` before user paths (no shell interpolation).
 */
export function runGitDiffAction(params: {
  args?: readonly string[];
  cwd?: string;
  sessionFiles?: readonly string[];
  execFileSyncFn?: typeof execFileSync;
}): GitDiffActionResult {
  const tokens = (params.args ?? []).map((t) => t.trim()).filter(Boolean);
  let mode: GitDiffMode = "working";
  let isStat = false;
  const pathFilters: string[] = [];

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "staged" || lower === "--staged" || lower === "--cached") {
      mode = "staged";
    } else if (lower === "all") {
      mode = "all";
    } else if (lower === "session") {
      mode = "session";
    } else if (lower === "--stat") {
      isStat = true;
    } else if (token === "--") {
      continue;
    } else {
      pathFilters.push(token);
    }
  }

  const gitArgs: string[] = ["diff"];
  if (mode === "staged") {
    gitArgs.push("--cached");
  } else if (mode === "all") {
    gitArgs.push("HEAD");
  }

  if (isStat) {
    gitArgs.push("--stat");
  }

  let effectivePaths = [...pathFilters];
  if (mode === "session") {
    const sessionPaths = (params.sessionFiles ?? []).map((p) => p.trim()).filter(Boolean);
    if (sessionPaths.length === 0 && effectivePaths.length === 0) {
      return {
        ok: true,
        diff: "",
        mode,
        isStat,
        summary: "No files have been modified in the current session yet.",
      };
    }
    if (effectivePaths.length === 0) {
      effectivePaths = sessionPaths;
    }
  }

  if (effectivePaths.length > 0) {
    gitArgs.push("--", ...effectivePaths);
  }

  const runExec = params.execFileSyncFn ?? execFileSync;
  try {
    const stdout = runExec("git", gitArgs, {
      cwd: params.cwd ?? process.cwd(),
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const diffText = String(stdout ?? "");
    const label =
      mode === "staged"
        ? "staged changes"
        : mode === "all"
          ? "all changes vs HEAD"
          : mode === "session"
            ? "session changes"
            : "unstaged working tree changes";
    if (!diffText.trim()) {
      return {
        ok: true,
        diff: "",
        mode,
        isStat,
        summary: `No ${label} found.`,
      };
    }
    return {
      ok: true,
      diff: diffText,
      mode,
      isStat,
      summary: `── Git Diff (${label}${isStat ? ", --stat" : ""}) ──\n${diffText.trimEnd()}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      diff: "",
      mode,
      isStat,
      summary: `Failed to inspect git diff: ${msg}`,
      error: msg,
    };
  }
}

export async function formatTuiStatusReport(params: {
  activeModel: string;
  reasoningEffort: string;
  backend: TuiBackend;
  backendBadge: string;
  sessionKey: string;
  messageCount: number;
  sandboxMode: string;
  uiMode: string;
}): Promise<string> {
  let gatewayState = params.backend.connection.url.includes("embedded")
    ? "embedded (local)"
    : `gateway (${params.backend.connection.url})`;
  try {
    const status = params.backend.getStatus ? await params.backend.getStatus() : undefined;
    if (status && typeof status === "object") {
      const rec = status as Record<string, unknown>;
      if (typeof rec.version === "string" && rec.version.trim()) {
        gatewayState = `${gatewayState} · v${rec.version.trim()}`;
      }
    }
  } catch {
    gatewayState = `${gatewayState} · status check unavailable`;
  }

  return [
    `── CoreBlow v${VERSION} Status ──`,
    `  • Model: ${params.activeModel || "not configured"} (effort: ${params.reasoningEffort})`,
    `  • Backend: ${params.backendBadge} · ${gatewayState}`,
    `  • Session: ${params.sessionKey} (${params.messageCount} entries)`,
    `  • Mode: ${params.uiMode.toUpperCase()} · Sandbox: ${params.sandboxMode}`,
  ].join("\n");
}

function parseKanbanArgs(rawArgs: string): {
  boardSlug?: string;
  tokens: string[];
} {
  const rawTokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  let boardSlug: string | undefined;
  const tokens: string[] = [];

  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i];
    if (tok === "--board" && rawTokens[i + 1]) {
      boardSlug = rawTokens[i + 1];
      i += 1;
      continue;
    }
    if (tok?.startsWith("--board=")) {
      boardSlug = tok.slice("--board=".length).trim() || undefined;
      continue;
    }
    if (tok) {
      tokens.push(tok);
    }
  }
  return { boardSlug, tokens };
}

/**
 * Supports `/kanban [list|add <title>|claim <id>|status <id> <state>|comment <id> <text>]`.
 * Shares `KanbanBoardStore` with `coreblow kanban` CLI.
 */
export function formatKanbanSummary(
  rawArgs: string,
  options?: { env?: NodeJS.ProcessEnv; defaultWorker?: string },
): string {
  const { boardSlug: flagBoard, tokens } = parseKanbanArgs(rawArgs);
  const subcommand = tokens[0]?.toLowerCase() ?? "";

  if (subcommand === "add") {
    const title = tokens.slice(1).join(" ").trim();
    if (!title) {
      return "Usage: /kanban add <title> [--board <slug>]";
    }
    const store = new KanbanBoardStore({ boardSlug: flagBoard, env: options?.env });
    try {
      const task = store.createTask({ title });
      return `Created Kanban task ${task.id} [${task.status}] on board "${task.boardSlug}": ${task.title}`;
    } finally {
      store.close();
    }
  }

  if (subcommand === "claim") {
    const taskId = tokens[1]?.trim();
    const workerId = tokens[2]?.trim() || options?.defaultWorker || "tui-user";
    if (!taskId) {
      return "Usage: /kanban claim <taskId> [worker] [--board <slug>]";
    }
    const store = new KanbanBoardStore({ boardSlug: flagBoard, env: options?.env });
    try {
      const res = store.claimTask({ taskId, workerId });
      if (!res.claimed) {
        return `Could not claim task ${taskId} (already claimed, not in todo, or missing).`;
      }
      return `Claimed ${taskId} by @${workerId} (lock=${res.claimLock ?? "none"}).`;
    } finally {
      store.close();
    }
  }

  if (subcommand === "status") {
    const taskId = tokens[1]?.trim();
    const nextStateRaw = tokens[2]?.trim().toLowerCase() as KanbanTaskStatus | undefined;
    if (!taskId || !nextStateRaw) {
      return "Usage: /kanban status <taskId> <todo|in_progress|review|done|blocked> [--board <slug>]";
    }
    if (!VALID_KANBAN_STATUSES.has(nextStateRaw)) {
      return `Invalid status "${nextStateRaw}". Expected one of: todo, in_progress, review, done, blocked.`;
    }
    const store = new KanbanBoardStore({ boardSlug: flagBoard, env: options?.env });
    try {
      const updated = store.updateTask({ taskId, status: nextStateRaw });
      if (!updated) {
        return `Task "${taskId}" not found on board "${store.boardSlug}".`;
      }
      return `Updated ${updated.id} -> [${updated.status}] (${updated.title}).`;
    } finally {
      store.close();
    }
  }

  if (subcommand === "comment") {
    const taskId = tokens[1]?.trim();
    const commentText = tokens.slice(2).join(" ").trim();
    if (!taskId || !commentText) {
      return "Usage: /kanban comment <taskId> <text> [--board <slug>]";
    }
    const store = new KanbanBoardStore({ boardSlug: flagBoard, env: options?.env });
    try {
      const existing = store.getTask(taskId);
      if (!existing) {
        return `Task "${taskId}" not found on board "${store.boardSlug}".`;
      }
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      const entry = `[${stamp}] ${commentText}`;
      const nextDescription = existing.description ? `${existing.description}\n${entry}` : entry;
      const updated = store.updateTask({ taskId, description: nextDescription });
      if (!updated) {
        return `Failed to add comment to ${taskId}.`;
      }
      return `Added comment to ${updated.id} (${updated.title}): ${commentText}`;
    } finally {
      store.close();
    }
  }

  // Default / "list" mode (preserves legacy `/kanban <boardSlug>` and `/kanban <status>` calls)
  const listTokens = subcommand === "list" ? tokens.slice(1) : tokens;
  let statusFilter: KanbanTaskStatus | undefined;
  let boardSlug = flagBoard;
  for (const token of listTokens) {
    if (VALID_KANBAN_STATUSES.has(token as KanbanTaskStatus)) {
      statusFilter = token as KanbanTaskStatus;
    } else if (!boardSlug) {
      boardSlug = token;
    }
  }

  const store = new KanbanBoardStore({ boardSlug, env: options?.env });
  try {
    const tasks = store.listTasks(statusFilter);
    const counts = { todo: 0, in_progress: 0, review: 0, done: 0, blocked: 0 };
    for (const task of tasks) {
      counts[task.status] += 1;
    }
    const header = `── CoreFlow Kanban [${store.boardSlug}] (${tasks.length} tasks${statusFilter ? `, filter=${statusFilter}` : ""}) ──`;
    const breakdown = `  • todo: ${counts.todo} · in_progress: ${counts.in_progress} · review: ${counts.review} · done: ${counts.done} · blocked: ${counts.blocked}`;
    if (tasks.length === 0) {
      return `${header}\n${breakdown}\n  No tasks on this board yet. Add one with \`/kanban add <title>\`.`;
    }
    const lines = tasks.map((task) => {
      const owner = task.assignee ? ` (@${task.assignee})` : "";
      return `  • [${task.status}] ${task.id}: ${task.title}${owner}`;
    });
    return `${header}\n${breakdown}\n${lines.join("\n")}`;
  } finally {
    store.close();
  }
}

/**
 * Supports `/skills [list|search <q>|info <name>|check]` (plus bare `<query>` filter).
 * Lists all matching skills without artificial 12-item truncation.
 */
export function formatSkillsSummary(
  skills: readonly InstalledSkillMetadata[],
  rawArgs: string,
): string {
  const trimmed = rawArgs.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "";

  const bundledCount = skills.filter((s) => s.source === "bundled").length;
  const workspaceCount = skills.filter((s) => s.source === "workspace").length;
  const header = `── Installed Skills (${skills.length} total: ${bundledCount} bundled, ${workspaceCount} workspace) ──`;

  if (sub === "check") {
    const seenCmds = new Set<string>();
    const duplicates: string[] = [];
    const missingDesc: string[] = [];
    const invalidCmd: string[] = [];

    for (const skill of skills) {
      if (seenCmds.has(skill.cmd)) {
        duplicates.push(skill.cmd);
      } else {
        seenCmds.add(skill.cmd);
      }
      if (!skill.desc.trim()) {
        missingDesc.push(skill.name);
      }
      if (!skill.cmd.startsWith("/")) {
        invalidCmd.push(skill.cmd);
      }
    }

    const healthy = duplicates.length === 0 && missingDesc.length === 0 && invalidCmd.length === 0;
    return [
      `── Skills Integrity Check (${skills.length} skills) ──`,
      `  • Bundled: ${bundledCount} · Workspace: ${workspaceCount}`,
      `  • Duplicate commands: ${duplicates.length > 0 ? duplicates.join(", ") : "none"}`,
      `  • Missing descriptions: ${missingDesc.length > 0 ? missingDesc.join(", ") : "none"}`,
      `  • Invalid command prefix: ${invalidCmd.length > 0 ? invalidCmd.join(", ") : "none"}`,
      `  • Status: ${healthy ? "OK" : "Warnings detected"}`,
    ].join("\n");
  }

  if (sub === "info") {
    const targetRaw = tokens.slice(1).join(" ").trim();
    if (!targetRaw) {
      return "Usage: /skills info <name>";
    }
    const normalized = targetRaw.replace(/^\/+/, "").toLowerCase();
    const matched =
      skills.find(
        (s) =>
          s.name.toLowerCase() === normalized ||
          s.cmd.replace(/^\/+/, "").toLowerCase() === normalized,
      ) ??
      skills.find(
        (s) =>
          s.name.toLowerCase().includes(normalized) || s.cmd.toLowerCase().includes(normalized),
      );
    if (!matched) {
      return `Skill "${targetRaw}" not found. Run \`/skills list\` or \`/skills search ${targetRaw}\`.`;
    }
    return [
      `── Skill Info: ${matched.name} ──`,
      `  • Command: ${matched.cmd}`,
      `  • Source: ${matched.source}`,
      `  • Description: ${matched.desc || "(no description)"}`,
      `  • Usage: ${matched.cmd} [task instructions]`,
    ].join("\n");
  }

  let query = "";
  if (sub === "search") {
    query = tokens.slice(1).join(" ").trim().toLowerCase();
    if (!query) {
      return "Usage: /skills search <query>";
    }
  } else if (sub === "list" || sub === "") {
    query = "";
  } else {
    query = trimmed.toLowerCase();
  }

  const filtered = query
    ? skills.filter(
        (s) =>
          s.name.toLowerCase().includes(query) ||
          s.cmd.toLowerCase().includes(query) ||
          s.desc.toLowerCase().includes(query),
      )
    : skills;

  if (filtered.length === 0) {
    return `${header}\n  No skills match "${query || trimmed}".`;
  }

  const lines = filtered.map((s) => `  • ${s.cmd} [${s.source}] — ${s.desc}`);
  const title = query
    ? `── Skills Matching "${query}" (${filtered.length} of ${skills.length}) ──`
    : header;
  return `${title}\n${lines.join("\n")}`;
}

/**
 * Supports `/curator [status|run|pin <id>|unpin <id>|archive <id>|list-archived]`.
 */
export async function formatCuratorSummary(
  rawArgs: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const action = tokens[0]?.toLowerCase() ?? "status";
  const cfg = loadConfig();

  if (action === "run") {
    const res = await runConfiguredSkillCurator({ cfg, force: true, env });
    return [
      `── Skill Curator Run ──`,
      `  • Enabled: ${res.enabled ? "yes" : "no"} · Managed skills: ${res.managedSkillsCount}`,
      `  • Ran: ${res.ran ? "yes" : `no (${res.skippedReason ?? "skipped"})`}`,
      `  • Transitioned stale=${res.transitionedToStale.length}, archived=${res.transitionedToArchived.length}, consolidated=${res.consolidated.length}`,
    ].join("\n");
  }

  if (action === "pin" || action === "unpin") {
    const targetId = tokens.slice(1).join(" ").trim();
    if (!targetId) {
      return `Usage: /curator ${action} <skill-id>`;
    }
    const managed = loadManagedCuratorSkills(env);
    const lower = targetId.toLowerCase();
    const skill = managed.find(
      (s) => s.id.toLowerCase() === lower || s.name.toLowerCase() === lower,
    );
    if (!skill) {
      return `Managed curator skill "${targetId}" not found.`;
    }
    skill.pinned = action === "pin";
    saveManagedCuratorSkills(managed, env);
    return action === "pin"
      ? `Pinned skill "${skill.name}" (${skill.id}). Curator will not mark it stale or archived.`
      : `Unpinned skill "${skill.name}" (${skill.id}).`;
  }

  if (action === "archive") {
    const targetId = tokens.slice(1).join(" ").trim();
    if (!targetId) {
      return "Usage: /curator archive <skill-id>";
    }
    const managed = loadManagedCuratorSkills(env);
    const lower = targetId.toLowerCase();
    const skill = managed.find(
      (s) => s.id.toLowerCase() === lower || s.name.toLowerCase() === lower,
    );
    if (!skill) {
      return `Managed curator skill "${targetId}" not found.`;
    }
    if (skill.state === "archived") {
      return `Skill "${skill.name}" (${skill.id}) is already archived.`;
    }
    const state = loadCuratorState(env);
    state.backups[skill.id] = {
      previousState: skill.state,
      backedUpAtMs: Date.now(),
    };
    skill.state = "archived";
    saveCuratorState(state, env);
    saveManagedCuratorSkills(managed, env);
    return `Archived skill "${skill.name}" (${skill.id}) (previous state: ${state.backups[skill.id]?.previousState}).`;
  }

  if (action === "list-archived" || action === "archived") {
    const managed = loadManagedCuratorSkills(env);
    const archived = managed.filter((s) => s.state === "archived");
    if (archived.length === 0) {
      return "── Archived Curator Skills (0) ──\n  No archived managed skills.";
    }
    const lines = archived.map(
      (s) =>
        `  • ${s.id} (${s.name}) · managedBy=${s.managedBy} · uses=${s.useCount}${s.pinned ? " [pinned]" : ""}`,
    );
    return `── Archived Curator Skills (${archived.length}) ──\n${lines.join("\n")}`;
  }

  const state = loadCuratorState(env);
  const managed = loadManagedCuratorSkills(env);
  const activeCount = managed.filter((s) => s.state === "active").length;
  const staleCount = managed.filter((s) => s.state === "stale").length;
  const archivedCount = managed.filter((s) => s.state === "archived").length;
  const pinnedCount = managed.filter((s) => s.pinned === true).length;
  const lastRun = state.lastRunAtMs ? new Date(state.lastRunAtMs).toISOString() : "never";
  return [
    `── Skill Curator Status ──`,
    `  • Config enabled: ${cfg.skills?.curator?.enabled === true ? "yes" : "no"} · Paused: ${state.paused ? "yes" : "no"}`,
    `  • Runs: ${state.runCount} · Last run: ${lastRun}`,
    `  • Managed skills (${managed.length}): active=${activeCount}, stale=${staleCount}, archived=${archivedCount}, pinned=${pinnedCount}`,
    `  • Subcommands: status | run | pin <id> | unpin <id> | archive <id> | list-archived`,
  ].join("\n");
}

export async function formatMcpSummary(): Promise<string> {
  const res = await listConfiguredMcpServers();
  if (!res.ok) {
    return `── MCP Servers ──\n  Unable to read MCP config: ${res.error}`;
  }
  const entries = Object.entries(res.mcpServers);
  if (entries.length === 0) {
    return `── MCP Servers (0 configured) ──\n  No MCP servers configured in ${res.path}.`;
  }
  const lines = entries.slice(0, 12).map(([name, server]) => {
    const rec = server as Record<string, unknown>;
    const transport =
      typeof rec.url === "string"
        ? `http (${rec.url})`
        : typeof rec.command === "string"
          ? `stdio (${rec.command})`
          : "configured";
    return `  • ${name}: ${transport}`;
  });
  return `── MCP Servers (${entries.length} configured) ──\n${lines.join("\n")}`;
}

export function formatPluginsSummary(rawArgs = ""): string {
  const cfg = loadConfig();
  const bundled = listBundledPluginMetadata();
  const entries = cfg.plugins?.entries ?? {};
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "";

  if (sub === "info") {
    const id = tokens[1]?.trim();
    if (!id) {
      return "Usage: /plugins info <id>";
    }
    const lower = id.toLowerCase();
    const found = bundled.find(
      (p) =>
        p.manifest.id.toLowerCase() === lower ||
        p.idHint.toLowerCase() === lower ||
        p.dirName.toLowerCase() === lower,
    );
    const entry = entries[found?.manifest.id ?? id];
    if (!found && !entry) {
      return `Plugin "${id}" not found in bundled catalog or config entries.`;
    }
    const statusLabel =
      entry?.enabled === false
        ? "disabled"
        : entry?.enabled === true
          ? "enabled"
          : "default (lazy)";
    return [
      `── Plugin Info: ${found?.manifest.id ?? id} ──`,
      ...(found?.packageName
        ? [
            `  • Package: ${found.packageName}${found.packageVersion ? `@${found.packageVersion}` : ""}`,
          ]
        : []),
      ...(found?.packageDescription || found?.manifest.description
        ? [`  • Description: ${found.manifest.description ?? found.packageDescription}`]
        : []),
      ...(found ? [`  • Directory: extensions/${found.dirName}`] : []),
      `  • Status: ${statusLabel}`,
    ].join("\n");
  }

  if (sub === "list") {
    const lines = bundled.map((p) => {
      const entry = entries[p.manifest.id];
      const badge =
        entry?.enabled === false ? "disabled" : entry?.enabled === true ? "enabled" : "available";
      const desc = p.manifest.description ?? p.packageDescription ?? "";
      return `  • ${p.manifest.id} [${badge}]${desc ? ` — ${desc}` : ""}`;
    });
    return `── CoreBlow Plugins (${bundled.length} bundled) ──\n${lines.join("\n")}`;
  }

  if (sub === "auto-update") {
    const enabled = cfg.update?.auto?.enabled === true;
    return `Plugin & core auto-update is currently ${enabled ? "ON" : "OFF"}. Use \`/plugins auto-update on|off\` to change.`;
  }

  const enabledEntries = Object.entries(entries)
    .filter(([, val]) => val?.enabled !== false)
    .map(([id]) => id);
  const disabledEntries = Object.entries(entries)
    .filter(([, val]) => val?.enabled === false)
    .map(([id]) => id);
  const autoUpdate = cfg.update?.auto?.enabled === true;

  return [
    `── CoreBlow Plugins ──`,
    `  • Bundled catalog: ${bundled.length} plugins available (lazy-loaded)`,
    `  • Explicit config entries: ${enabledEntries.length} enabled${enabledEntries.length ? ` (${enabledEntries.slice(0, 8).join(", ")})` : ""}${disabledEntries.length ? `, ${disabledEntries.length} disabled` : ""}`,
    `  • Auto-update: ${autoUpdate ? "on" : "off"}`,
    `  • Subcommands: list | info <id> | enable <id> | disable <id> | auto-update [on|off]`,
  ].join("\n");
}

/**
 * Full read + toggle handler for `/plugins [list|info <id>|enable <id>|disable <id>|auto-update [on|off]]`.
 */
export async function handlePluginsAction(
  rawArgs: string,
  deps?: {
    loadConfigFn?: typeof loadConfig;
    mutateConfigFn?: typeof mutatePersistedConfig;
  },
): Promise<{ ok: boolean; text: string }> {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "";
  const loadCfg = deps?.loadConfigFn ?? loadConfig;
  const mutateCfg = deps?.mutateConfigFn ?? mutatePersistedConfig;

  if (sub === "enable" || sub === "disable") {
    const id = tokens[1]?.trim();
    if (!id) {
      return { ok: false, text: `Usage: /plugins ${sub} <plugin-id>` };
    }
    const enable = sub === "enable";
    await mutateCfg((draft) => {
      if (!draft.plugins || typeof draft.plugins !== "object") {
        draft.plugins = {};
      }
      const pluginsObj = draft.plugins as Record<string, unknown>;
      if (!pluginsObj.entries || typeof pluginsObj.entries !== "object") {
        pluginsObj.entries = {};
      }
      const entriesObj = pluginsObj.entries as Record<string, Record<string, unknown>>;
      entriesObj[id] = {
        ...entriesObj[id],
        enabled: enable,
      };
    });
    return {
      ok: true,
      text: `Plugin "${id}" ${enable ? "enabled" : "disabled"} in CoreBlow configuration.`,
    };
  }

  if (sub === "auto-update") {
    const mode = tokens[1]?.toLowerCase();
    if (!mode || mode === "status") {
      const cfg = loadCfg();
      const enabled = cfg.update?.auto?.enabled === true;
      return {
        ok: true,
        text: `Plugin & core auto-update is currently ${enabled ? "ON" : "OFF"}.`,
      };
    }
    if (mode !== "on" && mode !== "off") {
      return { ok: false, text: "Usage: /plugins auto-update [on|off]" };
    }
    const enabled = mode === "on";
    await mutateCfg((draft) => {
      if (!draft.update || typeof draft.update !== "object") {
        draft.update = {};
      }
      const updateObj = draft.update as Record<string, unknown>;
      if (!updateObj.auto || typeof updateObj.auto !== "object") {
        updateObj.auto = {};
      }
      (updateObj.auto as Record<string, unknown>).enabled = enabled;
    });
    return {
      ok: true,
      text: `Auto-update set to ${enabled ? "ON" : "OFF"}.`,
    };
  }

  return { ok: true, text: formatPluginsSummary(rawArgs) };
}

export async function formatDoctorSummary(skillsCount: number): Promise<string> {
  const cfg = loadConfig();
  const configPath = path.join(CONFIG_DIR, "coreblow.json");
  const configExists = fs.existsSync(configPath);
  const readiness = await checkDefaultModelReadiness({ config: cfg });
  const mcp = await listConfiguredMcpServers();
  const mcpCount = mcp.ok ? Object.keys(mcp.mcpServers).length : 0;
  const ollamaModels = readiness.suggestedModels.filter((m) => m.provider === "ollama");

  return [
    `── CoreBlow Diagnostics ──`,
    `  • Version: v${VERSION} (${process.platform}/${process.arch})`,
    `  • Config: ${configExists ? `ok (${configPath})` : "not created yet (defaults active)"}`,
    `  • Default model: ${readiness.activeModel ?? "not configured"} · ready=${readiness.ready ? "yes" : "no"}${readiness.reason ? ` (${readiness.reason})` : ""}`,
    `  • Local Ollama: ${ollamaModels.length > 0 ? `${ollamaModels.length} ready models` : "none detected"}`,
    `  • Skills loaded: ${skillsCount} · MCP servers: ${mcpCount}`,
    !readiness.ready
      ? `  • Action: ${readiness.guidance}`
      : `  • Status: Ready. Run \`coreblow doctor --fix\` in shell for deep repair checks.`,
  ].join("\n");
}
