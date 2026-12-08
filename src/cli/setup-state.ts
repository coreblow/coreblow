import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  writeConfigFile,
} from "../config/config.js";
import { KNOWN_AUTH_PROVIDERS } from "../commands/auth/known-providers.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveCoreBlowScopedEnv } from "../config/state-env.js";
import type { CoreBlowConfig } from "../config/types.js";
import {
  getGlobalCredentialPoolManager,
  type PooledCredential,
} from "../providers/credential-pool.js";

export type SetupSecurityPreset = "coding-safe" | "strict" | "trusted";
export type SetupThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "adaptive";

export interface ProviderSetupParams {
  provider:
    | "anthropic"
    | "openai"
    | "google"
    | "gemini"
    | "openrouter"
    | "ollama"
    | "custom"
    | "blank"
    | string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  discoveredModels?: string[];
  thinkingDefault?: SetupThinkingLevel;
  theme?: "dark" | "light" | "auto";
  mode?: "basic" | "pro";
  securityPreset?: SetupSecurityPreset;
}

export interface DetectedSetupState {
  configuredProviderIds: Set<string>;
  activeProviderId: string | null;
  activeModel: string | null;
  activeThinkingDefault: SetupThinkingLevel | null;
}

const SECURITY_PRESET_EXEC_CONFIG: Record<
  SetupSecurityPreset,
  { security: "allowlist" | "deny" | "full"; ask: "on-miss" | "always" | "off" }
> = {
  "coding-safe": { security: "allowlist", ask: "on-miss" },
  strict: { security: "deny", ask: "always" },
  trusted: { security: "full", ask: "off" },
};

const PROVIDER_ENV_KEYS: Record<string, string> = {
  ...Object.fromEntries(
    KNOWN_AUTH_PROVIDERS.map((known) => [
      known.id,
      known.envVar ?? `${known.id.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_API_KEY`,
    ]),
  ),
  gemini: "GEMINI_API_KEY",
  ollama: "OLLAMA_HOST",
  custom: "COREBLOW_CUSTOM_API_KEY",
};

/**
 * Normalizes a model identifier entered during onboarding setup.
 * Bare custom model IDs without a provider prefix are prefixed with `custom/`.
 */
export function normalizeSetupModelId(provider: string, rawModel?: string): string | undefined {
  const trimmed = rawModel?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (provider === "custom") {
    if (trimmed === "custom/" || trimmed.startsWith("/")) {
      return undefined;
    }
    return trimmed.startsWith("custom/") ? trimmed : `custom/${trimmed}`;
  }
  if (provider && provider !== "blank" && !trimmed.includes("/")) {
    return `${provider}/${trimmed}`;
  }
  return trimmed;
}

/**
 * Checks if any LLM provider is configured in environment, config, or credential pool.
 */
export function isProviderConfigured(
  env?: NodeJS.ProcessEnv,
  cfg: CoreBlowConfig = loadConfig(),
): boolean {
  const effectiveEnv = env ?? resolveCoreBlowScopedEnv({ cfg });
  // 1. Check environment variables (scoped to CoreBlow state/.env + config by default)
  for (const envKey of Object.values(PROVIDER_ENV_KEYS)) {
    const val = effectiveEnv[envKey]?.trim();
    if (val && val.length > 0) {
      return true;
    }
  }
  if (
    effectiveEnv.GOOGLE_API_KEY?.trim() ||
    effectiveEnv.OLLAMA_BASE_URL?.trim() ||
    effectiveEnv.OPENAI_BASE_URL?.trim() ||
    effectiveEnv.COREBLOW_CUSTOM_BASE_URL?.trim()
  ) {
    return true;
  }

  // 2. Check CoreBlow config
  const providers = cfg.models?.providers ?? {};
  for (const provider of Object.values(providers)) {
    const keyVal = typeof provider?.apiKey === "string" ? provider.apiKey.trim() : "";
    const baseVal = typeof provider?.baseUrl === "string" ? provider.baseUrl.trim() : "";
    if (keyVal || baseVal) {
      return true;
    }
    if (Array.isArray(provider?.models) && provider.models.length > 0) {
      return true;
    }
  }

  // Check if primary agent model is set to a non-empty, non-native string
  const primaryModel = resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model);
  if (
    primaryModel &&
    !primaryModel.includes("coreblow/native") &&
    !primaryModel.includes("native")
  ) {
    return true;
  }

  // 3. Check Credential Pool
  try {
    const pool = getGlobalCredentialPoolManager();
    const maskedPools = pool.getMaskedPools().pools;
    for (const keys of Object.values(maskedPools)) {
      if (keys.some((c) => c.enabled && Boolean(c.apiKey))) {
        return true;
      }
    }
  } catch {
    // Ignore pool read errors
  }

  return false;
}

