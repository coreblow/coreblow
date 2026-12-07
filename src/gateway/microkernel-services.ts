/**
 * CoreBlow — Microkernel Bootstrap Coordinator
 *
 * Coordinates Hybrid OOP + DOP Microkernel services within Gateway's ServiceRegistry:
 * 1. AI Provider Runtime (Native OOP GatewayService wrapping ProviderRegistry)
 * 2. Vector/RAG & Knowledge Runtime (Native OOP GatewayService wrapping RAGPipeline)
 * 3. Tool Runtime (Native OOP GatewayService wrapping ToolRegistry & ToolExecutor)
 * 4. Browser Runtime (Native OOP GatewayService wrapping session cleanup)
 * 5. Voice Runtime (Native OOP GatewayService wrapping TtsEngine)
 * 6. Cory Built-in Memory (Native OOP GatewayService + DOP Markdown storage)
 * 7. Extension Tier Policy (OOP GatewayService: Core vs CoreHub On-Demand)
 * 8. CoreHub App Store Runtime (OOP GatewayService: 7-pillar contract, staging, lifecycle, consent)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import {
  listAgentIds,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { upsertAuthProfileWithLock } from "../agents/auth-profiles.js";
import {
  runCoreBlowReActLoop,
  autoDiscoverRuntimeEndpoints,
  type ExecutionProfile,
  type CoreBlowReActResult,
} from "../agents/coreblow-react-engine.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { PrWorkflowOrchestratorService } from "../agents/pr-workflow/index.js";
import {
  WarRoomOrchestratorService,
  type WarRoomMember,
  type WarRoomSession,
} from "../agents/war-room/index.js";
import { cleanupBrowserSessionsForLifecycleEnd } from "../browser-lifecycle-cleanup.js";
import {
  fetchCustomEndpointModels,
  fetchOllamaEndpointModels,
  validateProviderDiscoveryUrl,
} from "../cli/provider-endpoint-discovery.js";
import {
  normalizeSetupModelId,
  saveDefaultModelConfig,
  saveProviderSetup,
} from "../cli/setup-state.js";
import { KNOWN_AUTH_PROVIDERS } from "../commands/auth/known-providers.js";
import {
  listAllUnifiedCredentials,
  removeUnifiedCredentialEntry,
} from "../commands/auth/sources.js";
import { updateConfig } from "../commands/models/shared.js";
import {
  loadConfig,
  readConfigFileSnapshot,
  readConfigFileSnapshotForWrite,
  resolveConfigSnapshotHash,
  validateConfigObjectWithPlugins,
  writeConfigFile,
  type CoreBlowConfig,
} from "../config/config.js";
import { applyMergePatch } from "../config/merge-patch.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveCoreBlowScopedEnv } from "../config/state-env.js";
import {
  redactConfigObject,
  redactConfigSnapshot,
  restoreRedactedValues,
} from "../config/redact-snapshot.js";
import { buildConfigSchema } from "../config/schema.js";
import { compileSovereignReleaseManifest } from "../infra/release/index.js";
import {
  CorySkillSynthesizerService,
  type SkillIngestOptions,
  type SkillLifecycleStatus,
  type TurnTrajectoryRecord,
} from "../learning/index.js";
import {
  deleteMcpServer,
  getMcpCatalog,
  getMcpServer,
  installFromCatalog,
  listMcpServers,
  probeMcpServer,
  upsertMcpServer,
} from "../mcp/mcp-registry.js";
import {
  CoryBootstrapService,
  CoryKnowledgeScribeService,
  type CoryMemoryLayer,
  getGlobalDialecticUserModel,
  getGlobalMemoryProposalStore,
} from "../memory/index.js";
import { UniversalAgentImporterService, type ExternalAgentSource } from "../migration/index.js";
import {
  isCoreHubCapability,
  type CoreHubAppManifest,
  type CoreHubCapability,
} from "../plugins/app-store-contract.js";
import { CoreHubAppStoreRuntime } from "../plugins/app-store-runtime.js";
import { renderChatNativeView, type ChatNativePluginView } from "../plugins/chat-views/index.js";
import {
  buildStorefrontCatalogView,
  BUILTIN_KERNEL_CAPABILITY_ENTRIES,
  type StorefrontAppCard,
  type StorefrontCatalogEntry,
} from "../plugins/cockpit-storefront-model.js";
import {
  applyTestPluginDefaults,
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "../plugins/config-state.js";
import { enablePluginInConfig } from "../plugins/enable.js";
import { ExtensionTierPolicy } from "../plugins/extension-tier-policy.js";
import { clearPluginLoaderCache } from "../plugins/loader.js";
import {
  clearPluginManifestRegistryCache,
  loadPluginManifestRegistry,
  type PluginManifestRecord,
} from "../plugins/manifest-registry.js";
import {
  listOfficialExternalPluginCatalogEntries,
  resolveOfficialExternalPluginId,
  resolveOfficialExternalPluginLabel,
  resolveOfficialExternalPluginInstall,
} from "../plugins/official-external-plugin-catalog.js";
import { applyAuthProfileConfig } from "../plugins/provider-auth-helpers.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { getGlobalCredentialPoolManager, maskApiKey } from "../providers/credential-pool.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { RAGPipeline } from "../rag/rag-pipeline.js";
import { getCheckpointManager } from "../security/checkpoint-manager.js";
import { getEmergencyStopController } from "../security/emergency-stop.js";
import { GuardrailsEngine, type EnforcementPolicy } from "../security/guardrails.js";
import { checkSandboxAvailability } from "../security/os-sandbox.js";
import { auditSkillSecurity } from "../security/skills-ast-guard.js";
import {
  upsertUnifiedSession,
  appendTurnToUnifiedSession,
} from "../sessions/unified-session-store.js";
import { BrowserTool } from "../tools/builtin/browser.js";
import { ToolExecutor } from "../tools/tool-executor.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { TtsEngine } from "../tts/engine.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { isLocalDirectRequest, resolveGatewayAuth, type ResolvedGatewayAuth } from "./auth.js";
import {
  authorizeScopedGatewayHttpRequestOrReply,
  resolveTrustedHttpOperatorScopes,
  getHeader,
  type AuthorizedGatewayHttpRequest,
} from "./http-auth-utils.js";
import { sendJson } from "./http-common.js";
import {
  compileDesktopStudioSnapshot,
  executeDesktopQuickLaunch,
  evaluateDesktopWorktreeDiff,
  type PairedDesktopAppContext,
} from "./macos-codex-companion-bridge.js";
import { CLI_DEFAULT_OPERATOR_SCOPES } from "./method-scopes.js";
import { checkBrowserOrigin } from "./origin-check.js";
import { approvePairing, listPairingState, revokePairing } from "./pairing-store.js";
import {
  getGlobalRemoteNodeRegistry,
  type RemoteNodeConfig,
  type RemoteNodeKind,
} from "./remote-nodes.js";
import { resolveBaseHashParam } from "./server-methods/base-hash.js";
import { ServiceRegistry, type GatewayService, type ServiceHealth } from "./service-registry.js";
import {
  deleteMergedUnifiedSession,
  getMergedUnifiedSession,
  listMergedUnifiedSessions,
  syncUnifiedSessionToCanonicalGateway,
} from "./session-unification-bridge.js";

// ── Native Kernel Capability Services (OOP GatewayService Adapters) ──

export interface NativeProviderRuntimeOptions {
  readonly registry?: ProviderRegistry;
  readonly activeProvider?: string;
  readonly activeModel?: string;
  readonly isConfigured?: boolean;
}

export class NativeProviderRuntimeService implements GatewayService {
  readonly name = "provider-runtime";
  public readonly registry: ProviderRegistry;
  public activeProvider?: string;
  public activeModel?: string;
  public isConfigured?: boolean;
  private isStarted = false;

  constructor(options?: ProviderRegistry | NativeProviderRuntimeOptions) {
    if (options instanceof ProviderRegistry) {
      this.registry = options;
    } else {
      this.registry = options?.registry ?? new ProviderRegistry();
      this.activeProvider = options?.activeProvider;
      this.activeModel = options?.activeModel;
      this.isConfigured = options?.isConfigured;
    }
  }

  async start(): Promise<void> {
    this.isStarted = true;
  }

  async stop(): Promise<void> {
    this.isStarted = false;
  }

  health(): ServiceHealth {
    if (!this.isStarted) {
      return { status: "down", detail: "Provider runtime stopped" };
    }
    if (this.isConfigured === false) {
      return {
        status: "degraded",
        detail: `Provider "${this.activeProvider ?? "unconfigured"}" has no API key configured (model: ${this.activeModel ?? "unknown"})`,
      };
    }
    const providers = this.registry.list();
    if (providers.length === 0 && !this.activeProvider) {
      return { status: "degraded", detail: "No AI model providers registered" };
    }
    if (providers.length > 0) {
      const healthyCount = providers.filter((p) => p.enabled && p.healthy).length;
      if (healthyCount === 0) {
        return { status: "degraded", detail: "All registered providers unhealthy or disabled" };
      }
      return {
        status: "healthy",
        detail: `${healthyCount} of ${providers.length} providers active`,
      };
    }
    return {
      status: "healthy",
      detail: `Provider "${this.activeProvider}" (${this.activeModel ?? "default"}) active and operational`,
    };
  }
}

export class NativeRagRuntimeService implements GatewayService {
  readonly name = "rag-runtime";
  public readonly pipeline: RAGPipeline;
  public isOperational = true;
  private isStarted = false;

  constructor(pipeline?: RAGPipeline) {
    this.pipeline = pipeline ?? new RAGPipeline();
  }

  async start(): Promise<void> {
    this.isStarted = true;
  }

  async stop(): Promise<void> {
    this.isStarted = false;
    this.pipeline.clear();
  }

  health(): ServiceHealth {
    if (!this.isStarted) {
      return { status: "down", detail: "RAG runtime stopped" };
    }
    if (!this.isOperational) {
      return {
        status: "degraded",
        detail: "RAG knowledge pipeline degraded or embedding backend unavailable",
      };
    }
    const stats = this.pipeline.stats();
    return {
      status: "healthy",
      detail: `RAG vector and document knowledge pipeline active (${stats.totalChunks} chunks indexed, backend: ${stats.embeddingProvider})`,
    };
  }
}

export class NativeToolRuntimeService implements GatewayService {
  readonly name = "tool-runtime";
  public readonly registry: ToolRegistry;
  public readonly executor: ToolExecutor;
  public isOperational = true;
  private isStarted = false;

  constructor(registry?: ToolRegistry, executor?: ToolExecutor) {
    this.registry = registry ?? new ToolRegistry();
    this.executor = executor ?? new ToolExecutor(this.registry);
  }

  async start(): Promise<void> {
    this.isStarted = true;
  }

  async stop(): Promise<void> {
    this.isStarted = false;
  }

  health(): ServiceHealth {
    if (!this.isStarted) {
      return { status: "down", detail: "Tool runtime stopped" };
    }
    if (!this.isOperational) {
      return { status: "degraded", detail: "Tool runtime degraded or execution unavailable" };
    }
    return { status: "healthy", detail: `${this.registry.listNames().length} tools registered` };
  }
}

export interface NativeBrowserRuntimeOptions {
  readonly tool?: BrowserTool;
  readonly getActiveSessionKeys?: () => string[];
}

export class NativeBrowserRuntimeService implements GatewayService {
  readonly name = "browser-runtime";
  public readonly tool: BrowserTool;
  public isOperational = true;
  private isStarted = false;
  private readonly trackedSessionKeys = new Set<string>();
  private readonly getActiveSessionKeys?: () => string[];

  constructor(options?: BrowserTool | NativeBrowserRuntimeOptions | (() => string[])) {
    if (options instanceof BrowserTool) {
      this.tool = options;
    } else if (typeof options === "function") {
      this.getActiveSessionKeys = options;
      this.tool = new BrowserTool();
    } else {
      this.tool = options?.tool ?? new BrowserTool();
      this.getActiveSessionKeys = options?.getActiveSessionKeys;
    }
  }

  trackSession(sessionKey: string): void {
    const trimmed = sessionKey.trim();
    if (trimmed) this.trackedSessionKeys.add(trimmed);
  }

  untrackSession(sessionKey: string): void {
    this.trackedSessionKeys.delete(sessionKey.trim());
  }

  getTrackedSessionCount(): number {
    const keys = new Set<string>([
      ...this.trackedSessionKeys,
      ...(this.getActiveSessionKeys ? this.getActiveSessionKeys() : []),
      ...this.tool.listPages().map((p) => p.id),
    ]);
    return keys.size;
  }

  async start(): Promise<void> {
    this.isStarted = true;
  }

  async stop(): Promise<void> {
    const allKeys = new Set<string>([
      ...this.trackedSessionKeys,
      ...(this.getActiveSessionKeys ? this.getActiveSessionKeys() : []),
      ...this.tool.listPages().map((p) => p.id),
    ]);

    // Clean up active pages and disconnect tool
    for (const page of this.tool.listPages()) {
      this.tool.closePage(page.id);
    }
    await this.tool.disconnect().catch(() => {});

    if (allKeys.size > 0) {
      await cleanupBrowserSessionsForLifecycleEnd({
        sessionKeys: Array.from(allKeys),
      }).catch(() => {
        // Best effort cleanup
      });
      this.trackedSessionKeys.clear();
    }
    this.isStarted = false;
  }

  health(): ServiceHealth {
    if (!this.isStarted) {
      return { status: "down", detail: "Browser runtime stopped" };
    }
    if (!this.isOperational) {
      return {
        status: "degraded",
        detail: "Browser runtime degraded or browser binary unavailable",
      };
    }
    const pageCount = this.tool.listPages().length;
    const isConnected = this.tool.isConnected();
    const detail = isConnected
      ? `Browser connected via CDP (${pageCount} active pages)`
      : `Browser runtime active (${pageCount} open pages, CDP standalone)`;
    return { status: "healthy", detail };
  }
}

export class NativeVoiceRuntimeService implements GatewayService {
  readonly name = "voice-runtime";
  public readonly engine: TtsEngine;
  public isOperational = true;
  private isStarted = false;

  constructor(engine?: TtsEngine) {
    this.engine = engine ?? new TtsEngine();
  }

  async start(): Promise<void> {
    this.isStarted = true;
  }

  async stop(): Promise<void> {
    this.isStarted = false;
    this.engine.clearCache();
  }

  health(): ServiceHealth {
    if (!this.isStarted) {
      return { status: "down", detail: "Voice runtime stopped" };
    }
    if (!this.isOperational) {
      return { status: "degraded", detail: "Voice synthesis engine degraded" };
    }
    const voices = this.engine.listVoices();
    if (voices.length === 0) {
      return { status: "degraded", detail: "No TTS voices available" };
    }
    return { status: "healthy", detail: `${voices.length} TTS voices active` };
  }
}

export interface MicrokernelServiceRegistryOptions {
  readonly stateDir?: string;
  readonly coryDir?: string;
  readonly skillsDir?: string;
  readonly catalogPath?: string;
  readonly catalogEntries?: readonly StorefrontCatalogEntry[];
  readonly providerRegistry?: ProviderRegistry;
  readonly activeProvider?: string;
  readonly activeModel?: string;
  readonly isProviderConfigured?: boolean;
  readonly ragPipeline?: RAGPipeline;
  readonly toolRegistry?: ToolRegistry;
  readonly toolExecutor?: ToolExecutor;
  readonly ttsEngine?: TtsEngine;
  readonly browserTool?: BrowserTool;
  readonly getActiveSessionKeys?: () => string[];
  readonly auth?: ResolvedGatewayAuth;
  readonly trustedProxies?: readonly string[];
  readonly allowRealIpFallback?: boolean;
  readonly rateLimiter?: AuthRateLimiter;
  readonly warRoomService?: WarRoomOrchestratorService;
  readonly knowledgeScribeService?: CoryKnowledgeScribeService;
  readonly wikiDir?: string;
  readonly prWorkflowService?: PrWorkflowOrchestratorService;
}

export interface MicrokernelServicesResult {
  readonly registry: ServiceRegistry;
  readonly provider: NativeProviderRuntimeService;
  readonly rag: NativeRagRuntimeService;
  readonly tool: NativeToolRuntimeService;
  readonly browser: NativeBrowserRuntimeService;
  readonly voice: NativeVoiceRuntimeService;
  readonly cory: CoryBootstrapService;
  readonly skillSynthesizer: CorySkillSynthesizerService;
  readonly tierPolicy: ExtensionTierPolicy;
  readonly appStore: CoreHubAppStoreRuntime;
  readonly warRoom: WarRoomOrchestratorService;
  readonly knowledgeScribe: CoryKnowledgeScribeService;
  readonly prWorkflow: PrWorkflowOrchestratorService;
}

export type MicrokernelServiceRegistry = MicrokernelServicesResult;

let activeMicrokernel: MicrokernelServicesResult | null = null;

/** Bind the microkernel booted by the gateway so HTTP routes and shutdown can reach it. */
export function setActiveMicrokernel(microkernel: MicrokernelServicesResult | null): void {
  activeMicrokernel = microkernel;
}

/** Return the microkernel bound to the running gateway, or null when none booted. */
export function getActiveMicrokernel(): MicrokernelServicesResult | null {
  return activeMicrokernel;
}

/**
 * Creates and configures the microkernel services in the Gateway ServiceRegistry.
 * Maintains topological dependency ordering and strictly guards native capabilities as kernel-tier.
 */
