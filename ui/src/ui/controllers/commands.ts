import type { GatewayBrowserClient } from "../gateway.ts";

export type ChatSlashCommandItem = {
  command: string;
  aliases?: readonly string[];
  argHint?: string;
  category: string;
  description: string;
  immediate?: boolean;
  isSkill?: boolean;
  skillSource?: "bundled" | "workspace";
};

export type SlashCatalogState = {
  commands: ChatSlashCommandItem[];
  skills: ChatSlashCommandItem[];
};

export const FALLBACK_WEB_SLASH_COMMANDS: readonly ChatSlashCommandItem[] = [
  {
    command: "/new",
    aliases: ["/reset"],
    argHint: "[session]",
    category: "session",
    description: "Start a fresh session with empty transcript",
    immediate: true,
  },
  {
    command: "/clear",
    category: "session",
    description: "Clear transcript and reset active session",
    immediate: true,
  },
  {
    command: "/resume",
    aliases: ["/sessions"],
    argHint: "[id|query]",
    category: "session",
    description: "Resume or browse saved sessions",
  },
  {
    command: "/btw",
    argHint: "<question>",
    category: "session",
    description: "Ask a side question without interrupting active context",
  },
  {
    command: "/model",
    aliases: ["/models"],
    argHint: "[provider/model]",
    category: "model",
    description: "Focus model selector for active session",
    immediate: true,
  },
  {
    command: "/effort",
    aliases: ["/reasoning"],
    argHint: "<off|low|medium|high|max>",
    category: "model",
    description: "Set model reasoning effort level",
  },
  {
    command: "/status",
    category: "model",
    description: "Show active model, backend, session, and gateway status",
  },
  {
    command: "/context",
    category: "model",
    description: "Inspect current context window utilization",
  },
  {
    command: "/compact",
    argHint: "[focus]",
    category: "model",
    description: "Compact conversation history while keeping rules",
  },
  {
    command: "/usage",
    aliases: ["/cost"],
    category: "model",
    description: "View session token usage and estimated cost",
  },
  {
    command: "/goal",
    argHint: "[objective|status|draft|clear]",
    category: "coreflow",
    description: "Set or inspect persistent CoreFlow /goal contract",
  },
  {
    command: "/plan",
    argHint: "[objective]",
    category: "coreflow",
    description: "Create a structured implementation plan before editing",
  },
  {
    command: "/kanban",
    argHint: "[status|board]",
    category: "coreflow",
    description: "Inspect active CoreFlow Kanban board tasks",
  },
  {
    command: "/memory",
    category: "tools",
    description: "Review Cory dialectic memory and proposals",
  },
  {
    command: "/skills",
    argHint: "[filter]",
    category: "tools",
    description: "List installed bundled and workspace skills",
  },
  {
    command: "/curator",
    argHint: "[status|run]",
    category: "tools",
    description: "Inspect or run automated skill curator lifecycle",
  },
  {
    command: "/mcp",
    category: "tools",
    description: "List configured MCP servers and transports",
  },
  {
    command: "/doctor",
    category: "system",
    description: "Run configuration, model, and workspace diagnostics",
  },
  {
    command: "/version",
    category: "system",
    description: "Show running CoreBlow version and runtime",
  },
  {
    command: "/help",
    argHint: "[filter]",
    category: "system",
    description: "Show available slash commands and skills",
    immediate: true,
  },
];

const CATEGORY_DISPLAY_LABELS: Record<string, string> = {
  session: "Session",
  model: "Model",
  coreflow: "CoreFlow",
  tools: "Tools",
  system: "System",
};

export function formatSlashCategoryBadge(item: ChatSlashCommandItem): string {
  if (item.isSkill) {
    return item.skillSource === "workspace" ? "skill · ws" : "skill";
  }
  return CATEGORY_DISPLAY_LABELS[item.category] ?? item.category;
}

/**
 * Fetch active web slash commands and installed skills metadata from Gateway `commands.list`.
 */
export async function loadSlashCommandsState(
  client: GatewayBrowserClient,
): Promise<SlashCatalogState> {
  try {
    const result = await client.request<{
      commands?: Array<{
        cmd?: string;
        aliases?: string[];
        argHint?: string;
        category?: string;
        desc?: string;
        immediate?: boolean;
      }>;
      skills?: Array<{
        name?: string;
        cmd?: string;
        desc?: string;
        source?: "bundled" | "workspace";
      }>;
    }>("commands.list", { surface: "web", includeSkills: true });

    const commands: ChatSlashCommandItem[] = Array.isArray(result?.commands)
      ? result.commands
          .filter((entry) => typeof entry?.cmd === "string" && entry.cmd.startsWith("/"))
          .map((entry) => ({
            command: entry.cmd!,
            aliases: Array.isArray(entry.aliases) ? entry.aliases : [],
            argHint: typeof entry.argHint === "string" ? entry.argHint : "",
            category: typeof entry.category === "string" ? entry.category : "system",
            description: typeof entry.desc === "string" ? entry.desc : "",
            immediate: Boolean(entry.immediate),
          }))
      : [...FALLBACK_WEB_SLASH_COMMANDS];

    const skills: ChatSlashCommandItem[] = Array.isArray(result?.skills)
      ? result.skills
          .filter((skill) => typeof skill?.cmd === "string" && skill.cmd.startsWith("/"))
          .map((skill) => ({
            command: skill.cmd!,
            category: "skills",
            description:
              typeof skill.desc === "string" && skill.desc.trim()
                ? skill.desc
                : `Run ${skill.name ?? skill.cmd} skill`,
            isSkill: true,
            skillSource: skill.source === "workspace" ? "workspace" : "bundled",
          }))
      : [];

    return {
      commands: commands.length > 0 ? commands : [...FALLBACK_WEB_SLASH_COMMANDS],
      skills,
    };
  } catch {
    return { commands: [...FALLBACK_WEB_SLASH_COMMANDS], skills: [] };
  }
}
