import fs from "node:fs";
import path from "node:path";
import { resolveBundledSkillsDir } from "../agents/skills/bundled-dir.js";
import { parseFrontmatterBlock } from "../markdown/frontmatter.js";

export type SlashCommandCategory =
  | "session"
  | "context"
  | "automation"
  | "info"
  | "config"
  | "tools"
  | "exit";

export type SlashCommandSurface = "tui" | "web" | "gateway";

export type SlashCommandEntry = {
  cmd: string;
  aliases?: readonly string[];
  argHint?: string;
  category: SlashCommandCategory;
  surfaces: readonly SlashCommandSurface[];
  desc: string;
  immediate?: boolean;
};

export type InstalledSkillMetadata = {
  name: string;
  cmd: string;
  desc: string;
  source: "bundled" | "workspace";
};

export type SlashCommandFilterMatch = {
  cmd: string;
  desc: string;
  aliases?: readonly string[];
  argHint?: string;
  category?: SlashCommandCategory;
  immediate?: boolean;
  isSkill?: boolean;
  skillSource?: "bundled" | "workspace";
  score: number;
};

export type FilterSlashCommandsOptions = {
  surface?: SlashCommandSurface;
  commands?: readonly SlashCommandEntry[];
};

export type FormatSlashHelpOptions = {
  filter?: string;
  page?: number;
  pageSize?: number;
  installedSkills?: ReadonlyArray<string | InstalledSkillMetadata>;
  surface?: SlashCommandSurface;
};

export const SLASH_CATEGORY_LABELS: Record<SlashCommandCategory, string> = {
  session: "Session",
  context: "Context",
  automation: "Background & Automation",
  info: "Info",
  config: "Configuration",
  tools: "Tools & Skills",
  exit: "Exit",
};

const SLASH_CATEGORY_ORDER: readonly SlashCommandCategory[] = [
  "session",
  "context",
  "automation",
  "info",
  "config",
  "tools",
  "exit",
];

/**
 * Gateway auto-reply commands that should forward cleanly to the Gateway
 * when running in Gateway mode.
 */
export const GATEWAY_PASSTHROUGH_COMMANDS: ReadonlySet<string> = new Set([
  "/commands",
  "/skill",
  "/allowlist",
  "/approve",
  "/export-session",
  "/tts",
  "/whoami",
  "/id",
  "/session",
  "/subagents",
  "/acp",
  "/focus",
  "/unfocus",
  "/kill",
  "/activation",
  "/send",
  "/think",
  "/thinking",
  "/t",
  "/fast",
  "/elevated",
  "/elev",
  "/exec",
  "/bash",
  "/restart",
  "/reason",
]);

export function isGatewayPassthroughCommand(token: string): boolean {
  const normalized = token.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  const withSlash = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return GATEWAY_PASSTHROUGH_COMMANDS.has(withSlash);
}

/**
 * Single source of truth for CoreBlow slash commands shared across Ink TUI,
 * legacy TUI, Gateway `commands.list`, and Web Chat.
 */
