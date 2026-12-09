import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface PinnedWriteOptions {
  rootPath: string;
  relativeParentPath: string;
  basename: string;
  mkdir: boolean;
  mode: number;
}

export interface PinnedWriteIdentity {
  dev: number;
  ino: number;
}

export interface CoreBlowNativeBinding {
  nativeVersion(): string;
  pinnedWriteFile(options: PinnedWriteOptions, data: Buffer): PinnedWriteIdentity;
  resamplePcm(input: Buffer, inputSampleRate: number, outputSampleRate: number): Buffer;
  pcmToMulaw(pcm: Buffer): Buffer;
  mulawToPcm(mulaw: Buffer): Buffer;
}

const nativeRequire = createRequire(import.meta.url);

let cachedBinding: CoreBlowNativeBinding | null | undefined;

export function isCoreBlowNativeDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.COREBLOW_DISABLE_NATIVE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function detectLinuxMusl(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const report = process.report?.getReport?.();
    if (report && typeof report === "object" && "header" in report) {
      const header = (report as { header?: { glibcVersionRuntime?: unknown } }).header;
      if (
        typeof header?.glibcVersionRuntime === "string" &&
        header.glibcVersionRuntime.length > 0
      ) {
        return false;
      }
      return true;
    }
  } catch {
    // Fall through to filesystem probe when process.report is unavailable (e.g. Bun).
  }
  try {
    const entries = fs.readdirSync("/lib");
    return entries.some((entry) => entry.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

export function resolveNativePlatformTriple(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  isMusl: boolean = platform === "linux" ? detectLinuxMusl() : false,
): string | null {
  if (platform === "darwin") {
    if (arch === "arm64") {
      return "darwin-arm64";
    }
    if (arch === "x64") {
      return "darwin-x64";
    }
    return null;
  }
  if (platform === "linux") {
    const abi = isMusl ? "musl" : "gnu";
    if (arch === "x64") {
      return `linux-x64-${abi}`;
    }
    if (arch === "arm64") {
      return `linux-arm64-${abi}`;
    }
    return null;
  }
  if (platform === "win32") {
    if (arch === "x64") {
      return "win32-x64-msvc";
    }
    if (arch === "arm64") {
      return "win32-arm64-msvc";
    }
    return null;
  }
  return null;
}

function isCoreBlowNativeBinding(candidate: unknown): candidate is CoreBlowNativeBinding {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const record = candidate as Record<string, unknown>;
  return (
    typeof record.nativeVersion === "function" &&
    typeof record.pinnedWriteFile === "function" &&
    typeof record.resamplePcm === "function" &&
    typeof record.pcmToMulaw === "function" &&
    typeof record.mulawToPcm === "function"
  );
}

function tryRequireBinding(specifier: string): CoreBlowNativeBinding | null {
  try {
    const loaded: unknown = nativeRequire(specifier);
    return isCoreBlowNativeBinding(loaded) ? loaded : null;
  } catch {
    return null;
  }
}

function loadBindingUncached(): CoreBlowNativeBinding | null {
  const triple = resolveNativePlatformTriple();
  if (!triple) {
    return null;
  }

  const packageDir = path.dirname(fileURLToPath(import.meta.url));
  const localBinaryPath = path.join(packageDir, `coreblow-native.${triple}.node`);
  if (fs.existsSync(localBinaryPath)) {
    const localBinding = tryRequireBinding(localBinaryPath);
    if (localBinding) {
      return localBinding;
    }
  }

  return tryRequireBinding(`@coreblow/native-${triple}`);
}

/**
 * Load the optional N-API v9 native acceleration addon.
 * Returns `null` when disabled via `COREBLOW_DISABLE_NATIVE=1` or when no
 * prebuilt binary is available for the current platform, allowing callers to
 * fall back seamlessly to pure TypeScript.
 */
export function loadCoreBlowNative(): CoreBlowNativeBinding | null {
  if (isCoreBlowNativeDisabled()) {
    return null;
  }
  if (cachedBinding !== undefined) {
    return cachedBinding;
  }
  cachedBinding = loadBindingUncached();
  return cachedBinding;
}

export function resetCoreBlowNativeCacheForTest(): void {
  cachedBinding = undefined;
}
