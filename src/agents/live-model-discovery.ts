import { KNOWN_AUTH_PROVIDERS } from "../commands/auth/known-providers.js";
import { loadConfig, type CoreBlowConfig } from "../config/config.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { resolveCoreBlowScopedEnv } from "../config/state-env.js";
import { CURATED_MODELS_BY_PROVIDER } from "../tui/ink/first-run-wizard-data.js";
import { splitModelRef } from "../tui/ink/model-picker-utils.js";
import type { TuiModelChoice } from "../tui/tui-backend.js";
import { loadPersistedAuthProfileStore } from "./auth-profiles/persisted.js";

export const ACTIONABLE_MODEL_GUIDANCE =
  "Run `coreblow model` to select an active model or `coreblow onboard` to configure a provider.";

export type LiveProviderGroup = {
  id: string;
  label: string;
  source: string;
  models: TuiModelChoice[];
};

export type LiveModelDiscoveryResult = {
  providers: LiveProviderGroup[];
  models: TuiModelChoice[];
  ollamaReachable: boolean;
};

export type DefaultModelReadiness = {
  ready: boolean;
  activeModel: string | null;
  provider: string | null;
  reason?: string;
  guidance: string;
  suggestedModels: TuiModelChoice[];
};

const CLOUD_PROVIDER_ENV_KEYS: ReadonlyArray<{
  provider: string;
  label: string;
  envKeys: ReadonlyArray<string>;
  defaultModels: ReadonlyArray<{ id: string; name: string; reasoning?: boolean }>;
}> = [
  {
    provider: "anthropic",
    label: "Anthropic API",
    envKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
    defaultModels: [
      { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true },
      { id: "anthropic/claude-sonnet-4-20250514", name: "Claude Sonnet 4", reasoning: true },
      { id: "anthropic/claude-3-5-haiku-latest", name: "Claude 3.5 Haiku" },
    ],
  },
  {
    provider: "openai",
    label: "OpenAI API",
    envKeys: ["OPENAI_API_KEY"],
    defaultModels: [
      { id: "openai/gpt-4o", name: "GPT-4o" },
      { id: "openai/gpt-4o-mini", name: "GPT-4o Mini" },
      { id: "openai/o3-mini", name: "o3-mini (Reasoning)", reasoning: true },
    ],
  },
  {
    provider: "google",
    label: "Google Gemini API",
    envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    defaultModels: [
      { id: "google/gemini-2.5-flash", name: "Gemini 2.5 Flash", reasoning: true },
      { id: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro", reasoning: true },
    ],
  },
  {
    provider: "openrouter",
    label: "OpenRouter API",
    envKeys: ["OPENROUTER_API_KEY"],
    defaultModels: [
      {
        id: "openrouter/anthropic/claude-sonnet-4",
        name: "Claude Sonnet 4 (OpenRouter)",
        reasoning: true,
      },
      { id: "openrouter/deepseek/deepseek-r1", name: "DeepSeek R1 (OpenRouter)", reasoning: true },
    ],
  },
  {
    provider: "groq",
    label: "Groq API",
    envKeys: ["GROQ_API_KEY"],
    defaultModels: [{ id: "groq/llama-3.3-70b-versatile", name: "Llama 3.3 70B (Groq)" }],
  },
  {
    provider: "deepseek",
    label: "DeepSeek API",
    envKeys: ["DEEPSEEK_API_KEY"],
    defaultModels: [
      { id: "deepseek/deepseek-chat", name: "DeepSeek Chat" },
      { id: "deepseek/deepseek-reasoner", name: "DeepSeek R1", reasoning: true },
    ],
  },
  {
    provider: "mistral",
    label: "Mistral API",
    envKeys: ["MISTRAL_API_KEY"],
    defaultModels: [{ id: "mistral/mistral-large-latest", name: "Mistral Large" }],
  },
  {
    provider: "xai",
    label: "xAI API",
    envKeys: ["XAI_API_KEY"],
    defaultModels: [{ id: "xai/grok-3-mini", name: "Grok 3 Mini" }],
  },
];

function resolveOllamaBaseUrl(cfg: CoreBlowConfig, env: NodeJS.ProcessEnv): string {
  const configured = cfg.models?.providers?.ollama?.baseUrl?.trim();
  const fromEnv = env.OLLAMA_HOST?.trim() || env.OLLAMA_BASE_URL?.trim();
  const raw = configured || fromEnv || "http://127.0.0.1:11434";
  const normalized =
    raw.startsWith("http://") || raw.startsWith("https://") ? raw : `http://${raw}`;
  return normalized.replace(/\/+$/, "").replace(/\/v1$/, "");
}

async function probeLocalOllamaModels(params: {
  baseUrl: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
}): Promise<{ reachable: boolean; models: TuiModelChoice[] }> {
  try {
    const budgetMs = Math.min(3000, Math.max(200, params.timeoutMs));
    const res = await params.fetchFn(`${params.baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(budgetMs),
    });
    if (!res.ok) {
      return { reachable: false, models: [] };
    }
    const payload = (await res.json()) as {
      models?: Array<{ name?: string; model?: string; details?: { parameter_size?: string } }>;
    };
    const items = Array.isArray(payload.models) ? payload.models : [];
    const seen = new Set<string>();
    const models: TuiModelChoice[] = [];
    for (const item of items) {
      const rawName = (item.name ?? item.model ?? "").trim();
      if (!rawName) {
        continue;
      }
      const id = rawName.startsWith("ollama/") ? rawName : `ollama/${rawName}`;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      const paramHint = item.details?.parameter_size ? ` (${item.details.parameter_size})` : "";
      models.push({
        id,
        name: `${rawName}${paramHint}`,
        provider: "ollama",
      });
    }
    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  }
}

function getAuthProfileProviders(agentDir?: string): Set<string> {
  const activeProviders = new Set<string>();
  try {
    const store = loadPersistedAuthProfileStore(agentDir);
    for (const cred of Object.values(store?.profiles ?? {})) {
      if (cred?.provider?.trim()) {
        activeProviders.add(cred.provider.trim().toLowerCase());
      }
    }
  } catch {
    // Best-effort auth profile inspection
  }
  return activeProviders;
}

function normalizeProviderLookup(provider: string): string {
  const lower = provider.trim().toLowerCase();
  if (lower === "gemini") {
    return "google";
  }
  return lower;
}

export async function discoverLiveReadyModels(params?: {
  config?: CoreBlowConfig;
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  fetchFn?: typeof fetch;
  agentDir?: string;
}): Promise<LiveModelDiscoveryResult> {
  const cfg = params?.config ?? loadConfig();
  const env = resolveCoreBlowScopedEnv({ explicitEnv: params?.env, cfg });
  const fetchFn = params?.fetchFn ?? fetch;
  const timeoutMs = params?.probeTimeoutMs ?? 2500;
  // Perform synchronous auth-profile and config resolution before starting the probe timer.
  const authProfileProviders = getAuthProfileProviders(params?.agentDir);
  const ollamaBaseUrl = resolveOllamaBaseUrl(cfg, env);

  const groupMap = new Map<string, LiveProviderGroup>();
  const modelSeen = new Set<string>();

  const ensureGroup = (id: string, label: string, source: string): LiveProviderGroup => {
    const key = id.trim().toLowerCase();
    let group = groupMap.get(key);
    if (!group) {
      group = { id: key, label, source, models: [] };
      groupMap.set(key, group);
    }
    return group;
  };

  const addModel = (group: LiveProviderGroup, choice: TuiModelChoice) => {
    const providerLower = choice.provider.trim().toLowerCase();
    const normalizedId =
      providerLower === "custom"
        ? choice.id.toLowerCase().startsWith("custom/")
          ? choice.id
          : `custom/${choice.id}`
        : choice.id.includes("/")
          ? choice.id
          : `${choice.provider}/${choice.id}`;
    if (modelSeen.has(normalizedId)) {
      return;
    }
    modelSeen.add(normalizedId);
    group.models.push({ ...choice, id: normalizedId });
  };

  // 1. Live local Ollama probe (short timeout <= 2000ms; silent fallback if stopped)
  const ollamaProbe = await probeLocalOllamaModels({
    baseUrl: ollamaBaseUrl,
    timeoutMs,
    fetchFn,
  });
  if (ollamaProbe.reachable && ollamaProbe.models.length > 0) {
    const group = ensureGroup("ollama", "Ollama (local)", ollamaBaseUrl);
    for (const model of ollamaProbe.models) {
      addModel(group, model);
    }
  }

  // 2. Configured custom / explicit providers in coreblow.json
  const configuredProviders = cfg.models?.providers ?? {};
  for (const [providerId, providerCfg] of Object.entries(configuredProviders)) {
    const hasKey = typeof providerCfg?.apiKey === "string" && providerCfg.apiKey.trim().length > 0;
    const hasBaseUrl =
      typeof providerCfg?.baseUrl === "string" && providerCfg.baseUrl.trim().length > 0;
    const explicitModels = Array.isArray(providerCfg?.models) ? providerCfg.models : [];
    if (!hasKey && !hasBaseUrl && explicitModels.length === 0) {
      continue;
    }
    if (
      providerId.toLowerCase() === "ollama" &&
      !ollamaProbe.reachable &&
      explicitModels.length === 0
    ) {
      continue;
    }
    const label =
      providerId.toLowerCase() === "ollama"
        ? "Ollama (local)"
        : hasBaseUrl && !hasKey
          ? `${providerId} (custom endpoint)`
          : `${providerId} (configured)`;
    const source = providerCfg?.baseUrl?.trim() || "coreblow.json";
    const group = ensureGroup(providerId, label, source);
    for (const model of explicitModels) {
      const rawModelId = model?.id?.trim();
      if (rawModelId) {
        const prefixedId =
          providerId.toLowerCase() === "custom"
            ? rawModelId.toLowerCase().startsWith("custom/")
              ? rawModelId
              : `custom/${rawModelId}`
            : rawModelId.includes("/")
              ? rawModelId
              : `${providerId}/${rawModelId}`;
        addModel(group, {
          id: prefixedId,
          name: model.name ?? model.id,
          provider: providerId,
          contextWindow: model.contextWindow,
          reasoning: model.reasoning,
        });
      }
    }
  }

  // 3. Cloud providers with active env API keys or saved auth profiles
  const coveredCloudProviders = new Set<string>();
  for (const spec of CLOUD_PROVIDER_ENV_KEYS) {
    coveredCloudProviders.add(spec.provider);
    const matchedEnvKey = spec.envKeys.find((k) => Boolean(env[k]?.trim()));
    const hasAuthProfile =
      authProfileProviders.has(spec.provider) ||
      authProfileProviders.has(normalizeProviderLookup(spec.provider));
    if (!matchedEnvKey && !hasAuthProfile) {
      continue;
    }
    const source = matchedEnvKey ? `env:${matchedEnvKey}` : "auth-profiles";
    const group = ensureGroup(spec.provider, spec.label, source);
    for (const preset of spec.defaultModels) {
      addModel(group, {
        id: preset.id,
        name: preset.name,
        provider: spec.provider,
        reasoning: preset.reasoning,
      });
    }
  }

  // 3b. All additional bundled providers from canonical KNOWN_AUTH_PROVIDERS (Xiaomi MiMo, Qwen, Z.AI, Fireworks, etc.)
  for (const known of KNOWN_AUTH_PROVIDERS) {
    if (coveredCloudProviders.has(known.id)) {
      continue;
    }
    const matchedEnvKey = known.envVar && env[known.envVar]?.trim() ? known.envVar : undefined;
    const hasAuthProfile =
      authProfileProviders.has(known.id) ||
      authProfileProviders.has(normalizeProviderLookup(known.id));
    if (!matchedEnvKey && !hasAuthProfile) {
      continue;
    }
    const source = matchedEnvKey ? `env:${matchedEnvKey}` : "auth-profiles";
    const group = ensureGroup(known.id, known.name, source);
    if (group.models.length === 0) {
      const defaults = CURATED_MODELS_BY_PROVIDER[known.id] ?? [];
      for (const presetId of defaults) {
        addModel(group, {
          id: presetId,
          name: presetId.startsWith(`${known.id}/`)
            ? presetId.slice(`${known.id}/`.length)
            : presetId,
          provider: known.id,
        });
      }
    }
  }

  // 4. Configured defaults.models entries whose provider is already active
  const activeProviderIds = new Set(groupMap.keys());
  const defaultsModels = cfg.agents?.defaults?.models ?? {};
  for (const [rawKey, entry] of Object.entries(defaultsModels)) {
    const { provider } = splitModelRef(rawKey);
    const normProvider = normalizeProviderLookup(provider);
    if (!activeProviderIds.has(normProvider) && !activeProviderIds.has(provider.toLowerCase())) {
      continue;
    }
    const group = groupMap.get(normProvider) ?? groupMap.get(provider.toLowerCase());
    if (group) {
      const alias = (entry as { alias?: string } | undefined)?.alias;
      addModel(group, {
        id: rawKey,
        name: alias ?? rawKey,
        provider,
      });
    }
  }

  const providers = Array.from(groupMap.values()).filter((g) => g.models.length > 0);
  const models = providers.flatMap((g) => g.models);
  return {
    providers,
    models,
    ollamaReachable: ollamaProbe.reachable,
  };
}

export async function checkDefaultModelReadiness(params?: {
  config?: CoreBlowConfig;
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  fetchFn?: typeof fetch;
  agentDir?: string;
  discovery?: LiveModelDiscoveryResult;
}): Promise<DefaultModelReadiness> {
  const cfg = params?.config ?? loadConfig();
  const env = resolveCoreBlowScopedEnv({ explicitEnv: params?.env, cfg });
  const rawPrimary = resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)?.trim() ?? "";

  const discovery =
    params?.discovery ??
    (await discoverLiveReadyModels({
      config: cfg,
      env,
      probeTimeoutMs: params?.probeTimeoutMs,
      fetchFn: params?.fetchFn,
      agentDir: params?.agentDir,
    }));

  if (!rawPrimary) {
    return {
      ready: false,
      activeModel: null,
      provider: null,
      reason: `No model configured. ${ACTIONABLE_MODEL_GUIDANCE}`,
      guidance: ACTIONABLE_MODEL_GUIDANCE,
      suggestedModels: discovery.models,
    };
  }

  const { provider } = splitModelRef(rawPrimary);
  const normProvider = normalizeProviderLookup(provider);

  if (normProvider === "ollama") {
    const ready =
      discovery.ollamaReachable ||
      Boolean(discovery.providers.find((g) => g.id === "ollama")?.models.length);
    return {
      ready,
      activeModel: rawPrimary,
      provider: normProvider,
      ...(ready ? {} : { reason: "Local Ollama endpoint is not reachable." }),
      guidance: ACTIONABLE_MODEL_GUIDANCE,
      suggestedModels: discovery.models,
    };
  }

  const providerGroup = discovery.providers.find(
    (g) => normalizeProviderLookup(g.id) === normProvider,
  );
  const ready = Boolean(providerGroup);
  return {
    ready,
    activeModel: rawPrimary,
    provider: normProvider,
    ...(ready
      ? {}
      : { reason: `No API key or auth profile configured for provider "${normProvider}".` }),
    guidance: ACTIONABLE_MODEL_GUIDANCE,
    suggestedModels: discovery.models,
  };
}