export const COREBLOW_SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  // Session
  {
    cmd: "/new",
    aliases: ["/reset"],
    argHint: "[name]",
    category: "session",
    surfaces: ["tui", "web", "gateway"],
    desc: "Start a fresh session with empty transcript",
    immediate: true,
  },
  {
    cmd: "/clear",
    category: "session",
    surfaces: ["tui", "web", "gateway"],
    desc: "Clear transcript and reset active session",
    immediate: true,
  },
  {
    cmd: "/redraw",
    category: "session",
    surfaces: ["tui"],
    desc: "Clear and repaint the terminal viewport",
    immediate: true,
  },
  {
    cmd: "/history",
    argHint: "[count]",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Show recent conversation turns from the active session",
  },
  {
    cmd: "/export",
    aliases: ["/save"],
    argHint: "[md|json|html] [path] [redact]",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Export current session transcript to Markdown, JSON, or HTML",
  },
  {
    cmd: "/retry",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Re-send the previous user turn to regenerate a reply",
    immediate: true,
  },
  {
    cmd: "/prompt",
    aliases: ["/compose"],
    category: "session",
    surfaces: ["tui"],
    desc: "Compose a multi-line prompt in your external editor",
    immediate: true,
  },
  {
    cmd: "/undo",
    argHint: "[count]",
    category: "session",
    surfaces: ["tui"],
    desc: "Undo the most recent turn or file checkpoint",
  },
  {
    cmd: "/rewind",
    argHint: "[step|fork <n>]",
    category: "session",
    surfaces: ["tui"],
    desc: "Open checkpoint rewind modal to restore code, chat, or fork",
    immediate: true,
  },
  {
    cmd: "/title",
    argHint: "[name]",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Set or inspect the title of the active session",
  },
  {
    cmd: "/handoff",
    argHint: "<platform>",
    category: "session",
    surfaces: ["tui", "gateway"],
    desc: "Hand off the current session context to another connected surface",
  },
  {
    cmd: "/branch",
    aliases: ["/fork"],
    argHint: "[--here] [name]",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Branch the current session into a new independent timeline",
  },
  {
    cmd: "/worktree",
    argHint: "[new|list|prune] [name]",
    category: "session",
    surfaces: ["tui"],
    desc: "Create, list, or prune isolated Git worktrees for this repository",
  },
  {
    cmd: "/rollback",
    argHint: "[checkpoint] [--all]",
    category: "session",
    surfaces: ["tui", "gateway"],
    desc: "Restore a file edit checkpoint or list available checkpoints",
  },
  {
    cmd: "/backup",
    argHint: "[snapshot|list|restore|export|import]",
    category: "session",
    surfaces: ["tui"],
    desc: "Create, verify, or manage CoreBlow configuration and state backups",
  },
  {
    cmd: "/stop",
    category: "session",
    surfaces: ["tui", "web", "gateway"],
    desc: "Abort the active generation run immediately",
    immediate: true,
  },
  {
    cmd: "/discard",
    category: "session",
    surfaces: ["tui"],
    desc: "Discard an interrupted or pending recovery turn",
    immediate: true,
  },
  {
    cmd: "/pause",
    argHint: "[reason|off]",
    category: "session",
    surfaces: ["tui", "gateway"],
    desc: "Pause or resume automated CoreBlow execution and background triggers",
  },
  {
    cmd: "/review",
    argHint: "[instructions]",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Run a structured code review over current workspace changes",
  },
  {
    cmd: "/plan",
    argHint: "[objective]",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Create a structured implementation plan before editing",
  },
  {
    cmd: "/resume",
    aliases: ["/sessions"],
    argHint: "[id|query|all|full|search]",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Resume or browse saved sessions",
  },
  {
    cmd: "/desktop",
    category: "session",
    surfaces: ["tui"],
    desc: "Launch CoreBlow Studio desktop",
    immediate: true,
  },

  // Context
  {
    cmd: "/compact",
    aliases: ["/compress"],
    argHint: "[here [n]|focus|--preview]",
    category: "context",
    surfaces: ["tui", "web", "gateway"],
    desc: "Compact conversation history while preserving key rules and facts",
  },
  {
    cmd: "/status",
    category: "context",
    surfaces: ["tui", "web", "gateway"],
    desc: "Show active model, backend, session, and gateway status",
    immediate: true,
  },
  {
    cmd: "/context",
    aliases: ["/ctx"],
    argHint: "[all]",
    category: "context",
    surfaces: ["tui", "web", "gateway"],
    desc: "Inspect current context window utilization and token breakdown",
    immediate: true,
  },

  // Background & Automation
  {
    cmd: "/bg",
    argHint: "<prompt>",
    category: "automation",
    surfaces: ["tui", "web", "gateway"],
    desc: "Run a task asynchronously in a background session",
  },
  {
    cmd: "/btw",
    argHint: "<question>",
    category: "automation",
    surfaces: ["tui", "web", "gateway"],
    desc: "Ask a side question without interrupting active context",
  },
  {
    cmd: "/agents",
    aliases: ["/tasks"],
    argHint: "[list|status]",
    category: "automation",
    surfaces: ["tui", "web", "gateway"],
    desc: "List running background agents and active subagent tasks",
  },
  {
    cmd: "/agent",
    argHint: "[id]",
    category: "automation",
    surfaces: ["tui", "gateway"],
    desc: "Inspect or route CoreFlow War Room squad roles",
  },
  {
    cmd: "/journey",
    aliases: ["/learning", "/memory-graph"],
    argHint: "[days]",
    category: "automation",
    surfaces: ["tui", "web"],
    desc: "View learning timeline, distilled insights, and memory graph",
  },
  {
    cmd: "/queue",
    aliases: ["/q"],
    argHint: "[prompt|list|edit|rm|move|clear]",
    category: "automation",
    surfaces: ["tui", "gateway"],
    desc: "Manage queued follow-up prompts or queue delivery policy",
  },
  {
    cmd: "/steer",
    aliases: ["/s"],
    argHint: "<prompt>",
    category: "automation",
    surfaces: ["tui", "gateway"],
    desc: "Steer the active run or a subagent with live instructions",
  },
  {
    cmd: "/goal",
    argHint: "[objective|status|draft|clear]",
    category: "automation",
    surfaces: ["tui", "web", "gateway"],
    desc: "Set or inspect persistent CoreFlow /goal contract",
  },
  {
    cmd: "/refine",
    argHint: "[focus]",
    category: "automation",
    surfaces: ["tui", "web"],
    desc: "Distill lessons and reusable patterns from recent sessions",
  },
  {
    cmd: "/loop",
    argHint: "[interval] <prompt>",
    category: "automation",
    surfaces: ["tui"],
    desc: "Run a recurring prompt loop inside the active session",
  },
  {
    cmd: "/moa",
    argHint: "<prompt>",
    category: "automation",
    surfaces: ["tui", "web"],
    desc: "Synthesize an answer using multiple models in parallel",
  },

  // Info
  {
    cmd: "/whoami",
    category: "info",
    surfaces: ["tui", "web", "gateway"],
    desc: "Show active user identity, sender id, and workspace binding",
    immediate: true,
  },
  {
    cmd: "/profile",
    argHint: "[name]",
    category: "info",
    surfaces: ["tui"],
    desc: "Inspect active CoreBlow runtime profile and config paths",
  },
  {
    cmd: "/diff",
    argHint: "[staged|all|session] [--stat] [path...]",
    category: "info",
    surfaces: ["tui"],
    desc: "View uncommitted workspace git diff",
    immediate: true,
  },
  {
    cmd: "/help",
    argHint: "[page|skills|filter]",
    category: "info",
    surfaces: ["tui", "web", "gateway"],
    desc: "Show available slash commands, pages, and installed skills",
    immediate: true,
  },
  {
    cmd: "/palette",
    category: "info",
    surfaces: ["tui"],
    desc: "Open the interactive fuzzy command palette",
    immediate: true,
  },
  {
    cmd: "/usage",
    aliases: ["/cost"],
    argHint: "[reset [--force]]",
    category: "info",
    surfaces: ["tui", "web", "gateway"],
    desc: "View session token usage and estimated cost",
    immediate: true,
  },
  {
    cmd: "/auth",
    aliases: ["/keys"],
    category: "info",
    surfaces: ["tui"],
    desc: "View, add, remove, or reset API keys across all providers",
    immediate: true,
  },
  {
    cmd: "/setup",
    category: "info",
    surfaces: ["tui"],
    desc: "Run provider and UI setup wizard",
    immediate: true,
  },
  {
    cmd: "/insights",
    argHint: "[days]",
    category: "info",
    surfaces: ["tui", "web"],
    desc: "Inspect multi-day usage, cost, and session productivity analytics",
  },
  {
    cmd: "/bots",
    aliases: ["/channels", "/platforms"],
    argHint: "[list|pause|resume]",
    category: "info",
    surfaces: ["tui"],
    desc: "Manage connected messaging channel plugins and live gateway status",
    immediate: true,
  },
  {
    cmd: "/copy",
    argHint: "[number]",
    category: "info",
    surfaces: ["tui"],
    desc: "Copy last or numbered assistant reply to clipboard",
    immediate: true,
  },
  {
    cmd: "/paste",
    category: "info",
    surfaces: ["tui"],
    desc: "Attach an image or snippet from the system clipboard",
    immediate: true,
  },
  {
    cmd: "/image",
    argHint: "<path>",
    category: "info",
    surfaces: ["tui"],
    desc: "Attach a local image file to the next prompt",
  },
  {
    cmd: "/update",
    argHint: "[check|apply]",
    category: "info",
    surfaces: ["tui"],
    desc: "Check for or apply CoreBlow CLI updates",
  },
  {
    cmd: "/version",
    category: "info",
    surfaces: ["tui", "web", "gateway"],
    desc: "Show running CoreBlow version and runtime",
    immediate: true,
  },
  {
    cmd: "/debug",
    argHint: "[show|set|unset|reset|local|upload]",
    category: "info",
    surfaces: ["tui", "gateway"],
    desc: "Inspect runtime debug overrides or generate a diagnostic bundle",
  },
  {
    cmd: "/doctor",
    category: "info",
    surfaces: ["tui", "web"],
    desc: "Run configuration, model, and workspace diagnostics",
  },

  // Configuration
  {
    cmd: "/config",
    argHint: "[get|set|unset|show]",
    category: "config",
    surfaces: ["tui", "gateway"],
    desc: "Inspect or update persistent CoreBlow configuration values",
  },
  {
    cmd: "/model",
    aliases: ["/models"],
    argHint: "[provider/model|reset]",
    category: "config",
    surfaces: ["tui", "web", "gateway"],
    desc: "Switch active model or open live model picker",
    immediate: true,
  },
  {
    cmd: "/personality",
    argHint: "[name|list|reset]",
    category: "config",
    surfaces: ["tui", "web"],
    desc: "Switch or inspect the active CoreBlow assistant persona",
  },
  {
    cmd: "/statusbar",
    aliases: ["/sb"],
    argHint: "[on|off|compact|full]",
    category: "config",
    surfaces: ["tui"],
    desc: "Toggle or customize the bottom status bar display",
  },
  {
    cmd: "/timestamps",
    aliases: ["/ts"],
    argHint: "[on|off]",
    category: "config",
    surfaces: ["tui"],
    desc: "Toggle message timestamps in the conversation transcript",
  },
  {
    cmd: "/verbose",
    argHint: "[off|on|new|all|verbose]",
    category: "config",
    surfaces: ["tui", "web", "gateway"],
    desc: "Control tool output verbosity in the transcript",
  },
  {
    cmd: "/footer",
    argHint: "[on|off|tokens|full|status]",
    category: "config",
    surfaces: ["tui", "gateway"],
    desc: "Configure response usage and metadata footer display",
  },
  {
    cmd: "/yolo",
    argHint: "[on|off]",
    category: "config",
    surfaces: ["tui"],
    desc: "Toggle auto-approval execution mode for the active session",
  },
  {
    cmd: "/approvals",
    argHint: "[manual|smart|off]",
    category: "config",
    surfaces: ["tui", "gateway"],
    desc: "Configure tool and shell command approval policy",
  },
  {
    cmd: "/effort",
    aliases: ["/reasoning"],
    argHint: "<off|low|medium|high|max|show|hide>",
    category: "config",
    surfaces: ["tui", "web", "gateway"],
    desc: "Set model reasoning effort level and visibility",
  },
  {
    cmd: "/skin",
    argHint: "[auto|dark|light|ocean|mono]",
    category: "config",
    surfaces: ["tui"],
    desc: "Switch the interactive TUI color skin and theme at runtime",
  },
  {
    cmd: "/mode",
    argHint: "[basic|pro]",
    category: "config",
    surfaces: ["tui"],
    desc: "Switch between Basic and Pro UI mode",
  },
  {
    cmd: "/voice",
    argHint: "[on|off|tts|status]",
    category: "config",
    surfaces: ["tui", "gateway"],
    desc: "Configure voice input and text-to-speech playback",
  },
  {
    cmd: "/wake",
    argHint: "[on|off|status]",
    category: "config",
    surfaces: ["tui", "gateway"],
    desc: "Manage voice wake trigger phrases via Gateway",
  },
  {
    cmd: "/busy",
    argHint: "[queue|steer|interrupt|status]",
    category: "config",
    surfaces: ["tui", "gateway"],
    desc: "Choose how new input behaves while CoreBlow is busy generating",
  },
  {
    cmd: "/autoprune",
    argHint: "[on|off|later|status]",
    category: "config",
    surfaces: ["tui"],
    desc: "Toggle automatic pruning of stale context and old sessions",
  },
  {
    cmd: "/sandbox",
    category: "config",
    surfaces: ["tui"],
    desc: "Configure OS-level shell sandbox mode",
    immediate: true,
  },
  {
    cmd: "/backend",
    category: "config",
    surfaces: ["tui"],
    desc: "Switch shell and tool execution backend",
    immediate: true,
  },
  {
    cmd: "/pool",
    category: "config",
    surfaces: ["tui"],
    desc: "Manage credential pool and failover",
    immediate: true,
  },

  // Tools & Skills
  {
    cmd: "/tools",
    argHint: "[list|enable|disable] [name]",
    category: "tools",
    surfaces: ["tui", "web", "gateway"],
    desc: "Inspect, enable, or disable active agent tools",
  },
  {
    cmd: "/toolsets",
    argHint: "[profile]",
    category: "tools",
    surfaces: ["tui", "web"],
    desc: "Inspect or switch curated CoreBlow toolset profiles",
  },
  {
    cmd: "/skills",
    argHint: "[filter]",
    category: "tools",
    surfaces: ["tui", "web", "gateway"],
    desc: "List installed bundled and workspace skills",
  },
  {
    cmd: "/memory",
    argHint: "[pending|approve|reject|approval]",
    category: "tools",
    surfaces: ["tui", "web"],
    desc: "Review Cory dialectic memory and proposals",
    immediate: true,
  },
  {
    cmd: "/bundles",
    argHint: "[list|install|info]",
    category: "tools",
    surfaces: ["tui"],
    desc: "Browse or apply curated skill bundles",
  },
  {
    cmd: "/learn",
    argHint: "<source>",
    category: "tools",
    surfaces: ["tui", "web"],
    desc: "Ingest documentation, notes, or files into CoreBlow learning memory",
  },
  {
    cmd: "/init",
    argHint: "[notes]",
    category: "tools",
    surfaces: ["tui"],
    desc: "Scan the repository and generate or refresh AGENTS.md instructions",
  },
  {
    cmd: "/cron",
    aliases: ["/schedule"],
    argHint: "[list|add|pause|resume|run]",
    category: "tools",
    surfaces: ["tui"],
    desc: "Manage scheduled CoreFlow jobs",
    immediate: true,
  },
  {
    cmd: "/suggestions",
    aliases: ["/suggest"],
    category: "tools",
    surfaces: ["tui"],
    desc: "View recommended workflows and automation suggestions",
  },
  {
    cmd: "/blueprint",
    aliases: ["/bp"],
    argHint: "[list|apply <name>]",
    category: "tools",
    surfaces: ["tui"],
    desc: "Browse or scaffold reusable automation blueprints",
  },
  {
    cmd: "/curator",
    argHint: "[status|run|pin|archive|list-archived]",
    category: "tools",
    surfaces: ["tui", "web"],
    desc: "Inspect or run automated skill curator lifecycle",
  },
  {
    cmd: "/kanban",
    argHint: "[status|board|list|add|claim]",
    category: "tools",
    surfaces: ["tui", "web", "gateway"],
    desc: "Inspect or update active CoreFlow Kanban board tasks",
  },
  {
    cmd: "/reload",
    argHint: "[mcp|skills|all]",
    category: "tools",
    surfaces: ["tui", "gateway"],
    desc: "Hot-reload installed skills, MCP servers, or runtime configuration",
  },
  {
    cmd: "/browser",
    argHint: "[connect|disconnect|status]",
    category: "tools",
    surfaces: ["tui"],
    desc: "Connect, inspect, or control CoreBlow browser automation",
  },
  {
    cmd: "/mcp",
    category: "tools",
    surfaces: ["tui", "web"],
    desc: "List configured MCP servers and transports",
  },
  {
    cmd: "/plugins",
    argHint: "[list|update|auto-update]",
    category: "tools",
    surfaces: ["tui"],
    desc: "Inspect and manage enabled CoreBlow plugins",
  },

  // Exit
  {
    cmd: "/exit",
    aliases: ["/quit"],
    argHint: "[--delete]",
    category: "exit",
    surfaces: ["tui"],
    desc: "Exit CoreBlow TUI (optionally deleting the temporary session)",
    immediate: true,
  },
];

