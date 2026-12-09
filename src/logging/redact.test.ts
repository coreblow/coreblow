import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCoreBlowNativeCacheForTest } from "../../packages/native/index.js";
import {
  clearDynamicRedactionSecretsForTest,
  registerDynamicRedactionSecrets,
} from "../security/secret-redactor.js";
import {
  __redactTest__,
  getDefaultRedactPatterns,
  redactSensitiveText,
  redactToolDetail,
  resetRedactionCache,
  setRedactConfigLoaderForTests,
} from "./redact.js";

const ORIGINAL_DISABLE_NATIVE = process.env.COREBLOW_DISABLE_NATIVE;

function restoreNativeEnv(): void {
  if (ORIGINAL_DISABLE_NATIVE === undefined) {
    delete process.env.COREBLOW_DISABLE_NATIVE;
  } else {
    process.env.COREBLOW_DISABLE_NATIVE = ORIGINAL_DISABLE_NATIVE;
  }
  resetCoreBlowNativeCacheForTest();
}

const defaults = getDefaultRedactPatterns();

describe("redactSensitiveText", () => {
  it("masks env assignments while keeping the key", () => {
    const input = "OPENAI_API_KEY=sk-1234567890abcdef";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("OPENAI_API_KEY=sk-123…cdef");
  });

  it("masks CLI flags", () => {
    const input = "curl --token abcdef1234567890ghij https://api.test";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("curl --token abcdef…ghij https://api.test");
  });

  it("masks JSON fields", () => {
    const input = '{"token":"abcdef1234567890ghij"}';
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe('{"token":"abcdef…ghij"}');
  });

  it("masks bearer tokens", () => {
    const input = "Authorization: Bearer abcdef1234567890ghij";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("Authorization: Bearer abcdef…ghij");
  });

  it("masks Telegram-style tokens", () => {
    const input = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("123456…cdef");
  });

  it("masks Telegram Bot API URL tokens", () => {
    const input =
      "GET https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef/getMe HTTP/1.1";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("GET https://api.telegram.org/bot123456…cdef/getMe HTTP/1.1");
  });

  it("redacts short tokens fully", () => {
    const input = "TOKEN=shortvalue";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("TOKEN=***");
  });

  it("redacts private key blocks", () => {
    const input = [
      "-----BEGIN PRIVATE KEY-----",
      "ABCDEF1234567890",
      "ZYXWVUT987654321",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe(
      ["-----BEGIN PRIVATE KEY-----", "…redacted…", "-----END PRIVATE KEY-----"].join("\n"),
    );
  });

  it("honors custom patterns with flags", () => {
    const input = "token=abcdef1234567890ghij";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: ["/token=([A-Za-z0-9]+)/i"],
    });
    expect(output).toBe("token=abcdef…ghij");
  });

  it("ignores unsafe nested-repetition custom patterns", () => {
    const input = `${"a".repeat(28)}!`;
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: ["(a+)+$"],
    });
    expect(output).toBe(input);
  });

  it("redacts large payloads with bounded regex passes", () => {
    const input = `${"x".repeat(40_000)} OPENAI_API_KEY=sk-1234567890abcdef ${"y".repeat(40_000)}`;
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toContain("OPENAI_API_KEY=sk-123…cdef");
  });

  it("skips redaction when mode is off", () => {
    const input = "OPENAI_API_KEY=sk-1234567890abcdef";
    const output = redactSensitiveText(input, {
      mode: "off",
      patterns: defaults,
    });
    expect(output).toBe(input);
  });

  it("scrubs dynamic vault secrets consistently in native and fallback modes", () => {
    try {
      registerDynamicRedactionSecrets(["vault_secret_base", "vault_secret_base_extended"]);
      const input = "first=vault_secret_base_extended second=vault_secret_base";

      delete process.env.COREBLOW_DISABLE_NATIVE;
      resetCoreBlowNativeCacheForTest();
      const nativeOrAuto = redactSensitiveText(input, { mode: "off", patterns: defaults });

      process.env.COREBLOW_DISABLE_NATIVE = "1";
      resetCoreBlowNativeCacheForTest();
      const fallback = redactSensitiveText(input, { mode: "off", patterns: defaults });

      expect(nativeOrAuto).toBe("first=[REDACTED_VAULT_SECRET] second=[REDACTED_VAULT_SECRET]");
      expect(nativeOrAuto).toEqual(fallback);
    } finally {
      clearDynamicRedactionSecretsForTest();
      restoreNativeEnv();
    }
  });
});

describe("redaction caching", () => {
  afterEach(() => {
    setRedactConfigLoaderForTests(null);
    resetRedactionCache();
    vi.useRealTimers();
  });

  it("caches compiled default patterns across repeated calls", () => {
    resetRedactionCache();
    const input = "OPENAI_API_KEY=sk-1234567890abcdef";

    for (let i = 0; i < 10; i += 1) {
      expect(redactSensitiveText(input, { mode: "tools" })).toBe("OPENAI_API_KEY=sk-123…cdef");
    }

    const stats = __redactTest__.getCacheStats();
    expect(stats.defaultCompiled).toBe(true);
    expect(stats.patternCompileCount).toBe(defaults.length);
  });

  it("caches compiled custom pattern arrays across fresh array instances", () => {
    resetRedactionCache();
    const input = "token=abcdef1234567890ghij";

    for (let i = 0; i < 5; i += 1) {
      expect(
        redactSensitiveText(input, {
          mode: "tools",
          patterns: ["/token=([A-Za-z0-9]+)/i"],
        }),
      ).toBe("token=abcdef…ghij");
    }

    const stats = __redactTest__.getCacheStats();
    expect(stats.patternListCacheSize).toBe(1);
    expect(stats.patternCompileCount).toBe(1);
  });

  it("caches config redaction resolution within TTL and invalidates on reset or expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T10:00:00.000Z"));
    resetRedactionCache();

    let mode: "tools" | "off" = "tools";
    const loader = vi.fn(() => ({ redactSensitive: mode }));
    setRedactConfigLoaderForTests(loader);

    const input = "OPENAI_API_KEY=sk-1234567890abcdef";
    expect(redactSensitiveText(input)).toBe("OPENAI_API_KEY=sk-123…cdef");
    expect(redactToolDetail(input)).toBe("OPENAI_API_KEY=sk-123…cdef");
    expect(redactSensitiveText(input)).toBe("OPENAI_API_KEY=sk-123…cdef");
    expect(loader).toHaveBeenCalledTimes(1);

    const statsBeforeExpiry = __redactTest__.getCacheStats();
    expect(statsBeforeExpiry.configLoadCount).toBe(1);
    expect(statsBeforeExpiry.configCacheHitCount).toBeGreaterThanOrEqual(2);

    // Advance past TTL: config should be reloaded.
    mode = "off";
    vi.advanceTimersByTime(statsBeforeExpiry.configCacheTtlMs + 1);
    expect(redactSensitiveText(input)).toBe(input);
    expect(loader).toHaveBeenCalledTimes(2);

    // Explicit reset invalidates immediately without waiting for TTL.
    mode = "tools";
    resetRedactionCache();
    expect(redactSensitiveText(input)).toBe("OPENAI_API_KEY=sk-123…cdef");
    expect(loader).toHaveBeenCalledTimes(3);
  });
});
