import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  buildPreferredCoreHubSpec,
  createPluginInstallLogger,
  decidePreferredCoreHubFallback,
} from "../../cli/plugins-command-helpers.js";
import { buildNpmInstallRecordFields } from "../../cli/npm-resolution.js";
import { persistPluginInstall } from "../../cli/plugins-install-persist.js";
import { loadConfig, writeConfigFile, type CoreBlowConfig } from "../../config/config.js";
import {
  parseCoreHubPluginSpec,
  searchCoreHubPackages,
  type CoreHubPackageSearchResult,
} from "../../infra/corehub.js";
import { installPluginFromCoreHub } from "../../plugins/corehub.js";
import { enablePluginInConfig } from "../../plugins/enable.js";
import { installPluginFromNpmSpec } from "../../plugins/install.js";
import { clearPluginLoaderCache } from "../../plugins/loader.js";
import {
  clearPluginManifestRegistryCache,
  loadPluginManifestRegistry,
  type PluginManifestRecord,
} from "../../plugins/manifest-registry.js";
import {
  buildPluginInspectReport,
  buildPluginStatusReport,
} from "../../plugins/status.js";
import { setPluginEnabledInConfig } from "../../plugins/toggle-config.js";
import { uninstallPlugin } from "../../plugins/uninstall.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 25;

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function clampSearchLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  return Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.trunc(value)));
}

function collectManifestEnvVars(record?: PluginManifestRecord): string[] {
  if (!record) {
    return [];
  }
  const vars = new Set<string>();
  for (const list of Object.values(record.providerAuthEnvVars ?? {})) {
    for (const key of list) {
      if (key.trim()) {
        vars.add(key.trim());
      }
    }
  }
  for (const list of Object.values(record.channelEnvVars ?? {})) {
    for (const key of list) {
      if (key.trim()) {
        vars.add(key.trim());
      }
    }
  }
  return [...vars].toSorted();
}

function findManifestRecord(
  records: readonly PluginManifestRecord[],
  queryId: string,
): PluginManifestRecord | undefined {
  const trimmed = queryId.trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  const withoutRegistryPrefix = trimmed.startsWith("corehub:")
    ? trimmed.slice("corehub:".length).trim()
    : trimmed;
  const normalized = withoutRegistryPrefix.startsWith("@coreblow/")
    ? withoutRegistryPrefix.slice("@coreblow/".length).trim()
    : withoutRegistryPrefix;
  if (!normalized) {
    return undefined;
  }
  return (
    records.find((record) => record.id.toLowerCase() === normalized) ??
    records.find((record) =>
      record.legacyPluginIds?.some((legacy) => legacy.toLowerCase() === normalized),
    ) ??
    records.find(
      (record) =>
        record.channels.some((ch) => ch.toLowerCase() === normalized) ||
        record.providers.some((provider) => provider.toLowerCase() === normalized),
    )
  );
}

function matchesPluginKind(
  plugin: {
    kind?: string;
    channelIds: string[];
    providerIds: string[];
    speechProviderIds: string[];
    mediaUnderstandingProviderIds: string[];
    imageGenerationProviderIds: string[];
    videoGenerationProviderIds: string[];
    musicGenerationProviderIds?: string[];
    webSearchProviderIds: string[];
    cliBackendIds?: string[];
  },
  kind?: string,
): boolean {
  if (!kind) {
    return true;
  }
  const normalized = kind.trim().toLowerCase();
  if (!normalized || normalized === "all" || normalized === "plugin") {
    return true;
  }
  if (normalized === "channel") {
    return plugin.channelIds.length > 0;
  }
  if (normalized === "provider") {
    return (
      plugin.providerIds.length > 0 ||
      plugin.speechProviderIds.length > 0 ||
      plugin.mediaUnderstandingProviderIds.length > 0 ||
      plugin.imageGenerationProviderIds.length > 0 ||
      plugin.videoGenerationProviderIds.length > 0 ||
      (plugin.musicGenerationProviderIds?.length ?? 0) > 0 ||
      plugin.webSearchProviderIds.length > 0 ||
      (plugin.cliBackendIds?.length ?? 0) > 0
    );
  }
  return plugin.kind?.toLowerCase() === normalized;
}