export function listSlashCommandsForSurface(
  surface: SlashCommandSurface,
): readonly SlashCommandEntry[] {
  return COREBLOW_SLASH_COMMANDS.filter((entry) => entry.surfaces.includes(surface));
}

export function resolveCanonicalSlashCommand(token: string): SlashCommandEntry | undefined {
  const normalized = token.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  const withSlash = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return COREBLOW_SLASH_COMMANDS.find(
    (entry) =>
      entry.cmd === withSlash || Boolean(entry.aliases?.some((alias) => alias === withSlash)),
  );
}

function scoreSubsequence(needle: string, haystack: string): number {
  if (!needle || !haystack || needle.length > haystack.length) {
    return 0;
  }
  let ni = 0;
  let firstMatch = -1;
  let lastMatch = -1;
  let consecutive = 0;
  let maxConsecutive = 0;
  let boundaryHits = 0;

  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      if (firstMatch === -1) {
        firstMatch = hi;
      }
      if (lastMatch === hi - 1) {
        consecutive += 1;
      } else {
        consecutive = 1;
      }
      if (consecutive > maxConsecutive) {
        maxConsecutive = consecutive;
      }
      if (hi === 0 || haystack[hi - 1] === "-" || haystack[hi - 1] === "_") {
        boundaryHits += 1;
      }
      lastMatch = hi;
      ni += 1;
    }
  }

  if (ni < needle.length) {
    return 0;
  }

  const span = lastMatch - firstMatch + 1;
  const spreadPenalty = Math.min(80, Math.max(0, span - needle.length) * 4);
  const startPenalty = Math.min(40, firstMatch * 2);
  return 450 + maxConsecutive * 18 + boundaryHits * 12 - spreadPenalty - startPenalty;
}

