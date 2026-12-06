import type { InboundMessage } from "../gateway/router.js";
import { GuardrailsEngine, type EnforcementPolicy } from "../security/guardrails.js";

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
  result?: unknown;
}

export interface GuardrailOptions {
  toxicity?: boolean;
  pii?: boolean;
  bias?: boolean;
  policy?: EnforcementPolicy;
  rateLimitPerMinute?: number;
  maxInputLength?: number;
  customRules?: string[];
}

export interface UsageRecord {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  model?: string;
  cost?: number;
  channel?: string;
  agentId?: string;
  timestamp?: number;
  inputTokens?: number;
  outputTokens?: number;
  toolCalls?: number;
  durationMs?: number;
  provider?: string;
  estimatedCost?: number;
}

export interface TurnContext {
  id: string;
  sessionId: string;
  channelId: string;
  model: string;
  agentId?: string;
  response?: string | Record<string, unknown>;
  error?: Error | string;
  toolCalls?: ToolCallRecord[];
  startedAt?: number;
}

export class LifecycleManager {
  private active = new Map<string, unknown>();
  private guardrails = new GuardrailsEngine({ policy: "coding-safe" });
  private rateLimitPerMinute = 0;
  private maxInputLength = 0;
  private customRulePatterns: RegExp[] = [];
  private sessionTimestamps = new Map<string, number[]>();
  private usageRecords: UsageRecord[] = [];
  private listeners = new Map<string, Array<(ctx: TurnContext) => void | Promise<void>>>();

  start(ctx: TurnContext) {
    this.active.set(ctx.sessionId, { ...ctx, startedAt: Date.now() });
    return ctx.sessionId;
  }

  stop(sessionId: string) {
    this.active.delete(sessionId);
  }

  getActive() {
    return [...this.active.values()];
  }

  on(event: string, listener: (ctx: TurnContext) => void | Promise<void>): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  setGuardrails(options: GuardrailOptions | Record<string, unknown>) {
    const opts = options as GuardrailOptions;
    const policy: EnforcementPolicy = opts.policy ?? "coding-safe";
    this.guardrails = new GuardrailsEngine({
      policy,
      toxicity: opts.toxicity !== undefined ? { enabled: opts.toxicity } : undefined,
      pii: opts.pii !== undefined ? { enabled: opts.pii, mask: opts.pii } : undefined,
      bias: opts.bias !== undefined ? { enabled: opts.bias } : undefined,
    });
    this.rateLimitPerMinute =
      typeof opts.rateLimitPerMinute === "number" && opts.rateLimitPerMinute > 0
        ? opts.rateLimitPerMinute
        : 0;
    this.maxInputLength =
      typeof opts.maxInputLength === "number" && opts.maxInputLength > 0 ? opts.maxInputLength : 0;
    this.customRulePatterns = Array.isArray(opts.customRules)
      ? opts.customRules
          .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
          .map((r) => new RegExp(r, "i"))
      : [];
  }

  createContext(msg: InboundMessage): TurnContext {
    return {
      id: "ctx_" + Date.now(),
      sessionId: msg.sessionId,
      channelId: msg.channel,
      model: "default",
    };
  }

  checkGuardrails(text: string, sessionId?: string): string | null {
    if (this.maxInputLength > 0 && text.length > this.maxInputLength) {
      return `Input exceeds maximum allowed length (${this.maxInputLength} characters).`;
    }

    if (this.rateLimitPerMinute > 0 && sessionId) {
      const now = Date.now();
      const cutoff = now - 60_000;
      const existing = (this.sessionTimestamps.get(sessionId) ?? []).filter((ts) => ts > cutoff);
      if (existing.length >= this.rateLimitPerMinute) {
        this.sessionTimestamps.set(sessionId, existing);
        return `Rate limit exceeded (${this.rateLimitPerMinute} requests/minute). Please wait briefly.`;
      }
      existing.push(now);
      this.sessionTimestamps.set(sessionId, existing);
    }

    for (const pat of this.customRulePatterns) {
      if (pat.test(text)) {
        return "Message blocked by custom guardrail rule.";
      }
    }

    const result = this.guardrails.scan(text);
    if (result.blocked) {
      return result.enforcements.join("; ") || "Message blocked by safety guardrails.";
    }

    return null;
  }

  async emit(event: string, ctx: TurnContext): Promise<void> {
    const list = this.listeners.get(event) ?? [];
    for (const fn of list) {
      await fn(ctx);
    }
  }

  checkOutputGuardrails(text: string): string | null {
    const result = this.guardrails.scan(text);
    if (result.blocked) {
      return "[Output withheld by CoreBlow safety guardrails]";
    }
    if (result.filteredText && result.filteredText !== text) {
      return result.filteredText;
    }
    return null;
  }

  recordUsage(usage: UsageRecord) {
    this.usageRecords.push(usage);
    if (this.usageRecords.length > 500) {
      this.usageRecords.shift();
    }
  }

  getUsageHistory(): UsageRecord[] {
    return [...this.usageRecords];
  }
}
