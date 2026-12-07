// Manual facade. Keep loader boundary explicit.
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { FallbackAttempt } from "../agents/model-fallback.types.js";
import type { CoreBlowConfig } from "../config/types.js";
import type {
  GeneratedVideoAsset,
  VideoGenerationProvider,
  VideoGenerationResolution,
  VideoGenerationSourceAsset,
} from "../video-generation/types.js";
import { createLazyFacadeValue, loadBundledPluginPublicSurfaceModuleSync } from "./facade-runtime.js";

export type GenerateVideoParams = {
  cfg: CoreBlowConfig;
  prompt: string;
  agentDir?: string;
  authStore?: AuthProfileStore;
  modelOverride?: string;
  size?: string;
  aspectRatio?: string;
  resolution?: VideoGenerationResolution;
  durationSeconds?: number;
  audio?: boolean;
  watermark?: boolean;
  inputImages?: VideoGenerationSourceAsset[];
  inputVideos?: VideoGenerationSourceAsset[];
  inputAudios?: VideoGenerationSourceAsset[];
  providerOptions?: Record<string, unknown>;
};

export type GenerateVideoRuntimeResult = {
  videos: GeneratedVideoAsset[];
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
  metadata?: Record<string, unknown>;
};

type FacadeModule = {
  generateVideo: (params: GenerateVideoParams) => Promise<GenerateVideoRuntimeResult>;
  listRuntimeVideoGenerationProviders: (params?: {
    config?: CoreBlowConfig;
  }) => VideoGenerationProvider[];
};

function loadFacadeModule(): FacadeModule {
  return loadBundledPluginPublicSurfaceModuleSync<FacadeModule>({
    dirName: "video-generation-core",
    artifactBasename: "runtime-api.js",
  });
}

export const generateVideo: FacadeModule["generateVideo"] = createLazyFacadeValue(
  loadFacadeModule,
  "generateVideo",
);
export const listRuntimeVideoGenerationProviders: FacadeModule["listRuntimeVideoGenerationProviders"] =
  createLazyFacadeValue(loadFacadeModule, "listRuntimeVideoGenerationProviders");
