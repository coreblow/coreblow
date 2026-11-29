import { exec } from "node:child_process";
import process from "node:process";
import {
  listSlashCommandsForSurface,
  type InstalledSkillMetadata,
  type SlashCommandCategory,
} from "../slash-registry.js";
import { inkPalette } from "./theme.js";

export type PermissionMode = "manual" | "acceptEdits" | "plan" | "auto";

export interface SlashCommandMatch {
  cmd: string;
  desc: string;
  aliases?: readonly string[];
  argHint?: string;
  category?: SlashCommandCategory;
  immediate?: boolean;
  isSkill?: boolean;
  skillSource?: "bundled" | "workspace";
}

export const BUILTIN_SLASH_COMMANDS: SlashCommandMatch[] = listSlashCommandsForSurface("tui").map(
  (entry) => ({
    cmd: entry.cmd,
    aliases: entry.aliases,
    argHint: entry.argHint,
    category: entry.category,
    desc: entry.desc,
    immediate: entry.immediate,
  }),
);

const PERMISSION_MODES: readonly PermissionMode[] = ["manual", "acceptEdits", "plan", "auto"];

function normalizeSkillSuggestions(
  availableSkills: ReadonlyArray<string | InstalledSkillMetadata>,
): SlashCommandMatch[] {
  const canonicalSet = new Set<string>();
  for (const builtin of BUILTIN_SLASH_COMMANDS) {
    canonicalSet.add(builtin.cmd.toLowerCase());
    for (const alias of builtin.aliases ?? []) {
      canonicalSet.add(alias.toLowerCase());
    }
  }

  const out: SlashCommandMatch[] = [];
  const seen = new Set<string>();
  for (const item of availableSkills) {
    if (typeof item === "string") {
      const slug = item.trim().replace(/^\/+/, "");
      const cmd = `/${slug}`;
      if (!slug || canonicalSet.has(cmd.toLowerCase()) || seen.has(cmd.toLowerCase())) {
        continue;
      }
      seen.add(cmd.toLowerCase());
      out.push({
        cmd,
        desc: `Skill: ${slug}`,
        isSkill: true,
        skillSource: "workspace",
      });
      continue;
    }
    const cmd = item.cmd.startsWith("/") ? item.cmd : `/${item.cmd}`;
    if (canonicalSet.has(cmd.toLowerCase()) || seen.has(cmd.toLowerCase())) {
      continue;
    }
    seen.add(cmd.toLowerCase());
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
 * Filter canonical slash commands first, then matching installed skills below.
 */
export function filterSlashCommands(
  query: string,
  availableSkills: ReadonlyArray<string | InstalledSkillMetadata> = [],
): SlashCommandMatch[] {
  const q = query.trim().toLowerCase();
  const skills = normalizeSkillSuggestions(availableSkills);

  if (!q || q === "/") {
    return [...BUILTIN_SLASH_COMMANDS, ...skills];
  }

  const matchesBuiltin = BUILTIN_SLASH_COMMANDS.filter(
    (c) =>
      c.cmd.toLowerCase().includes(q) ||
      Boolean(c.aliases?.some((alias) => alias.toLowerCase().includes(q))),
  );
  const matchesSkills = skills.filter(
    (s) => s.cmd.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q),
  );
  return [...matchesBuiltin, ...matchesSkills];
}

/**
 * Returns tab completion target for the selected (default top) match.
 */
export function resolveTabCompletion(
  input: string,
  matches: SlashCommandMatch[],
  selectedIndex = 0,
): string {
  if (matches.length === 0) {
    return input;
  }
  const clamped = Math.max(0, Math.min(selectedIndex, matches.length - 1));
  const target = matches[clamped];
  return target ? `${target.cmd} ` : input;
}

/**
 * Steps the highlighted slash-command index forward or backward with wrap-around.
 */
export function stepSlashSelectionIndex(
  currentIndex: number,
  delta: number,
  totalMatches: number,
): number {
  if (totalMatches <= 0) {
    return 0;
  }
  const clamped = Math.max(0, Math.min(currentIndex, totalMatches - 1));
  return (((clamped + delta) % totalMatches) + totalMatches) % totalMatches;
}

/**
 * Computes a bounded sliding window over slash-command matches so keyboard navigation
 * can reach every matching command while keeping the popup compact.
 */
export function getVisibleSlashWindow(
  matches: SlashCommandMatch[],
  selectedIndex: number,
  windowSize = 5,
): { items: SlashCommandMatch[]; windowStart: number; activeIndex: number } {
  if (matches.length === 0) {
    return { items: [], windowStart: 0, activeIndex: 0 };
  }
  const activeIndex = Math.max(0, Math.min(selectedIndex, matches.length - 1));
  const boundedWindow = Math.max(1, windowSize);
  const maxStart = Math.max(0, matches.length - boundedWindow);
  const windowStart = Math.min(
    Math.max(0, activeIndex - Math.floor(boundedWindow / 2)),
    maxStart,
  );
  return {
    items: matches.slice(windowStart, windowStart + boundedWindow),
    windowStart,
    activeIndex,
  };
}

/**
 * Checks whether the slash-command autocomplete popup should be shown and active.
 */
export function isSlashPopupActive(
  inputVal: string,
  matches: SlashCommandMatch[],
  dismissed: boolean,
): boolean {
  return (
    !dismissed &&
    inputVal.startsWith("/") &&
    !inputVal.includes(" ") &&
    !inputVal.includes("\n") &&
    matches.length > 0
  );
}

/**
 * Checks if line is a `!` local shell escape command.
 */
export function parseShellEscape(line: string): { isShell: boolean; command: string } {
  const trimmed = line.trim();
  if (trimmed.startsWith("!") && trimmed.length > 1) {
    return {
      isShell: true,
      command: trimmed.slice(1).trim(),
    };
  }
  return {
    isShell: false,
    command: "",
  };
}

const DANGEROUS_PATTERNS = [
  /\brm\s+-[a-z]*[rf][a-z]*\s+(\/|--no-preserve-root)(\s|$)/i,
  /\bmkfs(\.[a-z0-9]+)?\b/i,
  /\bdd\s+if=.*of=\/dev\b/i,
  /:(){ :|:& };:/,
  />\s*\/dev\/[s|h]d[a-z]/i,
];

/**
 * Checks if local shell command contains catastrophic patterns.
 */
export function isDangerousShellCommand(command: string): { dangerous: boolean; reason?: string } {
  for (const pattern of DANGEROUS_PATTERNS) {
    if (pattern.test(command)) {
      return {
        dangerous: true,
        reason: `Command blocked by CoreBlow safety guard: ${command}`,
      };
    }
  }
  return { dangerous: false };
}

/**
 * Executes a local shell command directly in cwd with zero LLM tokens.
 */
export function executeLocalShell(
  command: string,
  cwd: string = process.cwd(),
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    exec(command, { cwd, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        stdout: stdout || "",
        stderr: stderr || "",
        exitCode: error && typeof error.code === "number" ? error.code : error ? 1 : 0,
      });
    });
  });
}