function normalizeProviderBadgeId(raw: string): string {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "gemini") {
    return "google";
  }
  if (lowered.startsWith("custom-")) {
    return "custom";
  }
  return lowered;
}

/**
 * Detects which providers are configured in CoreBlow-scoped state (.env, coreblow.json,
 * credential pool) and which provider is currently active, without leaking ambient shell keys.
 */
export function detectConfiguredSetupState(
  cfg: CoreBlowConfig = loadConfig(),
  env: NodeJS.ProcessEnv = resolveCoreBlowScopedEnv({ cfg }),
): DetectedSetupState {
  const configuredProviderIds = new Set<string>();

  for (const [providerId, envKey] of Object.entries(PROVIDER_ENV_KEYS)) {
    const val = env[envKey]?.trim();
    if (val && val.length > 0) {
      configuredProviderIds.add(normalizeProviderBadgeId(providerId));
    }
  }
  if (env.GOOGLE_API_KEY?.trim()) {
    configuredProviderIds.add("google");
  }
  if (env.OLLAMA_BASE_URL?.trim()) {
    configuredProviderIds.add("ollama");
  }
  if (env.COREBLOW_CUSTOM_BASE_URL?.trim()) {
    configuredProviderIds.add("custom");
  }

  const providers = cfg.models?.providers ?? {};
  for (const [providerId, provider] of Object.entries(providers)) {
    const keyVal = typeof provider?.apiKey === "string" ? provider.apiKey.trim() : "";
    const baseVal = typeof provider?.baseUrl === "string" ? provider.baseUrl.trim() : "";
    const hasModels = Array.isArray(provider?.models) && provider.models.length > 0;
    if (keyVal || baseVal || hasModels) {
      configuredProviderIds.add(normalizeProviderBadgeId(providerId));
    }
  }

  try {
    const pool = getGlobalCredentialPoolManager();
    const maskedPools = pool.getMaskedPools().pools;
    for (const [providerId, keys] of Object.entries(maskedPools)) {
      if (keys.some((c) => c.enabled && Boolean(c.apiKey))) {
        configuredProviderIds.add(normalizeProviderBadgeId(providerId));
      }
    }
  } catch {
    // Ignore pool read errors
  }

  const rawPrimary = resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)?.trim() || null;
  const activeModel =
    rawPrimary && !rawPrimary.includes("coreblow/native") && rawPrimary !== "native"
      ? rawPrimary
      : null;
  let activeProviderId: string | null = null;
  if (activeModel && activeModel.includes("/")) {
    activeProviderId = normalizeProviderBadgeId(activeModel.split("/")[0] ?? "");
    if (activeProviderId) {
      configuredProviderIds.add(activeProviderId);
    }
  }

  const rawThinking = cfg.agents?.defaults?.thinkingDefault;
  const activeThinkingDefault: SetupThinkingLevel | null =
    rawThinking === "off" ||
    rawThinking === "minimal" ||
    rawThinking === "low" ||
    rawThinking === "medium" ||
    rawThinking === "high" ||
    rawThinking === "xhigh" ||
    rawThinking === "adaptive"
      ? rawThinking
      : null;

  return {
    configuredProviderIds,
    activeProviderId,
    activeModel,
    activeThinkingDefault,
  };
}

function registerModelInAllowlistIfPresent(defaults: Record<string, any>, modelId: string): void {
  const existingAllowlist = defaults.models;
  if (
    existingAllowlist &&
    typeof existingAllowlist === "object" &&
    !Array.isArray(existingAllowlist) &&
    Object.keys(existingAllowlist).length > 0
  ) {
    defaults.models = {
      ...existingAllowlist,
      [modelId]: existingAllowlist[modelId] ?? {},
    };
  }
}

/**
 * Safely mutates persisted CoreBlow configuration via a snapshot-free deep clone
 * and writes it through the canonical validated config writer.
 */
export async function mutatePersistedConfig(
  updater: (draft: Record<string, any>) => void,
): Promise<void> {
  // Always discard in-memory runtime snapshots before reading and cloning so
  // nested edits never mutate runtimeConfigSnapshot in place and produce an empty diff.
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  const nextCfg = structuredClone(loadConfig()) as Record<string, any>;

  if (!nextCfg.models) nextCfg.models = {};
  if (!nextCfg.models.providers) nextCfg.models.providers = {};
  if (!nextCfg.agents) nextCfg.agents = {};
  if (!nextCfg.agents.defaults) nextCfg.agents.defaults = {};

  updater(nextCfg);

  await writeConfigFile(nextCfg as CoreBlowConfig);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
}