function buildNextGuidance(params: {
  pluginId: string;
  channels?: readonly string[];
  requiresEnv?: readonly string[];
  restartRequired: boolean;
}): string[] {
  const steps: string[] = [];
  if (params.restartRequired) {
    steps.push("Restart the gateway so the updated plugin configuration takes effect.");
  }
  if (params.pluginId === "whatsapp" || params.channels?.includes("whatsapp")) {
    steps.push(
      'For WhatsApp Web pairing, run whatsapp_login(action="start") and then whatsapp_login(action="wait").',
    );
  }
  if (params.requiresEnv && params.requiresEnv.length > 0) {
    steps.push(`Configure required environment/API keys: ${params.requiresEnv.join(", ")}.`);
  }
  return steps;
}

function refreshPluginCaches(): void {
  clearPluginManifestRegistryCache();
  clearPluginLoaderCache();
}

function loadManifestsForConfig(cfg: CoreBlowConfig): {
  workspaceDir: string;
  records: PluginManifestRecord[];
} {
  const workspaceDir = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
  const registry = loadPluginManifestRegistry({ config: cfg, workspaceDir });
  return { workspaceDir, records: registry.plugins };
}

async function finishExternalPluginInstall(params: {
  cfg: CoreBlowConfig;
  source: "corehub" | "npm";
  pluginId: string;
  pluginKind?: Parameters<typeof persistPluginInstall>[0]["pluginKind"];
  version?: string;
  install: Parameters<typeof persistPluginInstall>[0]["install"];
}) {
  refreshPluginCaches();
  await persistPluginInstall({
    config: params.cfg,
    pluginId: params.pluginId,
    pluginKind: params.pluginKind,
    install: params.install,
  });
  const updatedRecords = loadManifestsForConfig(loadConfig()).records;
  const installedManifest = findManifestRecord(updatedRecords, params.pluginId);
  const requiresEnv = collectManifestEnvVars(installedManifest);
  return {
    ok: true,
    mode: "installed" as const,
    source: params.source,
    pluginId: params.pluginId,
    version: params.version,
    enabled: true,
    channels: installedManifest?.channels ?? [],
    providers: installedManifest?.providers ?? [],
    requiresEnv,
    restartRequired: true,
    next: buildNextGuidance({
      pluginId: params.pluginId,
      channels: installedManifest?.channels,
      requiresEnv,
      restartRequired: true,
    }),
  };
}

function buildCoreHubInstallPayload(
  spec: string,
  result: Extract<Awaited<ReturnType<typeof installPluginFromCoreHub>>, { ok: true }>,
): Parameters<typeof persistPluginInstall>[0]["install"] {
  return {
    source: "corehub",
    spec,
    installPath: result.targetDir,
    version: result.version,
    integrity: result.corehub.integrity,
    resolvedAt: result.corehub.resolvedAt,
    corehubUrl: result.corehub.corehubUrl,
    corehubPackage: result.corehub.corehubPackage,
    corehubFamily: result.corehub.corehubFamily,
    corehubChannel: result.corehub.corehubChannel,
    artifactSha256: result.corehub.artifactSha256,
    artifactSize: result.corehub.artifactSize,
    artifactManifestVerified: result.corehub.artifactManifestVerified,
    artifactManifestSha256: result.corehub.artifactManifestSha256,
    artifactStorageKey: result.corehub.artifactStorageKey,
    publisherHandle: result.corehub.publisherHandle,
    verifiedAt: result.corehub.verifiedAt,
  };
}

