import { confirm, isCancel, password, select, text } from "@clack/prompts";
import { upsertAuthProfileWithLock } from "../../agents/auth-profiles.js";
import { normalizeProviderId } from "../../agents/model-selection.js";
import { logConfigUpdated } from "../../config/logging.js";
import { applyAuthProfileConfig } from "../../plugins/provider-auth-helpers.js";
import { getGlobalCredentialPoolManager, maskApiKey } from "../../providers/credential-pool.js";
import { writeRuntimeJson, type RuntimeEnv } from "../../runtime.js";
import { loadModelsConfig } from "../models/load-config.js";
import { modelsRemoveCommand } from "../models/remove.js";
import { updateConfig } from "../models/shared.js";
import {
  listAllUnifiedCredentials,
  removeUnifiedCredentialEntry,
  resetUnifiedCredentialCooldown,
  type UnifiedCredentialEntry,
} from "./sources.js";
import { resolveAuthTargetScope } from "./target-agent.js";

export type KnownAuthProvider = {
  id: string;
  name: string;
  docsUrl: string;
  keyPrefix?: string;
};

export const KNOWN_AUTH_PROVIDERS: readonly KnownAuthProvider[] = [
  { id: "openrouter", name: "OpenRouter", docsUrl: "https://openrouter.ai/keys", keyPrefix: "sk-or-" },
  { id: "openai", name: "OpenAI", docsUrl: "https://platform.openai.com/api-keys", keyPrefix: "sk-" },
  { id: "anthropic", name: "Anthropic", docsUrl: "https://console.anthropic.com/settings/keys", keyPrefix: "sk-ant-" },
  { id: "google", name: "Google AI (Gemini)", docsUrl: "https://aistudio.google.com/apikey", keyPrefix: "AIza" },
  { id: "groq", name: "Groq", docsUrl: "https://console.groq.com/keys", keyPrefix: "gsk_" },
  { id: "deepseek", name: "DeepSeek", docsUrl: "https://platform.deepseek.com/api-keys", keyPrefix: "sk-" },
  { id: "mistral", name: "Mistral AI", docsUrl: "https://console.mistral.ai/api-keys" },
  { id: "xai", name: "xAI (Grok)", docsUrl: "https://console.x.ai" },
  { id: "moonshot", name: "Moonshot (Kimi)", docsUrl: "https://platform.moonshot.ai" },
  { id: "together", name: "Together AI", docsUrl: "https://api.together.xyz/settings/api-keys" },
  { id: "perplexity", name: "Perplexity", docsUrl: "https://www.perplexity.ai/settings/api" },
  { id: "cerebras", name: "Cerebras", docsUrl: "https://cloud.cerebras.ai" },
];

function providerDisplayName(providerId: string): string {
  const norm = normalizeProviderId(providerId);
  return KNOWN_AUTH_PROVIDERS.find((p) => p.id === norm)?.name ?? providerId;
}

function formatEntryStatusIcon(entry: UnifiedCredentialEntry): string {
  if (entry.status === "disabled") {
    return "✗";
  }
  if (entry.status === "cooldown" || entry.status === "shadowed") {
    return "⚠";
  }
  return "✓";
}

function formatEntryLine(
  entry: UnifiedCredentialEntry,
  index: number,
  opts: { verbose?: boolean; showAgent?: boolean },
): string {
  const icon = formatEntryStatusIcon(entry);
  const name = providerDisplayName(entry.provider);
  const agentTag = opts.showAgent && entry.agentId ? ` [agent: ${entry.agentId}]` : "";
  const base = `  #${index}  ${icon} ${name} (${entry.maskedPreview}) — ${entry.statusText}${agentTag}`;
  if (!opts.verbose) {
    return base;
  }
  return `${base}\n       id=${entry.id}  source=${entry.sourceDetail}  writable=${entry.writable}`;
}

