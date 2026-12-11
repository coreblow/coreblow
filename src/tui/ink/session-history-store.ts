/**
 * CoreBlow TUI Session History, Prompt Queue, and Recurring Loop Managers.
 */

export interface QueuedPromptItem {
  id: string;
  prompt: string;
  addedAt: number;
}

export interface PromptQueueCommandResult {
  ok: boolean;
  text: string;
  action: "list" | "enqueue" | "edit" | "rm" | "move" | "clear" | "error";
}

export interface ParsedLoopCommand {
  subcommand: "start" | "status" | "pause" | "resume" | "stop" | "help";
  intervalMs: number;
  intervalLabel: string;
  prompt: string;
  maxRuns: number | null;
  forever: boolean;
  later: boolean;
  untilCondition?: string;
}

export interface SessionLoopTickContext {
  runNumber: number;
  maxRuns: number | null;
  prompt: string;
  untilCondition?: string;
  stopLoop: (reason?: string) => void;
}

export interface SessionLoopStatus {
  active: boolean;
  paused: boolean;
  prompt: string | null;
  intervalMs: number;
  intervalLabel: string;
  runsCompleted: number;
  maxRuns: number | null;
  forever: boolean;
  untilCondition?: string;
  startedAt: number | null;
  lastRunAt: number | null;
  nextRunAt: number | null;
}

/**
 * Bounded prompt history ring buffer for Up/Down navigation in the TUI composer.
 * Deduplicates consecutive identical entries and preserves the active unsent draft.
 */
export class InputHistoryRing {
  private readonly entries: string[] = [];
  private readonly maxCapacity: number;
  private cursor: number = -1;
  private savedDraft: string = "";

  constructor(maxCapacity = 200) {
    this.maxCapacity = Math.max(1, Math.floor(maxCapacity));
  }

  get size(): number {
    return this.entries.length;
  }

  get isNavigating(): boolean {
    return this.cursor !== -1;
  }

  list(): readonly string[] {
    return [...this.entries];
  }

  /**
   * Appends a submitted prompt to the history ring and resets navigation state.
   * Ignores empty strings and consecutive duplicates.
   */
  push(entry: string): void {
    const trimmed = entry.trim();
    this.resetNavigation();
    if (!trimmed) {
      return;
    }
    if (this.entries[this.entries.length - 1] === trimmed) {
      return;
    }
    this.entries.push(trimmed);
    if (this.entries.length > this.maxCapacity) {
      this.entries.splice(0, this.entries.length - this.maxCapacity);
    }
  }

  /**
   * Navigates one step older in history. Saves `currentDraft` on initial Up press.
   * Returns the prompt to display, or `null` if history is empty.
   */
  navigateUp(currentDraft: string): string | null {
    if (this.entries.length === 0) {
      return null;
    }
    if (this.cursor === -1) {
      this.savedDraft = currentDraft;
      this.cursor = this.entries.length - 1;
      return this.entries[this.cursor] ?? null;
    }
    if (this.cursor > 0) {
      this.cursor -= 1;
    }
    return this.entries[this.cursor] ?? null;
  }

  /**
   * Navigates one step newer in history. When stepping past the newest entry,
   * restores the saved draft and exits navigation mode.
   * Returns `null` if not currently navigating history.
   */
  navigateDown(): string | null {
    if (this.cursor === -1) {
      return null;
    }
    if (this.cursor < this.entries.length - 1) {
      this.cursor += 1;
      return this.entries[this.cursor] ?? "";
    }
    const restored = this.savedDraft;
    this.resetNavigation();
    return restored;
  }

  resetNavigation(): void {
    this.cursor = -1;
    this.savedDraft = "";
  }

  clear(): void {
    this.entries.length = 0;
    this.resetNavigation();
  }
}

/**
 * Manages the in-session queued prompts for `/queue` (`/q`).
 * Supports enqueue, list, edit N <prompt>, rm N, move A B, and clear.
 */
export class PromptQueueManager {
  private readonly items: QueuedPromptItem[] = [];
  private seq = 0;

  get size(): number {
    return this.items.length;
  }

