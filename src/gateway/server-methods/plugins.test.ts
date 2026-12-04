import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreBlowConfig } from "../../config/config.js";
import type { CoreHubPackageSearchResult } from "../../infra/corehub.js";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.js";
import type { PluginStatusReport } from "../../plugins/status.js";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn<() => CoreBlowConfig>(() => ({})),
  writeConfigFile: vi.fn(async () => {}),
  buildPluginStatusReport: vi.fn<() => PluginStatusReport>(),
  buildPluginInspectReport: vi.fn(),
  loadPluginManifestRegistry: vi.fn<() => { plugins: PluginManifestRecord[]; diagnostics: [] }>(),
  clearPluginManifestRegistryCache: vi.fn(),
  clearPluginLoaderCache: vi.fn(),
  searchCoreHubPackages: vi.fn<() => Promise<CoreHubPackageSearchResult[]>>(async () => []),
  installPluginFromCoreHub: vi.fn(),
  installPluginFromNpmSpec: vi.fn(),
  persistPluginInstall: vi.fn(async () => ({})),
  uninstallPlugin: vi.fn(),
}));

vi.mock("../../config/config.js", () => ({
  loadConfig: mocks.loadConfig,
  writeConfigFile: mocks.writeConfigFile,
}));

vi.mock("../../agents/agent-scope.js", () => ({
  resolveAgentWorkspaceDir: () => "/tmp/coreblow-workspace",
  resolveDefaultAgentId: () => "default",
}));

vi.mock("../../plugins/status.js", () => ({
  buildPluginStatusReport: mocks.buildPluginStatusReport,
  buildPluginInspectReport: mocks.buildPluginInspectReport,
}));

vi.mock("../../plugins/manifest-registry.js", () => ({
  loadPluginManifestRegistry: mocks.loadPluginManifestRegistry,
  clearPluginManifestRegistryCache: mocks.clearPluginManifestRegistryCache,
}));

vi.mock("../../plugins/loader.js", () => ({
  clearPluginLoaderCache: mocks.clearPluginLoaderCache,
}));

vi.mock("../../infra/corehub.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/corehub.js")>();
  return {
    ...actual,
    searchCoreHubPackages: mocks.searchCoreHubPackages,
  };
});

vi.mock("../../plugins/corehub.js", () => ({
  installPluginFromCoreHub: mocks.installPluginFromCoreHub,
}));

vi.mock("../../plugins/install.js", () => ({
  installPluginFromNpmSpec: mocks.installPluginFromNpmSpec,
}));

vi.mock("../../cli/plugins-install-persist.js", () => ({
  persistPluginInstall: mocks.persistPluginInstall,
}));

vi.mock("../../plugins/uninstall.js", () => ({
  uninstallPlugin: mocks.uninstallPlugin,
}));

import { pluginsHandlers } from "./plugins.js";

function createManifest(overrides: Partial<PluginManifestRecord>): PluginManifestRecord {
  return {
    id: "demo",
    name: "Demo",
    origin: "bundled",
    channels: [],
    providers: [],
    cliBackends: [],
    skills: [],
    hooks: [],
    rootDir: "/app/extensions/demo",
    source: "/app/extensions/demo/index.ts",
    manifestPath: "/app/extensions/demo/coreblow.plugin.json",
    ...overrides,
  };
}

function createStatusPlugin(overrides: Record<string, unknown>) {
  return {
    id: "demo",
    name: "Demo",
    description: "Demo plugin",
    version: "1.0.0",
    origin: "bundled",
    status: "disabled",
    enabled: false,
    channelIds: [],
    providerIds: [],
    speechProviderIds: [],
    mediaUnderstandingProviderIds: [],
    imageGenerationProviderIds: [],
    videoGenerationProviderIds: [],
    musicGenerationProviderIds: [],
    webSearchProviderIds: [],
    cliBackendIds: [],
    toolNames: [],
    commands: [],
    gatewayMethods: [],
    cliCommands: [],
    services: [],
    httpRoutes: 0,
    hookCount: 0,
    configSchema: false,
    source: "/app/extensions/demo/index.ts",
    ...overrides,
  };
}

async function invokeHandler(
  method: keyof typeof pluginsHandlers,
  params: Record<string, unknown> = {},
) {
  let ok = false;
  let payload: unknown;
  let error: unknown;
  await pluginsHandlers[method]({
    req: { type: "req", id: "1", method, params },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond: (resOk, resPayload, resError) => {
      ok = resOk;
      payload = resPayload;
      error = resError;
    },
    context: {} as never,
  });
  return { ok, payload: payload as Record<string, unknown>, error: error as { message?: string } };
}

