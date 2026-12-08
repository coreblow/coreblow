import { KNOWN_AUTH_PROVIDERS } from "../../commands/auth/known-providers.js";
import type { SetupSecurityPreset } from "../../cli/setup-state.js";

export type WizardSetupPathId = "api_key" | "local_custom" | "full" | "blank";

export interface WizardSetupPathOption {
  id: WizardSetupPathId;
  label: string;
  description: string;
}

export interface WizardProviderOption {
  id: string;
  label: string;
  description: string;
  envVar: string;
  placeholder: string;
  category: "cloud" | "local";
}

export interface WizardInputKey {
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  tab?: boolean;
  return?: boolean;
  escape?: boolean;
}

export const DEFAULT_OLLAMA_HOST = "http://localhost:11434";

export const WIZARD_SETUP_PATHS: ReadonlyArray<WizardSetupPathOption> = [
  {
    id: "api_key",
    label: "Use my own API key or subscription",
    description: "(Anthropic, OpenAI, Gemini, ...)",
  },
  {
    id: "local_custom",
    label: "Local models or Custom Endpoint",
    description: "(Ollama or OpenAI-compatible URL)",
  },
  {
    id: "full",
    label: "Full setup",
    description: "— walk through provider, theme & security preset yourself",
  },
  {
    id: "blank",
    label: "Blank Slate",
    description: "— minimal defaults; opt in to each capability later",
  },
];

const WIZARD_PROVIDER_ENV_VARS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  mistral: "MISTRAL_API_KEY",
  xai: "XAI_API_KEY",
  moonshot: "MOONSHOT_API_KEY",
  together: "TOGETHER_API_KEY",
  perplexity: "PERPLEXITY_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
};

const WIZARD_PROVIDER_PLACEHOLDERS: Record<string, string> = {
  anthropic: "sk-ant-api03-...",
  openai: "sk-proj-...",
  google: "AIzaSy...",
  openrouter: "sk-or-v1-...",
  groq: "gsk_...",
  deepseek: "sk-...",
};

const WIZARD_PROVIDER_DESCRIPTIONS: Record<string, string> = {
  anthropic: "(Claude models via API key)",
  openai: "(GPT / o-series via direct OpenAI API)",
  google: "(Native Gemini API)",
  openrouter: "(Pay-per-use multi-model API aggregator)",
  groq: "(Ultra-fast LPU inference API)",
  deepseek: "(V3, R1, coder, direct API)",
  mistral: "(Mistral Large & Codestral API)",
  xai: "(Grok models via direct API)",
  moonshot: "(Kimi K2 & Moonshot direct API)",
  together: "(Open-weights serverless inference API)",
  perplexity: "(Sonar online search models API)",
  cerebras: "(Wafer-scale fast inference API)",
};

export const WIZARD_PROVIDERS: ReadonlyArray<WizardProviderOption> = [
  ...KNOWN_AUTH_PROVIDERS.map((known) => ({
    id: known.id,
    label: known.name,
    description: WIZARD_PROVIDER_DESCRIPTIONS[known.id] ?? "(Direct API key)",
    envVar: WIZARD_PROVIDER_ENV_VARS[known.id] ?? `${known.id.toUpperCase()}_API_KEY`,
    placeholder:
      WIZARD_PROVIDER_PLACEHOLDERS[known.id] ?? (known.keyPrefix ? `${known.keyPrefix}...` : ""),
    category: "cloud" as const,
  })),
  {
    id: "ollama",
    label: "Local models — Ollama",
    description: "(run open models on this machine — no account or API key)",
    envVar: "OLLAMA_HOST",
    placeholder: DEFAULT_OLLAMA_HOST,
    category: "local",
  },
  {
    id: "custom",
    label: "Custom OpenAI-Compatible Endpoint",
    description: "(enter Base URL manually + optional API Key)",
    envVar: "COREBLOW_CUSTOM_API_KEY",
    placeholder: "",
    category: "local",
  },
];

export const CURATED_MODELS_BY_PROVIDER: Record<string, string[]> = {
  anthropic: [
    "anthropic/claude-3-7-sonnet",
    "anthropic/claude-3-5-sonnet",
    "anthropic/claude-3-5-haiku",
  ],
  openai: ["openai/gpt-4o", "openai/gpt-4o-mini", "openai/o3-mini"],
  google: ["google/gemini-2.5-flash", "google/gemini-2.5-pro", "google/gemini-2.0-flash"],
  openrouter: [
    "openrouter/anthropic/claude-3.7-sonnet",
    "openrouter/deepseek/deepseek-r1",
    "openrouter/openai/gpt-4o",
  ],
  groq: ["groq/llama-3.3-70b-versatile", "groq/deepseek-r1-distill-llama-70b"],
  deepseek: ["deepseek/deepseek-chat", "deepseek/deepseek-reasoner"],
  mistral: ["mistral/mistral-large-latest", "mistral/codestral-latest"],
  xai: ["xai/grok-3-mini", "xai/grok-3"],
  moonshot: ["moonshot/kimi-k2", "moonshot/moonshot-v1-128k"],
  together: ["together/meta-llama/Llama-3.3-70B-Instruct-Turbo", "together/deepseek-ai/DeepSeek-R1"],
  perplexity: ["perplexity/sonar-pro", "perplexity/sonar"],
  cerebras: ["cerebras/llama-3.3-70b", "cerebras/qwen-3-32b"],
  ollama: ["ollama/llama3.3", "ollama/qwen2.5-coder", "ollama/deepseek-r1"],
};

export const SECURITY_PRESET_OPTIONS: ReadonlyArray<{
  id: SetupSecurityPreset;
  label: string;
  description: string;
}> = [
  {
    id: "coding-safe",
    label: "CODING SAFE",
    description: "Recommended — allowlist + ask on miss + OS sandbox isolation",
  },
  {
    id: "strict",
    label: "STRICT",
    description: "Public / locked-down — deny shell by default, always prompt approval",
  },
  {
    id: "trusted",
    label: "TRUSTED",
    description: "Power operator — full local execution without confirmation prompts",
  },
];

export function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.host);
  } catch {
    return false;
  }
}

export function applyTextInputEdit(
  current: string,
  input: string,
  key: WizardInputKey,
): { handled: boolean; next: string } {
  if ((key.ctrl && input.toLowerCase() === "u") || input === "\x15") {
    return { handled: true, next: "" };
  }
  if (key.backspace || key.delete || input === "\x7f" || input === "\x08") {
    return { handled: true, next: current.slice(0, -1) };
  }
  if (
    key.leftArrow ||
    key.rightArrow ||
    key.upArrow ||
    key.downArrow ||
    key.tab ||
    key.return ||
    key.escape
  ) {
    return { handled: false, next: current };
  }
  if (input && !key.ctrl && !key.meta) {
    const sanitized = input.replace(/[\r\n\x00-\x1f\x7f]/g, "");
    if (sanitized.length > 0) {
      return { handled: true, next: current + sanitized };
    }
  }
  return { handled: false, next: current };
}