  list(): readonly QueuedPromptItem[] {
    return this.items.map((item) => ({ ...item }));
  }

  enqueue(prompt: string): QueuedPromptItem | null {
    const trimmed = prompt.trim();
    if (!trimmed) {
      return null;
    }
    this.seq += 1;
    const item: QueuedPromptItem = {
      id: `q_${this.seq}`,
      prompt: trimmed,
      addedAt: Date.now(),
    };
    this.items.push(item);
    return { ...item };
  }

  dequeue(): QueuedPromptItem | null {
    const next = this.items.shift();
    return next ? { ...next } : null;
  }

  peek(): QueuedPromptItem | null {
    const head = this.items[0];
    return head ? { ...head } : null;
  }

  edit(oneBasedIndex: number, nextPrompt: string): QueuedPromptItem | null {
    const trimmed = nextPrompt.trim();
    const idx = oneBasedIndex - 1;
    if (!trimmed || idx < 0 || idx >= this.items.length) {
      return null;
    }
    const existing = this.items[idx];
    if (!existing) {
      return null;
    }
    existing.prompt = trimmed;
    return { ...existing };
  }

  remove(oneBasedIndex: number): QueuedPromptItem | null {
    const idx = oneBasedIndex - 1;
    if (idx < 0 || idx >= this.items.length) {
      return null;
    }
    const [removed] = this.items.splice(idx, 1);
    return removed ? { ...removed } : null;
  }

  move(fromOneBased: number, toOneBased: number): boolean {
    const fromIdx = fromOneBased - 1;
    const toIdx = toOneBased - 1;
    if (fromIdx < 0 || fromIdx >= this.items.length || toIdx < 0 || toIdx >= this.items.length) {
      return false;
    }
    if (fromIdx === toIdx) {
      return true;
    }
    const [item] = this.items.splice(fromIdx, 1);
    if (!item) {
      return false;
    }
    this.items.splice(toIdx, 0, item);
    return true;
  }

  clear(): number {
    const count = this.items.length;
    this.items.length = 0;
    return count;
  }

  formatList(): string {
    if (this.items.length === 0) {
      return "── Prompt Queue (0) ──\n  Queue is empty. Add a prompt with `/queue <prompt>`.";
    }
    const lines = this.items.map((item, i) => `  ${i + 1}. ${item.prompt}`);
    return `── Prompt Queue (${this.items.length}) ──\n${lines.join("\n")}`;
  }