function scoreTokenMatch(needle: string, rawToken: string, isAlias: boolean): number {
  const token = rawToken.replace(/^\/+/, "").toLowerCase();
  if (!token) {
    return 0;
  }
  const aliasPenalty = isAlias ? 50 : 0;

  if (token === needle) {
    return 1000 - aliasPenalty;
  }
  if (token.startsWith(needle)) {
    const extra = Math.min(80, (token.length - needle.length) * 3);
    return 860 - aliasPenalty - extra;
  }
  const idx = token.indexOf(needle);
  if (idx >= 0) {
    return 720 - aliasPenalty - Math.min(60, idx * 4);
  }
  const subseq = scoreSubsequence(needle, token);
  if (subseq > 0) {
    return Math.max(1, subseq - aliasPenalty);
  }
  return 0;
}

function scoreEntry(
  needle: string,
  entry: {
    cmd: string;
    aliases?: readonly string[];
    desc: string;
    category?: SlashCommandCategory;
    isSkill?: boolean;
  },
): number {
  let best = scoreTokenMatch(needle, entry.cmd, false);

  for (const alias of entry.aliases ?? []) {
    const aliasScore = scoreTokenMatch(needle, alias, true);
    if (aliasScore > best) {
      best = aliasScore;
    }
  }

  if (entry.category) {
    const catKey = entry.category.toLowerCase();
    const catLabel = SLASH_CATEGORY_LABELS[entry.category].toLowerCase();
    if (catKey === needle || catLabel === needle) {
      best = Math.max(best, 380);
    } else if (catKey.includes(needle) || catLabel.includes(needle)) {
      best = Math.max(best, 320);
    }
  }

  const descLower = entry.desc.toLowerCase();
  const descIdx = descLower.indexOf(needle);
  if (descIdx >= 0) {
    best = Math.max(best, 300 - Math.min(80, descIdx));
  }

  if (best <= 0) {
    return 0;
  }
  return entry.isSkill ? best : best + 15;
}