/**
 * Collapses large multi-line or long pastes into a compact chip [Pasted #N +M lines].
 */
export function collapsePastedText(
  text: string,
  existingChipsCount = 0,
): { displayText: string; fullContent: string; isChip: boolean; chipLabel?: string } {
  const lines = text.split("\n");
  const isLarge = lines.length > 3 || text.length > 800;

  if (!isLarge) {
    return {
      displayText: text,
      fullContent: text,
      isChip: false,
    };
  }

  const chipLabel = `[Pasted #${existingChipsCount + 1} +${lines.length} lines]`;
  return {
    displayText: chipLabel,
    fullContent: text,
    isChip: true,
    chipLabel,
  };
}

/**
 * Replaces any paste chips in text with their stored original full content.
 */
export function expandPastedChips(text: string, chips: Map<string, string>): string {
  let result = text;
  for (const [chip, content] of chips.entries()) {
    result = result.split(chip).join(content);
  }
  return result;
}

/**
 * Cycles permission mode in order: manual -> acceptEdits -> plan -> auto.
 */
export function cyclePermissionMode(current: PermissionMode): PermissionMode {
  const idx = PERMISSION_MODES.indexOf(current);
  const nextIdx = (idx + 1) % PERMISSION_MODES.length;
  return PERMISSION_MODES[nextIdx]!;
}

/**
 * Gets color and label for permission mode badge.
 */
export function getPermissionModeBadge(mode: PermissionMode): { label: string; color: string } {
  switch (mode) {
    case "manual":
      return { label: "manual", color: inkPalette.accent };
    case "acceptEdits":
      return { label: "acceptEdits", color: inkPalette.link };
    case "plan":
      return { label: "plan", color: inkPalette.accentSoft };
    case "auto":
      return { label: "auto", color: inkPalette.success };
  }
}

/**
 * In-memory Draft Stash stack for Ctrl+S.
 */
export class DraftStashStack {
  private stack: string[] = [];

  push(draft: string): number {
    const trimmed = draft.trim();
    if (trimmed) {
      this.stack.push(trimmed);
    }
    return this.stack.length;
  }

  pop(): string | undefined {
    return this.stack.pop();
  }

  count(): number {
    return this.stack.length;
  }

  clear(): void {
    this.stack = [];
  }
}
