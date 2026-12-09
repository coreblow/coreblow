import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isCoreBlowNativeDisabled,
  loadCoreBlowNative,
  resetCoreBlowNativeCacheForTest,
  resolveNativePlatformTriple,
} from "./index.js";

const ORIGINAL_DISABLE_NATIVE = process.env.COREBLOW_DISABLE_NATIVE;

function hasLocalNativeBinary(): boolean {
  const triple = resolveNativePlatformTriple();
  if (!triple) {
    return false;
  }
  const packageDir = path.dirname(fileURLToPath(import.meta.url));
  return fs.existsSync(path.join(packageDir, `coreblow-native.${triple}.node`));
}

describe("@coreblow/native loader", () => {
  beforeEach(() => {
    delete process.env.COREBLOW_DISABLE_NATIVE;
    resetCoreBlowNativeCacheForTest();
  });

  afterEach(() => {
    if (ORIGINAL_DISABLE_NATIVE === undefined) {
      delete process.env.COREBLOW_DISABLE_NATIVE;
    } else {
      process.env.COREBLOW_DISABLE_NATIVE = ORIGINAL_DISABLE_NATIVE;
    }
    resetCoreBlowNativeCacheForTest();
  });

  it("loads the native binding when built or falls back to null when absent", () => {
    expect(isCoreBlowNativeDisabled()).toBe(false);
    const binding = loadCoreBlowNative();
    if (hasLocalNativeBinary()) {
      expect(binding).not.toBeNull();
      expect(binding?.nativeVersion()).toMatch(/^\d+\.\d+\.\d+/);
    } else {
      expect(binding).toBeNull();
    }
  });

  it("returns null when COREBLOW_DISABLE_NATIVE=1 is set", () => {
    process.env.COREBLOW_DISABLE_NATIVE = "1";
    expect(isCoreBlowNativeDisabled()).toBe(true);
    expect(loadCoreBlowNative()).toBeNull();

    process.env.COREBLOW_DISABLE_NATIVE = "TRUE";
    expect(isCoreBlowNativeDisabled()).toBe(true);
    expect(loadCoreBlowNative()).toBeNull();
  });

  it("caches lookup results and supports cache reset", () => {
    const first = loadCoreBlowNative();
    const second = loadCoreBlowNative();
    expect(second).toBe(first);

    resetCoreBlowNativeCacheForTest();
    const third = loadCoreBlowNative();
    expect(third).toBe(first);
  });

  it("resolves supported platform triples accurately", () => {
    expect(resolveNativePlatformTriple("darwin", "arm64", false)).toBe("darwin-arm64");
    expect(resolveNativePlatformTriple("darwin", "x64", false)).toBe("darwin-x64");
    expect(resolveNativePlatformTriple("linux", "x64", false)).toBe("linux-x64-gnu");
    expect(resolveNativePlatformTriple("linux", "x64", true)).toBe("linux-x64-musl");
    expect(resolveNativePlatformTriple("linux", "arm64", false)).toBe("linux-arm64-gnu");
    expect(resolveNativePlatformTriple("linux", "arm64", true)).toBe("linux-arm64-musl");
    expect(resolveNativePlatformTriple("win32", "x64", false)).toBe("win32-x64-msvc");
    expect(resolveNativePlatformTriple("win32", "arm64", false)).toBe("win32-arm64-msvc");
    expect(resolveNativePlatformTriple("freebsd", "x64", false)).toBeNull();
  });
});