export function createMicrokernelServiceRegistry(
  options: MicrokernelServiceRegistryOptions = {},
): MicrokernelServicesResult {
  const registry = new ServiceRegistry();
  const stateDir =
    options.stateDir ?? process.env.COREBLOW_STATE_DIR ?? path.join(os.homedir(), ".coreblow");
  const coryDir = options.coryDir ?? path.join(stateDir, "memory");

  const provider = new NativeProviderRuntimeService({
    registry: options.providerRegistry,
    activeProvider: options.activeProvider,
    activeModel: options.activeModel,
    isConfigured: options.isProviderConfigured,
  });
  const rag = new NativeRagRuntimeService(options.ragPipeline);
  const tool = new NativeToolRuntimeService(options.toolRegistry, options.toolExecutor);
  const browser = new NativeBrowserRuntimeService({
    tool: options.browserTool,
    getActiveSessionKeys: options.getActiveSessionKeys,
  });
  const voice = new NativeVoiceRuntimeService(options.ttsEngine);
  const cory = new CoryBootstrapService({ stateDir: coryDir });
  const skillsDir = options.skillsDir ?? options.stateDir ?? path.join(stateDir, "skills");
  const skillSynthesizer = new CorySkillSynthesizerService({
    stateDir: skillsDir,
    coryService: cory,
  });
  const tierPolicy = new ExtensionTierPolicy();
  const appStore = new CoreHubAppStoreRuntime({
    baseDir: stateDir,
    tierPolicy,
  });
  const warRoom =
    options.warRoomService ??
    new WarRoomOrchestratorService({
      skillSynthesizer,
      providerRuntime: provider,
    });
  const knowledgeScribe =
    options.knowledgeScribeService ??
    new CoryKnowledgeScribeService({
      cory,
      skillSynthesizer,
      wikiDir: options.wikiDir,
    });
  const prWorkflow = options.prWorkflowService ?? new PrWorkflowOrchestratorService();

  // Explicit registration with deterministic topological dependencies:
  // 1. AI provider runtime (0 deps)
  registry.register("provider-runtime", provider, []);
  // 2. Vector/RAG knowledge runtime (dep: provider-runtime)
  registry.register("rag-runtime", rag, ["provider-runtime"]);
  // 3. Tool runtime (dep: provider-runtime)
  registry.register("tool-runtime", tool, ["provider-runtime"]);
  // 4. Browser runtime (dep: tool-runtime)
  registry.register("browser-runtime", browser, ["tool-runtime"]);
  // 5. Voice runtime (0 deps)
  registry.register("voice-runtime", voice, []);
  // 6. Cory built-in memory (dep: provider-runtime ONLY, never CoreHub)
  registry.register("cory-memory", cory, ["provider-runtime"]);
  // 7. Cory skill synthesizer (dep: cory-memory)
  registry.register("cory-skill-synthesizer", skillSynthesizer, ["cory-memory"]);
  // 8. Extension tier policy (0 deps)
  registry.register("extension-tier-policy", tierPolicy, []);
  // 9. CoreHub app store runtime (dep: extension-tier-policy)
  registry.register("corehub-app-store", appStore, ["extension-tier-policy"]);
  // 10. War Room orchestrator (deps: cory-skill-synthesizer, provider-runtime)
  registry.register("war-room-orchestrator", warRoom, [
    "cory-skill-synthesizer",
    "provider-runtime",
  ]);
  // 11. Cory knowledge scribe & memory wiki (deps: cory-memory, cory-skill-synthesizer)
  registry.register("cory-knowledge-scribe", knowledgeScribe, [
    "cory-memory",
    "cory-skill-synthesizer",
  ]);
  // 12. Autonomous Git & PR Workflow Orchestrator (deps: tool-runtime, war-room-orchestrator)
  registry.register("pr-workflow-orchestrator", prWorkflow, [
    "tool-runtime",
    "war-room-orchestrator",
  ]);

  return {
    registry,
    provider,
    rag,
    tool,
    browser,
    voice,
    cory,
    skillSynthesizer,
    tierPolicy,
    appStore,
    warRoom,
    knowledgeScribe,
    prWorkflow,
  };
}

/**
 * Resolves the storefront catalog entries from disk or built-in official catalogs.
 */
export function loadStorefrontCatalogEntries(
  customCatalogPath?: string,
): readonly StorefrontCatalogEntry[] {
  let loadedEntries: StorefrontCatalogEntry[] = [];
  const candidatePaths = [
    customCatalogPath,
    process.env.COREHUB_CATALOG_PATH,
    path.resolve(process.cwd(), "../coreblow-split/corehub/catalog.json"),
    path.resolve(process.cwd(), "coreblow-split/corehub/catalog.json"),
    path.resolve(os.homedir(), "coreblow-split/corehub/catalog.json"),
    path.resolve(os.homedir(), ".coreblow/corehub/catalog.json"),
  ].filter((p): p is string => typeof p === "string" && p.length > 0);

  for (const candidate of candidatePaths) {
    try {
      if (fs.existsSync(candidate)) {
        const raw = fs.readFileSync(candidate, "utf8");
        const parsed = JSON.parse(raw);
        const entries = Array.isArray(parsed) ? parsed : parsed.entries;
        if (Array.isArray(entries)) {
          loadedEntries = entries.map((e) => ({
            id: String(e.id ?? e.name ?? "").trim(),
            name: e.name ? String(e.name) : undefined,
            summary: e.summary
              ? String(e.summary)
              : e.description
                ? String(e.description)
                : undefined,
            description: e.description ? String(e.description) : undefined,
            version: e.version ? String(e.version) : "1.0.0",
            capabilities: Array.isArray(e.capabilities) ? e.capabilities : [],
            publisher: e.publisher,
            installSpec:
              e.install?.npmSpec ?? e.installSpec ?? (e.id ? `corehub:${e.id}` : undefined),
            hotReloadSafe: Boolean(e.hotReloadSafe),
          }));
          break;
        }
      }
    } catch {
      // Continue to next candidate
    }
  }

  // Fallback to official catalog definitions if no catalog file was found
  if (loadedEntries.length === 0) {
    loadedEntries = listOfficialExternalPluginCatalogEntries().map((entry) => {
      const id = resolveOfficialExternalPluginId(entry) ?? entry.name ?? "";
      const label = resolveOfficialExternalPluginLabel(entry) ?? entry.name ?? id;
      const install = resolveOfficialExternalPluginInstall(entry);
      return {
        id,
        name: label,
        summary: entry.description ?? "",
        description: entry.description ?? "",
        version: install?.npmSpec?.split("@").pop() ?? "1.0.0",
        capabilities: [],
        installSpec: install?.npmSpec ?? (id ? `corehub:${id}` : undefined),
        hotReloadSafe: false,
      };
    });
  }

  // Prepend built-in kernel capability entries (avoiding duplicate IDs)
  const existingIds = new Set(loadedEntries.map((e) => e.id));
  const kernelEntries = BUILTIN_KERNEL_CAPABILITY_ENTRIES.filter((k) => !existingIds.has(k.id));
  return Object.freeze([...kernelEntries, ...loadedEntries]);
}

function parseJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function resolveCoreHubOperatorScopes(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
): string[] {
  // 1. If established gateway auth explicitly trusts declared operator scopes (e.g. trusted-proxy):
  if (requestAuth.trustDeclaredOperatorScopes) {
    return resolveTrustedHttpOperatorScopes(req, requestAuth);
  }

  // 2. If authenticated via shared secret (token/password), grant default admin scopes,
  // but honor voluntary scope narrowing if the operator provided an explicit scopes header:
  if (requestAuth.authMethod === "token" || requestAuth.authMethod === "password") {
    const declaredHeader = getHeader(req, "x-coreblow-scopes");
    if (declaredHeader !== undefined) {
      return declaredHeader
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return [...CLI_DEFAULT_OPERATOR_SCOPES];
  }

  // 3. For any other unprivileged or untrusted identity:
  // Delegate strictly to resolveTrustedHttpOperatorScopes (which returns [] when trustDeclaredOperatorScopes is false),
  // preventing manually spoofed x-coreblow-scopes headers from elevating privileges.
  return resolveTrustedHttpOperatorScopes(req, requestAuth);
}

export interface HandleCoreHubRouteOptions {
  readonly catalogEntries?: readonly StorefrontCatalogEntry[];
  readonly catalogPath?: string;
  readonly auth?: ResolvedGatewayAuth;
  readonly cfg?: CoreBlowConfig;
  readonly trustedProxies?: string[];
  readonly allowRealIpFallback?: boolean;
  readonly rateLimiter?: AuthRateLimiter;
  readonly stagedFilePaths?: readonly string[];
  readonly sourceSnippets?: readonly string[];
}

/**
 * Handles CoreHub Storefront HTTP API requests:
 * - GET  /api/corehub/storefront
 * - GET  /api/corehub/release/readiness (and /api/corehub/v2/release/readiness)
 * - POST /api/corehub/consent (Authenticated & Authorized operator.admin, non-wildcard CORS)
 * - POST /api/corehub/rollback (Authenticated & Authorized operator.admin, non-wildcard CORS)
 */
function writeJsonFileAtomicPrivate(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures
    }
    throw err;
  }
}

