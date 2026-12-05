import fs from "node:fs";
import path from "node:path";
import { resolveBundledSkillsDir } from "../agents/skills/bundled-dir.js";
import { parseFrontmatterBlock } from "../markdown/frontmatter.js";

export type SlashCommandCategory = "session" | "model" | "coreflow" | "tools" | "system";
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

export const SLASH_CATEGORY_LABELS: Record<SlashCommandCategory, string> = {
  session: "Session",
  model: "Model",
  coreflow: "CoreFlow",
  tools: "Tools",
  system: "System",
};

/**
 * Single source of truth for CoreBlow slash commands shared across Ink TUI,
 * legacy TUI, Gateway `commands.list`, and Web Chat. Every entry maps to a
 * real working handler.
 */
export const COREBLOW_SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  // Session
  {
    cmd: "/new",
    aliases: ["/reset"],
    argHint: "[session]",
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
    cmd: "/resume",
    aliases: ["/sessions"],
    argHint: "[id|query]",
    category: "session",
    surfaces: ["tui", "web"],
    desc: "Resume or browse saved sessions",
  },
  {
    cmd: "/rewind",
    argHint: "[step]",
    category: "session",
    surfaces: ["tui"],
    desc: "Open checkpoint rewind modal",
    immediate: true,
  },
  {
    cmd: "/rollback",
    argHint: "[checkpoint]",
    category: "session",
    surfaces: ["tui", "gateway"],
    desc: "Undo last file edit checkpoint",
  },
  {
    cmd: "/diff",
    category: "session",
    surfaces: ["tui"],
    desc: "View uncommitted workspace git diff",
    immediate: true,
  },
  {
    cmd: "/copy",
    category: "session",
    surfaces: ["tui"],
    desc: "Copy last assistant reply to clipboard",
    immediate: true,
  },
  {
    cmd: "/export",
    argHint: "[md|json] [path]",
    category: "session",
    surfaces: ["tui"],
    desc: "Export current session transcript to Markdown or JSON",
  },
  {
    cmd: "/btw",
    argHint: "<question>",
    category: "session",
    surfaces: ["tui", "web", "gateway"],
    desc: "Ask a side question without interrupting active context",
  },
  {
    cmd: "/exit",
    aliases: ["/quit"],
    category: "session",
    surfaces: ["tui"],
    desc: "Exit CoreBlow TUI",
    immediate: true,
  },

  // Model & Control
  {
    cmd: "/model",
    aliases: ["/models"],
    argHint: "[provider/model]",
    category: "model",
    surfaces: ["tui", "web", "gateway"],
    desc: "Switch active model or open live model picker",
    immediate: true,
  },
  {
    cmd: "/effort",
    aliases: ["/reasoning"],
    argHint: "<off|low|medium|high|max>",
    category: "model",
    surfaces: ["tui", "web", "gateway"],
    desc: "Set model reasoning effort level",
  },
  {
    cmd: "/setup",
    category: "model",
    surfaces: ["tui"],
    desc: "Run provider and UI setup wizard",
    immediate: true,
  },
  {
    cmd: "/status",
    category: "model",
    surfaces: ["tui", "web", "gateway"],
    desc: "Show active model, backend, session, and gateway status",
    immediate: true,
  },
  {
    cmd: "/context",
    category: "model",
    surfaces: ["tui", "web", "gateway"],
    desc: "Inspect current context window utilization",
    immediate: true,
  },
  {
    cmd: "/compact",
    argHint: "[focus]",
    category: "model",
    surfaces: ["tui", "web", "gateway"],
    desc: "Compact conversation history while keeping rules",
  },
  {
    cmd: "/usage",
    aliases: ["/cost"],
    category: "model",
    surfaces: ["tui", "web", "gateway"],
    desc: "View session token usage and estimated cost",
    immediate: true,
  },
  {
    cmd: "/mode",
    argHint: "[basic|pro]",
    category: "model",
    surfaces: ["tui"],
    desc: "Switch between Basic and Pro UI mode",
  },
  {
    cmd: "/sandbox",
    category: "model",
    surfaces: ["tui"],
    desc: "Configure OS-level shell sandbox mode",
    immediate: true,
  },
  {
    cmd: "/backend",
    category: "model",
    surfaces: ["tui"],
    desc: "Switch shell and tool execution backend",
    immediate: true,
  },
  {
    cmd: "/auth",
    aliases: ["/keys"],
    category: "model",
    surfaces: ["tui"],
    desc: "View, add, remove, or reset API keys across all providers",
    immediate: true,
  },
  {
    cmd: "/pool",
    category: "model",
    surfaces: ["tui"],
    desc: "Manage credential pool and failover",
    immediate: true,
  },

  // CoreFlow & Tools & System
  {
    cmd: "/goal",
    argHint: "[objective|status|draft|clear]",
    category: "coreflow",
    surfaces: ["tui", "web", "gateway"],
    desc: "Set or inspect persistent CoreFlow /goal contract",
  },
  {
    cmd: "/plan",
    argHint: "[objective]",
    category: "coreflow",
    surfaces: ["tui", "web"],
    desc: "Create a structured implementation plan before editing",
  },
  {
    cmd: "/agent",
    argHint: "[id]",
    category: "coreflow",
    surfaces: ["tui", "gateway"],
    desc: "Inspect or route CoreFlow War Room squad roles",
  },
  {
    cmd: "/kanban",
    argHint: "[status|board]",
    category: "coreflow",
    surfaces: ["tui", "web", "gateway"],
    desc: "Inspect active CoreFlow Kanban board tasks",
  },
  {
    cmd: "/cron",
    aliases: ["/schedule"],
    category: "coreflow",
    surfaces: ["tui"],
    desc: "Manage scheduled CoreFlow jobs",
    immediate: true,
  },
  {
    cmd: "/bots",
    aliases: ["/channels"],
    category: "tools",
    surfaces: ["tui"],
    desc: "Manage connected messaging channel plugins",
    immediate: true,
  },
  {
    cmd: "/memory",
    category: "tools",
    surfaces: ["tui", "web"],
    desc: "Review Cory dialectic memory and proposals",
    immediate: true,
  },
  {
    cmd: "/skills",
    argHint: "[filter]",
    category: "tools",
    surfaces: ["tui", "web", "gateway"],
    desc: "List installed bundled and workspace skills",
  },
  {
    cmd: "/curator",
    argHint: "[status|run]",
    category: "tools",
    surfaces: ["tui", "web"],
    desc: "Inspect or run automated skill curator lifecycle",
  },
  {
    cmd: "/mcp",
    category: "tools",
    surfaces: ["tui", "web"],
    desc: "List configured MCP servers and transports",
  },
  {
    cmd: "/plugins",
    category: "tools",
    surfaces: ["tui"],
    desc: "Inspect enabled and bundled CoreBlow plugins",
  },
  {
    cmd: "/doctor",
    category: "system",
    surfaces: ["tui", "web"],
    desc: "Run configuration, model, and workspace diagnostics",
  },
  {
    cmd: "/desktop",
    category: "system",
    surfaces: ["tui"],
    desc: "Launch CoreBlow Studio desktop",
    immediate: true,
  },
  {
    cmd: "/version",
    category: "system",
    surfaces: ["tui", "web", "gateway"],
    desc: "Show running CoreBlow version and runtime",
    immediate: true,
  },
  {
    cmd: "/help",
    argHint: "[filter]",
    category: "system",
    surfaces: ["tui", "web", "gateway"],
    desc: "Show available slash commands and skills",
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
  const withSlash = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return COREBLOW_SLASH_COMMANDS.find(
    (entry) =>
      entry.cmd === withSlash || Boolean(entry.aliases?.some((alias) => alias === withSlash)),
  );
}

function summarizeSkillDescription(raw: string | undefined, fallbackName: string): string {
  const singleLine = (raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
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
