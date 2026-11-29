import type { SlashCommand } from "@mariozechner/pi-tui";
import { listChatCommands, listChatCommandsForConfig } from "../auto-reply/commands-registry.js";
import { formatThinkingLevels, listThinkingLevelLabels } from "../auto-reply/thinking.js";
import type { CoreBlowConfig } from "../config/types.js";
import { COREBLOW_SLASH_COMMANDS } from "./slash-registry.js";

const VERBOSE_LEVELS = ["on", "off"];
const FAST_LEVELS = ["status", "on", "off"];
const REASONING_LEVELS = ["on", "off"];
const ELEVATED_LEVELS = ["on", "off", "ask", "full"];
const ACTIVATION_LEVELS = ["mention", "always"];
const USAGE_FOOTER_LEVELS = ["off", "tokens", "full"];

export type ParsedCommand = {
  name: string;
  args: string;
};

export type SlashCommandOptions = {
  cfg?: CoreBlowConfig;
  provider?: string;
  model?: string;
};

const COMMAND_ALIASES: Record<string, string> = {
  elev: "elevated",
};

function createLevelCompletion(
  levels: string[],
): NonNullable<SlashCommand["getArgumentCompletions"]> {
  return (prefix: any) =>
    levels
      .filter((value) => value.startsWith(prefix.toLowerCase()))
      .map((value) => ({
        value,
        label: value,
      }));
}

export function parseCommand(input: string): ParsedCommand {
  const trimmed = input.replace(/^\//, "").trim();
  if (!trimmed) {
    return { name: "", args: "" };
  }
  const [name, ...rest] = trimmed.split(/\s+/);
  const normalized = name.toLowerCase();
  return {
    name: COMMAND_ALIASES[normalized] ?? normalized,
    args: rest.join(" ").trim(),
  };
}

export function getSlashCommands(options: SlashCommandOptions = {}): SlashCommand[] {
  const thinkLevels = listThinkingLevelLabels(options.provider, options.model);
  const verboseCompletions = createLevelCompletion(VERBOSE_LEVELS);
  const fastCompletions = createLevelCompletion(FAST_LEVELS);
  const reasoningCompletions = createLevelCompletion(REASONING_LEVELS);
  const usageCompletions = createLevelCompletion(USAGE_FOOTER_LEVELS);
  const elevatedCompletions = createLevelCompletion(ELEVATED_LEVELS);
  const activationCompletions = createLevelCompletion(ACTIVATION_LEVELS);
  const levelCompletions = new Map<string, SlashCommand["getArgumentCompletions"]>([
    [
      "effort",
      (prefix: string) =>
        thinkLevels
          .filter((v) => v.startsWith(prefix.toLowerCase()))
          .map((value) => ({ value, label: value })),
    ],
    ["fast", fastCompletions],
    ["verbose", verboseCompletions],
    ["reasoning", reasoningCompletions],
    ["usage", usageCompletions],
    ["elevated", elevatedCompletions],
    ["activation", activationCompletions],
  ]);

  const commands: SlashCommand[] = [];
  const seen = new Set<string>();
  const addCommand = (entry: SlashCommand) => {
    if (seen.has(entry.name)) {
      return;
    }
    seen.add(entry.name);
    commands.push(entry);
  };

  // Derive core commands + aliases from single source of truth (`COREBLOW_SLASH_COMMANDS`)
  for (const entry of COREBLOW_SLASH_COMMANDS) {
    const primaryName = entry.cmd.replace(/^\//, "");
    const completion = levelCompletions.get(primaryName);
    addCommand({
      name: primaryName,
      description: entry.desc,
      ...(completion ? { getArgumentCompletions: completion } : {}),
    });
    for (const alias of entry.aliases ?? []) {
      const aliasName = alias.replace(/^\//, "");
      const aliasCompletion = levelCompletions.get(aliasName) ?? completion;
      addCommand({
        name: aliasName,
        description: `Alias for ${entry.cmd}`,
        ...(aliasCompletion ? { getArgumentCompletions: aliasCompletion } : {}),
      });
    }
  }

  // Legacy pi-tui extra toggles and aliases
  const legacyExtras: SlashCommand[] = [
    { name: "commands", description: "Show slash command help" },
    { name: "agents", description: "Open agent picker" },
    { name: "session", description: "Switch session (or open picker)" },
    {
      name: "think",
      description: "Set thinking level",
      getArgumentCompletions: (prefix: string) =>
        thinkLevels
          .filter((v) => v.startsWith(prefix.toLowerCase()))
          .map((value) => ({ value, label: value })),
    },
    { name: "fast", description: "Set fast mode on/off", getArgumentCompletions: fastCompletions },
    {
      name: "verbose",
      description: "Set verbose on/off",
      getArgumentCompletions: verboseCompletions,
    },
    { name: "elevated", description: "Set elevated on/off/ask/full", getArgumentCompletions: elevatedCompletions },
    { name: "elev", description: "Alias for /elevated", getArgumentCompletions: elevatedCompletions },
    {
      name: "activation",
      description: "Set group activation",
      getArgumentCompletions: activationCompletions,
    },
    { name: "abort", description: "Abort active run" },
    { name: "settings", description: "Open settings" },
  ];
  for (const extra of legacyExtras) {
    addCommand(extra);
  }

  const gatewayCommands = options.cfg ? listChatCommandsForConfig(options.cfg) : listChatCommands();
  for (const command of gatewayCommands) {
    const aliases = command.textAliases.length > 0 ? command.textAliases : [`/${command.key}`];
    for (const alias of aliases) {
      const name = alias.replace(/^\//, "").trim();
      if (!name || seen.has(name)) {
        continue;
      }
      addCommand({ name, description: command.description });
    }
  }

  return commands;
}

export function helpText(options: SlashCommandOptions = {}): string {
  const thinkLevels = formatThinkingLevels(options.provider, options.model, "|");
  const registryLines = COREBLOW_SLASH_COMMANDS.map((entry) => {
    const hint = entry.argHint ? ` ${entry.argHint}` : "";
    const aliasNote = entry.aliases?.length ? ` (or ${entry.aliases.join(", ")})` : "";
    return `${entry.cmd}${hint}${aliasNote} — ${entry.desc}`;
  });
  return [
    "Slash commands:",
    ...registryLines,
    "/commands",
    `/think <${thinkLevels}>`,
    "/fast <status|on|off>",
    "/verbose <on|off>",
    "/usage <off|tokens|full>",
    "/elevated <on|off|ask|full>",
    "/elev <on|off|ask|full>",
    "/activation <mention|always>",
    "/abort",
    "/settings",
  ].join("\n");
}