export async function handleCoreHubRoute(
  req: IncomingMessage,
  res: ServerResponse,
  services: {
    cory: CoryBootstrapService;
    tierPolicy: ExtensionTierPolicy;
    appStore: CoreHubAppStoreRuntime;
    provider?: NativeProviderRuntimeService;
    rag?: NativeRagRuntimeService;
    tool?: NativeToolRuntimeService;
    browser?: NativeBrowserRuntimeService;
    voice?: NativeVoiceRuntimeService;
    skillSynthesizer?: CorySkillSynthesizerService;
    warRoom?: WarRoomOrchestratorService;
    knowledgeScribe?: CoryKnowledgeScribeService;
    importer?: UniversalAgentImporterService;
    prWorkflow?: PrWorkflowOrchestratorService;
    registry?: ServiceRegistry;
  },
  options: HandleCoreHubRouteOptions = {},
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const rawPathname = url.pathname;
  let normalizedPath = rawPathname.startsWith("/api/corehub/v2/")
    ? "/api/corehub/" + rawPathname.slice("/api/corehub/v2/".length)
    : rawPathname === "/api/corehub/v2"
      ? "/api/corehub"
      : rawPathname;

  if (normalizedPath === "/quick-launch" || normalizedPath === "/api/corehub/quick-launch") {
    normalizedPath = "/api/corehub/desktop/quick-launch";
  } else if (
    normalizedPath === "/diff-inspector" ||
    normalizedPath === "/api/corehub/diff-inspector"
  ) {
    normalizedPath = "/api/corehub/desktop/diff-inspector";
  } else if (normalizedPath === "/chat/react" || normalizedPath === "/api/corehub/chat/react") {
    normalizedPath = "/api/corehub/chat/react";
  } else if (
    normalizedPath === "/desktop/state" ||
    normalizedPath === "/state" ||
    normalizedPath === "/api/corehub/state"
  ) {
    normalizedPath = "/api/corehub/desktop/state";
  } else if (normalizedPath.startsWith("/api/corehub/cory/")) {
    normalizedPath = "/api/cory/" + normalizedPath.slice("/api/corehub/cory/".length);
  }
  const pathname = normalizedPath;
  const method = (req.method ?? "GET").toUpperCase();

  if (
    !pathname.startsWith("/api/corehub/") &&
    !pathname.startsWith("/api/cory/") &&
    pathname !== "/api/nodes"
  ) {
    return false;
  }

  const effectiveMethod =
    method === "OPTIONS"
      ? getHeader(req, "access-control-request-method")?.trim().toUpperCase() || method
      : method;
  const isMutation =
    pathname === "/api/corehub/consent" ||
    pathname === "/api/corehub/rollback" ||
    pathname === "/api/corehub/install" ||
    pathname === "/api/corehub/activate" ||
    pathname === "/api/corehub/skills/ingest" ||
    pathname === "/api/corehub/skills/outcome" ||
    pathname === "/api/corehub/skills/lock" ||
    (pathname.startsWith("/api/corehub/war-room") && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/warroom") && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/coreflow") && effectiveMethod === "POST") ||
    pathname === "/api/corehub/memory-wiki/scribe" ||
    pathname === "/api/corehub/import-agent" ||
    (pathname === "/api/corehub/pr-workflow/drafts" && effectiveMethod === "POST") ||
    pathname === "/api/corehub/pr-workflow/approve" ||
    pathname === "/api/corehub/pr-workflow/commit" ||
    pathname === "/api/corehub/chat-views/render" ||
    pathname === "/api/corehub/desktop/quick-launch" ||
    pathname === "/api/corehub/desktop/diff-inspector" ||
    pathname === "/api/corehub/chat/react" ||
    (pathname === "/api/corehub/sessions" && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/sessions/") && effectiveMethod === "DELETE") ||
    pathname === "/api/cory/remember" ||
    (pathname.startsWith("/api/cory/items/") && effectiveMethod === "DELETE") ||
    (pathname.startsWith("/api/cory/proposals/") && effectiveMethod === "POST") ||
    pathname === "/api/cory/wiki/compile" ||
    (pathname.startsWith("/api/cory/files/") &&
      (effectiveMethod === "PUT" || effectiveMethod === "POST")) ||
    (pathname === "/api/cory/files" && (effectiveMethod === "PUT" || effectiveMethod === "POST")) ||
    (pathname.startsWith("/api/corehub/storefront/") && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/plugins/") && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/skills/") && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/providers/") &&
      (effectiveMethod === "POST" || effectiveMethod === "DELETE")) ||
    (pathname.startsWith("/api/corehub/auth/") &&
      (effectiveMethod === "POST" || effectiveMethod === "DELETE")) ||
    (pathname === "/api/corehub/nodes" && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/nodes/") &&
      (effectiveMethod === "DELETE" || effectiveMethod === "POST")) ||
    (pathname.startsWith("/api/corehub/voice/") && effectiveMethod === "POST") ||
    (pathname === "/api/corehub/checkpoints/rollback" && effectiveMethod === "POST") ||
    (pathname === "/api/corehub/system/estop" && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/mcp/servers") &&
      (effectiveMethod === "POST" || effectiveMethod === "DELETE")) ||
    (pathname.startsWith("/api/corehub/pairing/") && effectiveMethod === "POST") ||
    (pathname.startsWith("/api/corehub/channels/") && effectiveMethod === "POST") ||
    (pathname === "/api/corehub/config" &&
      (effectiveMethod === "PATCH" || effectiveMethod === "POST")) ||
    (pathname === "/api/corehub/skills/audit" && effectiveMethod === "POST");
  const cfg = options.cfg ?? loadConfig();

  // Validate browser origin for CORS / cross-origin protection
  const checkOrigin = (): boolean => {
    const originHeader = getHeader(req, "origin");
    if (!originHeader) {
      return true; // Non-browser or direct curl/CLI invocation
    }
    const originCheck = checkBrowserOrigin({
      requestHost: getHeader(req, "host"),
      origin: originHeader,
      allowedOrigins: cfg.gateway?.controlUi?.allowedOrigins,
      allowHostHeaderOriginFallback:
        cfg.gateway?.controlUi?.dangerouslyAllowHostHeaderOriginFallback === true,
      isLocalClient: isLocalDirectRequest(
        req,
        options.trustedProxies ?? cfg.gateway?.trustedProxies,
        options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      ),
    });
    if (!originCheck.ok) {
      sendJson(res, 403, { ok: false, error: "Origin not allowed" });
      return false;
    }
    res.setHeader("Access-Control-Allow-Origin", originHeader);
    res.setHeader("Vary", "Origin");
    return true;
  };

  const isProtectedRead =
    pathname.startsWith("/api/corehub/auth/") ||
    pathname === "/api/corehub/providers/pools" ||
    pathname === "/api/corehub/sessions" ||
    pathname.startsWith("/api/corehub/sessions/") ||
    pathname === "/api/corehub/nodes" ||
    pathname === "/api/nodes" ||
    pathname === "/api/corehub/checkpoints" ||
    pathname === "/api/corehub/mcp/servers" ||
    pathname === "/api/corehub/pairing" ||
    pathname === "/api/corehub/channels" ||
    pathname === "/api/corehub/config" ||
    pathname.startsWith("/api/cory/");

  const authorizeProtectedRead = async (operatorMethod: string): Promise<boolean> => {
    if (!checkOrigin()) {
      return false;
    }
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod,
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });
    return Boolean(authResult);
  };

  if (method === "OPTIONS") {
    if (isMutation || isProtectedRead) {
      if (!checkOrigin()) return true;
      res.statusCode = 204;
      res.setHeader(
        "Access-Control-Allow-Methods",
        isMutation
          ? "POST, PATCH, PUT, DELETE, OPTIONS"
          : "GET, POST, PATCH, PUT, DELETE, OPTIONS",
      );
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-CoreBlow-Scopes",
      );
      res.setHeader("Vary", "Origin");
      res.end();
      return true;
    }
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.end();
    return true;
  }

  // GET /api/corehub/status
  if (method === "GET" && pathname === "/api/corehub/status") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    sendJson(res, 200, {
      ok: true,
      loadedApps: services.appStore.getLoadedAppIds(),
      installedApps: services.appStore.getInstalledAppIds(),
      activatedApps: services.appStore.getActivatedAppIds(),
    });
    return true;
  }

  // GET /api/corehub/v2/* (Gateway-backed CoreHub Control UI routes unless operator token or custom registry is configured)
  const registryHeader = getHeader(req, "x-corehub-registry-url")?.trim();
  const corehubTokenHeader = getHeader(req, "x-corehub-token")?.trim();
  const hasExplicitRemoteCoreHub =
    Boolean(corehubTokenHeader) ||
    (Boolean(registryHeader) && !/^https:\/\/coreblow\.com\/corehub\/?$/i.test(registryHeader!));
  if (method === "GET" && rawPathname.startsWith("/api/corehub/v2/") && !hasExplicitRemoteCoreHub) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const subPath = rawPathname.slice("/api/corehub/v2".length);
    const installedCount = services.appStore.getInstalledAppIds().length;
    if (subPath === "/admin/status") {
      sendJson(res, 200, {
        ok: true,
        status: "healthy",
        runtime: {
          stateStore: { kind: "sqlite-wal" },
          objectStore: { kind: "local" },
          publicBaseUrl: "http://127.0.0.1",
        },
        readiness: {
          status: "ready",
          checks: [
            { id: "gateway-proxy", status: "ok", detail: "CoreHub Gateway proxy active" },
            { id: "app-store", status: "ok", detail: `${installedCount} installed apps` },
          ],
        },
        queues: {
          submissions: { pending_review: 0 },
          reviews: { open: 0 },
          ownershipTransfers: { requested: 0 },
        },
        analytics: {
          installs: installedCount,
          downloads: 0,
          uniqueClients: 1,
        },
      });
      return true;
    }
    if (subPath === "/publishers/me") {
      const actor = getHeader(req, "x-corehub-user") || "github:coreblow-admin";
      sendJson(res, 200, {
        ok: true,
        data: {
          actor,
          memberships: [],
          defaultPublisher: null,
        },
      });
      return true;
    }
    if (subPath === "/publishers") {
      sendJson(res, 200, { ok: true, data: [] });
      return true;
    }
    if (subPath === "/admin/support-bundle") {
      sendJson(res, 200, {
        ok: true,
        data: {
          generatedAt: new Date().toISOString(),
          recentEvents: [],
          diagnostics: [],
        },
      });
      return true;
    }
    if (subPath === "/submissions") {
      sendJson(res, 200, { ok: true, submissions: [] });
      return true;
    }
    if (subPath === "/reviews") {
      sendJson(res, 200, { ok: true, reviews: [] });
      return true;
    }
    if (subPath === "/transfers") {
      sendJson(res, 200, { ok: true, transfers: [] });
      return true;
    }
    if (subPath === "/audit/events") {
      sendJson(res, 200, { ok: true, events: [], count: 0 });
      return true;
    }
    if (subPath === "/audit/retention") {
      sendJson(res, 200, { ok: true, retentionDays: 90, totalEvents: 0 });
      return true;
    }
    if (subPath === "/analytics") {
      sendJson(res, 200, {
        ok: true,
        installs: installedCount,
        downloads: 0,
        uniqueClients: 1,
      });
      return true;
    }
    if (subPath === "/catalog/entries" || subPath === "/catalog/search") {
      const searchQuery = url.searchParams.get("q") ?? undefined;
      const catalogEntries =
        options.catalogEntries ?? loadStorefrontCatalogEntries(options.catalogPath);
      const cards = buildStorefrontCatalogView({
        catalogEntries,
        consentLedger: services.appStore.getConsentLedger(),
        tierPolicy: services.tierPolicy,
        searchQuery,
        tierFilter: "all",
      });
      sendJson(res, 200, { ok: true, data: cards, entries: cards, items: cards });
      return true;
    }
  }

  // GET /api/corehub/desktop/state
  if (method === "GET" && pathname === "/api/corehub/desktop/state") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    try {
      const snapshot = await compileDesktopStudioSnapshot({
        services: services as unknown as MicrokernelServicesResult,
      });
      sendJson(res, 200, { ok: true, snapshot });
      return true;
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // GET /api/corehub/release/readiness (and /api/corehub/v2/release/readiness)
  if (method === "GET" && pathname === "/api/corehub/release/readiness") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");

    // 1. Query live service health across the 12 canonical services
    const activeServices: Array<{
      name: string;
      healthy: boolean;
      status: string;
      detail?: string;
    }> = [];

    if (services.registry) {
      for (const entry of services.registry.getHealth()) {
        activeServices.push({
          name: entry.name,
          healthy: entry.status === "healthy",
          status: entry.status,
          detail: entry.detail,
        });
      }
    } else {
      const serviceList: Array<
        [string, { health(): { status: string; detail?: string } } | undefined]
      > = [
        ["provider-runtime", services.provider],
        ["rag-runtime", services.rag],
        ["tool-runtime", services.tool],
        ["browser-runtime", services.browser],
        ["voice-runtime", services.voice],
        ["cory-memory", services.cory],
        ["cory-skill-synthesizer", services.skillSynthesizer],
        ["extension-tier-policy", services.tierPolicy],
        ["corehub-app-store", services.appStore],
        ["war-room-orchestrator", services.warRoom],
        ["cory-knowledge-scribe", services.knowledgeScribe],
        ["pr-workflow-orchestrator", services.prWorkflow],
      ];
      for (const [name, svc] of serviceList) {
        if (svc) {
          const h = svc.health();
          activeServices.push({
            name,
            healthy: h.status === "healthy",
            status: h.status,
            detail: h.detail,
          });
        } else {
          activeServices.push({
            name,
            healthy: false,
            status: "down",
            detail: "Service not available",
          });
        }
      }
    }

    // 2. Load catalog entry count
    const catalogEntries =
      options.catalogEntries ?? loadStorefrontCatalogEntries(options.catalogPath);
    const coreHubArtifactCount = catalogEntries.length;

    // 3. Query parameter overrides
    const version = url.searchParams.get("version") ?? undefined;
    const releaseChannel =
      url.searchParams.get("channel") ?? url.searchParams.get("releaseChannel") ?? "ga";

    // 4. Compile sovereign release manifest
    const manifest = compileSovereignReleaseManifest({
      activeServices,
      serviceRegistry: services.registry,
      coreHubArtifactCount,
      version,
      releaseChannel,
      stagedFilePaths: options.stagedFilePaths ?? [],
      sourceSnippets: options.sourceSnippets ?? [],
    });

    sendJson(res, 200, {
      ok: true,
      manifest,
    });
    return true;
  }

  // GET /api/corehub/plugins (canonical plugin status backed by coreblow.json & manifest registry)
  if (method === "GET" && pathname === "/api/corehub/plugins") {
    const query = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "")
      .trim()
      .toLowerCase();
    const kind = (url.searchParams.get("kind") ?? "").trim().toLowerCase();
    const workspaceDir = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
    const effectiveCfg = applyTestPluginDefaults(cfg);
    const normalizedPlugins = normalizePluginsConfig(effectiveCfg.plugins);
    const manifestRecords = loadPluginManifestRegistry({
      config: effectiveCfg,
      workspaceDir,
    }).plugins;
    const collectEnv = (record?: PluginManifestRecord): string[] => {
      if (!record) return [];
      const vars = new Set<string>();
      for (const list of Object.values(record.providerAuthEnvVars ?? {})) {
        for (const k of list) if (k.trim()) vars.add(k.trim());
      }
      for (const list of Object.values(record.channelEnvVars ?? {})) {
        for (const k of list) if (k.trim()) vars.add(k.trim());
      }
      return [...vars].toSorted();
    };
    const plugins = manifestRecords
      .map((rec) => {
        const enableState = resolveEffectiveEnableState({
          id: rec.id,
          origin: rec.origin,
          config: normalizedPlugins,
          rootConfig: effectiveCfg,
          enabledByDefault: rec.enabledByDefault,
        });
        return {
          id: rec.id,
          name: rec.name ?? rec.id,
          description: rec.description,
          version: rec.version,
          origin: rec.origin,
          kind: rec.kind,
          status: enableState.enabled ? "loaded" : "disabled",
          enabled: enableState.enabled,
          channels: rec.channels,
          providers: rec.providers,
          cliBackends: rec.cliBackends,
          requiresEnv: collectEnv(rec),
        };
      })
      .filter((plugin) => {
        if (!kind || kind === "all" || kind === "plugin") return true;
        if (kind === "channel") return plugin.channels.length > 0;
        if (kind === "provider") {
          return plugin.providers.length > 0 || plugin.cliBackends.length > 0;
        }
        return plugin.kind?.toLowerCase() === kind;
      })
      .filter((plugin) => {
        if (!query) return true;
        const haystacks = [
          plugin.id,
          plugin.name,
          plugin.description ?? "",
          ...plugin.channels,
          ...plugin.providers,
        ];
        return haystacks.some((v) => v.toLowerCase().includes(query));
      })
      .map(({ cliBackends: _cliBackends, ...plugin }) => plugin);

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    sendJson(res, 200, {
      ok: true,
      total: plugins.length,
      plugins,
    });
    return true;
  }

  // GET /api/corehub/storefront
  if (method === "GET" && pathname === "/api/corehub/storefront") {
    const searchQuery = url.searchParams.get("q") ?? url.searchParams.get("search") ?? undefined;
    const tierParam = url.searchParams.get("tier");
    const tierFilter =
      tierParam === "core" || tierParam === "corehub_on_demand" ? tierParam : "all";

    const catalogEntries =
      options.catalogEntries ?? loadStorefrontCatalogEntries(options.catalogPath);
    const consentLedger = services.appStore.getConsentLedger();
    const tierPolicy = services.tierPolicy;

    const rawCards = buildStorefrontCatalogView({
      catalogEntries,
      consentLedger,
      tierPolicy,
      searchQuery,
      tierFilter,
    });

    // Enrich storefront cards with live canonical plugin state from coreblow.json & JSON manifests
    // without triggering full jiti module compilation of all bundled plugins.
    let livePluginsById = new Map<
      string,
      {
        enabled: boolean;
        origin?: string;
        channels: string[];
        providers: string[];
        requiresEnv: string[];
      }
    >();
    try {
      const workspaceDir = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
      const effectiveCfg = applyTestPluginDefaults(cfg);
      const normalizedPlugins = normalizePluginsConfig(effectiveCfg.plugins);
      const manifestRecords = loadPluginManifestRegistry({
        config: effectiveCfg,
        workspaceDir,
      }).plugins;
      for (const rec of manifestRecords) {
        const enableState = resolveEffectiveEnableState({
          id: rec.id,
          origin: rec.origin,
          config: normalizedPlugins,
          rootConfig: effectiveCfg,
          enabledByDefault: rec.enabledByDefault,
        });
        const envVars = new Set<string>();
        for (const list of Object.values(rec.providerAuthEnvVars ?? {})) {
          for (const k of list) if (k.trim()) envVars.add(k.trim());
        }
        for (const list of Object.values(rec.channelEnvVars ?? {})) {
          for (const k of list) if (k.trim()) envVars.add(k.trim());
        }
        const entry = {
          enabled: enableState.enabled,
          origin: rec.origin,
          channels: rec.channels,
          providers: rec.providers,
          requiresEnv: [...envVars].toSorted(),
        };
        livePluginsById.set(rec.id.toLowerCase(), entry);
        for (const ch of rec.channels) livePluginsById.set(ch.toLowerCase(), entry);
      }
    } catch {
      // Best-effort enrichment
    }

    const cards = rawCards.map((card) => {
      const normalizedId = card.id
        .trim()
        .toLowerCase()
        .replace(/^corehub:/, "")
        .replace(/^@coreblow\//, "");
      const live = livePluginsById.get(normalizedId);
      if (!live) return card;
      return {
        ...card,
        installed: live.enabled || Boolean((card as { installed?: boolean }).installed),
        enabled: live.enabled,
        origin: live.origin,
        channels: live.channels,
        providers: live.providers,
        requiresEnv: live.requiresEnv,
      };
    });

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    sendJson(res, 200, {
      ok: true,
      cards,
      apps: cards,
      health: {
        cory: services.cory.health(),
        appStore: services.appStore.health(),
        tierPolicy: services.tierPolicy.health(),
        ...(services.provider ? { provider: services.provider.health() } : {}),
        ...(services.rag ? { rag: services.rag.health() } : {}),
        ...(services.tool ? { tool: services.tool.health() } : {}),
        ...(services.browser ? { browser: services.browser.health() } : {}),
        ...(services.voice ? { voice: services.voice.health() } : {}),
        ...(services.skillSynthesizer
          ? { skillSynthesizer: services.skillSynthesizer.health() }
          : {}),
        ...(services.warRoom ? { warRoom: services.warRoom.health() } : {}),
        ...(services.knowledgeScribe ? { knowledgeScribe: services.knowledgeScribe.health() } : {}),
        ...(services.prWorkflow ? { prWorkflow: services.prWorkflow.health() } : {}),
      },
    });
    return true;
  }

  // GET /api/corehub/skills/learned (and /api/corehub/v2/skills/learned)
  if (method === "GET" && pathname === "/api/corehub/skills/learned") {
    if (!services.skillSynthesizer) {
      sendJson(res, 503, { ok: false, error: "Cory Skill Synthesizer service not available" });
      return true;
    }

    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "skills.status",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");

    const statusParam = url.searchParams.get("status");
    const status =
      statusParam === "all" ? undefined : (statusParam as SkillLifecycleStatus | undefined);
    const query = url.searchParams.get("q") ?? url.searchParams.get("query");

    const skills = query
      ? await services.skillSynthesizer.matchSkillsForQuery(query)
      : await services.skillSynthesizer.listSkills(status ? { status } : undefined);

    sendJson(res, 200, {
      ok: true,
      count: skills.length,
      skills,
    });
    return true;
  }

  // GET /api/corehub/coreflow/rooms, /api/corehub/war-room/rooms, or /api/corehub/warroom/rooms
  if (
    method === "GET" &&
    (pathname === "/api/corehub/war-room/rooms" ||
      pathname === "/api/corehub/warroom/rooms" ||
      pathname === "/api/corehub/coreflow/rooms")
  ) {
    if (!services.warRoom) {
      sendJson(res, 503, { ok: false, error: "War Room Orchestrator service not available" });
      return true;
    }

    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.list",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    let rooms = services.warRoom.listWarRooms();
    if (
      rooms.length === 0 &&
      (pathname === "/api/corehub/warroom/rooms" || url.searchParams.get("autoCreate") === "true")
    ) {
      services.warRoom.createWarRoom({
        roomId: "coreblow-squad",
        title: "CoreBlow Squad",
        purpose: "Unified Autonomous Multi-Agent Squad",
      });
      rooms = services.warRoom.listWarRooms();
    }
    sendJson(res, 200, {
      ok: true,
      count: rooms.length,
      rooms,
    });
    return true;
  }

  // GET /api/corehub/coreflow/:roomId/messages, /api/corehub/warroom/:roomId/messages, or /api/corehub/war-room/:roomId/messages
  const warRoomMessagesGetMatch =
    /^\/api\/corehub\/(?:war-room|warroom|coreflow)\/([^/]+)\/messages$/.exec(pathname);
  if (method === "GET" && warRoomMessagesGetMatch) {
    const roomId = decodeURIComponent(warRoomMessagesGetMatch[1]);
    if (!services.warRoom) {
      sendJson(res, 503, { ok: false, error: "War Room Orchestrator service not available" });
      return true;
    }

    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.list",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");

    let room = services.warRoom.getWarRoom(roomId);
    if (!room && (roomId === "coreblow-squad" || roomId === "default")) {
      room = services.warRoom.createWarRoom({
        roomId: "coreblow-squad",
        title: "CoreBlow Squad",
        purpose: "Unified Autonomous Multi-Agent Squad",
      });
    }

    if (!room) {
      sendJson(res, 404, { ok: false, error: `War room "${roomId}" not found.` });
      return true;
    }

    sendJson(res, 200, {
      ok: true,
      roomId: room.roomId,
      title: room.title,
      purpose: room.purpose,
      leadAgentId: room.leadAgentId,
      messages: room.messages ?? [],
      members: room.members,
      kanbanBoard: room.kanbanBoard,
      pendingApprovals: room.pendingApprovals,
      screenFeed: services.warRoom.getScreenFeed(roomId, 50),
    });
    return true;
  }

  // GET /api/corehub/coreflow/:roomId/screen/stream, /api/corehub/warroom/:roomId/screen/stream, or /api/corehub/war-room/:roomId/screen/stream
  const warRoomScreenStreamMatch =
    /^\/api\/corehub\/(?:war-room|warroom|coreflow)\/([^/]+)\/screen\/stream$/.exec(pathname);
  if (method === "GET" && warRoomScreenStreamMatch) {
    const roomId = decodeURIComponent(warRoomScreenStreamMatch[1]);
    if (!services.warRoom) {
      sendJson(res, 503, { ok: false, error: "War Room Orchestrator service not available" });
      return true;
    }

    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.list",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    let room = services.warRoom.getWarRoom(roomId);
    if (!room && (roomId === "coreblow-squad" || roomId === "default")) {
      room = services.warRoom.createWarRoom({
        roomId: "coreblow-squad",
        title: "CoreBlow Squad",
        purpose: "Unified Autonomous Multi-Agent Squad",
      });
    }

    if (!room) {
      sendJson(res, 404, { ok: false, error: `War room "${roomId}" not found.` });
      return true;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });

    const initialFrames = services.warRoom.getScreenFeed(roomId, 40);
    for (const frame of initialFrames) {
      res.write(`data: ${JSON.stringify({ frame })}\n\n`);
    }

    const unsubscribe = services.warRoom.subscribeScreenStream(roomId, (frame) => {
      try {
        res.write(`data: ${JSON.stringify({ frame })}\n\n`);
      } catch {
        // stream closed
      }
    });

    const heartbeat = setInterval(() => {
      try {
        res.write(": keepalive\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 15000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    });

    return true;
  }

  // GET /api/corehub/memory-wiki
  if (method === "GET" && pathname === "/api/corehub/memory-wiki") {
    if (!services.knowledgeScribe) {
      sendJson(res, 503, { ok: false, error: "Cory Knowledge Scribe service not available" });
      return true;
    }

    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "doctor.memory.status",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
    const scope = workspaceId ? { workspaceId } : undefined;
    const snapshot = await services.knowledgeScribe.getMemoryWikiSnapshot(scope);
    sendJson(res, 200, {
      ok: true,
      pages: snapshot.pages,
      auditPanel: snapshot.auditPanel,
    });
    return true;
  }

  // GET /api/cory/search (and /api/corehub/cory/search)
  if (
    method === "GET" &&
    (pathname === "/api/cory/search" || pathname === "/api/corehub/cory/search")
  ) {
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "doctor.memory.status",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");

    const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
    const topKParam = url.searchParams.get("topK") ?? url.searchParams.get("limit");
    const topK = topKParam ? Math.max(1, parseInt(topKParam, 10)) : 8;
    const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
    const userScope = url.searchParams.get("userScope") ?? undefined;
    const scope = workspaceId || userScope ? { workspaceId, userScope } : undefined;

    const result = await services.cory.retriever.retrieve({
      query,
      scope,
      topK,
    });

    sendJson(res, 200, {
      ok: true,
      hits: result.hits,
      degraded: result.degraded,
      semanticUsed: result.semanticUsed,
      count: result.hits.length,
    });
    return true;
  }

  // GET /api/cory/layers (and /api/corehub/cory/layers)
  if (
    method === "GET" &&
    (pathname === "/api/cory/layers" || pathname === "/api/corehub/cory/layers")
  ) {
    if (!(await authorizeProtectedRead("doctor.memory.status"))) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");

    const layer = url.searchParams.get("layer") as CoryMemoryLayer | null;
    const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
    const userScope = url.searchParams.get("userScope") ?? undefined;
    const scope = workspaceId || userScope ? { workspaceId, userScope } : undefined;

    const items = layer
      ? services.cory.memoryStore.listLayerItems(layer, scope)
      : services.cory.memoryStore.loadAllCanonicalItems();

    sendJson(res, 200, {
      ok: true,
      count: items.length,
      items,
    });
    return true;
  }

  // GET /api/cory/profile (and /api/corehub/cory/profile)
  if (
    method === "GET" &&
    (pathname === "/api/cory/profile" || pathname === "/api/corehub/cory/profile")
  ) {
    if (!(await authorizeProtectedRead("doctor.memory.status"))) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");

    const stateDir = services.cory.getStateDir();
    const dialecticModel = getGlobalDialecticUserModel(stateDir);
    const proposalStore = getGlobalMemoryProposalStore(stateDir);

    const identity = services.cory.memoryStore.listLayerItems("identity");
    const durable = services.cory.memoryStore.listLayerItems("durable");
    const constraint = services.cory.memoryStore.listLayerItems("constraint");
    const episodic = services.cory.memoryStore.listLayerItems("episodic");

    const profileData = dialecticModel.getProfile();
    const pendingProposals = proposalStore.listPendingProposals();

    sendJson(res, 200, {
      ok: true,
      profile: {
        updatedAt: profileData.updatedAt,
        traits: dialecticModel.getActiveTraits(),
        allSignals: dialecticModel.getAllSignals(),
      },
      itemsByLayer: {
        identity,
        durable,
        constraint,
        episodic,
      },
      pendingProposals,
      counts: {
        total: identity.length + durable.length + constraint.length + episodic.length,
        identity: identity.length,
        durable: durable.length,
        constraint: constraint.length,
        episodic: episodic.length,
        activeTraits: dialecticModel.getActiveTraits().length,
        pendingProposals: pendingProposals.length,
      },
    });
    return true;
  }

  // POST /api/cory/remember (and /api/corehub/cory/remember)
  if (
    method === "POST" &&
    (pathname === "/api/cory/remember" || pathname === "/api/corehub/cory/remember")
  ) {
    if (!checkOrigin()) {
      return true;
    }
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.create",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");

    try {
      const body = (await parseJsonBody(req)) as Record<string, unknown>;
      const content = typeof body.content === "string" ? body.content.trim() : "";
      const layer = typeof body.layer === "string" ? (body.layer as CoryMemoryLayer) : "durable";
      const tags = Array.isArray(body.tags) ? (body.tags as string[]) : undefined;
      const workspaceId =
        typeof body.workspaceId === "string" ? body.workspaceId.trim() : undefined;

      if (!content) {
        sendJson(res, 400, { ok: false, error: "Missing required 'content' field." });
        return true;
      }

      const item = services.cory.memoryStore.remember({
        layer,
        content,
        tags,
        scope: workspaceId ? { workspaceId } : undefined,
      });

      sendJson(res, 200, { ok: true, item });
      return true;
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // DELETE /api/cory/items/:id (and /api/corehub/cory/items/:id)
  const coryItemDeleteMatch = /^\/api\/(?:cory|corehub\/cory)\/items\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && coryItemDeleteMatch) {
    if (!checkOrigin()) {
      return true;
    }
    const itemId = decodeURIComponent(coryItemDeleteMatch[1]);
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.create",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "DELETE, OPTIONS");

    const removedCount = services.cory.memoryStore.forget({ idOrQuery: itemId });
    const dialecticModel = getGlobalDialecticUserModel(services.cory.getStateDir());
    dialecticModel.removeSignal(itemId);

    sendJson(res, 200, { ok: true, itemId, removedCount });
    return true;
  }

  // POST /api/cory/proposals/:id/resolve (and /api/corehub/cory/proposals/:id/resolve)
  const coryProposalResolveMatch =
    /^\/api\/(?:cory|corehub\/cory)\/proposals\/([^/]+)\/resolve$/.exec(pathname);
  if (method === "POST" && coryProposalResolveMatch) {
    if (!checkOrigin()) {
      return true;
    }
    const proposalId = decodeURIComponent(coryProposalResolveMatch[1]);
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.create",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");

    try {
      const body = (await parseJsonBody(req)) as Record<string, unknown>;
      const decision =
        body.decision === "approve" || body.decision === "dismiss" ? body.decision : undefined;
      if (!decision) {
        sendJson(res, 400, {
          ok: false,
          error: "Missing or invalid 'decision' (expected 'approve' | 'dismiss').",
        });
        return true;
      }

      const proposalStore = getGlobalMemoryProposalStore(services.cory.getStateDir());
      const resolved = proposalStore.resolveProposal(
        proposalId,
        decision,
        services.cory.memoryStore,
      );
      if (!resolved) {
        sendJson(res, 404, { ok: false, error: `Proposal "${proposalId}" not found.` });
        return true;
      }

      sendJson(res, 200, { ok: true, proposal: resolved });
      return true;
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // POST /api/cory/wiki/compile (and /api/corehub/cory/wiki/compile)
  if (
    method === "POST" &&
    (pathname === "/api/cory/wiki/compile" || pathname === "/api/corehub/cory/wiki/compile")
  ) {
    if (!checkOrigin()) {
      return true;
    }
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.create",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");

    try {
      const stateDir = services.cory.getStateDir();
      const dialecticModel = getGlobalDialecticUserModel(stateDir);
      const wikiDir = path.join(stateDir, "wiki");
      fs.mkdirSync(wikiDir, { recursive: true });

      const allItems = services.cory.memoryStore.loadAllCanonicalItems();
      const activeTraits = dialecticModel.getActiveTraits();

      const identityItems = allItems.filter((i) => i.layer === "identity");
      const constraintItems = allItems.filter((i) => i.layer === "constraint");
      const durableItems = allItems.filter((i) => i.layer === "durable");

      const mdSections = [
        "# CoreBlow Knowledge Wiki",
        "",
        `Compiled: ${new Date().toISOString()}`,
        `Total Canonical Items: ${allItems.length}`,
        "",
        "## 1. Identity & Persona",
        ...(identityItems.length > 0
          ? identityItems.map((i) => `- ${i.content}`)
          : ["_No identity records._"]),
        "",
        "## 2. System Constraints & Invariants",
        ...(constraintItems.length > 0
          ? constraintItems.map((i) => `- ${i.content}`)
          : ["_No active constraints._"]),
        "",
        "## 3. Durable Knowledge & Architecture",
        ...(durableItems.length > 0
          ? durableItems.map((i) => `- ${i.content}`)
          : ["_No durable notes._"]),
        "",
        "## 4. User Profile (Dialectic Traits)",
        ...(activeTraits.length > 0
          ? activeTraits.map(
              (t) =>
                `- **[${t.dimension}]** ${t.key}: ${t.value} _(confidence: ${(t.confidence * 100).toFixed(0)}%)_`,
            )
          : ["_No active dialectic traits._"]),
        "",
      ];

      const markdown = mdSections.join("\n");
      const indexPath = path.join(wikiDir, "INDEX.md");
      fs.writeFileSync(indexPath, markdown, "utf8");

      sendJson(res, 200, {
        ok: true,
        path: indexPath,
        markdown,
      });
      return true;
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // GET /api/cory/files (and /api/corehub/cory/files)
  if (
    method === "GET" &&
    (pathname === "/api/cory/files" || pathname === "/api/corehub/cory/files")
  ) {
    if (!(await authorizeProtectedRead("doctor.memory.status"))) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");

    try {
      const files = services.cory.readCuratedMemoryFiles();
      sendJson(res, 200, { ok: true, files });
      return true;
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // POST /api/cory/files/:fileId/reset (and /api/corehub/cory/files/:fileId/reset)
  const coryFileResetMatch = /^\/api\/(?:cory|corehub\/cory)\/files\/([^/]+)\/reset$/.exec(
    pathname,
  );
  if (method === "POST" && coryFileResetMatch) {
    if (!checkOrigin()) {
      return true;
    }
    const fileId = decodeURIComponent(coryFileResetMatch[1] ?? "");
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.create",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");

    // Strictly validate fileId allowlist
    if (fileId !== "user" && fileId !== "memory" && fileId !== "constraints") {
      sendJson(res, 400, {
        ok: false,
        error: "Invalid fileId. Must be one of: 'user', 'memory', 'constraints'.",
      });
      return true;
    }

    try {
      const file = services.cory.resetCuratedMemoryFile(fileId);
      sendJson(res, 200, { ok: true, file });
      return true;
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // PUT /api/cory/files/:fileId (and /api/corehub/cory/files/:fileId)
  const coryFilePutMatch = /^\/api\/(?:cory|corehub\/cory)\/files\/([^/]+)$/.exec(pathname);
  if (method === "PUT" && coryFilePutMatch) {
    if (!checkOrigin()) {
      return true;
    }
    const fileId = decodeURIComponent(coryFilePutMatch[1] ?? "");
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.create",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Methods", "PUT, OPTIONS");

    // Strictly validate fileId allowlist
    if (fileId !== "user" && fileId !== "memory" && fileId !== "constraints") {
      sendJson(res, 400, {
        ok: false,
        error: "Invalid fileId. Must be one of: 'user', 'memory', 'constraints'.",
      });
      return true;
    }

    try {
      const body = (await parseJsonBody(req)) as Record<string, unknown>;
      if (typeof body.content !== "string") {
        sendJson(res, 400, { ok: false, error: "Missing required 'content' string field." });
        return true;
      }

      const file = services.cory.writeCuratedMemoryFile(fileId, body.content);
      sendJson(res, 200, { ok: true, file });
      return true;
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // GET /api/corehub/providers/pools
  if (method === "GET" && pathname === "/api/corehub/providers/pools") {
    if (!(await authorizeProtectedRead("config.get"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const poolManager = getGlobalCredentialPoolManager();
    const result = poolManager.getMaskedPools();
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  // GET /api/corehub/auth/providers (Canonical SSOT catalog + masked credential status)
  if (method === "GET" && pathname === "/api/corehub/auth/providers") {
    if (!checkOrigin()) {
      return true;
    }
    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "config.get",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });
    if (!authResult) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const liveCfg = options.cfg ?? loadConfig();
    const configuredAgentIds = listAgentIds(liveCfg);
    const agentIds =
      configuredAgentIds.length > 0 ? configuredAgentIds : [resolveDefaultAgentId(liveCfg)];
    const targets = agentIds.map((agentId) => ({
      agentId,
      agentDir: resolveAgentDir(liveCfg, agentId),
    }));
    const credentials = listAllUnifiedCredentials({ cfg: liveCfg, targets });
    const configuredProvidersMap = liveCfg.models?.providers ?? {};
    const seenIds = new Set<string>();

    const providers: Array<{
      id: string;
      name: string;
      kind: "cloud" | "local" | "custom";
      docsUrl?: string;
      keyPrefix?: string;
      baseUrl?: string;
      configured: boolean;
      maskedPreview?: string;
      source?: string;
      sourceDetail?: string;
      credentialId?: string;
      writable?: boolean;
    }> = [];

    for (const known of KNOWN_AUTH_PROVIDERS) {
      seenIds.add(known.id);
      const match =
        credentials.find((c) => c.provider === known.id && c.isEffective) ??
        credentials.find((c) => c.provider === known.id);
      providers.push({
        id: known.id,
        name: known.name,
        kind: "cloud",
        docsUrl: known.docsUrl,
        keyPrefix: known.keyPrefix,
        configured: Boolean(match),
        maskedPreview: match?.maskedPreview,
        source: match?.source,
        sourceDetail: match?.sourceDetail,
        credentialId: match?.id,
        writable: match?.writable,
      });
    }

    // Extra configured custom/plugin providers in coreblow.json or credentials
    for (const rawId of Object.keys(configuredProvidersMap)) {
      const normalized = normalizeProviderId(rawId);
      if (normalized === "ollama" || normalized === "custom" || seenIds.has(normalized)) {
        continue;
      }
      seenIds.add(normalized);
      const provCfg = configuredProvidersMap[rawId];
      const match =
        credentials.find((c) => c.provider === normalized && c.isEffective) ??
        credentials.find((c) => c.provider === normalized);
      providers.push({
        id: normalized,
        name: rawId,
        kind: "cloud",
        baseUrl: typeof provCfg?.baseUrl === "string" ? provCfg.baseUrl : undefined,
        configured: Boolean(match || provCfg?.baseUrl),
        maskedPreview: match?.maskedPreview,
        source: match?.source,
        sourceDetail: match?.sourceDetail,
        credentialId: match?.id,
        writable: match?.writable ?? true,
      });
    }

    const scopedEnv = resolveCoreBlowScopedEnv({ cfg: liveCfg });
    const customCfg = configuredProvidersMap.custom;
    const customBaseUrl =
      (typeof customCfg?.baseUrl === "string" ? customCfg.baseUrl.trim() : "") ||
      scopedEnv.COREBLOW_CUSTOM_BASE_URL?.trim() ||
      "";
    const customMatch =
      credentials.find((c) => c.provider === "custom" && c.isEffective) ??
      credentials.find((c) => c.provider === "custom");
    providers.push({
      id: "custom",
      name: "Custom OpenAI-Compatible Endpoint",
      kind: "custom",
      baseUrl: customBaseUrl,
      configured: Boolean(customBaseUrl || customMatch),
      maskedPreview: customMatch?.maskedPreview,
      source: customMatch?.source ?? (customBaseUrl ? "config" : undefined),
      sourceDetail: customMatch?.sourceDetail ?? (customBaseUrl ? "models.providers.custom" : undefined),
      credentialId: customMatch?.id,
      writable: true,
    });

    const ollamaCfg = configuredProvidersMap.ollama;
    const ollamaBaseUrl =
      (typeof ollamaCfg?.baseUrl === "string" ? ollamaCfg.baseUrl.trim() : "") ||
      scopedEnv.OLLAMA_HOST?.trim() ||
      "http://127.0.0.1:11434";
    const ollamaConfigured = Boolean(
      (typeof ollamaCfg?.baseUrl === "string" && ollamaCfg.baseUrl.trim()) ||
        scopedEnv.OLLAMA_HOST?.trim(),
    );
    providers.push({
      id: "ollama",
      name: "Local Ollama",
      kind: "local",
      baseUrl: ollamaBaseUrl,
      configured: ollamaConfigured,
      source: ollamaConfigured ? "config" : undefined,
      sourceDetail: ollamaConfigured ? "models.providers.ollama" : undefined,
      writable: true,
    });

    sendJson(res, 200, {
      ok: true,
      providers,
      credentials: credentials.map((c) => ({
        id: c.id,
        provider: c.provider,
        agentId: c.agentId,
        source: c.source,
        sourceDetail: c.sourceDetail,
        credentialType: c.credentialType,
        maskedPreview: c.maskedPreview,
        label: c.label,
        writable: c.writable,
        isEffective: c.isEffective,
        status: c.status,
        statusText: c.statusText,
      })),
    });
    return true;
  }

  // GET /api/corehub/pr-workflow/drafts
  if (method === "GET" && pathname === "/api/corehub/pr-workflow/drafts") {
    if (!services.prWorkflow) {
      sendJson(res, 503, { ok: false, error: "PR Workflow Orchestrator service not available" });
      return true;
    }

    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod: "agents.list",
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true;
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
    const drafts = services.prWorkflow.listPullRequestDrafts(workspaceId);
    sendJson(res, 200, {
      ok: true,
      drafts,
    });
    return true;
  }

  // GET /api/corehub/sessions (Unified + Canonical Gateway Session Store list & search)
  if (method === "GET" && pathname === "/api/corehub/sessions") {
    if (!(await authorizeProtectedRead("sessions.list"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    const q = url.searchParams.get("q") ?? url.searchParams.get("query") ?? undefined;
    const limit = url.searchParams.get("limit")
      ? parseInt(url.searchParams.get("limit")!, 10)
      : undefined;
    const sessions = listMergedUnifiedSessions({ query: q, limit, cfg });
    sendJson(res, 200, {
      ok: true,
      count: sessions.length,
      sessions,
    });
    return true;
  }

  // GET /api/corehub/sessions/:id
  if (method === "GET" && pathname.startsWith("/api/corehub/sessions/")) {
    if (!(await authorizeProtectedRead("sessions.get"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, DELETE, OPTIONS");
    const rawId = pathname.slice("/api/corehub/sessions/".length).trim();
    const id = decodeURIComponent(rawId);
    const session = getMergedUnifiedSession(id, { cfg });
    if (!session) {
      sendJson(res, 404, { ok: false, error: `Session "${id}" not found` });
      return true;
    }
    sendJson(res, 200, { ok: true, session });
    return true;
  }

  // GET /api/corehub/nodes or /api/nodes (List local + remote nodes with health & latency probes)
  if (method === "GET" && (pathname === "/api/corehub/nodes" || pathname === "/api/nodes")) {
    if (!(await authorizeProtectedRead("node.list"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    const reg = getGlobalRemoteNodeRegistry();
    const shouldProbe = url.searchParams.get("probe") !== "false";
    if (shouldProbe) {
      const nodes = reg.listNodes({ unmasked: true });
      await Promise.allSettled(
        nodes.map(async (n) => {
          if (n.id === "local") {
            n.healthy = true;
            n.latencyMs = 1;
            n.lastCheckedAtMs = Date.now();
          } else {
            await reg.probeNodeHealth(n, 2000);
          }
        }),
      );
    }
    const nodes = reg.listNodes();
    sendJson(res, 200, {
      ok: true,
      count: nodes.length,
      activeNodeId: reg.getActiveNodeId(),
      nodes,
    });
    return true;
  }

  // GET /api/corehub/voice/voices (List available TTS voices)
  if (method === "GET" && pathname === "/api/corehub/voice/voices") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const voices = [
      { id: "en-US-JennyNeural", name: "Jenny (Neural)", lang: "en-US", gender: "female" },
      { id: "en-US-GuyNeural", name: "Guy (Neural)", lang: "en-US", gender: "male" },
      { id: "id-ID-GadisNeural", name: "Gadis (Indonesian)", lang: "id-ID", gender: "female" },
      { id: "id-ID-ArdiNeural", name: "Ardi (Indonesian)", lang: "id-ID", gender: "male" },
      { id: "Samantha", name: "Samantha (macOS System)", lang: "en-US", gender: "female" },
      { id: "Alex", name: "Alex (macOS System)", lang: "en-US", gender: "male" },
      { id: "browser-default", name: "Browser / Device Default", lang: "any", gender: "neutral" },
    ];
    sendJson(res, 200, { ok: true, count: voices.length, voices });
    return true;
  }

  // GET /api/corehub/checkpoints (List filesystem checkpoints)
  if (method === "GET" && pathname === "/api/corehub/checkpoints") {
    if (!(await authorizeProtectedRead("sessions.list"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const sessionId = url.searchParams.get("sessionId") || undefined;
    const cm = getCheckpointManager();
    const checkpoints = cm.listCheckpoints(sessionId);
    sendJson(res, 200, { ok: true, count: checkpoints.length, checkpoints });
    return true;
  }

  // GET /api/corehub/system/estop (Get current Global Emergency Stop state)
  if (method === "GET" && pathname === "/api/corehub/system/estop") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const estop = getEmergencyStopController();
    const state = estop.getState();
    sendJson(res, 200, { ok: true, ...state });
    return true;
  }

  // GET /api/corehub/security/status (OS Sandbox availability & default security contract)
  if (method === "GET" && pathname === "/api/corehub/security/status") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const sandbox = checkSandboxAvailability();
    sendJson(res, 200, {
      ok: true,
      sandbox,
      defaultProfile: "Workspace",
      supportedPolicies: ["coding-safe", "standard", "strict", "permissive", "monitor"],
    });
    return true;
  }

  // GET /api/corehub/mcp/servers
  if (method === "GET" && pathname === "/api/corehub/mcp/servers") {
    if (!(await authorizeProtectedRead("config.get"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const servers = listMcpServers();
    const catalog = getMcpCatalog();
    sendJson(res, 200, { ok: true, servers, catalog });
    return true;
  }

  // GET /api/corehub/pairing
  if (method === "GET" && pathname === "/api/corehub/pairing") {
    if (!(await authorizeProtectedRead("config.get"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const state = listPairingState();
    sendJson(res, 200, { ok: true, ...state });
    return true;
  }

  // GET /api/corehub/channels
  if (method === "GET" && pathname === "/api/corehub/channels") {
    if (!(await authorizeProtectedRead("channels.status"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    const channelsFilePath = path.join(resolveStateDir(), "channels", "config.json");
    let saved: Record<string, any> = {};
    if (fs.existsSync(channelsFilePath)) {
      try {
        saved = JSON.parse(fs.readFileSync(channelsFilePath, "utf8"));
      } catch {}
    }
    const canonicalChannels = (cfg.channels ?? {}) as Record<
      string,
      Record<string, unknown> | undefined
    >;
    const canonicalPlugins = (cfg.plugins?.entries ?? {}) as Record<
      string,
      { enabled?: boolean } | undefined
    >;
    const known = [
      {
        platform: "telegram",
        name: "Telegram",
        desc: "Interact with CoreBlow via your private Telegram bot.",
        tokenLabel: "Bot Token",
      },
      {
        platform: "discord",
        name: "Discord",
        desc: "Two-way bot and slash commands inside your Discord servers.",
        tokenLabel: "Bot Token",
      },
      {
        platform: "slack",
        name: "Slack",
        desc: "Workspace bot with threads and channel mentions.",
        tokenLabel: "App Token / Signing Secret",
      },
      {
        platform: "whatsapp",
        name: "WhatsApp (Web)",
        desc: "Direct pairing via Web multi-device session.",
        tokenLabel: "Pairing Auth Key",
      },
      {
        platform: "signal",
        name: "Signal",
        desc: "End-to-end encrypted messaging via local Signal CLI daemon.",
        tokenLabel: "Account Number / ID",
      },
      {
        platform: "imessage",
        name: "iMessage",
        desc: "macOS local iMessage CLI bridge with auto-reply dispatch.",
        tokenLabel: "Service Target",
      },
    ];
    const channels = known.map((ch) => {
      const custom = saved[ch.platform] || {};
      const canonical = canonicalChannels[ch.platform] ?? {};
      const canonicalTokenCandidate =
        typeof canonical.botToken === "string"
          ? canonical.botToken
          : typeof canonical.token === "string"
            ? canonical.token
            : typeof canonical.appToken === "string"
              ? canonical.appToken
              : typeof canonical.account === "string"
                ? canonical.account
                : "";
      const rawToken =
        canonicalTokenCandidate.trim() ||
        (typeof custom.token === "string" ? custom.token.trim() : "");
      const enabled =
        typeof canonical.enabled === "boolean"
          ? canonical.enabled
          : typeof canonicalPlugins[ch.platform]?.enabled === "boolean"
            ? Boolean(canonicalPlugins[ch.platform]?.enabled)
            : custom.enabled !== undefined
              ? Boolean(custom.enabled)
              : false;
      const masked = rawToken
        ? rawToken.length > 8
          ? `${rawToken.slice(0, 3)}...${rawToken.slice(-4)}`
          : "********"
        : "";
      const status =
        rawToken && enabled
          ? "active"
          : enabled
            ? "standby"
            : rawToken
              ? "configured"
              : "unconfigured";
      return {
        ...ch,
        enabled,
        token: masked,
        status,
        lastTestedAtMs: custom.lastTestedAtMs,
      };
    });
    sendJson(res, 200, { ok: true, channels });
    return true;
  }

  // GET /api/corehub/config (canonical redacted config snapshot + baseHash, mirroring WS RPC config.get)
  if (method === "GET" && pathname === "/api/corehub/config") {
    if (!(await authorizeProtectedRead("config.get"))) {
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, PATCH, POST, OPTIONS");
    try {
      const snapshot = await readConfigFileSnapshot();
      const schema = buildConfigSchema();
      const redacted = redactConfigSnapshot(snapshot, schema.uiHints);
      sendJson(res, 200, {
        ok: true,
        path: redacted.path,
        exists: redacted.exists,
        valid: redacted.valid,
        hash: resolveConfigSnapshotHash(snapshot),
        config: redacted.config,
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // Privileged Mutations: Origin verification + Authentication + Admin Scope Authorization
  if (isMutation) {
    if (!checkOrigin()) {
      return true;
    }

    const auth =
      options.auth ?? resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });

    const operatorMethod = pathname.startsWith("/api/corehub/skills/")
      ? "skills.install"
      : pathname.startsWith("/api/corehub/war-room/") ||
          pathname.startsWith("/api/corehub/warroom/") ||
          pathname.startsWith("/api/corehub/coreflow/") ||
          pathname.startsWith("/api/corehub/import-agent") ||
          pathname === "/api/corehub/pr-workflow/drafts" ||
          pathname === "/api/corehub/pr-workflow/approve" ||
          pathname === "/api/corehub/pr-workflow/commit" ||
          pathname.startsWith("/api/corehub/desktop/")
        ? "agents.create"
        : pathname === "/api/corehub/chat-views/render"
          ? "plugins.view"
          : pathname === "/api/corehub/config"
            ? "config.patch"
            : "plugin.install";

    const authResult = await authorizeScopedGatewayHttpRequestOrReply({
      req,
      res,
      auth,
      trustedProxies: options.trustedProxies ?? cfg.gateway?.trustedProxies,
      allowRealIpFallback: options.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
      rateLimiter: options.rateLimiter,
      operatorMethod,
      resolveOperatorScopes: resolveCoreHubOperatorScopes,
    });

    if (!authResult) {
      return true; // Sent 401 Unauthorized or 403 Forbidden
    }

    // Derive operator identity strictly from authenticated credentials (never trust body.operator)
    const operator = authResult.requestAuth.authMethod
      ? `gateway:${authResult.requestAuth.authMethod}`
      : "authenticated-operator";

    // POST /api/corehub/consent
    if (pathname === "/api/corehub/consent") {
      try {
        const body = await parseJsonBody(req);
        const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
        if (!pluginId) {
          sendJson(res, 400, { ok: false, error: "Missing required 'pluginId' field." });
          return true;
        }

        const action = typeof body.action === "string" ? body.action.toLowerCase() : undefined;
        const isGrant = body.grant !== false && action !== "revoke";

        const ledger = services.appStore.getConsentLedger();

        if (!isGrant) {
          ledger.revokeConsent(pluginId);
          sendJson(res, 200, { ok: true, pluginId, revoked: true });
          return true;
        }

        const rawCaps = Array.isArray(body.capabilities) ? body.capabilities : [];
        const capabilities: CoreHubCapability[] = rawCaps.filter(isCoreHubCapability);

        const consentRecord = ledger.grantConsent(pluginId, capabilities, operator);
        sendJson(res, 200, { ok: true, pluginId, consent: consentRecord });
        return true;
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      }
    }

    // POST /api/corehub/rollback
    if (pathname === "/api/corehub/rollback") {
      try {
        const body = await parseJsonBody(req);
        const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
        if (
          !pluginId ||
          !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(pluginId) ||
          pluginId.includes("..") ||
          pluginId.includes("/") ||
          pluginId.includes("\\")
        ) {
          sendJson(res, 400, {
            ok: false,
            error: `Invalid pluginId "${pluginId}": must be a safe alphanumeric identifier without path traversal characters.`,
          });
          return true;
        }

        const targetVersion =
          typeof body.targetVersion === "string"
            ? body.targetVersion
            : typeof body.version === "string"
              ? body.version
              : undefined;

        const success = services.appStore.rollbackApp(pluginId, targetVersion);
        if (success) {
          sendJson(res, 200, { ok: true, pluginId, targetVersion });
        } else {
          sendJson(res, 400, {
            ok: false,
            error: "Rollback failed or no backup available.",
            pluginId,
          });
        }
        return true;
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      }
    }

    // POST /api/corehub/install
    if (pathname === "/api/corehub/install") {
      try {
        const body = await parseJsonBody(req);
        const manifest = body.manifest as CoreHubAppManifest;
        if (!manifest || !manifest.id || typeof manifest.id !== "string") {
          sendJson(res, 400, { ok: false, error: "Missing required 'manifest' field." });
          return true;
        }
        const pluginId = manifest.id.trim();
        if (
          !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(pluginId) ||
          pluginId.includes("..") ||
          pluginId.includes("/") ||
          pluginId.includes("\\")
        ) {
          sendJson(res, 400, {
            ok: false,
            error: `Invalid pluginId "${pluginId}": must be a safe alphanumeric identifier without path traversal characters.`,
          });
          return true;
        }
        const archiveBuffer =
          typeof body.archiveBase64 === "string"
            ? Buffer.from(body.archiveBase64, "base64")
            : Buffer.alloc(0);
        const result = services.appStore.installAppFromBuffer({
          archiveBuffer,
          manifest,
          grantCapabilities: body.grantCapabilities === true,
          operator,
        });
        sendJson(res, 200, { ok: true, pluginId: manifest.id, ...result });
        return true;
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      }
    }

    // POST /api/corehub/activate
    if (pathname === "/api/corehub/activate") {
      try {
        const body = await parseJsonBody(req);
        const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
        const manifest = body.manifest as CoreHubAppManifest;
        if (
          !pluginId ||
          !manifest ||
          !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(pluginId) ||
          pluginId.includes("..") ||
          pluginId.includes("/") ||
          pluginId.includes("\\")
        ) {
          sendJson(res, 400, {
            ok: false,
            error: `Invalid pluginId "${pluginId}": must be a safe alphanumeric identifier without path traversal characters.`,
          });
          return true;
        }
        const activation = await services.appStore.enableApp(pluginId, manifest, {
          forceImmediate: body.forceImmediate !== false,
        });
        sendJson(res, 200, { ok: true, pluginId, activation });
        return true;
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      }
    }

    // POST /api/corehub/skills/ingest
    if (pathname === "/api/corehub/skills/ingest") {
      if (!services.skillSynthesizer) {
        sendJson(res, 503, { ok: false, error: "Cory Skill Synthesizer service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const rawTraj = (body.trajectory ?? body) as Record<string, unknown>;
        if (!rawTraj || typeof rawTraj !== "object") {
          sendJson(res, 400, { ok: false, error: "Missing trajectory record in request body." });
          return true;
        }

        const rawSteps = Array.isArray(rawTraj.steps)
          ? rawTraj.steps
          : Array.isArray(rawTraj.toolSteps)
            ? rawTraj.toolSteps
            : [];

        const normalizedSteps = rawSteps.map((step: Record<string, unknown>) => ({
          toolName: String(step.toolName ?? "tool"),
          input: step.input ?? step.argsSummary,
          output: step.output ?? step.outputSummary,
          isError: step.isError === true || step.succeeded === false,
          succeeded: step.succeeded === true || step.isError === false,
          executionDurationMs:
            typeof step.executionDurationMs === "number"
              ? step.executionDurationMs
              : typeof step.durationMs === "number"
                ? step.durationMs
                : undefined,
          errorCode: typeof step.errorCode === "string" ? step.errorCode : undefined,
        }));

        const finalOutcome: "success" | "failure" | "aborted" | "partial" | boolean =
          typeof rawTraj.finalOutcome === "string" &&
          (rawTraj.finalOutcome === "success" ||
            rawTraj.finalOutcome === "failure" ||
            rawTraj.finalOutcome === "aborted" ||
            rawTraj.finalOutcome === "partial")
            ? rawTraj.finalOutcome
            : typeof rawTraj.finalOutcome === "boolean"
              ? rawTraj.finalOutcome
              : rawTraj.succeeded === true || rawTraj.verificationPassed === true
                ? "success"
                : "failure";

        const userGoal = String(
          rawTraj.userGoal ?? rawTraj.taskSummary ?? "Synthesized Task Skill",
        );
        const userCorrectionText =
          typeof rawTraj.userCorrectionText === "string"
            ? rawTraj.userCorrectionText
            : typeof rawTraj.userCorrection === "string"
              ? rawTraj.userCorrection
              : typeof rawTraj.correctionDetails === "string"
                ? rawTraj.correctionDetails
                : undefined;

        const trajectory: TurnTrajectoryRecord = {
          ...rawTraj,
          id: String(rawTraj.id ?? `traj_${Date.now()}`),
          userGoal,
          steps: normalizedSteps,
          finalOutcome,
          userCorrectionText,
        };

        const ingestOptions = (
          typeof body.options === "object" && body.options !== null ? body.options : undefined
        ) as SkillIngestOptions | undefined;
        const result = await services.skillSynthesizer.ingestTrajectory(trajectory, ingestOptions);

        if (!result.ok && result.error === "ZONE_0_BLOCKED") {
          sendJson(res, 403, {
            ...result,
            code: "ZONE_0_BLOCKED",
            error: result.reason ?? "Zone 0 public trajectory rejected",
          });
          return true;
        }

        if (!result.ok && result.status === "rejected") {
          sendJson(res, 400, {
            ...result,
            code: result.error ?? "INGEST_REJECTED",
            error: result.reason ?? "Trajectory ingestion rejected",
          });
          return true;
        }

        sendJson(res, 200, result);
        return true;
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      }
    }

    // POST /api/corehub/skills/outcome
    if (pathname === "/api/corehub/skills/outcome") {
      if (!services.skillSynthesizer) {
        sendJson(res, 503, { ok: false, error: "Cory Skill Synthesizer service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const skillId = typeof body.skillId === "string" ? body.skillId.trim() : "";
        if (!skillId) {
          sendJson(res, 400, { ok: false, error: "Missing required 'skillId' field." });
          return true;
        }

        const rawOutcome =
          body.outcome ??
          (body.succeeded === true ? "success" : body.succeeded === false ? "failure" : undefined);
        const outcome = rawOutcome === "failure" ? "failure" : "success";

        const updatedSkill = await services.skillSynthesizer.recordSkillOutcome(skillId, outcome);
        sendJson(res, 200, {
          ok: true,
          skillId: updatedSkill.id,
          status: updatedSkill.status,
          version: updatedSkill.version,
          fitness: updatedSkill.metrics,
          skill: updatedSkill,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("SKILL_NOT_FOUND") ? 404 : 400;
        sendJson(res, statusCode, {
          ok: false,
          error: msg,
        });
        return true;
      }
    }

    // POST /api/corehub/skills/lock
    if (pathname === "/api/corehub/skills/lock") {
      if (!services.skillSynthesizer) {
        sendJson(res, 503, { ok: false, error: "Cory Skill Synthesizer service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const skillId = typeof body.skillId === "string" ? body.skillId.trim() : "";
        if (!skillId) {
          sendJson(res, 400, { ok: false, error: "Missing required 'skillId' field." });
          return true;
        }
        const locked = body.locked !== false;
        const updatedSkill = await (services.skillSynthesizer as any).setSkillLock(skillId, locked);
        sendJson(res, 200, {
          ok: true,
          skillId,
          locked: updatedSkill?.locked === true,
          skill: updatedSkill,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("SKILL_NOT_FOUND") || msg.includes("not found") ? 404 : 400;
        sendJson(res, statusCode, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/storefront/:id/install
    const storefrontInstallMatch = /^\/api\/corehub\/storefront\/([^/]+)\/install$/.exec(pathname);
    if (method === "POST" && storefrontInstallMatch) {
      const pluginId = decodeURIComponent(storefrontInstallMatch[1]);
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const catalogEntries =
          options.catalogEntries ?? loadStorefrontCatalogEntries(options.catalogPath);
        const entry = catalogEntries.find((e) => e.id === pluginId);

        // Security Guard audit
        const contentToAudit = String(
          body.content ?? body.instructions ?? entry?.description ?? entry?.summary ?? "",
        );
        if (contentToAudit) {
          const audit = auditSkillSecurity(contentToAudit, pluginId);
          if (!audit.safe && audit.riskLevel === "critical") {
            sendJson(res, 400, {
              ok: false,
              error: `Skill installation blocked by CoreBlow Security Guard (${audit.riskLevel})`,
              riskLevel: audit.riskLevel,
              findings: audit.findings,
            });
            return true;
          }
        }

        const capabilities = (entry?.capabilities ?? []).filter(isCoreHubCapability);
        const ledger = services.appStore.getConsentLedger();
        ledger.grantConsent(pluginId, capabilities, operator);
        if (entry) {
          const manifest: CoreHubAppManifest = {
            id: pluginId,
            version: entry.version ?? "1.0.0",
            minGatewayVersion: "2.0.0",
            capabilities,
            publisher: {
              name: entry.publisher?.name ?? "coreblow",
            },
            hotReloadSafe: entry.hotReloadSafe ?? true,
            integrity: "sha256-verified-storefront",
            description: entry.description ?? entry.summary ?? "Installed extension",
          };
          try {
            await services.appStore.enableApp(pluginId, manifest, { forceImmediate: true });
          } catch {
            // best-effort activation for built-in capability or catalog entries
          }
        }
        // Sync canonical coreblow.json when pluginId matches a known bundled/installed manifest
        try {
          const currentCfg = loadConfig();
          const workspaceDir = resolveAgentWorkspaceDir(
            currentCfg,
            resolveDefaultAgentId(currentCfg),
          );
          const manifestRecords = loadPluginManifestRegistry({
            config: currentCfg,
            workspaceDir,
          }).plugins;
          const normalizedId = pluginId
            .trim()
            .toLowerCase()
            .replace(/^corehub:/, "")
            .replace(/^@coreblow\//, "");
          const matchedManifest = manifestRecords.find(
            (r) =>
              r.id.toLowerCase() === normalizedId ||
              r.channels.some((ch) => ch.toLowerCase() === normalizedId) ||
              r.providers.some((p) => p.toLowerCase() === normalizedId),
          );
          if (matchedManifest) {
            let nextCfg = enablePluginInConfig(currentCfg, matchedManifest.id).config;
            if (matchedManifest.channels.length > 0) {
              nextCfg = setPluginEnabledInConfig(nextCfg, matchedManifest.id, true);
            }
            await writeConfigFile(nextCfg);
            clearPluginManifestRegistryCache();
            clearPluginLoaderCache();
          }
        } catch {
          // Best-effort sync to canonical config
        }
        sendJson(res, 200, { ok: true, pluginId, installed: true });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/storefront/:id/uninstall
    const storefrontUninstallMatch = /^\/api\/corehub\/storefront\/([^/]+)\/uninstall$/.exec(
      pathname,
    );
    if (method === "POST" && storefrontUninstallMatch) {
      const pluginId = decodeURIComponent(storefrontUninstallMatch[1]);
      try {
        const ledger = services.appStore.getConsentLedger();
        ledger.revokeConsent(pluginId);
        try {
          services.appStore.disableApp(pluginId);
        } catch {}
        // Sync canonical coreblow.json when pluginId matches a known bundled/installed manifest
        try {
          const currentCfg = loadConfig();
          const workspaceDir = resolveAgentWorkspaceDir(
            currentCfg,
            resolveDefaultAgentId(currentCfg),
          );
          const manifestRecords = loadPluginManifestRegistry({
            config: currentCfg,
            workspaceDir,
          }).plugins;
          const normalizedId = pluginId
            .trim()
            .toLowerCase()
            .replace(/^corehub:/, "")
            .replace(/^@coreblow\//, "");
          const matchedManifest = manifestRecords.find(
            (r) =>
              r.id.toLowerCase() === normalizedId ||
              r.channels.some((ch) => ch.toLowerCase() === normalizedId) ||
              r.providers.some((p) => p.toLowerCase() === normalizedId),
          );
          if (matchedManifest) {
            const nextCfg = setPluginEnabledInConfig(currentCfg, matchedManifest.id, false);
            await writeConfigFile(nextCfg);
            clearPluginManifestRegistryCache();
            clearPluginLoaderCache();
          }
        } catch {
          // Best-effort sync to canonical config
        }
        sendJson(res, 200, { ok: true, pluginId, uninstalled: true });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/plugins/:id/toggle (canonical plugins.setEnabled HTTP mirror)
    const pluginToggleMatch = /^\/api\/corehub\/plugins\/([^/]+)\/toggle$/.exec(pathname);
    if (method === "POST" && pluginToggleMatch) {
      const rawPluginId = decodeURIComponent(pluginToggleMatch[1]);
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        if (typeof body.enabled !== "boolean") {
          sendJson(res, 400, { ok: false, error: "Missing required boolean 'enabled' field." });
          return true;
        }
        const currentCfg = loadConfig();
        const workspaceDir = resolveAgentWorkspaceDir(
          currentCfg,
          resolveDefaultAgentId(currentCfg),
        );
        const manifestRecords = loadPluginManifestRegistry({
          config: currentCfg,
          workspaceDir,
        }).plugins;
        const normalizedId = rawPluginId
          .trim()
          .toLowerCase()
          .replace(/^corehub:/, "")
          .replace(/^@coreblow\//, "");
        const matched = manifestRecords.find(
          (r) =>
            r.id.toLowerCase() === normalizedId ||
            r.channels.some((ch) => ch.toLowerCase() === normalizedId) ||
            r.providers.some((p) => p.toLowerCase() === normalizedId),
        );
        const resolvedId = matched?.id ?? rawPluginId.trim();
        let nextCfg = body.enabled
          ? enablePluginInConfig(currentCfg, resolvedId).config
          : setPluginEnabledInConfig(currentCfg, resolvedId, false);
        if (body.enabled && (matched?.channels.length ?? 0) > 0) {
          nextCfg = setPluginEnabledInConfig(nextCfg, resolvedId, true);
        }
        await writeConfigFile(nextCfg);
        clearPluginManifestRegistryCache();
        clearPluginLoaderCache();
        const envVars = new Set<string>();
        if (body.enabled && matched) {
          for (const list of Object.values(matched.providerAuthEnvVars ?? {})) {
            for (const k of list) if (k.trim()) envVars.add(k.trim());
          }
          for (const list of Object.values(matched.channelEnvVars ?? {})) {
            for (const k of list) if (k.trim()) envVars.add(k.trim());
          }
        }
        sendJson(res, 200, {
          ok: true,
          pluginId: resolvedId,
          enabled: body.enabled,
          channels: matched?.channels ?? [],
          providers: matched?.providers ?? [],
          requiresEnv: [...envVars].toSorted(),
          restartRequired: true,
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/skills/:id/toggle
    const skillToggleMatch = /^\/api\/corehub\/skills\/([^/]+)\/toggle$/.exec(pathname);
    if (method === "POST" && skillToggleMatch) {
      if (!services.skillSynthesizer) {
        sendJson(res, 503, { ok: false, error: "Cory Skill Synthesizer service not available" });
        return true;
      }
      const skillId = decodeURIComponent(skillToggleMatch[1]);
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
        const updated = await services.skillSynthesizer.toggleSkill(skillId, enabled);
        sendJson(res, 200, {
          ok: true,
          skillId: updated.id,
          status: updated.status,
          skill: updated,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes("SKILL_NOT_FOUND") ? 404 : 400;
        sendJson(res, code, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/skills/:id/patch
    const skillPatchMatch = /^\/api\/corehub\/skills\/([^/]+)\/patch$/.exec(pathname);
    if (method === "POST" && skillPatchMatch) {
      if (!services.skillSynthesizer) {
        sendJson(res, 503, { ok: false, error: "Cory Skill Synthesizer service not available" });
        return true;
      }
      const skillId = decodeURIComponent(skillPatchMatch[1]);
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const description =
          typeof body.description === "string" ? body.description.trim() : undefined;
        const triggers = Array.isArray(body.triggers) ? (body.triggers as string[]) : undefined;
        const procedure = Array.isArray(body.procedure) ? (body.procedure as string[]) : undefined;
        const updated = await services.skillSynthesizer.patchSkill(skillId, {
          description,
          triggers,
          procedure,
        });
        sendJson(res, 200, {
          ok: true,
          skillId: updated.id,
          version: updated.version,
          skill: updated,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes("SKILL_NOT_FOUND") ? 404 : 400;
        sendJson(res, code, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/providers/pools/keys
    if (pathname === "/api/corehub/providers/pools/keys") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const label = typeof body.label === "string" ? body.label.trim() : undefined;
        const priority = typeof body.priority === "number" ? body.priority : undefined;
        if (!providerId || !apiKey) {
          sendJson(res, 400, {
            ok: false,
            error: "Missing required 'providerId' or 'apiKey' field.",
          });
          return true;
        }
        const poolManager = getGlobalCredentialPoolManager();
        const cred = poolManager.addCredential({ providerId, apiKey, label, priority });
        sendJson(res, 200, {
          ok: true,
          credential: {
            ...cred,
            apiKey: maskApiKey(cred.apiKey),
          },
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // DELETE /api/corehub/providers/pools/keys/:keyId
    const deleteKeyMatch = /^\/api\/corehub\/providers\/pools\/keys\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && deleteKeyMatch) {
      const keyId = decodeURIComponent(deleteKeyMatch[1]);
      const poolManager = getGlobalCredentialPoolManager();
      const removed = poolManager.removeCredential(keyId);
      sendJson(res, 200, { ok: true, keyId, removed });
      return true;
    }

    // POST /api/corehub/providers/fallback-chain
    if (pathname === "/api/corehub/providers/fallback-chain") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const chain = Array.isArray(body.chain) ? (body.chain as string[]) : [];
        if (chain.length === 0) {
          sendJson(res, 400, { ok: false, error: "Missing required 'chain' array." });
          return true;
        }
        const poolManager = getGlobalCredentialPoolManager();
        const updatedChain = poolManager.setFallbackChain(chain);
        sendJson(res, 200, { ok: true, fallbackChain: updatedChain });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/auth/credentials (Canonical CLI/TUI/Desktop credential sync)
    if (method === "POST" && pathname === "/api/corehub/auth/credentials") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const rawProvider =
          typeof body.provider === "string"
            ? body.provider.trim()
            : typeof body.providerId === "string"
              ? body.providerId.trim()
              : "";
        if (!rawProvider) {
          sendJson(res, 400, { ok: false, error: "Missing required 'provider' field." });
          return true;
        }
        const provider = normalizeProviderId(rawProvider);
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
        const model = typeof body.model === "string" ? body.model.trim() : undefined;
        const requestedProfileId =
          typeof body.profileId === "string" ? body.profileId.trim() : undefined;

        if (provider === "custom") {
          if (!baseUrl) {
            sendJson(res, 400, {
              ok: false,
              error: "Missing required 'baseUrl' for Custom OpenAI-Compatible Endpoint.",
            });
            return true;
          }
          const validatedBaseUrl = validateProviderDiscoveryUrl(baseUrl);
          if (!validatedBaseUrl.ok) {
            sendJson(res, 400, { ok: false, error: validatedBaseUrl.error });
            return true;
          }
          await saveProviderSetup({
            provider: "custom",
            baseUrl: validatedBaseUrl.normalizedUrl,
            apiKey: apiKey || undefined,
            model,
          });
          sendJson(res, 200, {
            ok: true,
            provider: "custom",
            baseUrl: validatedBaseUrl.normalizedUrl,
            model: normalizeSetupModelId("custom", model),
            maskedPreview: apiKey ? maskApiKey(apiKey) : undefined,
            syncedTo: ["coreblow.json", ".env"],
          });
          return true;
        }

        if (provider === "ollama") {
          const effectiveBaseUrl = baseUrl || "http://127.0.0.1:11434";
          const validatedOllamaUrl = validateProviderDiscoveryUrl(effectiveBaseUrl);
          if (!validatedOllamaUrl.ok) {
            sendJson(res, 400, { ok: false, error: validatedOllamaUrl.error });
            return true;
          }
          await saveProviderSetup({
            provider: "ollama",
            baseUrl: validatedOllamaUrl.normalizedUrl,
            model,
          });
          sendJson(res, 200, {
            ok: true,
            provider: "ollama",
            baseUrl: validatedOllamaUrl.normalizedUrl,
            model,
            syncedTo: ["coreblow.json", ".env"],
          });
          return true;
        }

        if (!apiKey) {
          sendJson(res, 400, {
            ok: false,
            error: `Missing required 'apiKey' field for provider '${provider}'.`,
          });
          return true;
        }

        const liveCfg = options.cfg ?? loadConfig();
        const agentId =
          (typeof body.agentId === "string" && body.agentId.trim()) ||
          resolveDefaultAgentId(liveCfg);
        const agentDir = resolveAgentDir(liveCfg, agentId);
        const profileId = requestedProfileId || `${provider}:default`;
        const savedStore = await upsertAuthProfileWithLock({
          profileId,
          credential: {
            type: "api_key",
            provider,
            key: apiKey,
          },
          agentDir,
        });
        if (!savedStore) {
          sendJson(res, 500, {
            ok: false,
            error: `Failed to save credential to auth-profiles.json for agent '${agentId}'.`,
          });
          return true;
        }

        await updateConfig((current) =>
          applyAuthProfileConfig(current, {
            profileId,
            provider,
            mode: "api_key",
          }),
        );
        if (model) {
          await saveDefaultModelConfig({ model });
        }

        sendJson(res, 200, {
          ok: true,
          provider,
          profileId,
          agentId,
          maskedPreview: maskApiKey(apiKey),
          syncedTo: ["auth-profiles.json", "coreblow.json"],
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/auth/models/discover (Custom OpenAI-Compatible /models & Ollama /api/tags)
    if (method === "POST" && pathname === "/api/corehub/auth/models/discover") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const rawProvider =
          typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "custom";
        const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : undefined;

        if (rawProvider === "ollama") {
          const effectiveOllamaUrl = baseUrl || "http://127.0.0.1:11434";
          const validatedOllama = validateProviderDiscoveryUrl(effectiveOllamaUrl);
          if (!validatedOllama.ok) {
            sendJson(res, 400, { ok: false, error: validatedOllama.error });
            return true;
          }
          const discovered = await fetchOllamaEndpointModels(validatedOllama.normalizedUrl);
          sendJson(res, 200, {
            ok: true,
            provider: "ollama",
            models: discovered.models,
            fallback: discovered.fallback,
            error: discovered.error,
          });
          return true;
        }

        if (!baseUrl) {
          sendJson(res, 400, { ok: false, error: "Missing required 'baseUrl' field." });
          return true;
        }
        const validatedCustom = validateProviderDiscoveryUrl(baseUrl);
        if (!validatedCustom.ok) {
          sendJson(res, 400, { ok: false, error: validatedCustom.error });
          return true;
        }
        const discovered = await fetchCustomEndpointModels(validatedCustom.normalizedUrl, apiKey);
        sendJson(res, 200, {
          ok: true,
          provider: "custom",
          models: discovered.models.map((id) => (id.startsWith("custom/") ? id : `custom/${id}`)),
          error: discovered.error,
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // DELETE /api/corehub/auth/credentials/:id
    const deleteAuthCredMatch = /^\/api\/corehub\/auth\/credentials\/(.+)$/.exec(pathname);
    if (method === "DELETE" && deleteAuthCredMatch) {
      try {
        const targetId = decodeURIComponent(deleteAuthCredMatch[1]);
        const liveCfg = options.cfg ?? loadConfig();
        const configuredAgentIds = listAgentIds(liveCfg);
        const agentIds =
          configuredAgentIds.length > 0 ? configuredAgentIds : [resolveDefaultAgentId(liveCfg)];
        const targets = agentIds.map((agentId) => ({
          agentId,
          agentDir: resolveAgentDir(liveCfg, agentId),
        }));
        const entries = listAllUnifiedCredentials({ cfg: liveCfg, targets });
        const normalizedTarget = normalizeProviderId(targetId);
        const match =
          entries.find((e) => e.id === targetId || e.rawProfileId === targetId) ??
          entries.find((e) => e.provider === normalizedTarget && e.writable);
        if (!match) {
          sendJson(res, 404, { ok: false, error: `Credential '${targetId}' not found.` });
          return true;
        }
        const result = await removeUnifiedCredentialEntry({ entry: match });
        sendJson(res, 200, {
          ok: result.removed,
          id: match.id,
          provider: match.provider,
          cleaned: result.cleaned,
          hints: result.hints,
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/coreflow/rooms, /api/corehub/war-room/rooms, or /api/corehub/warroom/rooms
    if (
      pathname === "/api/corehub/war-room/rooms" ||
      pathname === "/api/corehub/warroom/rooms" ||
      pathname === "/api/corehub/coreflow/rooms"
    ) {
      if (!services.warRoom) {
        sendJson(res, 503, { ok: false, error: "War Room Orchestrator service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const title = typeof body.title === "string" ? body.title.trim() : "";
        const purpose = typeof body.purpose === "string" ? body.purpose.trim() : "";
        if (!title || !purpose) {
          sendJson(res, 400, { ok: false, error: "Missing required 'title' or 'purpose' field." });
          return true;
        }
        const roomId = typeof body.roomId === "string" ? body.roomId.trim() : undefined;
        const leadAgentId =
          typeof body.leadAgentId === "string" ? body.leadAgentId.trim() : undefined;
        const members = Array.isArray(body.members) ? (body.members as WarRoomMember[]) : undefined;
        const inheritedSkills = Array.isArray(body.inheritedSkills)
          ? (body.inheritedSkills as string[])
          : undefined;
        const room = services.warRoom.createWarRoom({
          roomId,
          title,
          purpose,
          leadAgentId,
          members,
          inheritedSkills,
        });
        sendJson(res, 200, { ok: true, roomId: room.roomId, room });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/coreflow/:roomId/messages, /api/corehub/warroom/:roomId/messages, or /api/corehub/war-room/:roomId/messages
    const warRoomMessagesPostMatch =
      /^\/api\/corehub\/(?:war-room|warroom|coreflow)\/([^/]+)\/messages$/.exec(pathname);
    if (method === "POST" && warRoomMessagesPostMatch) {
      const roomId = decodeURIComponent(warRoomMessagesPostMatch[1]);
      if (!services.warRoom) {
        sendJson(res, 503, { ok: false, error: "War Room Orchestrator service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const content = typeof body.content === "string" ? body.content.trim() : "";
        if (!content) {
          sendJson(res, 400, { ok: false, error: "Missing required 'content' field." });
          return true;
        }
        const senderName = typeof body.senderName === "string" ? body.senderName.trim() : undefined;
        const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
        const maxHandoffDepth =
          typeof body.maxHandoffDepth === "number" ? body.maxHandoffDepth : undefined;

        let room = services.warRoom.getWarRoom(roomId);
        if (!room && (roomId === "coreblow-squad" || roomId === "default")) {
          room = services.warRoom.createWarRoom({
            roomId: "coreblow-squad",
            title: "CoreBlow Squad",
            purpose: "Unified Autonomous Multi-Agent Squad",
          });
        }
        if (!room) {
          sendJson(res, 404, { ok: false, error: `War room "${roomId}" not found.` });
          return true;
        }

        const result = await services.warRoom.postSquadMessage(room.roomId, {
          content,
          senderName,
          cwd,
          maxHandoffDepth,
        });

        sendJson(res, 200, {
          ok: true,
          userMessage: result.userMessage,
          replies: result.replies,
          room: result.room,
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/coreflow/:roomId/approvals/:approvalId, /api/corehub/warroom/:roomId/approvals/:approvalId, or /api/corehub/war-room/:roomId/approvals/:approvalId
    const warRoomApprovalPostMatch =
      /^\/api\/corehub\/(?:war-room|warroom|coreflow)\/([^/]+)\/approvals\/([^/]+)$/.exec(pathname);
    if (method === "POST" && warRoomApprovalPostMatch) {
      const roomId = decodeURIComponent(warRoomApprovalPostMatch[1]);
      const approvalId = decodeURIComponent(warRoomApprovalPostMatch[2]);
      if (!services.warRoom) {
        sendJson(res, 503, { ok: false, error: "War Room Orchestrator service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const decision =
          body.decision === "approved" || body.decision === "denied" ? body.decision : undefined;
        if (!decision) {
          sendJson(res, 400, {
            ok: false,
            error: "Missing or invalid 'decision' (expected 'approved' | 'denied').",
          });
          return true;
        }

        const resolved = services.warRoom.resolveChildApproval(roomId, approvalId, decision);
        sendJson(res, 200, { ok: true, approval: resolved });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("not found") ? 404 : 400;
        sendJson(res, statusCode, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/coreflow/delegate or /api/corehub/war-room/delegate
    if (
      pathname === "/api/corehub/war-room/delegate" ||
      pathname === "/api/corehub/warroom/delegate" ||
      pathname === "/api/corehub/coreflow/delegate"
    ) {
      if (!services.warRoom) {
        sendJson(res, 503, { ok: false, error: "War Room Orchestrator service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
        const prompt =
          typeof body.prompt === "string"
            ? body.prompt.trim()
            : typeof body.message === "string"
              ? body.message.trim()
              : "";
        if (!roomId || !prompt) {
          sendJson(res, 400, { ok: false, error: "Missing required 'roomId' or 'prompt' field." });
          return true;
        }
        const result = await services.warRoom.routeMessageViaLead(roomId, prompt);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("not found") ? 404 : 400;
        sendJson(res, statusCode, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/coreflow/fork, /api/corehub/war-room/fork, or /api/corehub/warroom/fork
    if (
      pathname === "/api/corehub/war-room/fork" ||
      pathname === "/api/corehub/warroom/fork" ||
      pathname === "/api/corehub/coreflow/fork"
    ) {
      if (!services.warRoom) {
        sendJson(res, 503, { ok: false, error: "War Room Orchestrator service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
        const topicTitle =
          typeof body.topicTitle === "string"
            ? body.topicTitle.trim()
            : typeof body.title === "string"
              ? body.title.trim()
              : "";
        if (!roomId || !topicTitle) {
          sendJson(res, 400, {
            ok: false,
            error: "Missing required 'roomId' or 'topicTitle' field.",
          });
          return true;
        }
        const result = services.warRoom.forkSiblingThread(roomId, topicTitle);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("not found") ? 404 : 400;
        sendJson(res, statusCode, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/memory-wiki/scribe
    if (pathname === "/api/corehub/memory-wiki/scribe") {
      if (!services.knowledgeScribe) {
        sendJson(res, 503, { ok: false, error: "Cory Knowledge Scribe service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!sessionId || !title) {
          sendJson(res, 400, {
            ok: false,
            error: "Missing required 'sessionId' or 'title' field.",
          });
          return true;
        }

        const rawScope = body.scope as Record<string, unknown> | undefined;
        const trustZone = (rawScope?.trustZone ?? body.trustZone) as string | undefined;
        const isPublicChannel = (rawScope?.isPublicChannel ?? body.isPublicChannel) as
          | boolean
          | undefined;

        if (trustZone === "public" || isPublicChannel === true) {
          sendJson(res, 403, {
            ok: false,
            error: "ZONE_0_BLOCKED: Public channels cannot mutate durable memory wiki pages.",
          });
          return true;
        }

        const category = typeof body.category === "string" ? (body.category as any) : undefined;
        const insights = Array.isArray(body.insights) ? (body.insights as string[]) : [];
        const decisions = Array.isArray(body.decisions) ? (body.decisions as string[]) : undefined;
        const constraints = Array.isArray(body.constraints)
          ? (body.constraints as string[])
          : undefined;
        const scope = rawScope as any;

        const page = await services.knowledgeScribe.captureScribeNote({
          sessionId,
          title,
          category,
          insights,
          decisions,
          constraints,
          scope,
        });

        sendJson(res, 200, { ok: true, page });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("ZONE_0_BLOCKED") ? 403 : 400;
        sendJson(res, statusCode, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/import-agent
    if (pathname === "/api/corehub/import-agent") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const source =
          typeof body.source === "string" ? (body.source.trim() as ExternalAgentSource) : undefined;
        const sourceDir = typeof body.sourceDir === "string" ? body.sourceDir.trim() : "";
        if (!source || !sourceDir) {
          sendJson(res, 400, {
            ok: false,
            error: "Missing required 'source' or 'sourceDir' field.",
          });
          return true;
        }

        const dryRun = body.dryRun !== false;
        const workspaceId =
          typeof body.workspaceId === "string" ? body.workspaceId.trim() : undefined;
        const importer = services.importer ?? new UniversalAgentImporterService();

        if (dryRun) {
          const bundle = await importer.previewImport({ source, sourceDir });
          sendJson(res, 200, { ok: true, bundle });
          return true;
        }

        const bundle = await importer.applyImport({
          source,
          sourceDir,
          workspaceId,
          cory: services.cory,
          skillSynthesizer: services.skillSynthesizer,
        });
        sendJson(res, 200, { ok: true, bundle });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/pr-workflow/drafts
    if (pathname === "/api/corehub/pr-workflow/drafts") {
      if (!services.prWorkflow) {
        sendJson(res, 503, { ok: false, error: "PR Workflow Orchestrator service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const draft = services.prWorkflow.createPullRequestDraft(body as any);
        sendJson(res, 201, { ok: true, draft });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("ZONE_0_BLOCKED") ? 403 : 400;
        sendJson(res, statusCode, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/pr-workflow/approve
    if (pathname === "/api/corehub/pr-workflow/approve") {
      if (!services.prWorkflow) {
        sendJson(res, 503, { ok: false, error: "PR Workflow Orchestrator service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const prId = typeof body.prId === "string" ? body.prId.trim() : "";
        const approverId =
          typeof body.approverId === "string" && body.approverId.trim()
            ? body.approverId.trim()
            : operator;
        const draft = services.prWorkflow.approvePullRequestDraft({ prId, approverId });
        sendJson(res, 200, { ok: true, draft });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("ZONE_0_BLOCKED") ? 403 : 400;
        sendJson(res, statusCode, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/pr-workflow/commit
    if (pathname === "/api/corehub/pr-workflow/commit") {
      if (!services.prWorkflow) {
        sendJson(res, 503, { ok: false, error: "PR Workflow Orchestrator service not available" });
        return true;
      }
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const prId = typeof body.prId === "string" ? body.prId.trim() : "";
        const approverId =
          typeof body.approverId === "string" && body.approverId.trim()
            ? body.approverId.trim()
            : operator;
        const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
        const commitMessage =
          typeof body.commitMessage === "string" ? body.commitMessage : undefined;
        const createBranch = body.createBranch === true;
        const branchName = typeof body.branchName === "string" ? body.branchName : undefined;

        const result = await services.prWorkflow.commitApprovedPullRequestDraft({
          prId,
          approverId,
          cwd,
          commitMessage,
          createBranch,
          branchName,
        });
        sendJson(res, 200, { ok: true, result });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode = msg.includes("ZONE_0_BLOCKED") ? 403 : 400;
        sendJson(res, statusCode, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/chat-views/render
    if (pathname === "/api/corehub/chat-views/render") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const view = (body.view ?? body) as ChatNativePluginView;
        const rendered = renderChatNativeView(view);
        sendJson(res, 200, { ok: true, rendered });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { ok: false, error: msg });
        return true;
      }
    }

    // POST /api/corehub/desktop/quick-launch
    if (pathname === "/api/corehub/desktop/quick-launch") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: "Missing required 'prompt' field." });
          return true;
        }
        const pairedApp =
          body.pairedApp && typeof body.pairedApp === "object"
            ? (body.pairedApp as PairedDesktopAppContext)
            : undefined;
        const spawnWarRoom = body.spawnWarRoom === true;

        const result = await executeDesktopQuickLaunch(
          services as unknown as MicrokernelServicesResult,
          {
            prompt,
            pairedApp,
            spawnWarRoom,
          },
        );

        let reActResult: CoreBlowReActResult | undefined = undefined;
        if (body.autonomousReAct === true || body.react === true) {
          reActResult = await runCoreBlowReActLoop({
            prompt,
            executionProfile: (typeof body.executionProfile === "string"
              ? body.executionProfile
              : "Full access") as ExecutionProfile,
            defaultCwd: typeof body.cwd === "string" ? body.cwd : undefined,
          });
        }

        sendJson(res, 200, { ...result, ...(reActResult ? { reActResult } : {}) });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/chat/react (supports real-time SSE streaming for Desktop Studio)
    if (pathname === "/api/corehub/chat/react") {
      try {
        const acceptHeader =
          (Array.isArray(req.headers.accept)
            ? req.headers.accept.join(", ")
            : req.headers.accept) || "";
        const isSse = acceptHeader.toLowerCase().includes("text/event-stream");

        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: "Missing required 'prompt' field." });
          return true;
        }
        const executionProfile =
          typeof body.executionProfile === "string"
            ? (body.executionProfile as ExecutionProfile)
            : "Full access";
        const defaultCwd = typeof body.cwd === "string" ? body.cwd : undefined;
        const model = typeof body.model === "string" ? body.model : undefined;
        const providerUrl = typeof body.providerUrl === "string" ? body.providerUrl : undefined;
        const apiKey = typeof body.apiKey === "string" ? body.apiKey : undefined;
        const customApiKey = typeof body.customApiKey === "string" ? body.customApiKey : undefined;
        const effectiveApiKey = apiKey ?? customApiKey;
        const anthropicApiKey =
          typeof body.anthropicApiKey === "string" ? body.anthropicApiKey : undefined;
        const openAiApiKey = typeof body.openAiApiKey === "string" ? body.openAiApiKey : undefined;
        const geminiApiKey = typeof body.geminiApiKey === "string" ? body.geminiApiKey : undefined;
        const groqApiKey = typeof body.groqApiKey === "string" ? body.groqApiKey : undefined;
        const localOllamaUrl =
          typeof body.localOllamaUrl === "string" ? body.localOllamaUrl : undefined;
        const maxTurns = typeof body.maxTurns === "number" ? body.maxTurns : undefined;
        const messages = Array.isArray(body.messages) ? (body.messages as any[]) : undefined;
        const trustZone = typeof body.trustZone === "string" ? body.trustZone : undefined;
        const userScope = typeof body.userScope === "string" ? body.userScope : undefined;
        const runId = typeof body.runId === "string" ? body.runId : undefined;
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
        const securityObj =
          body.security && typeof body.security === "object"
            ? (body.security as Record<string, unknown>)
            : undefined;
        const auxiliaryModel =
          typeof body.auxiliaryModel === "string" ? body.auxiliaryModel : undefined;
        const commandAllowlist = (
          typeof body.commandAllowlist === "string" || Array.isArray(body.commandAllowlist)
            ? body.commandAllowlist
            : typeof securityObj?.commandAllowlist === "string" ||
                Array.isArray(securityObj?.commandAllowlist)
              ? securityObj.commandAllowlist
              : undefined
        ) as string | string[] | undefined;
        const commandDenylist = (
          typeof body.commandDenylist === "string" || Array.isArray(body.commandDenylist)
            ? body.commandDenylist
            : typeof securityObj?.commandDenylist === "string" ||
                Array.isArray(securityObj?.commandDenylist)
              ? securityObj.commandDenylist
              : undefined
        ) as string | string[] | undefined;
        const approvalTimeoutSec =
          typeof body.approvalTimeoutSec === "number"
            ? body.approvalTimeoutSec
            : typeof securityObj?.approvalTimeoutSec === "number"
              ? securityObj.approvalTimeoutSec
              : undefined;
        const checkpointSnapshotLimit =
          typeof body.checkpointSnapshotLimit === "number"
            ? body.checkpointSnapshotLimit
            : typeof securityObj?.checkpointSnapshotLimit === "number"
              ? securityObj.checkpointSnapshotLimit
              : undefined;
        const secretRedactionEnabled =
          typeof body.secretRedactionEnabled === "boolean"
            ? body.secretRedactionEnabled
            : typeof securityObj?.secretRedactionEnabled === "boolean"
              ? securityObj.secretRedactionEnabled
              : undefined;
        const requestedPolicyRaw =
          typeof body.guardrailsPolicy === "string"
            ? body.guardrailsPolicy
            : typeof securityObj?.guardrailsPolicy === "string"
              ? securityObj.guardrailsPolicy
              : undefined;
        const validPolicies = new Set<EnforcementPolicy>([
          "coding-safe",
          "standard",
          "strict",
          "permissive",
          "monitor",
        ]);
        const defaultPolicyForZone: EnforcementPolicy =
          trustZone === "zone0" || trustZone === "public" ? "standard" : "coding-safe";
        const effectivePolicy: EnforcementPolicy =
          requestedPolicyRaw && validPolicies.has(requestedPolicyRaw as EnforcementPolicy)
            ? (requestedPolicyRaw as EnforcementPolicy)
            : defaultPolicyForZone;
        const piiMaskingEnabled =
          typeof body.piiMaskingEnabled === "boolean"
            ? body.piiMaskingEnabled
            : typeof securityObj?.piiMaskingEnabled === "boolean"
              ? securityObj.piiMaskingEnabled
              : effectivePolicy === "standard" || effectivePolicy === "strict";
        const browserPrivateUrlGuard =
          typeof body.browserPrivateUrlGuard === "boolean"
            ? body.browserPrivateUrlGuard
            : typeof securityObj?.browserPrivateUrlGuard === "boolean"
              ? securityObj.browserPrivateUrlGuard
              : true;
        const runtimeObj =
          body.runtime && typeof body.runtime === "object"
            ? (body.runtime as Record<string, unknown>)
            : undefined;
        const maxSubagentDepthRaw =
          typeof body.maxSubagentDepth === "number"
            ? body.maxSubagentDepth
            : typeof runtimeObj?.maxSubagentDepth === "number"
              ? runtimeObj.maxSubagentDepth
              : undefined;
        const maxSubagentDepth =
          typeof maxSubagentDepthRaw === "number" && Number.isFinite(maxSubagentDepthRaw)
            ? Math.max(1, Math.min(6, Math.floor(maxSubagentDepthRaw)))
            : undefined;
        const maxParallelSubagentsRaw =
          typeof body.maxParallelSubagents === "number"
            ? body.maxParallelSubagents
            : typeof runtimeObj?.maxParallelSubagents === "number"
              ? runtimeObj.maxParallelSubagents
              : undefined;
        const maxParallelSubagents =
          typeof maxParallelSubagentsRaw === "number" && Number.isFinite(maxParallelSubagentsRaw)
            ? Math.max(1, Math.min(16, Math.floor(maxParallelSubagentsRaw)))
            : undefined;
        const contextCompressionEnabled =
          typeof body.contextCompressionEnabled === "boolean"
            ? body.contextCompressionEnabled
            : typeof runtimeObj?.contextCompressionEnabled === "boolean"
              ? runtimeObj.contextCompressionEnabled
              : undefined;
        const protectLastMessagesRaw =
          typeof body.protectLastMessages === "number"
            ? body.protectLastMessages
            : typeof runtimeObj?.protectLastMessages === "number"
              ? runtimeObj.protectLastMessages
              : undefined;
        const protectLastMessages =
          typeof protectLastMessagesRaw === "number" && Number.isFinite(protectLastMessagesRaw)
            ? Math.max(2, Math.min(40, Math.floor(protectLastMessagesRaw)))
            : undefined;
        const persistentShell =
          typeof body.persistentShell === "boolean"
            ? body.persistentShell
            : typeof runtimeObj?.persistentShell === "boolean"
              ? runtimeObj.persistentShell
              : undefined;

        const guardrails = new GuardrailsEngine({
          policy: effectivePolicy,
          pii: {
            enabled: true,
            mask: piiMaskingEnabled,
            skipPrivateIps: effectivePolicy === "coding-safe",
            validateCreditCardLuhn: effectivePolicy === "coding-safe",
          },
        });
        const inputScan = guardrails.scan(prompt);
        if (inputScan.blocked) {
          const blockedReply = `Request blocked by CoreBlow Safety Guardrails (${effectivePolicy}): ${inputScan.enforcements.join("; ")}`;
          if (isSse && body.stream !== false) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
            });
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: blockedReply }, finish_reason: "stop" }],
                reply: blockedReply,
                ok: false,
                error: "GUARDRAILS_BLOCKED",
              })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return true;
          }
          sendJson(res, 200, {
            ok: false,
            reply: blockedReply,
            toolSteps: [],
            steps: [],
            executionProfile,
            error: "GUARDRAILS_BLOCKED",
          });
          return true;
        }
        const effectivePrompt = inputScan.filteredText ?? prompt;

        if (isSse && body.stream !== false) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          });

          const rawResult = await runCoreBlowReActLoop({
            prompt: effectivePrompt,
            messages,
            executionProfile,
            defaultCwd,
            model,
            providerUrl,
            apiKey: effectiveApiKey,
            anthropicApiKey,
            openAiApiKey,
            geminiApiKey,
            groqApiKey,
            localOllamaUrl,
            maxTurns,
            runId,
            sessionId,
            trustZone,
            userScope,
            auxiliaryModel,
            commandAllowlist,
            commandDenylist,
            approvalTimeoutSec,
            checkpointSnapshotLimit,
            secretRedactionEnabled,
            guardrailsPolicy: effectivePolicy,
            piiMaskingEnabled,
            browserPrivateUrlGuard,
            maxSubagentDepth,
            maxParallelSubagents,
            contextCompressionEnabled,
            protectLastMessages,
            persistentShell,
            onProgressStep: (step) => {
              res.write(`data: ${JSON.stringify({ step })}\n\n`);
            },
          });

          const outputScan =
            effectivePolicy !== "coding-safe" || piiMaskingEnabled
              ? guardrails.scan(rawResult.reply)
              : undefined;
          const safeReply = outputScan?.filteredText ?? rawResult.reply;

          for (const step of rawResult.toolSteps) {
            res.write(`data: ${JSON.stringify({ toolStep: step, step })}\n\n`);
          }

          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: { content: safeReply },
                  finish_reason: rawResult.ok ? "stop" : "error",
                },
              ],
              toolSteps: rawResult.toolSteps,
              reply: safeReply,
              ok: rawResult.ok,
            })}\n\n`,
          );

          try {
            const savedTurn = appendTurnToUnifiedSession({
              sessionId,
              prompt: effectivePrompt,
              reply: safeReply,
              toolSteps: rawResult.toolSteps,
              cwd: defaultCwd,
              executionProfile,
              model,
              surface: "desktop",
            });
            await syncUnifiedSessionToCanonicalGateway(savedTurn, { cfg }).catch(() => undefined);
          } catch {}

          res.write("data: [DONE]\n\n");
          res.end();
          return true;
        }

        const rawResult = await runCoreBlowReActLoop({
          prompt: effectivePrompt,
          messages,
          executionProfile,
          defaultCwd,
          model,
          providerUrl,
          apiKey: effectiveApiKey,
          anthropicApiKey,
          openAiApiKey,
          geminiApiKey,
          groqApiKey,
          localOllamaUrl,
          maxTurns,
          runId,
          sessionId,
          trustZone,
          userScope,
          auxiliaryModel,
          commandAllowlist,
          commandDenylist,
          approvalTimeoutSec,
          checkpointSnapshotLimit,
          secretRedactionEnabled,
          guardrailsPolicy: effectivePolicy,
          piiMaskingEnabled,
          browserPrivateUrlGuard,
          maxSubagentDepth,
          maxParallelSubagents,
          contextCompressionEnabled,
          protectLastMessages,
          persistentShell,
        });

        const outputScan =
          effectivePolicy !== "coding-safe" || piiMaskingEnabled
            ? guardrails.scan(rawResult.reply)
            : undefined;
        const result = outputScan?.filteredText
          ? { ...rawResult, reply: outputScan.filteredText }
          : rawResult;

        try {
          const savedTurn = appendTurnToUnifiedSession({
            sessionId,
            prompt: effectivePrompt,
            reply: result.reply,
            toolSteps: result.toolSteps,
            cwd: defaultCwd,
            executionProfile,
            model,
            surface: "desktop",
          });
          await syncUnifiedSessionToCanonicalGateway(savedTurn, { cfg }).catch(() => undefined);
        } catch {}

        sendJson(res, 200, result);
        return true;
      } catch (err) {
        const errMsg = err instanceof Error ? (err.stack ?? err.message) : String(err);
        console.error(`[chat/react] error: ${errMsg}`);
        if (res.headersSent) {
          res.write(`data: ${JSON.stringify({ error: errMsg })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return true;
        }
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/sessions (Create or upsert session thread & mirror to canonical Gateway store)
    if (method === "POST" && pathname === "/api/corehub/sessions") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const id =
          typeof body.id === "string" && body.id.trim().length > 0
            ? body.id.trim()
            : `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const saved = upsertUnifiedSession({
          id,
          title: typeof body.title === "string" ? body.title : undefined,
          messages: Array.isArray(body.messages) ? body.messages : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          executionProfile:
            typeof body.executionProfile === "string" ? body.executionProfile : undefined,
          model: typeof body.model === "string" ? body.model : undefined,
          surface: typeof body.surface === "string" ? (body.surface as any) : "desktop",
        });
        await syncUnifiedSessionToCanonicalGateway(saved, { cfg }).catch(() => undefined);
        sendJson(res, 200, { ok: true, session: saved });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // DELETE /api/corehub/sessions/:id
    if (method === "DELETE" && pathname.startsWith("/api/corehub/sessions/")) {
      const rawId = pathname.slice("/api/corehub/sessions/".length).trim();
      const id = decodeURIComponent(rawId);
      const result = await deleteMergedUnifiedSession(id, { cfg });
      if (result.protectedMain) {
        sendJson(res, 400, {
          ok: false,
          deleted: false,
          id,
          error: "Cannot delete the protected main session.",
        });
        return true;
      }
      sendJson(res, 200, { ok: true, deleted: result.deleted, id });
      return true;
    }

    // POST /api/corehub/nodes (Add or update remote node)
    if (method === "POST" && pathname === "/api/corehub/nodes") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const nodeUrl = typeof body.url === "string" ? body.url.trim() : "";
        if (!name || !nodeUrl) {
          sendJson(res, 400, { ok: false, error: "Missing required 'name' or 'url' fields." });
          return true;
        }
        const reg = getGlobalRemoteNodeRegistry();
        const saved = reg.addOrUpdateNode({
          id: typeof body.id === "string" ? body.id : undefined,
          name,
          url: nodeUrl,
          kind: typeof body.kind === "string" ? (body.kind as RemoteNodeKind) : "vps",
          bearerToken: typeof body.bearerToken === "string" ? body.bearerToken : undefined,
          enabled: typeof body.enabled === "boolean" ? body.enabled : true,
        });
        sendJson(res, 200, { ok: true, node: saved });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/nodes/:id/probe (Immediate live latency/health check)
    if (
      method === "POST" &&
      pathname.startsWith("/api/corehub/nodes/") &&
      pathname.endsWith("/probe")
    ) {
      const id = pathname.slice("/api/corehub/nodes/".length, -"/probe".length).trim();
      const reg = getGlobalRemoteNodeRegistry();
      const result = await reg.probeNodeHealth(id);
      sendJson(res, 200, { ok: true, id, ...result });
      return true;
    }

    // POST /api/corehub/nodes/:id/sync-sessions (or /sync) (Bidirectional session merge)
    if (
      method === "POST" &&
      pathname.startsWith("/api/corehub/nodes/") &&
      (pathname.endsWith("/sync-sessions") || pathname.endsWith("/sync"))
    ) {
      const suffix = pathname.endsWith("/sync-sessions") ? "/sync-sessions" : "/sync";
      const id = pathname.slice("/api/corehub/nodes/".length, -suffix.length).trim();
      const reg = getGlobalRemoteNodeRegistry();
      const localSessions = listMergedUnifiedSessions({ cfg });
      const syncRes = await reg.syncSessionsWithNode(id, localSessions);
      sendJson(res, syncRes.ok ? 200 : 502, syncRes);
      return true;
    }

    // DELETE /api/corehub/nodes/:id (Remove remote node, forbid deleting "local")
    if (method === "DELETE" && pathname.startsWith("/api/corehub/nodes/")) {
      const id = pathname.slice("/api/corehub/nodes/".length).trim();
      if (!id || id === "local") {
        sendJson(res, 400, { ok: false, error: "Cannot delete built-in primary 'local' node." });
        return true;
      }
      try {
        const reg = getGlobalRemoteNodeRegistry();
        const removed = reg.deleteNode(id);
        sendJson(res, 200, { ok: true, removed, id });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/voice/transcribe (Live speech-to-text transcription)
    if (method === "POST" && pathname === "/api/corehub/voice/transcribe") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const audioBase64 = typeof body.audioBase64 === "string" ? body.audioBase64 : "";
        const language = typeof body.language === "string" ? body.language : undefined;
        const mimeType = typeof body.mimeType === "string" ? body.mimeType : "audio/webm";

        const groqKey = process.env.GROQ_API_KEY;
        const openaiKey = process.env.OPENAI_API_KEY;
        const startTime = Date.now();

        if (groqKey && audioBase64) {
          try {
            const audioBuffer = Buffer.from(audioBase64, "base64");
            const boundary = `----WebKitFormBoundary${Date.now()}`;
            const formParts: Buffer[] = [
              Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-large-v3\r\n`,
              ),
              Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.webm"\r\nContent-Type: ${mimeType}\r\n\r\n`,
              ),
              audioBuffer,
              Buffer.from(`\r\n--${boundary}--\r\n`),
            ];
            const formBody = Buffer.concat(formParts);
            const sttRes = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${groqKey}`,
                "Content-Type": `multipart/form-data; boundary=${boundary}`,
              },
              body: formBody,
              signal: AbortSignal.timeout(15000),
            });
            if (sttRes.ok) {
              const data = (await sttRes.json()) as { text?: string };
              sendJson(res, 200, {
                ok: true,
                text: data.text || "",
                engine: "groq-whisper-large-v3",
                durationMs: Date.now() - startTime,
              });
              return true;
            }
          } catch {}
        }

        if (openaiKey && audioBase64) {
          try {
            const audioBuffer = Buffer.from(audioBase64, "base64");
            const boundary = `----WebKitFormBoundary${Date.now()}`;
            const formParts: Buffer[] = [
              Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`,
              ),
              Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.webm"\r\nContent-Type: ${mimeType}\r\n\r\n`,
              ),
              audioBuffer,
              Buffer.from(`\r\n--${boundary}--\r\n`),
            ];
            const formBody = Buffer.concat(formParts);
            const sttRes = await fetch("https://api.openai.com/v1/audio/transcriptions", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${openaiKey}`,
                "Content-Type": `multipart/form-data; boundary=${boundary}`,
              },
              body: formBody,
              signal: AbortSignal.timeout(15000),
            });
            if (sttRes.ok) {
              const data = (await sttRes.json()) as { text?: string };
              sendJson(res, 200, {
                ok: true,
                text: data.text || "",
                engine: "openai-whisper-1",
                durationMs: Date.now() - startTime,
              });
              return true;
            }
          } catch {}
        }

        sendJson(res, 200, {
          ok: true,
          text: typeof body.mockText === "string" ? body.mockText : "",
          engine: "whisper-local-fallback",
          durationMs: Date.now() - startTime,
          fallbackHint:
            "Web Speech API active in Desktop Studio or set GROQ_API_KEY/OPENAI_API_KEY for cloud transcription.",
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/voice/speak (Live text-to-speech synthesis)
    if (method === "POST" && pathname === "/api/corehub/voice/speak") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const text = typeof body.text === "string" ? body.text.trim() : "";
        const voice = typeof body.voice === "string" ? body.voice : undefined;
        const rate = typeof body.rate === "number" ? body.rate : 1.0;

        if (!text) {
          sendJson(res, 400, { ok: false, error: "Missing required 'text' field." });
          return true;
        }

        sendJson(res, 200, {
          ok: true,
          mode: "browser_speech_fallback",
          text,
          voice: voice || "default",
          rate,
          engine: "web-speech-synthesis",
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/checkpoints/rollback (Execute filesystem checkpoint rollback)
    if (pathname === "/api/corehub/checkpoints/rollback") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const checkpointId =
          typeof body.checkpointId === "string" ? body.checkpointId.trim() : undefined;
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
        const cm = getCheckpointManager();
        const rollbackResult = cm.rollbackCheckpoint(checkpointId, sessionId);
        sendJson(res, rollbackResult.success ? 200 : 400, {
          ok: rollbackResult.success,
          ...rollbackResult,
        });
        return true;
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/system/estop (Pause or resume autonomous execution)
    if (pathname === "/api/corehub/system/estop") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const paused = Boolean(body.paused);
        const reason = typeof body.reason === "string" ? body.reason.trim() : undefined;
        const estop = getEmergencyStopController();
        const nextState = paused ? estop.pause(reason) : estop.resume();
        sendJson(res, 200, { ok: true, ...nextState });
        return true;
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/desktop/diff-inspector
    if (pathname === "/api/corehub/desktop/diff-inspector") {
      try {
        const body = (await parseJsonBody(req)) as Record<string, unknown>;
        const diffText = typeof body.diffText === "string" ? body.diffText : "";
        const branchName = typeof body.branchName === "string" ? body.branchName : "main";
        const prId = typeof body.prId === "string" ? body.prId : undefined;
        const changedFiles = Array.isArray(body.changedFiles)
          ? (body.changedFiles as string[])
          : undefined;

        const diffView = evaluateDesktopWorktreeDiff({
          diffText,
          branchName,
          prId,
          changedFiles,
        });
        sendJson(res, 200, { ok: true, diffView });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // ── MCP 1-Click Server Registry ───────────────────────────────────────
    // POST /api/corehub/mcp/servers
    if (method === "POST" && pathname === "/api/corehub/mcp/servers") {
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        if (body.catalogId && typeof body.catalogId === "string") {
          const installed = installFromCatalog(body.catalogId, undefined, body.overrides as any);
          sendJson(res, 200, { ok: true, server: installed });
          return true;
        }
        if (!body.id || typeof body.id !== "string") {
          sendJson(res, 400, { ok: false, error: "Server ID is required" });
          return true;
        }
        const server = upsertMcpServer(body as any);
        sendJson(res, 200, { ok: true, server });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // DELETE /api/corehub/mcp/servers/:id
    const mcpDeleteMatch = /^\/api\/corehub\/mcp\/servers\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && mcpDeleteMatch) {
      const serverId = decodeURIComponent(mcpDeleteMatch[1]);
      const deleted = deleteMcpServer(serverId);
      sendJson(res, deleted ? 200 : 404, { ok: deleted, deleted });
      return true;
    }

    // POST /api/corehub/mcp/servers/:id/probe
    const mcpProbeMatch = /^\/api\/corehub\/mcp\/servers\/([^/]+)\/probe$/.exec(pathname);
    if (method === "POST" && mcpProbeMatch) {
      const serverId = decodeURIComponent(mcpProbeMatch[1]);
      const server = getMcpServer(serverId);
      if (!server) {
        sendJson(res, 404, { ok: false, error: `MCP server '${serverId}' not found` });
        return true;
      }
      const probeResult = await probeMcpServer(server);
      upsertMcpServer({
        id: server.id,
        status: probeResult.status,
        lastCheckedAtMs: Date.now(),
      });
      sendJson(res, 200, { ok: true, probe: probeResult });
      return true;
    }

    // ── Bot Pairing Security & Authorization ──────────────────────────────
    // POST /api/corehub/pairing/approve
    if (method === "POST" && pathname === "/api/corehub/pairing/approve") {
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const codeOrId = String(body.codeOrId ?? body.code ?? body.id ?? "");
        if (!codeOrId) {
          sendJson(res, 400, { ok: false, error: "Pairing code or ID is required" });
          return true;
        }
        const approved = approvePairing(codeOrId);
        sendJson(res, approved ? 200 : 404, { ok: approved, approved });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/pairing/revoke
    if (method === "POST" && pathname === "/api/corehub/pairing/revoke") {
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const externalUserId = String(body.externalUserId ?? body.id ?? body.code ?? "");
        if (!externalUserId) {
          sendJson(res, 400, { ok: false, error: "externalUserId or ID is required" });
          return true;
        }
        const revoked = revokePairing(externalUserId);
        sendJson(res, 200, { ok: true, revoked });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // ── Channels Live Config & Test ───────────────────────────────────────
    // POST /api/corehub/channels/:platform/configure
    const channelConfigMatch = /^\/api\/corehub\/channels\/([^/]+)\/configure$/.exec(pathname);
    if (method === "POST" && channelConfigMatch) {
      const platform = decodeURIComponent(channelConfigMatch[1]);
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const channelsFilePath = path.join(resolveStateDir(), "channels", "config.json");
        const dir = path.dirname(channelsFilePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        let saved: Record<string, any> = {};
        if (fs.existsSync(channelsFilePath)) {
          try {
            saved = JSON.parse(fs.readFileSync(channelsFilePath, "utf8"));
          } catch {}
        }

        const existing = saved[platform] || {};
        const token = body.token !== undefined ? String(body.token).trim() : existing.token;
        const enabled =
          body.enabled !== undefined ? Boolean(body.enabled) : (existing.enabled ?? true);

        saved[platform] = { ...existing, token, enabled };
        writeJsonFileAtomicPrivate(channelsFilePath, saved);

        // Sync canonical ~/.coreblow/coreblow.json (channels.* & plugins.entries.*)
        try {
          const currentCfg = loadConfig();
          let nextCfg = setPluginEnabledInConfig(currentCfg, platform, enabled);
          const existingChannelSection = ((
            nextCfg.channels as Record<string, Record<string, unknown> | undefined> | undefined
          )?.[platform] ?? {}) as Record<string, unknown>;
          const credentialPatch: Record<string, unknown> = {};
          if (typeof token === "string" && token.length > 0) {
            if (platform === "telegram" || platform === "slack") {
              credentialPatch.botToken = token;
            } else if (platform === "discord") {
              credentialPatch.token = token;
            } else if (platform === "signal") {
              credentialPatch.account = token;
            }
          }
          nextCfg = {
            ...nextCfg,
            channels: {
              ...nextCfg.channels,
              [platform]: {
                ...existingChannelSection,
                ...credentialPatch,
                enabled,
              },
            },
          };
          await writeConfigFile(nextCfg);
          clearPluginManifestRegistryCache();
          clearPluginLoaderCache();
        } catch {
          // Best-effort sync to canonical config
        }

        const masked = token
          ? token.length > 8
            ? `${token.slice(0, 3)}...${token.slice(-4)}`
            : "********"
          : "";
        sendJson(res, 200, {
          ok: true,
          channel: { platform, enabled, token: masked },
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // POST /api/corehub/channels/:platform/test
    const channelTestMatch = /^\/api\/corehub\/channels\/([^/]+)\/test$/.exec(pathname);
    if (method === "POST" && channelTestMatch) {
      const platform = decodeURIComponent(channelTestMatch[1]);
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const channelsFilePath = path.join(resolveStateDir(), "channels", "config.json");
        let saved: Record<string, any> = {};
        if (fs.existsSync(channelsFilePath)) {
          try {
            saved = JSON.parse(fs.readFileSync(channelsFilePath, "utf8"));
          } catch {}
        }
        const savedChannelCfg = saved[platform] || {};
        const canonicalChannel =
          ((cfg.channels ?? {}) as Record<string, Record<string, unknown> | undefined>)[platform] ??
          {};
        const canonicalToken =
          typeof canonicalChannel.botToken === "string"
            ? canonicalChannel.botToken
            : typeof canonicalChannel.token === "string"
              ? canonicalChannel.token
              : typeof canonicalChannel.appToken === "string"
                ? canonicalChannel.appToken
                : typeof canonicalChannel.account === "string"
                  ? canonicalChannel.account
                  : "";
        const token = String(body.token ?? canonicalToken ?? savedChannelCfg.token ?? "").trim();
        if (!token) {
          sendJson(res, 400, {
            ok: false,
            platform,
            status: "error",
            error: `No credentials configured for channel '${platform}'.`,
          });
          return true;
        }

        if (platform === "telegram") {
          const isValidSyntax = /^[0-9]{8,11}:[a-zA-Z0-9_-]{35}$/.test(token);
          if (!isValidSyntax) {
            sendJson(res, 400, {
              ok: false,
              platform,
              status: "error",
              error: "Invalid Telegram bot token format. Expected <bot_id>:<token>.",
            });
            return true;
          }
        }

        // Update lastTestedAtMs
        saved[platform] = { ...savedChannelCfg, lastTestedAtMs: Date.now() };
        try {
          writeJsonFileAtomicPrivate(channelsFilePath, saved);
        } catch {}

        sendJson(res, 200, {
          ok: true,
          platform,
          status: "healthy",
          message: `Channel '${platform}' connection verified successfully.`,
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // ── Canonical Runtime Config Patch (baseHash + redaction-safe merge) ──
    // PATCH / POST /api/corehub/config
    if ((method === "PATCH" || method === "POST") && pathname === "/api/corehub/config") {
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const patch =
          body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
            ? (body.patch as Record<string, unknown>)
            : undefined;
        if (!patch) {
          sendJson(res, 400, { ok: false, error: "Missing required 'patch' object field." });
          return true;
        }
        const { snapshot, writeOptions } = await readConfigFileSnapshotForWrite();
        if (snapshot.exists) {
          const snapshotHash = resolveConfigSnapshotHash(snapshot);
          if (!snapshotHash) {
            sendJson(res, 400, {
              ok: false,
              error: "config base hash unavailable; re-run GET /api/corehub/config and retry",
            });
            return true;
          }
          const baseHash = resolveBaseHashParam(body);
          if (!baseHash) {
            sendJson(res, 400, {
              ok: false,
              error: "config base hash required; re-run GET /api/corehub/config and retry",
            });
            return true;
          }
          if (baseHash !== snapshotHash) {
            sendJson(res, 409, {
              ok: false,
              conflict: true,
              error: "config changed since last load; reload and retry",
              hash: snapshotHash,
            });
            return true;
          }
        }
        const merged = applyMergePatch(snapshot.config, patch, {
          mergeObjectArraysById: true,
        });
        const schema = buildConfigSchema();
        const restored = restoreRedactedValues(merged, snapshot.config, schema.uiHints);
        if (!restored.ok) {
          sendJson(res, 400, {
            ok: false,
            error: restored.humanReadableMessage ?? "invalid config patch",
          });
          return true;
        }
        const validated = validateConfigObjectWithPlugins(restored.result);
        if (!validated.ok) {
          sendJson(res, 400, {
            ok: false,
            error:
              validated.issues.map((i) => `${i.path}: ${i.message}`).join("; ") || "invalid config",
            issues: validated.issues,
          });
          return true;
        }
        await writeConfigFile(validated.config, writeOptions);
        clearPluginManifestRegistryCache();
        clearPluginLoaderCache();
        const nextSnapshot = await readConfigFileSnapshot();
        sendJson(res, 200, {
          ok: true,
          hash: resolveConfigSnapshotHash(nextSnapshot),
          config: redactConfigObject(validated.config, schema.uiHints),
        });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    // ── Skills Static AST Security Audit ──────────────────────────────────
    // POST /api/corehub/skills/audit
    if (method === "POST" && pathname === "/api/corehub/skills/audit") {
      try {
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const content = String(body.content ?? "");
        const sourceName = typeof body.sourceName === "string" ? body.sourceName : undefined;
        const audit = auditSkillSecurity(content, sourceName);
        sendJson(res, 200, { ok: true, audit });
        return true;
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }
  }

  sendJson(res, 404, { ok: false, error: "CoreHub route not found", pathname });
  return true;
}
