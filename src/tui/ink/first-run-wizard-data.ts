import { KNOWN_AUTH_PROVIDERS } from "../../commands/auth/known-providers.js";
import type { SetupSecurityPreset, SetupThinkingLevel } from "../../cli/setup-state.js";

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
  apiBaseUrl?: string;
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

const WIZARD_PROVIDER_PLACEHOLDERS: Record<string, string> = {
  anthropic: "sk-ant-api03-...",
  openai: "sk-proj-...",
  google: "AIzaSy...",
  openrouter: "sk-or-v1-...",
  fireworks: "fw_...",
  groq: "gsk_...",
  deepseek: "sk-...",
  nvidia: "nvapi-...",
  huggingface: "hf_...",
  perplexity: "pplx-...",
  cerebras: "csk-...",
  xai: "xai-...",
};

export const WIZARD_PROVIDERS: ReadonlyArray<WizardProviderOption> = [
  ...KNOWN_AUTH_PROVIDERS.map((known) => ({
    id: known.id,
    label: known.name,
    description: known.description ?? "(Direct API key)",
    envVar: known.envVar ?? `${known.id.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_API_KEY`,
    placeholder:
      WIZARD_PROVIDER_PLACEHOLDERS[known.id] ?? (known.keyPrefix ? `${known.keyPrefix}...` : ""),
    category: known.category ?? ("cloud" as const),
    ...(known.apiBaseUrl ? { apiBaseUrl: known.apiBaseUrl } : {}),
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
  "anthropic-vertex": [
    "anthropic-vertex/claude-3-7-sonnet",
    "anthropic-vertex/claude-3-5-sonnet",
  ],
  openrouter: [
    "openrouter/anthropic/claude-3.7-sonnet",
    "openrouter/deepseek/deepseek-r1",
    "openrouter/openai/gpt-4o",
  ],
  fireworks: [
    "fireworks/accounts/fireworks/models/deepseek-r1",
    "fireworks/accounts/fireworks/models/llama-v3p3-70b-instruct",
  ],
  groq: ["groq/llama-3.3-70b-versatile", "groq/deepseek-r1-distill-llama-70b"],
  deepseek: ["deepseek/deepseek-chat", "deepseek/deepseek-reasoner"],
  mistral: ["mistral/mistral-large-latest", "mistral/codestral-latest"],
  xai: ["xai/grok-3-mini", "xai/grok-3"],
  moonshot: ["moonshot/kimi-k2", "moonshot/moonshot-v1-128k"],
  "kimi-coding": ["kimi-coding/kimi-for-coding", "kimi-coding/kimi-k2"],
  qwen: ["qwen/qwen-max", "qwen/qwen-plus", "qwen/qwen2.5-coder-32b-instruct"],
  zai: ["zai/glm-4.5", "zai/glm-4-plus"],
  minimax: ["minimax/MiniMax-M1", "minimax/MiniMax-Text-01"],
  xiaomi: ["xiaomi/mimo-v2-flash", "xiaomi/mimo-v2-pro", "xiaomi/mimo-v2-omni"],
  tencent: ["tencent/hunyuan-turbo-latest", "tencent/hunyuan-large"],
  stepfun: ["stepfun/step-2-16k", "stepfun/step-1-flash"],
  nvidia: ["nvidia/nvidia/llama-3.1-nemotron-70b-instruct", "nvidia/meta/llama-3.3-70b-instruct"],
  huggingface: ["huggingface/Qwen/Qwen2.5-72B-Instruct", "huggingface/meta-llama/Llama-3.3-70B-Instruct"],
  together: ["together/meta-llama/Llama-3.3-70B-Instruct-Turbo", "together/deepseek-ai/DeepSeek-R1"],
  deepinfra: ["deepinfra/deepseek-ai/DeepSeek-R1", "deepinfra/meta-llama/Llama-3.3-70B-Instruct"],
  perplexity: ["perplexity/sonar-pro", "perplexity/sonar"],
  cerebras: ["cerebras/llama-3.3-70b", "cerebras/qwen-3-32b"],
  arcee: ["arcee/trinity-large", "arcee/virtuoso-large"],
  kilocode: ["kilocode/anthropic/claude-3.7-sonnet", "kilocode/openai/gpt-4o"],
  opencode: ["opencode/claude-3-7-sonnet", "opencode/gpt-4o"],
  "opencode-go": ["opencode-go/claude-3-7-sonnet", "opencode-go/gpt-4o"],
  "amazon-bedrock": [
    "amazon-bedrock/anthropic.claude-3-7-sonnet-20250219-v1:0",
    "amazon-bedrock/amazon.nova-pro-v1:0",
  ],
  "microsoft-foundry": ["microsoft-foundry/gpt-4o", "microsoft-foundry/o3-mini"],
  "vercel-ai-gateway": ["vercel-ai-gateway/anthropic/claude-3.7-sonnet", "vercel-ai-gateway/openai/gpt-4o"],
  "cloudflare-ai-gateway": ["cloudflare-ai-gateway/openai/gpt-4o", "cloudflare-ai-gateway/anthropic/claude-3-7-sonnet"],
  "github-copilot": ["github-copilot/gpt-4o", "github-copilot/claude-3.7-sonnet"],
  litellm: ["litellm/gpt-4o", "litellm/claude-3-7-sonnet"],
  venice: ["venice/llama-3.3-70b", "venice/deepseek-r1-671b"],
  chutes: ["chutes/deepseek-ai/DeepSeek-R1", "chutes/Qwen/Qwen2.5-72B-Instruct"],
  volcengine: ["volcengine/doubao-1.5-pro-32k", "volcengine/deepseek-r1"],
  byteplus: ["byteplus/skylark-pro", "byteplus/deepseek-r1"],
  qianfan: ["qianfan/ernie-4.0-8k", "qianfan/deepseek-r1"],
  modelstudio: ["modelstudio/qwen-max", "modelstudio/qwen-plus"],
  lmstudio: ["lmstudio/qwen2.5-coder", "lmstudio/llama-3.3-70b"],
  vllm: ["vllm/meta-llama/Llama-3.3-70B-Instruct", "vllm/Qwen/Qwen2.5-Coder-32B-Instruct"],
  sglang: ["sglang/meta-llama/Llama-3.3-70B-Instruct", "sglang/Qwen/Qwen2.5-Coder-32B-Instruct"],
  ollama: ["ollama/llama3.3", "ollama/qwen2.5-coder", "ollama/deepseek-r1"],
};

export type WizardReasoningChoiceId = SetupThinkingLevel | "skip";

export interface WizardReasoningOption {
  id: WizardReasoningChoiceId;
  label: string;
  description?: string;
}

export const REASONING_EFFORT_OPTIONS: ReadonlyArray<WizardReasoningOption> = [
  { id: "minimal", label: "minimal" },
  { id: "low", label: "low" },
  { id: "medium", label: "medium" },
  { id: "high", label: "high" },
  { id: "xhigh", label: "xhigh" },
  { id: "adaptive", label: "adaptive", description: "(auto-scaled by task complexity)" },
  { id: "off", label: "Disable reasoning" },
  { id: "skip", label: "Skip (keep current)" },
];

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
