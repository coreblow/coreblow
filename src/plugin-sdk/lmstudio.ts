// Manual facade. Keep loader boundary explicit.
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
  CoreBlowConfig,
} from "../config/types.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import type {
  ProviderAuthMethodNonInteractiveContext,
  ProviderAuthResult,
  ProviderCatalogContext,
  ProviderPrepareDynamicModelContext,
  ProviderRuntimeModel,
  ProviderWrapStreamFnContext,
} from "../plugins/types.js";
import { createLazyFacadeValue, loadBundledPluginPublicSurfaceModuleSync } from "./facade-runtime.js";
import {
  LMSTUDIO_DEFAULT_API_KEY_ENV_VAR,
  LMSTUDIO_DEFAULT_BASE_URL,
  LMSTUDIO_DEFAULT_EMBEDDING_MODEL,
  LMSTUDIO_DEFAULT_INFERENCE_BASE_URL,
  LMSTUDIO_DEFAULT_LOAD_CONTEXT_LENGTH,
  LMSTUDIO_DEFAULT_MODEL_ID,
  LMSTUDIO_LOCAL_API_KEY_PLACEHOLDER,
  LMSTUDIO_MODEL_PLACEHOLDER,
  LMSTUDIO_PROVIDER_ID,
  LMSTUDIO_PROVIDER_LABEL,
  type FetchLmstudioModelsResult,
  type LmstudioModelBase,
  type LmstudioModelWire,
} from "./lmstudio-runtime.js";

export {
  LMSTUDIO_DEFAULT_API_KEY_ENV_VAR,
  LMSTUDIO_DEFAULT_BASE_URL,
  LMSTUDIO_DEFAULT_EMBEDDING_MODEL,
  LMSTUDIO_DEFAULT_INFERENCE_BASE_URL,
  LMSTUDIO_DEFAULT_LOAD_CONTEXT_LENGTH,
  LMSTUDIO_DEFAULT_MODEL_ID,
  LMSTUDIO_LOCAL_API_KEY_PLACEHOLDER,
  LMSTUDIO_MODEL_PLACEHOLDER,
  LMSTUDIO_PROVIDER_ID,
  LMSTUDIO_PROVIDER_LABEL,
  type FetchLmstudioModelsResult,
  type LmstudioModelBase,
  type LmstudioModelWire,
};

export const LMSTUDIO_DOCKER_HOST_BASE_URL = "http://host.docker.internal:1234";
export const LMSTUDIO_DOCKER_HOST_INFERENCE_BASE_URL = `${LMSTUDIO_DOCKER_HOST_BASE_URL}/v1`;
export const DEFAULT_LMSTUDIO_EMBEDDING_MODEL = LMSTUDIO_DEFAULT_EMBEDDING_MODEL;

export type LmstudioEmbeddingClient = {
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  model: string;
};

