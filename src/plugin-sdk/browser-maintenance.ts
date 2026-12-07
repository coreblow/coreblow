// Manual facade. Keep loader boundary explicit.
import { createLazyFacadeValue, loadBundledPluginPublicSurfaceModuleSync } from "./facade-runtime.js";
export { movePathToTrash, type MovePathToTrashOptions } from "./browser-trash.js";

type FacadeModule = {
  closeTrackedBrowserTabsForSessions: (params: {
    sessionKeys: Array<string | undefined>;
    closeTab?: (tab: { targetId: string; baseUrl?: string; profile?: string }) => Promise<void>;
    onWarn?: (message: string) => void;
  }) => Promise<number>;
};

function loadFacadeModule(): FacadeModule {
  return loadBundledPluginPublicSurfaceModuleSync<FacadeModule>({
    dirName: "browser",
    artifactBasename: "runtime-api.js",
  });
}

export const closeTrackedBrowserTabsForSessions: FacadeModule["closeTrackedBrowserTabsForSessions"] =
  createLazyFacadeValue(loadFacadeModule, "closeTrackedBrowserTabsForSessions");
