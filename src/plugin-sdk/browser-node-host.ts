// Manual facade. Keep loader boundary explicit.
import { createLazyFacadeValue, loadBundledPluginPublicSurfaceModuleSync } from "./facade-runtime.js";

type FacadeModule = {
  runBrowserProxyCommand: (paramsJSON?: string | null) => Promise<string>;
};

function loadFacadeModule(): FacadeModule {
  return loadBundledPluginPublicSurfaceModuleSync<FacadeModule>({
    dirName: "browser",
    artifactBasename: "runtime-api.js",
  });
}

export const runBrowserProxyCommand: FacadeModule["runBrowserProxyCommand"] = createLazyFacadeValue(
  loadFacadeModule,
  "runBrowserProxyCommand",
);
