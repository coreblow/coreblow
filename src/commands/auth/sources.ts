import { isDeepStrictEqual } from "node:util";
import {
  clearAuthProfileCooldown,
  ensureAuthProfileStore,
  ensureAuthProfileStoreWithoutExternalProfiles,
  removeAuthProfileWithLock,
  resolveAuthProfileDisplayLabel,
  type AuthProfileCredential,
  type ProfileUsageStats,
} from "../../agents/auth-profiles.js";
import { PROVIDER_ENV_API_KEY_CANDIDATES } from "../../agents/model-auth-env-vars.js";
import { normalizeProviderId } from "../../agents/model-selection.js";
import {
  readConfigFileSnapshot,
  writeConfigFile,
  type CoreBlowConfig,
} from "../../config/config.js";
import { resolveCoreBlowScopedEnv } from "../../config/state-env.js";
import { coerceSecretRef } from "../../config/types.secrets.js";
import { getShellEnvAppliedKeys } from "../../infra/shell-env.js";
import {
  configReferencesAuthProfile,
  removeAuthProfileConfig,
} from "../../plugins/provider-auth-helpers.js";
import {
  getGlobalCredentialPoolManager,
  maskApiKey,
} from "../../providers/credential-pool.js";
import { updateConfig } from "../models/shared.js";
import type { AuthTargetAgent } from "./target-agent.js";

export type CredentialSourceKind =
  | "profile"
  | "config"
  | "root-providers"
  | "pool"
  | "env"
  | "external-cli";

export type UnifiedCredentialStatus = "active" | "shadowed" | "cooldown" | "disabled" | "external";

export type UnifiedCredentialEntry = {
  id: string;
  provider: string;
  agentId?: string;
  agentDir?: string;
  source: CredentialSourceKind;
  sourceDetail: string;
  credentialType: "api_key" | "oauth" | "token" | "secret_ref";
  maskedPreview: string;
  label: string;
  writable: boolean;
  isEffective: boolean;
  shadowedBy?: string;
  status: UnifiedCredentialStatus;
  statusText: string;
  cooldownUntil?: string;
  disabledUntil?: string;
  disabledReason?: string;
  rawProfileId?: string;
  rawPoolKeyId?: string;
  rawEnvVar?: string;
  envInConfigVars?: boolean;
};

export type RemoveCredentialResult = {
  removed: boolean;
  cleaned: string[];
  hints: string[];
};

const SOURCE_PRECEDENCE: Readonly<Record<CredentialSourceKind, number>> = {
  profile: 1,
  env: 2,
  config: 3,
  pool: 4,
  "root-providers": 5,
  "external-cli": 6,
};

function formatSecretRefPreview(value: unknown): string | null {
  const ref = coerceSecretRef(value);
  if (!ref) {
    return null;
  }
  return `ref:${ref.source}:${ref.id}`;
}

function formatMaskedSecret(value: unknown): string {
  const refPreview = formatSecretRefPreview(value);
  if (refPreview) {
    return refPreview;
  }
  if (typeof value === "string" && value.trim()) {
    return maskApiKey(value.trim());
  }
  return "configured";
}

function describeCredentialPreview(cred: AuthProfileCredential): {
  credentialType: UnifiedCredentialEntry["credentialType"];
  maskedPreview: string;
} {
  if (cred.type === "api_key") {
    const refPreview = formatSecretRefPreview(cred.keyRef);
    if (refPreview) {
      return { credentialType: "secret_ref", maskedPreview: refPreview };
    }
    return {
      credentialType: "api_key",
      maskedPreview: cred.key ? maskApiKey(cred.key) : "api-key",
    };
  }
  if (cred.type === "token") {
    const refPreview = formatSecretRefPreview(cred.tokenRef);
    if (refPreview) {
      return { credentialType: "secret_ref", maskedPreview: refPreview };
    }
    return {
      credentialType: "token",
      maskedPreview: cred.token ? maskApiKey(cred.token) : "token",
    };
  }
  return {
    credentialType: "oauth",
    maskedPreview: cred.email ? `oauth (${cred.email})` : "oauth",
  };
}