  /**
   * Executes `/queue` / `/q` subcommands:
   * `[<prompt>|list|edit N <prompt>|rm N|move A B|clear]`.
   */
  handleCommand(rawArgs: string): PromptQueueCommandResult {
    const trimmed = rawArgs.trim();
    if (!trimmed) {
      return { ok: true, action: "list", text: this.formatList() };
    }
    const tokens = trimmed.split(/\s+/);
    const sub = tokens[0]?.toLowerCase() ?? "";

    if (sub === "list" || sub === "ls") {
      return { ok: true, action: "list", text: this.formatList() };
    }

    if (sub === "clear") {
      const removed = this.clear();
      return {
        ok: true,
        action: "clear",
        text:
          removed > 0 ? `Cleared ${removed} queued prompt(s).` : "Prompt queue is already empty.",
      };
    }

    if (sub === "rm" || sub === "remove" || sub === "del") {
      const rawIdx = tokens[1];
      if (!rawIdx || !/^\d+$/.test(rawIdx)) {
        return { ok: false, action: "error", text: "Usage: /queue rm <number>" };
      }
      const idx = Number.parseInt(rawIdx, 10);
      const removed = this.remove(idx);
      if (!removed) {
        return {
          ok: false,
          action: "error",
          text: `Queue item #${idx} not found (${this.items.length} queued).`,
        };
      }
      return {
        ok: true,
        action: "rm",
        text: `Removed queue item #${idx}: "${removed.prompt}"`,
      };
    }

    if (sub === "edit") {
      const rawIdx = tokens[1];
      const nextPrompt = tokens.slice(2).join(" ").trim();
      if (!rawIdx || !/^\d+$/.test(rawIdx) || !nextPrompt) {
        return { ok: false, action: "error", text: "Usage: /queue edit <number> <new prompt>" };
      }
      const idx = Number.parseInt(rawIdx, 10);
      const updated = this.edit(idx, nextPrompt);
      if (!updated) {
        return {
          ok: false,
          action: "error",
          text: `Queue item #${idx} not found (${this.items.length} queued).`,
        };
      }
      return {
        ok: true,
        action: "edit",
        text: `Updated queue item #${idx}: "${updated.prompt}"`,
      };
    }

    if (sub === "move" || sub === "mv") {
      const rawFrom = tokens[1];
      const rawTo = tokens[2];
      if (!rawFrom || !rawTo || !/^\d+$/.test(rawFrom) || !/^\d+$/.test(rawTo)) {
        return { ok: false, action: "error", text: "Usage: /queue move <from> <to>" };
      }
      const from = Number.parseInt(rawFrom, 10);
      const to = Number.parseInt(rawTo, 10);
      const moved = this.move(from, to);
      if (!moved) {
        return {
          ok: false,
          action: "error",
          text: `Cannot move queue item #${from} to #${to} (${this.items.length} queued).`,
        };
      }
      return {
        ok: true,
        action: "move",
        text: `Moved queue item #${from} -> #${to}.\n${this.formatList()}`,
      };
    }

    const added = this.enqueue(trimmed);
    if (!added) {
      return { ok: false, action: "error", text: "Cannot enqueue an empty prompt." };
    }
    return {
      ok: true,
      action: "enqueue",
      text: `Queued prompt #${this.items.length}: "${added.prompt}"`,
    };
  }
}

const INTERVAL_RE = /^(\d+)(ms|s|m|h|d)$/i;

/**
 * Parses a human interval string (`30s`, `5m`, `1h`, `500ms`, `1d`) into milliseconds.
 */
export function parseLoopIntervalMs(raw: string): number | null {
  const match = raw.trim().match(INTERVAL_RE);
  if (!match) {
    return null;
  }
  const amount = Number.parseInt(match[1] ?? "0", 10);
  const unit = (match[2] ?? "").toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  switch (unit) {
    case "ms":
      return amount;
    case "s":
      return amount * 1_000;
    case "m":
      return amount * 60_000;
    case "h":
      return amount * 3_600_000;
    case "d":
      return amount * 86_400_000;
    default:
      return null;
  }
}