type FacadeModule = {
  buildLmstudioModelName: (model: {
    displayName: string;
    format: "gguf" | "mlx" | null;
    vision: boolean;
    reasoning: boolean;
  }) => string;
  mapLmstudioWireEntry: (entry: LmstudioModelWire) => LmstudioModelBase | null;
  mapLmstudioWireModelsToConfig: (models: LmstudioModelWire[]) => ModelDefinitionConfig[];
  normalizeLmstudioConfiguredCatalogEntries: (models: unknown) => unknown[];
  normalizeLmstudioConfiguredCatalogEntry: (entry: unknown) => unknown;
  normalizeLmstudioProviderConfig: (provider: ModelProviderConfig) => ModelProviderConfig;
  resolveLmstudioInferenceBase: (configuredBaseUrl?: string) => string;
  resolveLmstudioReasoningCapability: (entry: Pick<LmstudioModelWire, "capabilities">) => boolean;
  resolveLmstudioReasoningCompat: (
    entry: Pick<LmstudioModelWire, "capabilities">,
  ) => ModelDefinitionConfig["compat"] | undefined;
  resolveLmstudioServerBase: (configuredBaseUrl?: string) => string;
  resolveLoadedContextWindow: (entry: Pick<LmstudioModelWire, "loaded_instances">) => number | null;
  discoverLmstudioModels: (params?: {
    config?: CoreBlowConfig;
    baseUrl?: string;
    apiKey?: string;
    headers?: Record<string, string>;
  }) => Promise<ModelDefinitionConfig[]>;
  ensureLmstudioModelLoaded: (params: Record<string, unknown>) => Promise<unknown>;
  fetchLmstudioModels: (params?: {
    baseUrl?: string;
    apiKey?: string;
    headers?: Record<string, string>;
    ssrfPolicy?: unknown;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }) => Promise<FetchLmstudioModelsResult>;
  buildLmstudioAuthHeaders: (params: {
    apiKey?: string;
    json?: boolean;
    headers?: Record<string, string>;
  }) => Record<string, string> | undefined;
  resolveLmstudioConfiguredApiKey: (params: {
    config?: CoreBlowConfig;
    env?: NodeJS.ProcessEnv;
    path?: string;
  }) => Promise<string | undefined>;
  resolveLmstudioProviderHeaders: (params: {
    config?: CoreBlowConfig;
    env?: NodeJS.ProcessEnv;
    headers?: unknown;
    path?: string;
  }) => Promise<Record<string, string> | undefined>;
  resolveLmstudioRequestContext: (params: {
    config?: CoreBlowConfig;
    agentDir?: string;
    env?: NodeJS.ProcessEnv;
    headers?: unknown;
    providerHeaders?: unknown;
    path?: string;
  }) => Promise<{
    apiKey?: string;
    headers?: Record<string, string>;
  }>;
  resolveLmstudioRuntimeApiKey: (params: {
    config?: CoreBlowConfig;
    agentDir?: string;
    env?: NodeJS.ProcessEnv;
    headers?: unknown;
  }) => Promise<string | undefined>;
  createLmstudioSyntheticToolCallId: () => string;
  parseLmstudioPlainTextToolCalls: (
    text: string,
    allowedToolNames: Set<string>,
  ) => Array<Record<string, unknown>> | null;
  configureLmstudioNonInteractive: (
    ctx: ProviderAuthMethodNonInteractiveContext,
  ) => Promise<CoreBlowConfig | null>;
  discoverLmstudioProvider: (ctx: ProviderCatalogContext) => Promise<unknown>;
  prepareLmstudioDynamicModels: (
    ctx: ProviderPrepareDynamicModelContext,
  ) => Promise<ProviderRuntimeModel[]>;
  promptAndConfigureLmstudioInteractive: (params: Record<string, unknown>) => Promise<ProviderAuthResult>;
  createLmstudioEmbeddingProvider: (
    options: Record<string, unknown>,
  ) => Promise<{ provider: unknown; client: LmstudioEmbeddingClient }>;
  wrapLmstudioInferencePreload: (ctx: ProviderWrapStreamFnContext) => StreamFn | undefined;
};

function loadFacadeModule(): FacadeModule {
  return loadBundledPluginPublicSurfaceModuleSync<FacadeModule>({
    dirName: "lmstudio",
    artifactBasename: "api.js",
  });
}

export const buildLmstudioModelName: FacadeModule["buildLmstudioModelName"] = createLazyFacadeValue(
  loadFacadeModule,
  "buildLmstudioModelName",
);
export const mapLmstudioWireEntry: FacadeModule["mapLmstudioWireEntry"] = createLazyFacadeValue(
  loadFacadeModule,
  "mapLmstudioWireEntry",
);
export const mapLmstudioWireModelsToConfig: FacadeModule["mapLmstudioWireModelsToConfig"] =
  createLazyFacadeValue(loadFacadeModule, "mapLmstudioWireModelsToConfig");
export const normalizeLmstudioConfiguredCatalogEntries: FacadeModule["normalizeLmstudioConfiguredCatalogEntries"] =
  createLazyFacadeValue(loadFacadeModule, "normalizeLmstudioConfiguredCatalogEntries");