function formatRemainingMinutes(untilMs: number, now: number): string {
  const mins = Math.max(1, Math.ceil((untilMs - now) / 60_000));
  if (mins >= 60) {
    const hours = Math.ceil(mins / 60);
    return `~${hours}h`;
  }
  return `~${mins}m`;
}

function resolveUsageWindow(
  usage: ProfileUsageStats | undefined,
  now: number,
): {
  cooldownUntil?: string;
  disabledUntil?: string;
  disabledReason?: string;
  isUnusable: boolean;
  status: UnifiedCredentialStatus;
  statusText: string;
} {
  const disabledUntilMs =
    typeof usage?.disabledUntil === "number" && usage.disabledUntil > now
      ? usage.disabledUntil
      : undefined;
  const cooldownUntilMs =
    typeof usage?.cooldownUntil === "number" && usage.cooldownUntil > now
      ? usage.cooldownUntil
      : undefined;

  if (disabledUntilMs) {
    const reason = usage?.disabledReason ?? "disabled";
    const label =
      reason === "billing"
        ? `Insufficient balance / billing pause (${formatRemainingMinutes(disabledUntilMs, now)})`
        : `Disabled (${reason}, ${formatRemainingMinutes(disabledUntilMs, now)})`;
    return {
      disabledUntil: new Date(disabledUntilMs).toISOString(),
      disabledReason: reason,
      isUnusable: true,
      status: "disabled",
      statusText: label,
    };
  }

  if (cooldownUntilMs) {
    return {
      cooldownUntil: new Date(cooldownUntilMs).toISOString(),
      isUnusable: true,
      status: "cooldown",
      statusText: `Rate-limit cooldown (${formatRemainingMinutes(cooldownUntilMs, now)})`,
    };
  }

  return {
    isUnusable: false,
    status: "active",
    statusText: "Active",
  };
}

function friendlySourceLabel(entry: UnifiedCredentialEntry): string {
  switch (entry.source) {
    case "profile":
      return `Saved profile (${entry.rawProfileId ?? entry.label})`;
    case "config":
      return `Custom provider config (${entry.provider})`;
    case "root-providers":
      return `Legacy config (providers.${entry.provider})`;
    case "pool":
      return `Credential pool (${entry.label})`;
    case "env":
      return entry.envInConfigVars
        ? `Config env (${entry.rawEnvVar ?? entry.label})`
        : `Environment (${entry.rawEnvVar ?? entry.label})`;
    case "external-cli":
      return `External CLI (${entry.rawProfileId ?? entry.label})`;
  }
}