export function formatLoopInterval(ms: number): string {
  if (ms >= 86_400_000 && ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms >= 1_000 && ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

/**
 * Parses `/loop [interval] <prompt> [--times N] [--forever] [--later] [--until <condition>] | status | pause | resume | stop`.
 */
export function parseLoopArgs(args: readonly string[]): ParsedLoopCommand {
  const cleaned = args.map((a) => a.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return {
      subcommand: "status",
      intervalMs: 60_000,
      intervalLabel: "1m",
      prompt: "",
      maxRuns: null,
      forever: false,
      later: false,
    };
  }

  const first = cleaned[0]?.toLowerCase();
  if (
    cleaned.length === 1 &&
    (first === "status" ||
      first === "pause" ||
      first === "resume" ||
      first === "stop" ||
      first === "help")
  ) {
    return {
      subcommand: first,
      intervalMs: 60_000,
      intervalLabel: "1m",
      prompt: "",
      maxRuns: null,
      forever: false,
      later: false,
    };
  }

  let intervalMs = 60_000;
  let intervalLabel = "1m";
  let startIdx = 0;

  const maybeInterval = parseLoopIntervalMs(cleaned[0] ?? "");
  if (maybeInterval !== null) {
    intervalMs = maybeInterval;
    intervalLabel = formatLoopInterval(maybeInterval);
    startIdx = 1;
  }

  let maxRuns: number | null = null;
  let forever = false;
  let later = false;
  let untilCondition: string | undefined;
  const promptParts: string[] = [];

  for (let i = startIdx; i < cleaned.length; i += 1) {
    const tok = cleaned[i] ?? "";
    const lower = tok.toLowerCase();
    if (lower === "--times" || lower === "-n") {
      const val = cleaned[i + 1];
      if (val && /^\d+$/.test(val)) {
        maxRuns = Math.max(1, Number.parseInt(val, 10));
        i += 1;
        continue;
      }
    } else if (lower.startsWith("--times=")) {
      const val = tok.slice("--times=".length);
      if (/^\d+$/.test(val)) {
        maxRuns = Math.max(1, Number.parseInt(val, 10));
        continue;
      }
    } else if (lower === "--forever") {
      forever = true;
      maxRuns = null;
      continue;
    } else if (lower === "--later") {
      later = true;
      continue;
    } else if (lower === "--until") {
      const val = cleaned[i + 1];
      if (val) {
        untilCondition = val;
        i += 1;
        continue;
      }
    } else if (lower.startsWith("--until=")) {
      const val = tok.slice("--until=".length).trim();
      if (val) {
        untilCondition = val;
        continue;
      }
    }
    promptParts.push(tok);
  }

  return {
    subcommand: "start",
    intervalMs,
    intervalLabel,
    prompt: promptParts.join(" ").trim(),
    maxRuns: forever ? null : maxRuns,
    forever,
    later,
    untilCondition,
  };
}

/**
 * In-session recurring prompt loop controller with unref'd timers and safe teardown.
 */
export class SessionLoopManager {
  private timer: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private paused = false;
  private prompt: string | null = null;
  private intervalMs = 60_000;
  private intervalLabel = "1m";
  private runsCompleted = 0;
  private maxRuns: number | null = null;
  private forever = false;
  private untilCondition: string | undefined;
  private startedAt: number | null = null;
  private lastRunAt: number | null = null;
  private nextRunAt: number | null = null;
  private onTickCallback: ((ctx: SessionLoopTickContext) => void | Promise<void>) | null = null;

  getStatus(): SessionLoopStatus {
    return {
      active: this.active,
      paused: this.paused,
      prompt: this.prompt,
      intervalMs: this.intervalMs,
      intervalLabel: this.intervalLabel,
      runsCompleted: this.runsCompleted,
      maxRuns: this.maxRuns,
      forever: this.forever,
      untilCondition: this.untilCondition,
      startedAt: this.startedAt,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
    };
  }

  formatStatus(): string {
    if (!this.active || !this.prompt) {
      return "── Session Loop ──\n  No active loop. Start one with `/loop [interval] <prompt> [--times N] [--forever] [--later] [--until <condition>]`.";
    }
    const stateLabel = this.paused ? "PAUSED" : "RUNNING";
    const runsLabel =
      this.maxRuns !== null
        ? `${this.runsCompleted}/${this.maxRuns}`
        : `${this.runsCompleted}${this.forever ? " (forever)" : ""}`;
    return [
      `── Session Loop (${stateLabel}) ──`,
      `  • Prompt: ${this.prompt}`,
      `  • Interval: ${this.intervalLabel} (${this.intervalMs}ms)`,
      `  • Runs completed: ${runsLabel}`,
      ...(this.untilCondition ? [`  • Stop condition (--until): ${this.untilCondition}`] : []),
    ].join("\n");
  }

  start(
    config: {
      prompt: string;
      intervalMs: number;
      maxRuns?: number | null;
      forever?: boolean;
      later?: boolean;
      untilCondition?: string;
    },
    onTick: (ctx: SessionLoopTickContext) => void | Promise<void>,
  ): { ok: boolean; text: string } {
    const trimmedPrompt = config.prompt.trim();
    if (!trimmedPrompt) {
      return {
        ok: false,
        text: "Usage: /loop [interval] <prompt> [--times N] [--forever] [--later] [--until <condition>]",
      };
    }

    this.stop();

    this.active = true;
    this.paused = false;
    this.prompt = trimmedPrompt;
    this.intervalMs = Math.max(50, Math.floor(config.intervalMs));
    this.intervalLabel = formatLoopInterval(this.intervalMs);
    this.runsCompleted = 0;
    this.forever = Boolean(config.forever);
    this.maxRuns = this.forever ? null : (config.maxRuns ?? null);
    this.untilCondition = config.untilCondition?.trim() || undefined;
    this.startedAt = Date.now();
    this.lastRunAt = null;
    this.onTickCallback = onTick;

    this.armTimer();

    if (!config.later) {
      this.fireTick();
    }

    const modeSuffix =
      this.maxRuns !== null ? `, max ${this.maxRuns} run(s)` : this.forever ? ", --forever" : "";
    const laterSuffix = config.later ? ", delayed first run" : "";
    const untilSuffix = this.untilCondition ? `, until "${this.untilCondition}"` : "";
    return {
      ok: true,
      text: `Started loop every ${this.intervalLabel}${modeSuffix}${laterSuffix}${untilSuffix}: "${trimmedPrompt}"`,
    };
  }

  private armTimer(): void {
    this.clearTimer();
    this.nextRunAt = Date.now() + this.intervalMs;
    this.timer = setInterval(() => {
      if (!this.active || this.paused) {
        return;
      }
      this.fireTick();
    }, this.intervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private fireTick(): void {
    if (!this.active || this.paused || !this.prompt || !this.onTickCallback) {
      return;
    }
    this.runsCompleted += 1;
    this.lastRunAt = Date.now();
    this.nextRunAt = Date.now() + this.intervalMs;
    const currentRun = this.runsCompleted;
    const prompt = this.prompt;
    const maxRuns = this.maxRuns;
    const untilCondition = this.untilCondition;
    const cb = this.onTickCallback;

    if (maxRuns !== null && currentRun >= maxRuns) {
      this.stop();
    }

    try {
      void cb({
        runNumber: currentRun,
        maxRuns,
        prompt,
        untilCondition,
        stopLoop: () => {
          this.stop();
        },
      });
    } catch {
      // Keep timer loop resilient against callback errors
    }
  }

  pause(): { ok: boolean; text: string } {
    if (!this.active) {
      return { ok: false, text: "No active loop to pause." };
    }
    if (this.paused) {
      return { ok: true, text: "Loop is already paused." };
    }
    this.paused = true;
    this.nextRunAt = null;
    this.clearTimer();
    return { ok: true, text: `Loop paused after ${this.runsCompleted} run(s).` };
  }

  resume(): { ok: boolean; text: string } {
    if (!this.active) {
      return { ok: false, text: "No active loop to resume." };
    }
    if (!this.paused) {
      return { ok: true, text: "Loop is already running." };
    }
    this.paused = false;
    this.armTimer();
    return { ok: true, text: `Loop resumed (interval: ${this.intervalLabel}).` };
  }

  stop(): { ok: boolean; text: string } {
    const wasActive = this.active;
    const runs = this.runsCompleted;
    this.clearTimer();
    this.active = false;
    this.paused = false;
    this.prompt = null;
    this.nextRunAt = null;
    this.onTickCallback = null;
    return {
      ok: true,
      text: wasActive ? `Stopped loop after ${runs} run(s).` : "No active loop to stop.",
    };
  }

  dispose(): void {
    this.stop();
  }

  /**
   * Executes `/loop` subcommands directly from parsed args.
   */
  handleCommand(
    args: readonly string[],
    onTick: (ctx: SessionLoopTickContext) => void | Promise<void>,
  ): { ok: boolean; text: string } {
    const parsed = parseLoopArgs(args);
    switch (parsed.subcommand) {
      case "status":
        return { ok: true, text: this.formatStatus() };
      case "help":
        return {
          ok: true,
          text: "Usage: /loop [interval] <prompt> [--times N] [--forever] [--later] [--until <condition>] | status | pause | resume | stop",
        };
      case "pause":
        return this.pause();
      case "resume":
        return this.resume();
      case "stop":
        return this.stop();
      case "start":
        return this.start(
          {
            prompt: parsed.prompt,
            intervalMs: parsed.intervalMs,
            maxRuns: parsed.maxRuns,
            forever: parsed.forever,
            later: parsed.later,
            untilCondition: parsed.untilCondition,
          },
          onTick,
        );
    }
  }
}