function normalizeSkillEntries(
  installedSkills: ReadonlyArray<string | InstalledSkillMetadata>,
  canonicalSet: ReadonlySet<string>,
): Array<Omit<SlashCommandFilterMatch, "score">> {
  const out: Array<Omit<SlashCommandFilterMatch, "score">> = [];
  const seen = new Set<string>();

  for (const item of installedSkills) {
    if (typeof item === "string") {
      const slug = item.trim().replace(/^\/+/, "");
      const cmd = `/${slug}`;
      const key = cmd.toLowerCase();
      if (!slug || canonicalSet.has(key) || seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push({
        cmd,
        desc: `Skill: ${slug}`,
        isSkill: true,
        skillSource: "workspace",
      });
      continue;
    }

    const cmd = item.cmd.startsWith("/") ? item.cmd : `/${item.cmd}`;
    const key = cmd.toLowerCase();
    if (canonicalSet.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      cmd,
      desc: item.desc || `Skill: ${item.name}`,
      isSkill: true,
      skillSource: item.source,
    });
  }

  return out;
}

/**
 * Fuzzy subsequence + substring command filter for `/palette` and `/help <filter>`.
 */
export function filterSlashCommands(
  query: string,
  installedSkills: ReadonlyArray<string | InstalledSkillMetadata> = [],
  options?: FilterSlashCommandsOptions,
): SlashCommandFilterMatch[] {
  const baseCommands =
    options?.commands ??
    (options?.surface ? listSlashCommandsForSurface(options.surface) : COREBLOW_SLASH_COMMANDS);

  const canonicalSet = new Set<string>();
  for (const entry of baseCommands) {
    canonicalSet.add(entry.cmd.toLowerCase());
    for (const alias of entry.aliases ?? []) {
      canonicalSet.add(alias.toLowerCase());
    }
  }

  const normalizedSkills = normalizeSkillEntries(installedSkills, canonicalSet);
  const needle = query.trim().toLowerCase().replace(/^\/+/, "");

  if (!needle) {
    return [
      ...baseCommands.map((entry) => ({
        cmd: entry.cmd,
        aliases: entry.aliases,
        argHint: entry.argHint,
        category: entry.category,
        desc: entry.desc,
        immediate: entry.immediate,
        score: 100,
      })),
      ...normalizedSkills.map((skill) => ({
        ...skill,
        score: 50,
      })),
    ];
  }

  const scored: SlashCommandFilterMatch[] = [];

  for (const entry of baseCommands) {
    const score = scoreEntry(needle, entry);
    if (score > 0) {
      scored.push({
        cmd: entry.cmd,
        aliases: entry.aliases,
        argHint: entry.argHint,
        category: entry.category,
        desc: entry.desc,
        immediate: entry.immediate,
        score,
      });
    }
  }

  for (const skill of normalizedSkills) {
    const score = scoreEntry(needle, skill);
    if (score > 0) {
      scored.push({
        ...skill,
        score,
      });
    }
  }

  return scored.toSorted((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (Boolean(a.isSkill) !== Boolean(b.isSkill)) {
      return a.isSkill ? 1 : -1;
    }
    return a.cmd.localeCompare(b.cmd);
  });
}