/**
 * Persists a default model choice safely from TUI pickers without corrupting
 * existing custom provider entries or mutating runtime config snapshots.
 */
export async function saveDefaultModelConfig(params: { model: string }): Promise<void> {
  const normalizedModel = params.model.trim();
  if (!normalizedModel) {
    throw new Error("Default model cannot be empty.");
  }

  await mutatePersistedConfig((nextCfg) => {
    nextCfg.agents.defaults.model = {
      primary: normalizedModel,
    };
    registerModelInAllowlistIfPresent(nextCfg.agents.defaults, normalizedModel);
  });
}

/**
 * Persists provider credentials to ~/.coreblow/.env with 0600 permissions
 * and updates CoreBlow configuration.
 */
export async function saveProviderSetup(params: ProviderSetupParams): Promise<void> {
  const stateDir = resolveStateDir();
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }

  const isBlankSlate = params.provider === "blank";
  const envPath = path.join(stateDir, ".env");
  const envKey = PROVIDER_ENV_KEYS[params.provider] ?? `${params.provider.toUpperCase()}_API_KEY`;
  const trimmedApiKey = params.apiKey?.trim();
  const trimmedBaseUrl = params.baseUrl?.trim();
  const normalizedModel = isBlankSlate
    ? undefined
    : normalizeSetupModelId(params.provider, params.model);

  // 1. Update ~/.coreblow/.env
  let existingEnv = "";
  if (fs.existsSync(envPath)) {
    try {
      existingEnv = fs.readFileSync(envPath, "utf8");
    } catch {
      existingEnv = "";
    }
  }

  const lines = existingEnv.split("\n").filter((l) => {
    const trimmed = l.trim();
    if (!trimmed || trimmed.startsWith("#")) return true;
    const key = trimmed.split("=")[0]?.trim();
    if (!isBlankSlate && key === envKey) return false;
    if (trimmedBaseUrl && params.provider === "custom" && key === "COREBLOW_CUSTOM_BASE_URL") {
      return false;
    }
    if (params.theme && key === "COREBLOW_THEME") return false;
    if (params.securityPreset && key === "COREBLOW_SECURITY_PRESET") return false;
    return true;
  });

  if (!isBlankSlate) {
    if (params.provider === "ollama") {
      const ollamaHost = trimmedBaseUrl || trimmedApiKey;
      if (ollamaHost) {
        lines.push(`OLLAMA_HOST=${ollamaHost}`);
        process.env.OLLAMA_HOST = ollamaHost;
      }
    } else {
      if (trimmedApiKey) {
        lines.push(`${envKey}=${trimmedApiKey}`);
        process.env[envKey] = trimmedApiKey;
      } else if (params.provider === "custom") {
        delete process.env[envKey];
      }
      if (trimmedBaseUrl && params.provider === "custom") {
        lines.push(`COREBLOW_CUSTOM_BASE_URL=${trimmedBaseUrl}`);
        process.env.COREBLOW_CUSTOM_BASE_URL = trimmedBaseUrl;
      }
    }
  }
  if (params.theme) {
    lines.push(`COREBLOW_THEME=${params.theme}`);
    process.env.COREBLOW_THEME = params.theme;
  }
  if (params.securityPreset) {
    lines.push(`COREBLOW_SECURITY_PRESET=${params.securityPreset}`);
    process.env.COREBLOW_SECURITY_PRESET = params.securityPreset;
  }

  const newEnvContent = lines.filter(Boolean).join("\n") + "\n";
  const tmpEnvPath = path.join(
    stateDir,
    `.env.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    fs.writeFileSync(tmpEnvPath, newEnvContent, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpEnvPath, 0o600);
    fs.renameSync(tmpEnvPath, envPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpEnvPath);
    } catch {
      // Ignore cleanup failures
    }
    throw err;
  }

  // 2. Update CoreBlow Config safely using a snapshot-free deep clone
  await mutatePersistedConfig((nextCfg) => {
    if (!nextCfg.gateway) {
      nextCfg.gateway = {};
    }
    if (!nextCfg.gateway.mode) {
      nextCfg.gateway.mode = "local";
    }

    if (params.securityPreset) {
      const execPolicy = SECURITY_PRESET_EXEC_CONFIG[params.securityPreset];
      if (!nextCfg.tools) {
        nextCfg.tools = {};
      }
      nextCfg.tools.exec = {
        ...nextCfg.tools.exec,
        security: execPolicy.security,
        ask: execPolicy.ask,
      };
    }

    if (isBlankSlate) {
      return;
    }

    if (normalizedModel) {
      nextCfg.agents.defaults.model = {
        primary: normalizedModel,
      };
      registerModelInAllowlistIfPresent(nextCfg.agents.defaults, normalizedModel);
    }

    if (params.thinkingDefault) {
      nextCfg.agents.defaults.thinkingDefault = params.thinkingDefault;
    }

    if (params.provider === "custom") {
      for (const providerKey of Object.keys(nextCfg.models.providers)) {
        if (providerKey.startsWith("custom-") && providerKey !== "custom") {
          delete nextCfg.models.providers[providerKey];
        }
      }
      const existingAllowlist = nextCfg.agents.defaults.models;
      if (
        existingAllowlist &&
        typeof existingAllowlist === "object" &&
        !Array.isArray(existingAllowlist)
      ) {
        for (const modelKey of Object.keys(existingAllowlist)) {
          if (modelKey.startsWith("custom-")) {
            delete existingAllowlist[modelKey];
          }
        }
      }
    }

    const existingProviderConfig = nextCfg.models.providers[params.provider];
    const currentProviderConfig: Record<string, unknown> = {
      ...existingProviderConfig,
    };
    const knownProvider = KNOWN_AUTH_PROVIDERS.find((p) => p.id === params.provider);
    const nativeSdkProviders = new Set(["anthropic", "openai", "google", "openrouter"]);
    const isManagedOpenAiCompatProvider =
      params.provider === "custom" ||
      (Boolean(knownProvider?.apiBaseUrl) &&
        knownProvider?.modelsProtocol === "openai" &&
        !nativeSdkProviders.has(params.provider));

    const effectiveBaseUrl =
      trimmedBaseUrl || (isManagedOpenAiCompatProvider ? knownProvider?.apiBaseUrl : undefined);
    if (effectiveBaseUrl) {
      currentProviderConfig.baseUrl = effectiveBaseUrl;
    }
    if (trimmedApiKey) {
      currentProviderConfig.apiKey = trimmedApiKey;
    }
    if (isManagedOpenAiCompatProvider) {
      currentProviderConfig.api =
        (typeof currentProviderConfig.api === "string" && currentProviderConfig.api.trim()) ||
        "openai-completions";
      const existingModels = Array.isArray(currentProviderConfig.models)
        ? [...(currentProviderConfig.models as Array<{ id?: string; name?: string }>)]
        : [];
      const providerPrefix = `${params.provider}/`;
      const stripProviderPrefix = (raw: string): string => {
        const cleaned = raw.trim();
        return cleaned.startsWith(providerPrefix) ? cleaned.slice(providerPrefix.length) : cleaned;
      };
      const appendModelIfMissing = (raw: string) => {
        const modelId = stripProviderPrefix(raw);
        if (modelId && !existingModels.some((entry) => entry?.id === modelId)) {
          existingModels.push({ id: modelId, name: modelId });
        }
      };
      if (normalizedModel) {
        appendModelIfMissing(normalizedModel);
      }
      if (Array.isArray(params.discoveredModels)) {
        const maxSyncedModels = 50;
        for (const discovered of params.discoveredModels) {
          if (existingModels.length >= maxSyncedModels) {
            break;
          }
          if (typeof discovered === "string" && discovered.trim()) {
            appendModelIfMissing(discovered);
          }
        }
      }
      currentProviderConfig.models = existingModels;
    }
    if (
      typeof currentProviderConfig.baseUrl === "string" &&
      currentProviderConfig.baseUrl.trim().length > 0
    ) {
      if (!Array.isArray(currentProviderConfig.models)) {
        currentProviderConfig.models = [];
      }
      nextCfg.models.providers[params.provider] = currentProviderConfig;
    }
  });

  // 3. Register in CredentialPoolManager
  if (!isBlankSlate && trimmedApiKey && params.provider !== "ollama") {
    try {
      const pool = getGlobalCredentialPoolManager();
      pool.addCredential({
        providerId: params.provider as any,
        label: `${params.provider} Key`,
        apiKey: trimmedApiKey,
        priority: 1,
      });
    } catch {
      // Best-effort
    }
  }
}