export function listAllUnifiedCredentials(params: {
  cfg: CoreBlowConfig;
  targets: readonly AuthTargetAgent[];
  providerFilter?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}): UnifiedCredentialEntry[] {
  const now = params.now ?? Date.now();
  const env = resolveCoreBlowScopedEnv({ explicitEnv: params.env, cfg: params.cfg });
  const normalizedFilter = params.providerFilter?.trim()
    ? normalizeProviderId(params.providerFilter)
    : undefined;
  const matchesFilter = (provider: string) => {
    if (!normalizedFilter) {
      return true;
    }
    const norm = normalizeProviderId(provider);
    if (normalizedFilter === "openai") {
      return norm === "openai" || norm === "openai-codex";
    }
    return norm === normalizedFilter;
  };

  const entries: UnifiedCredentialEntry[] = [];

  // 1 & 6. Auth profiles (persisted vs external-cli) per target agent
  for (const target of params.targets) {
    const persisted = ensureAuthProfileStoreWithoutExternalProfiles(target.agentDir);
    const fullStore = ensureAuthProfileStore(target.agentDir, { allowKeychainPrompt: false });
    const persistedIds = new Set(Object.keys(persisted.profiles));

    for (const [profileId, cred] of Object.entries(fullStore.profiles)) {
      const provider = normalizeProviderId(cred.provider);
      if (!matchesFilter(provider)) {
        continue;
      }
      const isPersisted = persistedIds.has(profileId);
      const { credentialType, maskedPreview } = describeCredentialPreview(cred);
      const usage = fullStore.usageStats?.[profileId];
      const window = resolveUsageWindow(usage, now);
      const displayLabel = resolveAuthProfileDisplayLabel({
        cfg: params.cfg,
        store: fullStore,
        profileId,
      });

      entries.push({
        id: isPersisted ? `profile:${profileId}` : `external-cli:${profileId}`,
        provider,
        agentId: target.agentId,
        agentDir: target.agentDir,
        source: isPersisted ? "profile" : "external-cli",
        sourceDetail: isPersisted ? "auth-profiles.json" : "external CLI credentials",
        credentialType,
        maskedPreview,
        label: displayLabel,
        writable: isPersisted,
        isEffective: false,
        status: isPersisted ? window.status : "external",
        statusText: isPersisted ? window.statusText : "External CLI login",
        ...(window.cooldownUntil ? { cooldownUntil: window.cooldownUntil } : {}),
        ...(window.disabledUntil ? { disabledUntil: window.disabledUntil } : {}),
        ...(window.disabledReason ? { disabledReason: window.disabledReason } : {}),
        rawProfileId: profileId,
      });
    }
  }

  // 2. Custom / configured providers in models.providers.<id>.apiKey
  const modelProviders = params.cfg.models?.providers ?? {};
  for (const [rawProviderId, providerCfg] of Object.entries(modelProviders)) {
    if (!providerCfg || providerCfg.apiKey === undefined) {
      continue;
    }
    const provider = normalizeProviderId(rawProviderId);
    if (!matchesFilter(provider)) {
      continue;
    }
    const refPreview = formatSecretRefPreview(providerCfg.apiKey);
    entries.push({
      id: `config:${rawProviderId}`,
      provider: rawProviderId,
      source: "config",
      sourceDetail: `models.providers.${rawProviderId}.apiKey`,
      credentialType: refPreview ? "secret_ref" : "api_key",
      maskedPreview: formatMaskedSecret(providerCfg.apiKey),
      label: rawProviderId,
      writable: true,
      isEffective: false,
      status: "active",
      statusText: "Active",
    });
  }

  // 3. Legacy invalid root providers.<id>.apiKey (if still present before doctor migration)
  const rawRootProviders = (params.cfg as Record<string, unknown>).providers;
  if (rawRootProviders && typeof rawRootProviders === "object" && !Array.isArray(rawRootProviders)) {
    for (const [rawProviderId, entry] of Object.entries(rawRootProviders as Record<string, unknown>)) {
      const apiKey =
        entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).apiKey === "string"
          ? ((entry as Record<string, unknown>).apiKey as string).trim()
          : "";
      if (!apiKey) {
        continue;
      }
      const provider = normalizeProviderId(rawProviderId);
      if (!matchesFilter(provider)) {
        continue;
      }
      entries.push({
        id: `root-providers:${rawProviderId}`,
        provider,
        source: "root-providers",
        sourceDetail: `providers.${rawProviderId}.apiKey (legacy invalid root key)`,
        credentialType: "api_key",
        maskedPreview: maskApiKey(apiKey),
        label: `${rawProviderId} (legacy)`,
        writable: true,
        isEffective: false,
        status: "active",
        statusText: "Legacy config (run doctor or remove)",
      });
    }
  }

  // 4. CredentialPoolManager (independent store used by Gateway HTTP API, TUI PoolModal, ReAct engine)
  try {
    const maskedPools = getGlobalCredentialPoolManager().getMaskedPools().pools;
    for (const [rawProviderId, keys] of Object.entries(maskedPools)) {
      const provider = normalizeProviderId(rawProviderId);
      if (!matchesFilter(provider)) {
        continue;
      }
      for (const cred of keys) {
        const disabledUntilMs =
          typeof cred.disabledUntilMs === "number" && cred.disabledUntilMs > now
            ? cred.disabledUntilMs
            : undefined;
        const cooldownUntilMs =
          typeof cred.cooldownUntilMs === "number" && cred.cooldownUntilMs > now
            ? cred.cooldownUntilMs
            : undefined;

        let status: UnifiedCredentialStatus = "active";
        let statusText = "Active";
        if (!cred.enabled) {
          status = "disabled";
          statusText = "Disabled in pool";
        } else if (disabledUntilMs) {
          status = "disabled";
          statusText =
            cred.disabledReason === "billing"
              ? `Insufficient balance (${formatRemainingMinutes(disabledUntilMs, now)})`
              : `Disabled (${formatRemainingMinutes(disabledUntilMs, now)})`;
        } else if (cooldownUntilMs) {
          status = "cooldown";
          statusText = `Rate-limit cooldown (${formatRemainingMinutes(cooldownUntilMs, now)})`;
        }

        entries.push({
          id: `pool:${cred.id}`,
          provider,
          source: "pool",
          sourceDetail: "credential-pools.json",
          credentialType: "api_key",
          maskedPreview: cred.apiKey,
          label: cred.label || cred.id,
          writable: true,
          isEffective: false,
          status,
          statusText,
          ...(cooldownUntilMs ? { cooldownUntil: new Date(cooldownUntilMs).toISOString() } : {}),
          ...(disabledUntilMs ? { disabledUntil: new Date(disabledUntilMs).toISOString() } : {}),
          ...(cred.disabledReason ? { disabledReason: cred.disabledReason } : {}),
          rawPoolKeyId: cred.id,
        });
      }
    }
  } catch {
    // Pool read errors should never break auth listing.
  }

  // 5. Environment variables (shell env + coreblow.json env.vars)
  // Deduplicate by envVar name so shared fallback env vars (e.g. perplexity falling back to
  // OPENROUTER_API_KEY) do not appear twice in the unfiltered list.
  const configEnvVars = params.cfg.env?.vars ?? {};
  const shellApplied = new Set(getShellEnvAppliedKeys());
  const seenEnvVars = new Set<string>();
  const envEntriesToScan: Array<[string, readonly string[]]> = Object.entries(
    PROVIDER_ENV_API_KEY_CANDIDATES,
  );

  const collectEnvEntry = (providerId: string, envVar: string) => {
    const dedupeKey = normalizedFilter ? `${providerId}:${envVar}` : envVar;
    if (seenEnvVars.has(dedupeKey)) {
      return;
    }
    const configVal = typeof configEnvVars[envVar] === "string" ? configEnvVars[envVar].trim() : "";
    const processVal = typeof env[envVar] === "string" ? env[envVar].trim() : "";
    const effectiveVal = processVal || configVal;
    if (!effectiveVal) {
      return;
    }
    seenEnvVars.add(dedupeKey);
    const inConfig = Boolean(configVal);
    const inShell = Boolean(processVal) && (!inConfig || shellApplied.has(envVar));
    entries.push({
      id: `env:${envVar}`,
      provider: providerId,
      source: "env",
      sourceDetail: inConfig && !inShell ? `env.vars.${envVar}` : `env: ${envVar}`,
      credentialType: "api_key",
      maskedPreview: maskApiKey(effectiveVal),
      label: envVar,
      writable: inConfig,
      isEffective: false,
      status: "active",
      statusText: inConfig && !inShell ? "Active (config env)" : "Active (environment)",
      rawEnvVar: envVar,
      envInConfigVars: inConfig,
    });
  };

  // Pass 1: primary env var per provider (candidates[0]) claims canonical ownership first.
  for (const [providerId, candidates] of envEntriesToScan) {
    if (!matchesFilter(providerId) || candidates.length === 0) {
      continue;
    }
    collectEnvEntry(providerId, candidates[0]);
  }
  // Pass 2: secondary/fallback env vars (only added if not already claimed by a primary owner).
  for (const [providerId, candidates] of envEntriesToScan) {
    if (!matchesFilter(providerId) || candidates.length <= 1) {
      continue;
    }
    for (const envVar of candidates.slice(1)) {
      collectEnvEntry(providerId, envVar);
    }
  }

  // Compute effective key vs shadowed status per normalized provider
  const byProvider = new Map<string, UnifiedCredentialEntry[]>();
  for (const entry of entries) {
    const key = normalizeProviderId(entry.provider);
    const list = byProvider.get(key) ?? [];
    list.push(entry);
    byProvider.set(key, list);
  }

  for (const group of byProvider.values()) {
    group.sort(
      (a, b) =>
        SOURCE_PRECEDENCE[a.source] - SOURCE_PRECEDENCE[b.source] || a.id.localeCompare(b.id),
    );
    const winner =
      group.find((e) => e.status === "active" || e.status === "external") ?? group[0];
    if (!winner) {
      continue;
    }
    winner.isEffective = true;
    const winnerLabel = friendlySourceLabel(winner);
    for (const entry of group) {
      if (entry === winner) {
        continue;
      }
      if (entry.status === "active" || entry.status === "external") {
        entry.status = "shadowed";
        entry.shadowedBy = winnerLabel;
        entry.statusText = `Backup (shadowed by ${winnerLabel})`;
      }
    }
  }

  return entries.toSorted(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      SOURCE_PRECEDENCE[a.source] - SOURCE_PRECEDENCE[b.source] ||
      a.id.localeCompare(b.id),
  );
}

