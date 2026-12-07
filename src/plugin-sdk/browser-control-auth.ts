// Manual facade. Keep loader boundary explicit.
import type { CoreBlowConfig } from "../config/config.js";
import { createLazyFacadeValue, loadBundledPluginPublicSurfaceModuleSync } from "./facade-runtime.js";

export type BrowserControlAuth = {
  token?: string;
  password?: string;
};

type FacadeModule = {
  ensureBrowserControlAuth: (params: {
    cfg: CoreBlowConfig;
    env?: NodeJS.ProcessEnv;
  }) => Promise<{
    auth: BrowserControlAuth;
    generatedToken?: string;
  }>;
  resolveBrowserControlAuth: (
    cfg: CoreBlowConfig | undefined,
    env?: NodeJS.ProcessEnv,
  ) => BrowserControlAuth;
  shouldAutoGenerateBrowserAuth: (env: NodeJS.ProcessEnv) => boolean;
};

function loadFacadeModule(): FacadeModule {
  return loadBundledPluginPublicSurfaceModuleSync<FacadeModule>({
    dirName: "browser",
    artifactBasename: "runtime-api.js",
  });
}

export const ensureBrowserControlAuth: FacadeModule["ensureBrowserControlAuth"] =
  createLazyFacadeValue(loadFacadeModule, "ensureBrowserControlAuth");
export const resolveBrowserControlAuth: FacadeModule["resolveBrowserControlAuth"] =
  createLazyFacadeValue(loadFacadeModule, "resolveBrowserControlAuth");
export const shouldAutoGenerateBrowserAuth: FacadeModule["shouldAutoGenerateBrowserAuth"] =
  createLazyFacadeValue(loadFacadeModule, "shouldAutoGenerateBrowserAuth");