function formatCommandLine(item: {
  cmd: string;
  aliases?: readonly string[];
  argHint?: string;
  desc: string;
}): string {
  const hint = item.argHint ? ` ${item.argHint}` : "";
  const aliasText = item.aliases?.length ? ` (${item.aliases.join(", ")})` : "";
  return `  ${item.cmd}${hint}${aliasText} — ${item.desc}`;
}

/**
 * Formats CoreBlow `/help` output supporting:
 * - `/help` (paginated categorized catalog)
 * - `/help <page>`
 * - `/help skills`
 * - `/help <filter>`
 */
export function formatSlashHelp(opts: FormatSlashHelpOptions = {}): string {
  const surface = opts.surface ?? "tui";
  const commands = listSlashCommandsForSurface(surface);
  const canonicalSet = new Set<string>();
  for (const entry of commands) {
    canonicalSet.add(entry.cmd.toLowerCase());
    for (const alias of entry.aliases ?? []) {
      canonicalSet.add(alias.toLowerCase());
    }
  }
  const skills = normalizeSkillEntries(opts.installedSkills ?? [], canonicalSet);
  const pageSize = Math.max(1, opts.pageSize ?? 25);

  let rawFilter = opts.filter?.trim() ?? "";
  let requestedPage = opts.page;

  if (rawFilter && requestedPage === undefined && /^\d+$/.test(rawFilter)) {
    requestedPage = Number.parseInt(rawFilter, 10);
    rawFilter = "";
  }

  // `/help skills`
  if (rawFilter.toLowerCase() === "skills") {
    if (skills.length === 0) {
      return [
        "CoreBlow Installed Skills (0)",
        "  No installed skills discovered in bundled or workspace directories.",
        "Run /skills or `coreblow skills list` to inspect skill sources.",
      ].join("\n");
    }
    const totalPages = Math.max(1, Math.ceil(skills.length / pageSize));
    const currentPage = Math.max(1, Math.min(requestedPage ?? 1, totalPages));
    const start = (currentPage - 1) * pageSize;
    const slice = skills.slice(start, start + pageSize);
    const lines = [
      `CoreBlow Installed Skills (${skills.length} total — Page ${currentPage}/${totalPages})`,
      ...slice.map((s) => `  ${s.cmd} [${s.skillSource ?? "workspace"}] — ${s.desc}`),
      "Invoke any skill directly as `/<skill> [prompt]` · Use /help or /palette for commands.",
    ];
    return lines.join("\n");
  }

  // `/help <filter>`
  if (rawFilter) {
    const matches = filterSlashCommands(rawFilter, opts.installedSkills ?? [], { commands });
    if (matches.length === 0) {
      return `No CoreBlow commands or skills matching "${rawFilter}". Run /help or /palette to browse all commands.`;
    }
    const lines: string[] = [
      `CoreBlow Slash Help — Filter "${rawFilter}" (${matches.length} ${matches.length === 1 ? "match" : "matches"})`,
    ];
    for (const match of matches) {
      const tag = match.isSkill
        ? `[Skill:${match.skillSource ?? "workspace"}]`
        : match.category
          ? `[${SLASH_CATEGORY_LABELS[match.category]}]`
          : "";
      const hint = match.argHint ? ` ${match.argHint}` : "";
      const aliasText = match.aliases?.length ? ` (${match.aliases.join(", ")})` : "";
      lines.push(
        `  ${match.cmd}${hint}${aliasText} ${tag} — ${match.desc}`.replace(/\s{2,}—/, " —"),
      );
    }
    lines.push("Tip: Run /help [page] to browse all commands, /help skills, or /palette.");
    return lines.join("\n");
  }

  // `/help` or `/help <page>`
  const totalPages = Math.max(1, Math.ceil(commands.length / pageSize));
  const currentPage = Math.max(1, Math.min(requestedPage ?? 1, totalPages));
  const start = (currentPage - 1) * pageSize;
  const pageCommands = commands.slice(start, start + pageSize);

  const lines: string[] = [
    `CoreBlow Slash Commands — Page ${currentPage}/${totalPages} (${commands.length} commands, ${skills.length} skills)`,
  ];

  for (const cat of SLASH_CATEGORY_ORDER) {
    const group = pageCommands.filter((entry) => entry.category === cat);
    if (group.length === 0) {
      continue;
    }
    lines.push("");
    lines.push(`${SLASH_CATEGORY_LABELS[cat]}:`);
    for (const entry of group) {
      lines.push(formatCommandLine(entry));
    }
  }

  const nextHint =
    currentPage < totalPages ? `/help ${currentPage + 1} for next page` : `/help 1 for first page`;
  lines.push("");
  lines.push(`Use ${nextHint} · /help skills · /help <filter> · /palette for fuzzy search.`);

  return lines.join("\n");
}