export async function removeUnifiedCredentialEntry(params: {
  entry: UnifiedCredentialEntry;
  purgeProvider?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<RemoveCredentialResult> {
  const { entry } = params;
  const env = params.env ?? process.env;
  const cleaned: string[] = [];
  const hints: string[] = [];

  if (entry.source === "external-cli") {
    hints.push(
      `Skipped ${entry.id}: external CLI login is managed outside CoreBlow and cannot be deleted here.`,
    );
    return { removed: false, cleaned, hints };
  }

  if (entry.source === "profile" && entry.rawProfileId) {
    const profileId = entry.rawProfileId;
    const beforeSnap = await readConfigFileSnapshot();
    const shouldCleanConfig =
      beforeSnap.valid && configReferencesAuthProfile(beforeSnap.config, profileId);
    let afterConfig: CoreBlowConfig | undefined;

    if (shouldCleanConfig) {
      afterConfig = await updateConfig((cfg) => removeAuthProfileConfig(cfg, [profileId]));
    }

    const removal = await removeAuthProfileWithLock({
      profileId,
      agentDir: entry.agentDir,
    });

    if (!removal.removed) {
      // Roll back config cleanup only if no concurrent writer changed config since our write.
      if (shouldCleanConfig && afterConfig) {
        const latestSnap = await readConfigFileSnapshot();
        if (latestSnap.valid && isDeepStrictEqual(latestSnap.config, afterConfig)) {
          await writeConfigFile(beforeSnap.config);
        }
      }
      hints.push(`Profile "${profileId}" was not found in persisted auth-profiles.json.`);
      return { removed: false, cleaned, hints };
    }

    cleaned.push(`Removed saved profile ${profileId} (${entry.provider})`);
    if (shouldCleanConfig) {
      cleaned.push(`Cleaned auth.profiles/auth.order references for ${profileId} in coreblow.json`);
    }
    if (entry.credentialType === "secret_ref") {
      hints.push(
        `Note: ${profileId} referenced an external secret (${entry.maskedPreview}); the external secret itself was not deleted.`,
      );
    }
    return { removed: true, cleaned, hints };
  }

  if (entry.source === "config") {
    const providerKey = entry.provider;
    await updateConfig((cfg) => {
      const providers = { ...cfg.models?.providers };
      const existing = providers[providerKey];
      if (!existing) {
        return cfg;
      }
      if (params.purgeProvider) {
        delete providers[providerKey];
      } else {
        const nextEntry = { ...existing };
        delete nextEntry.apiKey;
        providers[providerKey] = nextEntry;
      }
      const nextModels = { ...cfg.models };
      if (Object.keys(providers).length > 0) {
        nextModels.providers = providers;
      } else {
        delete nextModels.providers;
      }
      return {
        ...cfg,
        models: nextModels,
      };
    });

    if (params.purgeProvider) {
      cleaned.push(`Removed custom provider "${providerKey}" and its model definitions from coreblow.json`);
    } else {
      cleaned.push(`Removed API key from models.providers.${providerKey} in coreblow.json`);
    }
    return { removed: true, cleaned, hints };
  }

  if (entry.source === "root-providers") {
    const snapshot = await readConfigFileSnapshot();
    const raw = (snapshot.parsed && typeof snapshot.parsed === "object"
      ? structuredClone(snapshot.parsed)
      : structuredClone(snapshot.config)) as Record<string, unknown>;
    if (raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)) {
      const providersObj = raw.providers as Record<string, unknown>;
      delete providersObj[entry.provider];
      if (Object.keys(providersObj).length === 0) {
        delete raw.providers;
      }
    }
    if (raw.provider === entry.provider) {
      delete raw.provider;
    }
    await writeConfigFile(raw as CoreBlowConfig);
    cleaned.push(`Removed legacy root providers.${entry.provider} from coreblow.json`);
    return { removed: true, cleaned, hints };
  }

  if (entry.source === "pool" && entry.rawPoolKeyId) {
    const ok = getGlobalCredentialPoolManager().removeCredential(entry.rawPoolKeyId);
    if (ok) {
      cleaned.push(`Removed credential pool key ${entry.label} (${entry.provider})`);
    }
    return { removed: ok, cleaned, hints };
  }

  if (entry.source === "env" && entry.rawEnvVar) {
    const envVar = entry.rawEnvVar;
    let removed = false;
    if (entry.envInConfigVars) {
      await updateConfig((cfg) => {
        if (!cfg.env?.vars || !(envVar in cfg.env.vars)) {
          return cfg;
        }
        const nextVars = { ...cfg.env.vars };
        delete nextVars[envVar];
        const nextEnv = { ...cfg.env };
        if (Object.keys(nextVars).length > 0) {
          nextEnv.vars = nextVars;
        } else {
          delete nextEnv.vars;
        }
        return {
          ...cfg,
          env: nextEnv,
        };
      });
      cleaned.push(`Removed env.vars.${envVar} from coreblow.json`);
      removed = true;
    }
    if (typeof env[envVar] === "string" && env[envVar].trim()) {
      hints.push(
        `${envVar} is still set in your shell environment. Run \`unset ${envVar}\` (or remove it from your shell profile / launchd plist).`,
      );
    }
    return { removed, cleaned, hints };
  }

  return { removed: false, cleaned, hints };
}

export async function resetUnifiedCredentialCooldown(params: {
  entries: readonly UnifiedCredentialEntry[];
}): Promise<{ resetCount: number; details: string[] }> {
  let resetCount = 0;
  const details: string[] = [];

  for (const entry of params.entries) {
    if (entry.source === "profile" && entry.rawProfileId) {
      const store = ensureAuthProfileStoreWithoutExternalProfiles(entry.agentDir);
      if (store.profiles[entry.rawProfileId]) {
        await clearAuthProfileCooldown({
          store,
          profileId: entry.rawProfileId,
          agentDir: entry.agentDir,
        });
        resetCount += 1;
        details.push(`Reset cooldown for ${entry.rawProfileId} (${entry.provider})`);
      }
      continue;
    }

    if (entry.source === "pool" && entry.rawPoolKeyId) {
      getGlobalCredentialPoolManager().resetCooldown(entry.rawPoolKeyId);
      resetCount += 1;
      details.push(`Reset pool cooldown for ${entry.label} (${entry.provider})`);
    }
  }

  return { resetCount, details };
}