export async function authListCommand(
  opts: {
    provider?: string;
    agent?: string;
    json?: boolean;
    verbose?: boolean;
    env?: NodeJS.ProcessEnv;
  },
  runtime: RuntimeEnv,
): Promise<UnifiedCredentialEntry[]> {
  const cfg = await loadModelsConfig({ commandName: "auth list", runtime });
  const targets = await resolveAuthTargetScope(cfg, {
    agent: opts.agent,
    mode: "read",
  });
  const entries = listAllUnifiedCredentials({
    cfg,
    targets,
    providerFilter: opts.provider,
    env: opts.env,
  });

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agents: targets.map((t) => t.agentId),
      provider: opts.provider?.trim() ? normalizeProviderId(opts.provider) : null,
      credentials: entries.map((e, i) => ({
        index: i + 1,
        id: e.id,
        provider: e.provider,
        agentId: e.agentId ?? null,
        source: e.source,
        sourceDetail: e.sourceDetail,
        credentialType: e.credentialType,
        maskedPreview: e.maskedPreview,
        label: e.label,
        writable: e.writable,
        isEffective: e.isEffective,
        shadowedBy: e.shadowedBy ?? null,
        status: e.status,
        statusText: e.statusText,
        cooldownUntil: e.cooldownUntil ?? null,
        disabledUntil: e.disabledUntil ?? null,
        disabledReason: e.disabledReason ?? null,
      })),
    });
    return entries;
  }

  runtime.log("\nAPI Keys & Provider Credentials");
  if (entries.length === 0) {
    runtime.log("  No credentials configured yet.");
    runtime.log("  Run `coreblow auth add` (or `coreblow auth`) to add an API key.\n");
    return entries;
  }

  const showAgent = targets.length > 1;
  entries.forEach((entry, idx) => {
    runtime.log(formatEntryLine(entry, idx + 1, { verbose: opts.verbose, showAgent }));
  });
  runtime.log("");
  return entries;
}

export async function authAddCommand(
  opts: {
    provider?: string;
    apiKey?: string;
    profileId?: string;
    agent?: string;
    isTTY?: boolean;
    offerModelPicker?: boolean;
    onPickModel?: (provider: string) => Promise<void>;
  },
  runtime: RuntimeEnv,
): Promise<{ profileId: string; provider: string } | null> {
  const cfg = await loadModelsConfig({ commandName: "auth add", runtime });
  const interactive = opts.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const targets = await resolveAuthTargetScope(cfg, {
    agent: opts.agent,
    mode: "mutation",
    isTTY: interactive,
  });
  if (targets.length === 0) {
    runtime.log("Cancelled.");
    return null;
  }
  const target = targets[0];

  let rawProvider = opts.provider?.trim();
  if (!rawProvider) {
    if (!interactive) {
      throw new Error("Missing provider id. Usage: coreblow auth add <provider> <api-key>");
    }
    const customProviders = Object.keys(cfg.models?.providers ?? {}).filter(
      (id) => !KNOWN_AUTH_PROVIDERS.some((p) => p.id === normalizeProviderId(id)),
    );
    const picked = await select({
      message: "Choose a provider to add an API key for",
      options: [
        ...KNOWN_AUTH_PROVIDERS.map((p) => ({
          value: p.id,
          label: p.name,
          hint: p.docsUrl,
        })),
        ...customProviders.map((id) => ({
          value: id,
          label: `${id} (configured custom provider)`,
        })),
        { value: "__custom__", label: "Other / custom provider id..." },
      ],
    });
    if (isCancel(picked)) {
      runtime.log("Cancelled.");
      return null;
    }
    if (String(picked) === "__custom__") {
      const typed = await text({
        message: "Enter provider id (e.g. custom, fireworks, siliconflow)",
        validate: (v) => (v?.trim() ? undefined : "Provider id is required"),
      });
      if (isCancel(typed)) {
        runtime.log("Cancelled.");
        return null;
      }
      rawProvider = String(typed).trim();
    } else {
      rawProvider = String(picked);
    }
  }

  const provider = normalizeProviderId(rawProvider);
  const knownMeta = KNOWN_AUTH_PROVIDERS.find((p) => p.id === provider);

  let apiKey = opts.apiKey?.trim();
  if (!apiKey) {
    if (!interactive) {
      throw new Error(`Missing API key for "${provider}". Pass it as an argument or run interactively.`);
    }
    if (knownMeta?.docsUrl) {
      runtime.log(`Get your ${knownMeta.name} key at: ${knownMeta.docsUrl}`);
    }
    const entered = await password({
      message: `Paste your ${providerDisplayName(provider)} API key`,
      validate: (v) => (v?.trim() ? undefined : "API key cannot be empty"),
    });
    if (isCancel(entered)) {
      runtime.log("Cancelled.");
      return null;
    }
    apiKey = String(entered).trim();
  }

  if (knownMeta?.keyPrefix && !apiKey.startsWith(knownMeta.keyPrefix)) {
    runtime.log(
      `Note: Key does not start with expected prefix "${knownMeta.keyPrefix}". Saving anyway.`,
    );
  }

  const profileId = opts.profileId?.trim() || `${provider}:default`;
  const savedStore = await upsertAuthProfileWithLock({
    profileId,
    credential: {
      type: "api_key",
      provider,
      key: apiKey,
    },
    agentDir: target.agentDir,
  });

  if (!savedStore) {
    throw new Error(`Failed to save credential to auth-profiles.json for agent "${target.agentId}".`);
  }

  await updateConfig((current) =>
    applyAuthProfileConfig(current, {
      profileId,
      provider,
      mode: "api_key",
    }),
  );

  logConfigUpdated(runtime);
  runtime.log(
    `Saved ${providerDisplayName(provider)} API key (${maskApiKey(apiKey)}) as ${profileId} [agent: ${target.agentId}].`,
  );

  // Warn if a stale or disabled key in CredentialPoolManager might shadow this key in ReAct engine.
  try {
    const poolKeys = getGlobalCredentialPoolManager().getMaskedPools().pools[provider] ?? [];
    if (poolKeys.length > 0) {
      const hasStale = poolKeys.some(
        (k) => !k.enabled || Boolean(k.disabledReason) || Boolean(k.cooldownUntilMs),
      );
      if (hasStale) {
        runtime.log(
          `Note: ${providerDisplayName(provider)} also has a disabled/cooled-down key in the credential pool. Run \`coreblow auth remove pool:${poolKeys[0]?.id}\` or \`coreblow auth reset ${provider}\` if needed.`,
        );
      }
    }
  } catch {
    // Non-fatal check
  }

  // Beginner-friendly continuation: offer to immediately pick an active model from this provider.
  if (interactive && opts.offerModelPicker !== false && opts.onPickModel) {
    const pickNow = await confirm({
      message: `Select an active model from ${providerDisplayName(provider)} now?`,
      initialValue: true,
    });
    if (!isCancel(pickNow) && pickNow) {
      await opts.onPickModel(provider);
    }
  }

  return { profileId, provider };
}

