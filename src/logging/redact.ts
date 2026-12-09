import { loadCoreBlowNative } from "../../packages/native/index.js";
import type { CoreBlowConfig } from "../config/config.js";
import { compileConfigRegex } from "../security/config-regex.js";
import { getDynamicRedactionSecrets } from "../security/secret-redactor.js";
import { resolveNodeRequireFromMeta } from "./node-require.js";
import { replacePatternBounded } from "./redact-bounded.js";

const requireConfig = resolveNodeRequireFromMeta(import.meta.url);

export type RedactSensitiveMode = "off" | "tools";

const DEFAULT_REDACT_MODE: RedactSensitiveMode = "tools";
const DEFAULT_REDACT_MIN_LENGTH = 18;
const DEFAULT_REDACT_KEEP_START = 6;
const DEFAULT_REDACT_KEEP_END = 4;

const DEFAULT_REDACT_PATTERNS: string[] = [
  // ENV-style assignments.
  String.raw`\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)\b\s*[=:]\s*(["']?)([^\s"'\\]+)\1`,
  // JSON fields.
  String.raw`"(?:apiKey|token|secret|password|passwd|accessToken|refreshToken)"\s*:\s*"([^"]+)"`,
  // CLI flags.
  String.raw`--(?:api[-_]?key|token|secret|password|passwd)\s+(["']?)([^\s"']+)\1`,
  // Authorization headers.
  String.raw`Authorization\s*[:=]\s*Bearer\s+([A-Za-z0-9._\-+=]+)`,
  String.raw`\bBearer\s+([A-Za-z0-9._\-+=]{18,})\b`,
  // PEM blocks.
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----`,
  // Common token prefixes.
  String.raw`\b(sk-[A-Za-z0-9_-]{8,})\b`,
  String.raw`\b(ghp_[A-Za-z0-9]{20,})\b`,
  String.raw`\b(github_pat_[A-Za-z0-9_]{20,})\b`,
  String.raw`\b(xox[baprs]-[A-Za-z0-9-]{10,})\b`,
  String.raw`\b(xapp-[A-Za-z0-9-]{10,})\b`,
  String.raw`\b(gsk_[A-Za-z0-9_-]{10,})\b`,
  String.raw`\b(AIza[0-9A-Za-z\-_]{20,})\b`,
  String.raw`\b(pplx-[A-Za-z0-9_-]{10,})\b`,
  String.raw`\b(npm_[A-Za-z0-9]{10,})\b`,
  // Telegram Bot API URLs embed the token as `/bot<token>/...` (no word-boundary before digits).
  String.raw`\bbot(\d{6,}:[A-Za-z0-9_-]{20,})\b`,
  String.raw`\b(\d{6,}:[A-Za-z0-9_-]{20,})\b`,
];

type RedactOptions = {
  mode?: RedactSensitiveMode;
  patterns?: string[];
};

const CONFIG_REDACTION_CACHE_TTL_MS = 5_000;
const MAX_COMPILED_PATTERN_CACHE_ENTRIES = 256;
const MAX_PATTERN_LIST_CACHE_ENTRIES = 64;

let cachedDefaultPatterns: RegExp[] | null = null;
const compiledPatternCache = new Map<string, RegExp | null>();
const compiledPatternListCache = new Map<string, RegExp[]>();

let cachedConfigRedaction: {
  value: RedactOptions;
  cachedAt: number;
  expiresAt: number;
} | null = null;
let configLoaderForTests: (() => CoreBlowConfig["logging"] | undefined) | null = null;
let patternCompileCount = 0;
let configLoadCount = 0;
let configCacheHitCount = 0;

function normalizeMode(value?: string): RedactSensitiveMode {
  return value === "off" ? "off" : DEFAULT_REDACT_MODE;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.size >= maxEntries && !map.has(key)) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

function parsePattern(raw: string): RegExp | null {
  if (!raw.trim()) {
    return null;
  }
  if (compiledPatternCache.has(raw)) {
    return compiledPatternCache.get(raw) ?? null;
  }
  patternCompileCount += 1;
  const match = raw.match(/^\/(.+)\/([gimsuy]*)$/);
  const compiled = match
    ? (compileConfigRegex(match[1], match[2].includes("g") ? match[2] : `${match[2]}g`)?.regex ??
      null)
    : (compileConfigRegex(raw, "gi")?.regex ?? null);
  setBoundedMapEntry(compiledPatternCache, raw, compiled, MAX_COMPILED_PATTERN_CACHE_ENTRIES);
  return compiled;
}

function compilePatternList(source: readonly string[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const raw of source) {
    const re = parsePattern(raw);
    if (re) {
      compiled.push(re);
    }
  }
  return compiled;
}

function resolvePatterns(value?: string[]): RegExp[] {
  if (!value?.length) {
    if (!cachedDefaultPatterns) {
      cachedDefaultPatterns = compilePatternList(DEFAULT_REDACT_PATTERNS);
    }
    return cachedDefaultPatterns;
  }
  const cacheKey = JSON.stringify(value);
  const cached = compiledPatternListCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const compiled = compilePatternList(value);
  setBoundedMapEntry(compiledPatternListCache, cacheKey, compiled, MAX_PATTERN_LIST_CACHE_ENTRIES);
  return compiled;
}

function maskToken(token: string): string {
  if (token.length < DEFAULT_REDACT_MIN_LENGTH) {
    return "***";
  }
  const start = token.slice(0, DEFAULT_REDACT_KEEP_START);
  const end = token.slice(-DEFAULT_REDACT_KEEP_END);
  return `${start}…${end}`;
}

function redactPemBlock(block: string): string {
  const lines = block.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) {
    return "***";
  }
  return `${lines[0]}\n…redacted…\n${lines[lines.length - 1]}`;
}

function redactMatch(match: string, groups: string[]): string {
  if (match.includes("PRIVATE KEY-----")) {
    return redactPemBlock(match);
  }
  const token =
    groups.filter((value) => typeof value === "string" && value.length > 0).at(-1) ?? match;
  const masked = maskToken(token);
  if (token === match) {
    return masked;
  }
  return match.replace(token, masked);
}

function redactText(text: string, patterns: RegExp[]): string {
  let next = text;
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    next = replacePatternBounded(next, pattern, (...args: string[]) =>
      redactMatch(args[0], args.slice(1, args.length - 2)),
    );
  }
  return next;
}

function resolveConfigRedaction(): RedactOptions {
  const now = Date.now();
  if (
    cachedConfigRedaction &&
    now >= cachedConfigRedaction.cachedAt &&
    now < cachedConfigRedaction.expiresAt
  ) {
    configCacheHitCount += 1;
    return cachedConfigRedaction.value;
  }
  configLoadCount += 1;
  let cfg: CoreBlowConfig["logging"] | undefined;
  try {
    if (configLoaderForTests) {
      cfg = configLoaderForTests();
    } else {
      const loaded = requireConfig?.("../config/config.js") as
        | {
            loadConfig?: () => CoreBlowConfig;
          }
        | undefined;
      cfg = loaded?.loadConfig?.().logging;
    }
  } catch {
    cfg = undefined;
  }
  const resolved: RedactOptions = {
    mode: normalizeMode(cfg?.redactSensitive),
    patterns: cfg?.redactPatterns,
  };
  cachedConfigRedaction = {
    value: resolved,
    cachedAt: now,
    expiresAt: now + CONFIG_REDACTION_CACHE_TTL_MS,
  };
  return resolved;
}

export function resetRedactionCache(): void {
  cachedConfigRedaction = null;
  cachedDefaultPatterns = null;
  compiledPatternCache.clear();
  compiledPatternListCache.clear();
  patternCompileCount = 0;
  configLoadCount = 0;
  configCacheHitCount = 0;
}

export function setRedactConfigLoaderForTests(
  loader: (() => CoreBlowConfig["logging"] | undefined) | null,
): void {
  configLoaderForTests = loader;
  cachedConfigRedaction = null;
}

export const __redactTest__ = {
  resetRedactionCache,
  setRedactConfigLoaderForTests,
  getCacheStats: () => ({
    defaultCompiled: cachedDefaultPatterns !== null,
    singlePatternCacheSize: compiledPatternCache.size,
    patternListCacheSize: compiledPatternListCache.size,
    patternCompileCount,
    configLoadCount,
    configCacheHitCount,
    configCacheTtlMs: CONFIG_REDACTION_CACHE_TTL_MS,
  }),
};

export function redactSensitiveText(text: string, options?: RedactOptions): string {
  if (!text) {
    return text;
  }
  let next = text;
  const dynamicSecrets = getDynamicRedactionSecrets();
  if (dynamicSecrets.length > 0) {
    const native = loadCoreBlowNative();
    if (native && typeof native.redactDynamicSecretsFast === "function") {
      next = native.redactDynamicSecretsFast(next, [...dynamicSecrets], "[REDACTED_VAULT_SECRET]");
    } else {
      for (const secret of dynamicSecrets) {
        if (next.includes(secret)) {
          next = next.replaceAll(secret, "[REDACTED_VAULT_SECRET]");
        }
      }
    }
  }
  const resolved = options ?? resolveConfigRedaction();
  if (normalizeMode(resolved.mode) === "off") {
    return next;
  }
  const patterns = resolvePatterns(resolved.patterns);
  if (!patterns.length) {
    return next;
  }
  return redactText(next, patterns);
}

export function redactToolDetail(detail: string): string {
  const resolved = resolveConfigRedaction();
  if (normalizeMode(resolved.mode) !== "tools") {
    return detail;
  }
  return redactSensitiveText(detail, resolved);
}

export function getDefaultRedactPatterns(): string[] {
  return [...DEFAULT_REDACT_PATTERNS];
}