export const normalizeLmstudioConfiguredCatalogEntry: FacadeModule["normalizeLmstudioConfiguredCatalogEntry"] =
  createLazyFacadeValue(loadFacadeModule, "normalizeLmstudioConfiguredCatalogEntry");
export const normalizeLmstudioProviderConfig: FacadeModule["normalizeLmstudioProviderConfig"] =
  createLazyFacadeValue(loadFacadeModule, "normalizeLmstudioProviderConfig");
export const resolveLmstudioInferenceBase: FacadeModule["resolveLmstudioInferenceBase"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLmstudioInferenceBase");
export const resolveLmstudioReasoningCapability: FacadeModule["resolveLmstudioReasoningCapability"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLmstudioReasoningCapability");
export const resolveLmstudioReasoningCompat: FacadeModule["resolveLmstudioReasoningCompat"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLmstudioReasoningCompat");
export const resolveLmstudioServerBase: FacadeModule["resolveLmstudioServerBase"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLmstudioServerBase");
export const resolveLoadedContextWindow: FacadeModule["resolveLoadedContextWindow"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLoadedContextWindow");
export const discoverLmstudioModels: FacadeModule["discoverLmstudioModels"] = createLazyFacadeValue(
  loadFacadeModule,
  "discoverLmstudioModels",
);
export const ensureLmstudioModelLoaded: FacadeModule["ensureLmstudioModelLoaded"] =
  createLazyFacadeValue(loadFacadeModule, "ensureLmstudioModelLoaded");
export const fetchLmstudioModels: FacadeModule["fetchLmstudioModels"] = createLazyFacadeValue(
  loadFacadeModule,
  "fetchLmstudioModels",
);
export const buildLmstudioAuthHeaders: FacadeModule["buildLmstudioAuthHeaders"] =
  createLazyFacadeValue(loadFacadeModule, "buildLmstudioAuthHeaders");
export const resolveLmstudioConfiguredApiKey: FacadeModule["resolveLmstudioConfiguredApiKey"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLmstudioConfiguredApiKey");
export const resolveLmstudioProviderHeaders: FacadeModule["resolveLmstudioProviderHeaders"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLmstudioProviderHeaders");
export const resolveLmstudioRequestContext: FacadeModule["resolveLmstudioRequestContext"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLmstudioRequestContext");
export const resolveLmstudioRuntimeApiKey: FacadeModule["resolveLmstudioRuntimeApiKey"] =
  createLazyFacadeValue(loadFacadeModule, "resolveLmstudioRuntimeApiKey");
export const createLmstudioSyntheticToolCallId: FacadeModule["createLmstudioSyntheticToolCallId"] =
  createLazyFacadeValue(loadFacadeModule, "createLmstudioSyntheticToolCallId");
export const parseLmstudioPlainTextToolCalls: FacadeModule["parseLmstudioPlainTextToolCalls"] =
  createLazyFacadeValue(loadFacadeModule, "parseLmstudioPlainTextToolCalls");
export const configureLmstudioNonInteractive: FacadeModule["configureLmstudioNonInteractive"] =
  createLazyFacadeValue(loadFacadeModule, "configureLmstudioNonInteractive");
export const discoverLmstudioProvider: FacadeModule["discoverLmstudioProvider"] =
  createLazyFacadeValue(loadFacadeModule, "discoverLmstudioProvider");
export const prepareLmstudioDynamicModels: FacadeModule["prepareLmstudioDynamicModels"] =
  createLazyFacadeValue(loadFacadeModule, "prepareLmstudioDynamicModels");
export const promptAndConfigureLmstudioInteractive: FacadeModule["promptAndConfigureLmstudioInteractive"] =
  createLazyFacadeValue(loadFacadeModule, "promptAndConfigureLmstudioInteractive");
export const createLmstudioEmbeddingProvider: FacadeModule["createLmstudioEmbeddingProvider"] =
  createLazyFacadeValue(loadFacadeModule, "createLmstudioEmbeddingProvider");
export const wrapLmstudioInferencePreload: FacadeModule["wrapLmstudioInferencePreload"] =
  createLazyFacadeValue(loadFacadeModule, "wrapLmstudioInferencePreload");