describe("gateway pluginsHandlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfig.mockReturnValue({});
    mocks.loadPluginManifestRegistry.mockReturnValue({
      plugins: [
        createManifest({
          id: "whatsapp",
          name: "WhatsApp",
          channels: ["whatsapp"],
          origin: "bundled",
        }),
        createManifest({
          id: "anthropic",
          name: "Anthropic",
          providers: ["anthropic"],
          providerAuthEnvVars: { anthropic: ["ANTHROPIC_API_KEY"] },
          origin: "bundled",
        }),
      ],
      diagnostics: [],
    });
    mocks.buildPluginStatusReport.mockReturnValue({
      workspaceDir: "/tmp/coreblow-workspace",
      plugins: [
        createStatusPlugin({
          id: "whatsapp",
          name: "WhatsApp",
          channelIds: ["whatsapp"],
          enabled: false,
          status: "disabled",
        }),
        createStatusPlugin({
          id: "anthropic",
          name: "Anthropic",
          providerIds: ["anthropic"],
          enabled: true,
          status: "loaded",
        }),
      ],
      diagnostics: [],
      channels: [],
      providers: [],
      tools: [],
      hooks: [],
      typedHooks: [],
      commands: [],
      httpRoutes: [],
      gatewayHandlers: {},
      cliRegistrars: [],
      services: [],
      speechProviders: [],
      mediaUnderstandingProviders: [],
      imageGenerationProviders: [],
      videoGenerationProviders: [],
      musicGenerationProviders: [],
      webSearchProviders: [],
    } as unknown as PluginStatusReport);
  });

  it("lists and filters plugins by kind and query", async () => {
    const res = await invokeHandler("plugins.list", { kind: "channel", query: "whats" });
    expect(res.ok).toBe(true);
    expect(res.payload.total).toBe(1);
    const plugins = res.payload.plugins as Array<Record<string, unknown>>;
    expect(plugins[0]?.id).toBe("whatsapp");
  });

  it("searches both local bundled plugins and CoreHub packages", async () => {
    mocks.searchCoreHubPackages.mockResolvedValueOnce([
      {
        score: 0.9,
        package: {
          name: "@community/custom-plugin",
          displayName: "Custom Plugin",
          family: "code-plugin",
          channel: "official",
          isOfficial: false,
          latestVersion: "1.2.0",
          summary: "Extra capability",
          createdAt: 0,
          updatedAt: 0,
        },
      },
    ]);
    const res = await invokeHandler("plugins.search", { query: "anthropic" });
    expect(res.ok).toBe(true);
    expect((res.payload.local as Array<Record<string, unknown>>)[0]?.id).toBe("anthropic");
    expect(
      (res.payload.corehub as Array<{ package: { name: string } }>)[0]?.package.name,
    ).toBe("@community/custom-plugin");
  });

  it("enables bundled plugins directly without calling CoreHub download", async () => {
    const res = await invokeHandler("plugins.install", { id: "whatsapp" });
    expect(res.ok).toBe(true);
    expect(res.payload.mode).toBe("bundled-enabled");
    expect(res.payload.pluginId).toBe("whatsapp");
    expect(res.payload.restartRequired).toBe(true);
    expect(mocks.installPluginFromCoreHub).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(1);
    expect(mocks.clearPluginManifestRegistryCache).toHaveBeenCalledTimes(1);
    expect(mocks.clearPluginLoaderCache).toHaveBeenCalledTimes(1);
  });

  it("normalizes @coreblow/ scoped IDs to bundled plugins without calling CoreHub download", async () => {
    const res = await invokeHandler("plugins.install", { id: "@coreblow/anthropic" });
    expect(res.ok).toBe(true);
    expect(res.payload.mode).toBe("bundled-enabled");
    expect(res.payload.pluginId).toBe("anthropic");
    expect(res.payload.requiresEnv).toEqual(["ANTHROPIC_API_KEY"]);
    expect(mocks.installPluginFromCoreHub).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(1);
  });

  it("installs external CoreHub plugins and persists config", async () => {
    mocks.installPluginFromCoreHub.mockResolvedValueOnce({
      ok: true,
      pluginId: "custom-ext",
      targetDir: "/tmp/extensions/custom-ext",
      version: "1.0.0",
      extensions: ["index.ts"],
      corehub: {
        integrity: "sha256-abc",
        resolvedAt: "2026-12-04T00:00:00Z",
        corehubUrl: "https://coreblow.com/corehub",
        corehubPackage: "@community/custom-ext",
        corehubFamily: "plugin",
        corehubChannel: "stable",
      },
    });
    const res = await invokeHandler("plugins.install", { spec: "corehub:@community/custom-ext" });
    expect(res.ok).toBe(true);
    expect(res.payload.mode).toBe("installed");
    expect(res.payload.source).toBe("corehub");
    expect(res.payload.pluginId).toBe("custom-ext");
    expect(mocks.persistPluginInstall).toHaveBeenCalledTimes(1);
  });

  it("toggles plugin enablement with plugins.setEnabled", async () => {
    const res = await invokeHandler("plugins.setEnabled", { id: "anthropic", enabled: false });
    expect(res.ok).toBe(true);
    expect(res.payload.pluginId).toBe("anthropic");
    expect(res.payload.enabled).toBe(false);
    expect(res.payload.restartRequired).toBe(true);
    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(1);
  });

  it("rejects physical uninstall of bundled plugins", async () => {
    const res = await invokeHandler("plugins.uninstall", { id: "whatsapp" });
    expect(res.ok).toBe(false);
    expect(res.error.message).toContain("bundled");
    expect(mocks.uninstallPlugin).not.toHaveBeenCalled();
  });

  it("uninstalls non-bundled installed plugins", async () => {
    mocks.loadConfig.mockReturnValue({
      plugins: {
        installs: {
          "custom-ext": {
            source: "npm",
            spec: "custom-ext",
            installPath: "/tmp/extensions/custom-ext",
          },
        },
      },
    });
    mocks.uninstallPlugin.mockResolvedValueOnce({
      ok: true,
      config: {},
      pluginId: "custom-ext",
      actions: {
        entry: true,
        install: true,
        allowlist: false,
        loadPath: false,
        memorySlot: false,
        channelConfig: false,
        directory: true,
      },
      warnings: [],
    });
    const res = await invokeHandler("plugins.uninstall", { id: "custom-ext" });
    expect(res.ok).toBe(true);
    expect(res.payload.pluginId).toBe("custom-ext");
    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(1);
  });
});
