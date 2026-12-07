// Manual facade. Keep loader boundary explicit.
import { createLazyFacadeValue, loadBundledPluginPublicSurfaceModuleSync } from "./facade-runtime.js";

export type BrowserExecutable = {
  kind: "brave" | "canary" | "chromium" | "chrome" | "custom" | "edge";
  path: string;
};

type FacadeModule = {
  parseBrowserMajorVersion: (rawVersion: string | null | undefined) => number | null;
  readBrowserVersion: (executablePath: string) => string | null;
  resolveGoogleChromeExecutableForPlatform: (platform: NodeJS.Platform) => BrowserExecutable | null;
};

function loadFacadeModule(): FacadeModule {
  return loadBundledPluginPublicSurfaceModuleSync<FacadeModule>({
    dirName: "browser",
    artifactBasename: "runtime-api.js",
  });
}

export const parseBrowserMajorVersion: FacadeModule["parseBrowserMajorVersion"] =
  createLazyFacadeValue(loadFacadeModule, "parseBrowserMajorVersion");
export const readBrowserVersion: FacadeModule["readBrowserVersion"] = createLazyFacadeValue(
  loadFacadeModule,
  "readBrowserVersion",
);
export const resolveGoogleChromeExecutableForPlatform: FacadeModule["resolveGoogleChromeExecutableForPlatform"] =
  createLazyFacadeValue(loadFacadeModule, "resolveGoogleChromeExecutableForPlatform");
