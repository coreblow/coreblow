declare const __COREBLOW_VERSION__: string | undefined;

/**
 * Canonical Control UI version injected from the root package.json at build time.
 */
export const CONTROL_UI_VERSION =
  typeof __COREBLOW_VERSION__ === "string" && __COREBLOW_VERSION__.trim().length > 0
    ? __COREBLOW_VERSION__.trim().replace(/^v/i, "")
    : "2.6.0";

/**
 * Formats the authoritative display version, preferring the connected Gateway hello-ok version.
 */
export function formatCoreBlowVersion(serverVersion?: string | null): string {
  const raw = serverVersion?.trim() || CONTROL_UI_VERSION;
  return raw.startsWith("v") ? raw : `v${raw}`;
}
