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
} from "../../agents/skills/curator.js";
import { loadConfig } from "../../config/config.js";
import { listConfiguredMcpServers } from "../../config/mcp-config.js";
import { CONFIG_DIR } from "../../utils.js";
import { resolveBoundaryPath } from "../../infra/boundary-path.js";
import { listBundledPluginMetadata } from "../../plugins/bundled-plugin-metadata.js";
import { VERSION } from "../../version.js";
import type { TuiBackend } from "../tui-backend.js";
import type { InstalledSkillMetadata } from "../slash-registry.js";

export type TuiTranscriptMessage = {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "error";
  text: string;
};

const VALID_KANBAN_STATUSES = new Set<KanbanTaskStatus>([
  "todo",
  "in_progress",
  "review",
  "done",
  "blocked",
]);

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
 * Export active TUI transcript to Markdown or JSON safely inside `cwd`.
 */
export async function exportTranscriptToFile(params: {
  messages: readonly TuiTranscriptMessage[];
  args: readonly string[];
  cwd?: string;
  sessionKey: string;
}): Promise<{ ok: boolean; filePath?: string; message: string }> {
  const cwd = path.resolve(params.cwd ?? process.cwd());
  const firstArg = params.args[0]?.trim().toLowerCase();
  const hasExplicitFormat = firstArg === "md" || firstArg === "json";
  const format: "md" | "json" = firstArg === "json" ? "json" : "md";
  const rawTarget = hasExplicitFormat ? params.args[1]?.trim() : params.args[0]?.trim();

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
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

  const payload =
    format === "json"
      ? JSON.stringify(
          {
            version: VERSION,
            sessionKey: params.sessionKey,
            exportedAt: new Date().toISOString(),
            messages: params.messages,
          },
          null,
          2,
        )
      : [
          `# CoreBlow Session Transcript`,
          ``,
          `- Session: \`${params.sessionKey}\``,
          `- Version: \`v${VERSION}\``,
          `- Exported: \`${new Date().toISOString()}\``,
          ``,
          ...params.messages.map((msg) => `## ${msg.role.toUpperCase()}\n\n${msg.text}\n`),
        ].join("\n");

  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, payload, "utf8");
    const rel = path.relative(cwd, targetPath) || path.basename(targetPath);
    return {
      ok: true,
      filePath: targetPath,
      message: `Exported ${params.messages.length} entries (${format.toUpperCase()}) to ${rel}`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `Export failed: ${err instanceof Error ? err.message : String(err)}`,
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

export function formatKanbanSummary(rawArgs: string): string {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  let statusFilter: KanbanTaskStatus | undefined;
  let boardSlug: string | undefined;
  for (const token of tokens) {
    if (VALID_KANBAN_STATUSES.has(token as KanbanTaskStatus)) {
      statusFilter = token as KanbanTaskStatus;
    } else if (!boardSlug) {
      boardSlug = token;
    }
  }

  const store = new KanbanBoardStore({ boardSlug });
  try {
    const tasks = store.listTasks(statusFilter);
    const counts = { todo: 0, in_progress: 0, review: 0, done: 0, blocked: 0 };
    for (const task of tasks) {
      counts[task.status] += 1;
    }
    const header = `── CoreFlow Kanban [${store.boardSlug}] (${tasks.length} tasks${statusFilter ? `, filter=${statusFilter}` : ""}) ──`;
    const breakdown = `  • todo: ${counts.todo} · in_progress: ${counts.in_progress} · review: ${counts.review} · done: ${counts.done} · blocked: ${counts.blocked}`;
    if (tasks.length === 0) {
      return `${header}\n${breakdown}\n  No tasks on this board yet.`;
    }
    const preview = tasks
      .slice(0, 8)
      .map((task) => `  • [${task.status}] ${task.id}: ${task.title}`)
      .join("\n");
    const extra = tasks.length > 8 ? `\n  … and ${tasks.length - 8} more.` : "";
    return `${header}\n${breakdown}\n${preview}${extra}`;
  } finally {
    store.close();
  }
}

export function formatSkillsSummary(
  skills: readonly InstalledSkillMetadata[],
  filterQuery: string,
): string {
  const q = filterQuery.trim().toLowerCase();
  const filtered = q
    ? skills.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.cmd.toLowerCase().includes(q) ||
          s.desc.toLowerCase().includes(q),
      )
    : skills;
  const bundledCount = skills.filter((s) => s.source === "bundled").length;
  const workspaceCount = skills.filter((s) => s.source === "workspace").length;
  const header = `── Installed Skills (${skills.length} total: ${bundledCount} bundled, ${workspaceCount} workspace) ──`;
  if (filtered.length === 0) {
    return `${header}\n  No skills match "${filterQuery.trim()}".`;
  }
  const lines = filtered
    .slice(0, 12)
    .map((s) => `  • ${s.cmd} [${s.source}] — ${s.desc}`);
  const tail =
    filtered.length > 12 ? `\n  … showing 12 of ${filtered.length}. Type /<skill> to filter.` : "";
  return `${header}\n${lines.join("\n")}${tail}`;
}

export async function formatCuratorSummary(rawArgs: string): Promise<string> {
  const action = rawArgs.trim().toLowerCase();
  const cfg = loadConfig();
  if (action === "run") {
    const res = await runConfiguredSkillCurator({ cfg, force: true });
    return [
      `── Skill Curator Run ──`,
      `  • Enabled: ${res.enabled ? "yes" : "no"} · Managed skills: ${res.managedSkillsCount}`,
      `  • Ran: ${res.ran ? "yes" : `no (${res.skippedReason ?? "skipped"})`}`,
      `  • Transitioned stale=${res.transitionedToStale.length}, archived=${res.transitionedToArchived.length}, consolidated=${res.consolidated.length}`,
    ].join("\n");
  }

  const state = loadCuratorState();
  const managed = loadManagedCuratorSkills();
  const activeCount = managed.filter((s) => s.state === "active").length;
  const staleCount = managed.filter((s) => s.state === "stale").length;
  const archivedCount = managed.filter((s) => s.state === "archived").length;
  const lastRun = state.lastRunAtMs ? new Date(state.lastRunAtMs).toISOString() : "never";
  return [
    `── Skill Curator Status ──`,
    `  • Config enabled: ${cfg.skills?.curator?.enabled === true ? "yes" : "no"} · Paused: ${state.paused ? "yes" : "no"}`,
    `  • Runs: ${state.runCount} · Last run: ${lastRun}`,
    `  • Managed skills (${managed.length}): active=${activeCount}, stale=${staleCount}, archived=${archivedCount}`,
    `  • Tip: run \`/curator run\` to evaluate lifecycle transitions.`,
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

export function formatPluginsSummary(): string {
  const cfg = loadConfig();
  const bundled = listBundledPluginMetadata();
  const entries = cfg.plugins?.entries ?? {};
  const enabledEntries = Object.entries(entries)
    .filter(([, val]) => val?.enabled !== false)
    .map(([id]) => id);
  const disabledEntries = Object.entries(entries)
    .filter(([, val]) => val?.enabled === false)
    .map(([id]) => id);

  return [
    `── CoreBlow Plugins ──`,
    `  • Bundled catalog: ${bundled.length} plugins available (lazy-loaded)`,
    `  • Explicit config entries: ${enabledEntries.length} enabled${enabledEntries.length ? ` (${enabledEntries.slice(0, 8).join(", ")})` : ""}${disabledEntries.length ? `, ${disabledEntries.length} disabled` : ""}`,
  ].join("\n");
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