export const pluginsHandlers: GatewayRequestHandlers = {
  "plugins.list": ({ params, respond }) => {
    const query = readNonEmptyString(params?.query)?.toLowerCase();
    const kind = readNonEmptyString(params?.kind);
    const cfg = loadConfig();
    const workspaceDir = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
    const report = buildPluginStatusReport({ config: cfg, workspaceDir });
    const manifestById = new Map(
      loadPluginManifestRegistry({ config: cfg, workspaceDir }).plugins.map((record) => [
        record.id,
        record,
      ]),
    );

    const plugins = report.plugins
      .filter((plugin) => matchesPluginKind(plugin, kind))
      .filter((plugin) => {
        if (!query) {
          return true;
        }
        const haystacks = [
          plugin.id,
          plugin.name,
          plugin.description ?? "",
          ...plugin.channelIds,
          ...plugin.providerIds,
        ];
        return haystacks.some((value) => value.toLowerCase().includes(query));
      })
      .map((plugin) => {
        const manifest = manifestById.get(plugin.id);
        return {
          id: plugin.id,
          name: plugin.name,
          description: plugin.description,
          version: plugin.version,
          origin: plugin.origin,
          kind: plugin.kind,
          status: plugin.status,
          enabled: plugin.enabled,
          channels: plugin.channelIds,
          providers: plugin.providerIds,
          tools: plugin.toolNames,
          commands: plugin.commands,
          gatewayMethods: plugin.gatewayMethods,
          requiresEnv: collectManifestEnvVars(manifest),
        };
      });

    respond(
      true,
      {
        plugins,
        total: plugins.length,
        diagnostics: report.diagnostics,
      },
      undefined,
    );
  },

  "plugins.search": async ({ params, respond }) => {
    const query = readNonEmptyString(params?.query);
    if (!query) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "plugins.search requires a non-empty query"),
      );
      return;
    }
    const kind = readNonEmptyString(params?.kind);
    const limit = clampSearchLimit(params?.limit);
    const cfg = loadConfig();
    const workspaceDir = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
    const report = buildPluginStatusReport({ config: cfg, workspaceDir });
    const manifestById = new Map(
      loadPluginManifestRegistry({ config: cfg, workspaceDir }).plugins.map((record) => [
        record.id,
        record,
      ]),
    );
    const lowerQuery = query.toLowerCase();

    const local = report.plugins
      .filter((plugin) => matchesPluginKind(plugin, kind))
      .filter((plugin) => {
        const haystacks = [
          plugin.id,
          plugin.name,
          plugin.description ?? "",
          ...plugin.channelIds,
          ...plugin.providerIds,
        ];
        return haystacks.some((value) => value.toLowerCase().includes(lowerQuery));
      })
      .slice(0, limit)
      .map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        description: plugin.description,
        version: plugin.version,
        origin: plugin.origin,
        kind: plugin.kind,
        enabled: plugin.enabled,
        status: plugin.status,
        channels: plugin.channelIds,
        providers: plugin.providerIds,
        requiresEnv: collectManifestEnvVars(manifestById.get(plugin.id)),
        source: "local" as const,
      }));

    let corehub: CoreHubPackageSearchResult[] = [];
    let corehubError: string | undefined;
    try {
      corehub = await searchCoreHubPackages({ query, limit });
    } catch (error) {
      corehubError = error instanceof Error ? error.message : String(error);
    }

    respond(
      true,
      {
        query,
        local,
        corehub,
        ...(corehubError ? { corehubError } : {}),
      },
      undefined,
    );
  },

  "plugins.inspect": ({ params, respond }) => {
    const id = readNonEmptyString(params?.id);
    if (!id) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "plugins.inspect requires a non-empty id"),
      );
      return;
    }
    const cfg = loadConfig();
    const { workspaceDir, records } = loadManifestsForConfig(cfg);
    const inspect = buildPluginInspectReport({ id, config: cfg, workspaceDir });
    if (!inspect) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `Plugin not found: ${id}`),
      );
      return;
    }
    const manifest = findManifestRecord(records, inspect.plugin.id);
    respond(
      true,
      {
        ...inspect,
        requiresEnv: collectManifestEnvVars(manifest),
        install: cfg.plugins?.installs?.[inspect.plugin.id] ?? null,
      },
      undefined,
    );
  },

  "plugins.install": async ({ params, respond }) => {
    const rawId = readNonEmptyString(params?.id);
    const rawSpec = readNonEmptyString(params?.spec);
    const raw = rawSpec ?? rawId;
    if (!raw) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "plugins.install requires id or spec"),
      );
      return;
    }
    const enable = params?.enable !== false;
    const cfg = loadConfig();
    const { records } = loadManifestsForConfig(cfg);
    const localMatch = findManifestRecord(records, raw);

    // Bundled extensions in extensions/ are already shipped in-package and are
    // metadata-only on CoreHub (download returns 403), so enable them directly.
    if (localMatch && (localMatch.origin === "bundled" || !rawSpec)) {
      let nextConfig = cfg;
      let enabled = localMatch.enabledByDefault === true;
      if (enable) {
        const enableResult = enablePluginInConfig(cfg, localMatch.id);
        nextConfig = enableResult.config;
        enabled = enableResult.enabled;
        if (localMatch.channels.length > 0) {
          nextConfig = setPluginEnabledInConfig(nextConfig, localMatch.id, true);
        }
        await writeConfigFile(nextConfig);
        refreshPluginCaches();
      }
      const requiresEnv = collectManifestEnvVars(localMatch);
      respond(
        true,
        {
          ok: true,
          mode: localMatch.origin === "bundled" ? "bundled-enabled" : "already-installed-enabled",
          pluginId: localMatch.id,
          enabled,
          channels: localMatch.channels,
          providers: localMatch.providers,
          requiresEnv,
          restartRequired: true,
          next: buildNextGuidance({
            pluginId: localMatch.id,
            channels: localMatch.channels,
            requiresEnv,
            restartRequired: true,
          }),
        },
        undefined,
      );
      return;
    }

    const logger = createPluginInstallLogger();
    const corehubSpec = parseCoreHubPluginSpec(raw);
    if (corehubSpec) {
      const result = await installPluginFromCoreHub({ spec: raw, logger });
      if (!result.ok) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, result.error));
        return;
      }
      const payload = await finishExternalPluginInstall({
        cfg,
        source: "corehub",
        pluginId: result.pluginId,
        pluginKind: result.kind,
        version: result.version,
        install: buildCoreHubInstallPayload(raw, result),
      });
      respond(true, payload, undefined);
      return;
    }

    const preferredCoreHubSpec = buildPreferredCoreHubSpec(raw);
    if (preferredCoreHubSpec) {
      const corehubResult = await installPluginFromCoreHub({
        spec: preferredCoreHubSpec,
        logger,
      });
      if (corehubResult.ok) {
        const payload = await finishExternalPluginInstall({
          cfg,
          source: "corehub",
          pluginId: corehubResult.pluginId,
          pluginKind: corehubResult.kind,
          version: corehubResult.version,
          install: buildCoreHubInstallPayload(preferredCoreHubSpec, corehubResult),
        });
        respond(true, payload, undefined);
        return;
      }
      if (decidePreferredCoreHubFallback(corehubResult) !== "fallback_to_npm") {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, corehubResult.error));
        return;
      }
    }

    const npmResult = await installPluginFromNpmSpec({ spec: raw, logger });
    if (!npmResult.ok) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, npmResult.error));
      return;
    }
    const payload = await finishExternalPluginInstall({
      cfg,
      source: "npm",
      pluginId: npmResult.pluginId,
      pluginKind: npmResult.kind,
      version: npmResult.version,
      install: buildNpmInstallRecordFields({
        spec: raw,
        installPath: npmResult.targetDir,
        version: npmResult.version,
        resolution: npmResult.npmResolution,
      }),
    });
    respond(true, payload, undefined);
  },

  "plugins.setEnabled": async ({ params, respond }) => {
    const id = readNonEmptyString(params?.id);
    if (!id || typeof params?.enabled !== "boolean") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "plugins.setEnabled requires a non-empty id and boolean enabled",
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const { records } = loadManifestsForConfig(cfg);
    const manifest = findManifestRecord(records, id);
    const resolvedId = manifest?.id ?? id;
    const nextConfig = setPluginEnabledInConfig(cfg, resolvedId, params.enabled);
    await writeConfigFile(nextConfig);
    refreshPluginCaches();
    const requiresEnv = params.enabled ? collectManifestEnvVars(manifest) : [];
    respond(
      true,
      {
        ok: true,
        pluginId: resolvedId,
        enabled: params.enabled,
        channels: manifest?.channels ?? [],
        providers: manifest?.providers ?? [],
        requiresEnv,
        restartRequired: true,
        next: params.enabled
          ? buildNextGuidance({
              pluginId: resolvedId,
              channels: manifest?.channels,
              requiresEnv,
              restartRequired: true,
            })
          : ["Restart the gateway so the disabled plugin is unloaded."],
      },
      undefined,
    );
  },

  "plugins.uninstall": async ({ params, respond }) => {
    const id = readNonEmptyString(params?.id);
    if (!id) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "plugins.uninstall requires a non-empty id"),
      );
      return;
    }
    const cfg = loadConfig();
    const { records } = loadManifestsForConfig(cfg);
    const manifest = findManifestRecord(records, id);
    const resolvedId = manifest?.id ?? id;
    const hasInstallRecord = Boolean(cfg.plugins?.installs?.[resolvedId]);
    if (manifest?.origin === "bundled" && !hasInstallRecord) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `Cannot physically uninstall bundled plugin "${resolvedId}". Use plugins.setEnabled with enabled: false to disable it instead.`,
        ),
      );
      return;
    }

    const result = await uninstallPlugin({
      config: cfg,
      pluginId: resolvedId,
      channelIds: manifest?.channels,
      deleteFiles: params?.deleteFiles !== false,
    });
    if (!result.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, result.error));
      return;
    }
    await writeConfigFile(result.config);
    refreshPluginCaches();
    respond(
      true,
      {
        ok: true,
        pluginId: result.pluginId,
        actions: result.actions,
        warnings: result.warnings,
        restartRequired: true,
        next: ["Restart the gateway to finish unloading the uninstalled plugin."],
      },
      undefined,
    );
  },
};