function matchRemovalTargets(
  entries: readonly UnifiedCredentialEntry[],
  rawTarget: string,
  interactive: boolean,
): { matched: UnifiedCredentialEntry[]; error?: string } {
  const target = rawTarget.trim();
  if (!target) {
    return { matched: [] };
  }

  // #index selector is only allowed in interactive TTY sessions
  if (/^#?\d+$/.test(target)) {
    if (!interactive) {
      return {
        matched: [],
        error: `Numeric index "${target}" is only allowed in interactive mode. Use a stable id (e.g. openrouter:default, config:custom, pool:<id>) in non-interactive mode.`,
      };
    }
    const idx = Number.parseInt(target.replace(/^#/, ""), 10);
    if (!Number.isFinite(idx) || idx < 1 || idx > entries.length) {
      return {
        matched: [],
        error: `Index #${idx} is out of range (1..${entries.length}).`,
      };
    }
    return { matched: [entries[idx - 1]] };
  }

  // 1. Exact unified ID or raw profile/pool/env ID
  const exact = entries.filter(
    (e) =>
      e.id === target ||
      e.rawProfileId === target ||
      e.rawPoolKeyId === target ||
      e.rawEnvVar === target,
  );
  if (exact.length > 0) {
    return { matched: exact };
  }

  // 2. Provider name match -> all entries for that provider
  const normProvider = normalizeProviderId(target);
  const byProvider = entries.filter(
    (e) =>
      normalizeProviderId(e.provider) === normProvider ||
      e.provider.toLowerCase() === target.toLowerCase(),
  );
  if (byProvider.length > 0) {
    return { matched: byProvider };
  }

  return {
    matched: [],
    error: `No credential found matching "${target}". Run \`coreblow auth list\` to see saved credentials.`,
  };
}

export async function authRemoveCommand(
  opts: {
    target?: string;
    agent?: string;
    yes?: boolean;
    purgeProvider?: boolean;
    isTTY?: boolean;
    env?: NodeJS.ProcessEnv;
  },
  runtime: RuntimeEnv,
): Promise<{ removedCount: number; affectedProviders: string[] }> {
  const cfg = await loadModelsConfig({ commandName: "auth remove", runtime });
  const interactive = opts.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const targets = await resolveAuthTargetScope(cfg, {
    agent: opts.agent,
    mode: "mutation",
    isTTY: interactive,
  });
  if (targets.length === 0) {
    runtime.log("Cancelled.");
    return { removedCount: 0, affectedProviders: [] };
  }

  const allEntries = listAllUnifiedCredentials({
    cfg,
    targets,
    env: opts.env,
  });

  if (allEntries.length === 0) {
    runtime.log("No credentials configured.");
    return { removedCount: 0, affectedProviders: [] };
  }

  let selectedEntries: UnifiedCredentialEntry[] = [];
  let purgeProvider = Boolean(opts.purgeProvider);

  if (opts.target?.trim()) {
    const { matched, error } = matchRemovalTargets(allEntries, opts.target, interactive);
    if (error) {
      throw new Error(error);
    }
    selectedEntries = matched;
  } else {
    if (!interactive) {
      throw new Error(
        "Missing target in non-interactive mode. Pass a profile id, credential id, or provider name with --yes.",
      );
    }
    const picked = await select({
      message: "Select a credential to remove",
      options: allEntries.map((entry, idx) => ({
        value: entry.id,
        label: `#${idx + 1} ${providerDisplayName(entry.provider)} (${entry.maskedPreview})`,
        hint: entry.writable ? `${entry.statusText} · ${entry.sourceDetail}` : `Read-only · ${entry.sourceDetail}`,
      })),
    });
    if (isCancel(picked)) {
      runtime.log("Cancelled.");
      return { removedCount: 0, affectedProviders: [] };
    }
    const found = allEntries.find((e) => e.id === String(picked));
    if (found) {
      selectedEntries = [found];
    }
  }

  if (selectedEntries.length === 0) {
    return { removedCount: 0, affectedProviders: [] };
  }

  // Friendly choice when removing a custom config provider interactively
  const hasCustomConfig = selectedEntries.some((e) => e.source === "config");
  if (hasCustomConfig && opts.purgeProvider === undefined && interactive && !opts.yes) {
    const mode = await select({
      message: "This is a custom provider in coreblow.json. What would you like to remove?",
      options: [
        {
          value: "key-only",
          label: "Remove API key only",
          hint: "Keeps the provider base URL and model definitions",
        },
        {
          value: "purge-provider",
          label: "Remove provider and all its models",
          hint: "Deletes the entire models.providers.<id> entry",
        },
      ],
    });
    if (isCancel(mode)) {
      runtime.log("Cancelled.");
      return { removedCount: 0, affectedProviders: [] };
    }
    purgeProvider = String(mode) === "purge-provider";
  }

  const writableEntries = selectedEntries.filter((e) => e.writable);
  const readOnlyEntries = selectedEntries.filter((e) => !e.writable);

  if (writableEntries.length > 0 && !opts.yes) {
    if (!interactive) {
      throw new Error(
        `Refusing to remove ${writableEntries.map((e) => e.id).join(", ")} without confirmation. Pass --yes.`,
      );
    }
    const summary =
      writableEntries.length === 1
        ? `${providerDisplayName(writableEntries[0].provider)} (${writableEntries[0].maskedPreview})`
        : `${writableEntries.length} credentials for ${providerDisplayName(writableEntries[0].provider)}`;
    const proceed = await confirm({
      message: `Remove ${summary}?`,
      initialValue: false,
    });
    if (isCancel(proceed) || !proceed) {
      runtime.log("Cancelled.");
      return { removedCount: 0, affectedProviders: [] };
    }
  }

  let removedCount = 0;
  const affectedProviders = new Set<string>();

  for (const entry of [...writableEntries, ...readOnlyEntries]) {
    const res = await removeUnifiedCredentialEntry({
      entry,
      purgeProvider,
      env: opts.env,
    });
    if (res.removed) {
      removedCount += 1;
      affectedProviders.add(normalizeProviderId(entry.provider));
    }
    for (const line of res.cleaned) {
      runtime.log(`✓ ${line}`);
    }
    for (const hint of res.hints) {
      runtime.log(`! ${hint}`);
    }
  }

  // Post-remove resolvability check: warn if provider is STILL active from another source!
  if (affectedProviders.size > 0) {
    const refreshedCfg = await loadModelsConfig({ commandName: "auth remove", runtime });
    const remaining = listAllUnifiedCredentials({
      cfg: refreshedCfg,
      targets,
      env: opts.env,
    });
    for (const provider of affectedProviders) {
      const stillActive = remaining.filter(
        (e) => normalizeProviderId(e.provider) === provider && e.isEffective,
      );
      if (stillActive.length > 0) {
        const active = stillActive[0];
        runtime.log(
          `Warning: ${providerDisplayName(provider)} is still resolvable from ${active.sourceDetail} (${active.maskedPreview}).`,
        );
      }
    }
  }

  return { removedCount, affectedProviders: [...affectedProviders] };
}

export async function authResetCommand(
  opts: { target?: string; agent?: string; isTTY?: boolean },
  runtime: RuntimeEnv,
): Promise<{ resetCount: number }> {
  const cfg = await loadModelsConfig({ commandName: "auth reset", runtime });
  const interactive = opts.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const targets = await resolveAuthTargetScope(cfg, {
    agent: opts.agent,
    mode: "mutation",
    isTTY: interactive,
  });
  if (targets.length === 0) {
    runtime.log("Cancelled.");
    return { resetCount: 0 };
  }

  const allEntries = listAllUnifiedCredentials({ cfg, targets });
  const resettable = allEntries.filter((e) => e.source === "profile" || e.source === "pool");

  if (resettable.length === 0) {
    runtime.log("No saved profiles or pooled credentials to reset.");
    return { resetCount: 0 };
  }

  let toReset: UnifiedCredentialEntry[] = [];
  if (opts.target?.trim()) {
    const { matched, error } = matchRemovalTargets(resettable, opts.target, interactive);
    if (error) {
      throw new Error(error);
    }
    toReset = matched;
  } else if (interactive) {
    const cooledDown = resettable.filter((e) => e.status === "cooldown" || e.status === "disabled");
    const candidates = cooledDown.length > 0 ? cooledDown : resettable;
    const picked = await select({
      message: "Reset cooldown / rate-limit state for which credential?",
      options: [
        { value: "__all__", label: `Reset all (${candidates.length} credentials)` },
        ...candidates.map((e) => ({
          value: e.id,
          label: `${providerDisplayName(e.provider)} (${e.maskedPreview})`,
          hint: e.statusText,
        })),
      ],
    });
    if (isCancel(picked)) {
      runtime.log("Cancelled.");
      return { resetCount: 0 };
    }
    toReset =
      String(picked) === "__all__"
        ? candidates
        : candidates.filter((e) => e.id === String(picked));
  } else {
    toReset = resettable;
  }

  const { resetCount, details } = await resetUnifiedCredentialCooldown({ entries: toReset });
  if (resetCount === 0) {
    runtime.log("No cooldowns needed resetting.");
    return { resetCount: 0 };
  }
  for (const line of details) {
    runtime.log(`✓ ${line}`);
  }
  return { resetCount };
}

export async function authInteractiveMenuCommand(
  opts: {
    agent?: string;
    onPickModel?: (provider: string) => Promise<void>;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  await authListCommand({ agent: opts.agent }, runtime);

  const action = await select({
    message: "What would you like to do?",
    options: [
      { value: "add", label: "Add or update an API key", hint: "Save key and optionally pick a model" },
      { value: "remove", label: "Remove an API key or custom provider", hint: "Clean up unused or expired keys" },
      { value: "reset", label: "Reset rate-limit / cooldown", hint: "Clear temporary 429 or billing pauses" },
      { value: "remove-model", label: "Remove a saved model, fallback, or alias", hint: "Clean up model list" },
      { value: "exit", label: "Exit" },
    ],
  });

  if (isCancel(action) || action === "exit") {
    return;
  }

  switch (String(action)) {
    case "add":
      await authAddCommand(
        { agent: opts.agent, offerModelPicker: true, onPickModel: opts.onPickModel },
        runtime,
      );
      return;
    case "remove":
      await authRemoveCommand({ agent: opts.agent }, runtime);
      return;
    case "reset":
      await authResetCommand({ agent: opts.agent }, runtime);
      return;
    case "remove-model":
      await modelsRemoveCommand({}, runtime);
      return;
  }
}