function summarizeSkillDescription(raw: string | undefined, fallbackName: string): string {
  const singleLine = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!singleLine) {
    return `Run ${fallbackName} skill`;
  }
  return singleLine.length > 96 ? `${singleLine.slice(0, 93).trimEnd()}...` : singleLine;
}

function readSkillDirMetadata(
  dir: string | undefined,
  source: "bundled" | "workspace",
): InstalledSkillMetadata[] {
  if (!dir) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: InstalledSkillMetadata[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    const skillMdPath = path.join(dir, entry.name, "SKILL.md");
    try {
      const fd = fs.openSync(skillMdPath, "r");
      let head = "";
      try {
        const buf = Buffer.allocUnsafe(2048);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        head = buf.toString("utf8", 0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
      const fm = parseFrontmatterBlock(head);
      const rawName = (fm.name?.trim() || entry.name).toLowerCase().replace(/[^a-z0-9_-]/g, "-");
      if (!rawName) {
        continue;
      }
      out.push({
        name: rawName,
        cmd: `/${rawName}`,
        desc: summarizeSkillDescription(fm.description, rawName),
        source,
      });
    } catch {
      // Skip folders without readable SKILL.md
    }
  }
  return out;
}

/**
 * Lazily scans bundled and active workspace `SKILL.md` frontmatter without
 * preloading any extension runtime code. Safe to call after TUI/Gateway mount.
 */
export function loadInstalledSkillsMetadata(opts?: {
  workspaceDir?: string;
  bundledSkillsDir?: string;
  limit?: number;
}): InstalledSkillMetadata[] {
  const workspaceDir = opts?.workspaceDir ?? process.cwd();
  const bundledDir = opts?.bundledSkillsDir ?? resolveBundledSkillsDir({ cwd: workspaceDir });
  const workspaceCandidates = [
    path.join(workspaceDir, "skills"),
    path.join(workspaceDir, ".agents", "skills"),
  ];

  const byName = new Map<string, InstalledSkillMetadata>();
  // Bundled skills first, then workspace skills override on matching slug
  for (const item of readSkillDirMetadata(bundledDir, "bundled")) {
    byName.set(item.name, item);
  }
  for (const dir of workspaceCandidates) {
    if (bundledDir && path.resolve(dir) === path.resolve(bundledDir)) {
      continue;
    }
    for (const item of readSkillDirMetadata(dir, "workspace")) {
      byName.set(item.name, item);
    }
  }

  const sorted = [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name));
  if (typeof opts?.limit === "number" && opts.limit > 0) {
    return sorted.slice(0, opts.limit);
  }
  return sorted;
}
