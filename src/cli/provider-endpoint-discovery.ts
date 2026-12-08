/**
 * Shared model discovery helpers for Custom OpenAI-Compatible Endpoints,
 * Local Ollama instances, and Cloud/Local LLM providers. Used by both Ink TUI
 * (FirstRunWizard) and Gateway microkernel HTTP routes so Desktop, CLI, and TUI
 * share identical endpoint probing behavior.
 */

import { KNOWN_AUTH_PROVIDERS } from "../commands/auth/known-providers.js";

export const CURATED_OLLAMA_MODELS: readonly string[] = [
  "ollama/llama3.3",
  "ollama/qwen2.5-coder",
  "ollama/deepseek-r1",
];

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.goog",
  "metadata.google.internal",
  "metadata.azure.internal",
  "metadata.aws.internal",
  "instance-data",
]);

function isBlockedIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return false;
  }
  const octets = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) {
    return false;
  }
  const [a, b, c, d] = octets;
  // Unspecified 0.0.0.0/8
  if (a === 0) {
    return true;
  }
  // Link-local / Cloud IMDS 169.254.0.0/16
  if (a === 169 && b === 254) {
    return true;
  }
  // Alibaba Cloud IMDS 100.100.100.200
  if (a === 100 && b === 100 && c === 100 && d === 200) {
    return true;
  }
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  const withoutZone = rawHost.split("%")[0]?.toLowerCase() ?? "";
  if (!withoutZone) {
    return true;
  }
  // Unspecified :: / 0:0:0:0:0:0:0:0
  if (withoutZone === "::" || /^0(:0)*$/.test(withoutZone)) {
    return true;
  }
  // AWS IPv6 IMDS fd00:ec2::254
  if (withoutZone === "fd00:ec2::254") {
    return true;
  }
  // Link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f](:|$)/.test(withoutZone)) {
    return true;
  }
  // IPv4-mapped IPv6 (WHATWG URL normalizes dotted IPv4 into hex pairs ::ffff:XXXX:YYYY)
  const v4MappedHex = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(
    withoutZone,
  );
  if (v4MappedHex) {
    const hi = Number.parseInt(v4MappedHex[1]!, 16);
    const lo = Number.parseInt(v4MappedHex[2]!, 16);
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4(dotted);
  }
  const v4MappedDotted = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/.exec(withoutZone);
  if (v4MappedDotted) {
    return isBlockedIpv4(v4MappedDotted[1]!);
  }
  return false;
}

export function validateProviderDiscoveryUrl(
  rawUrl: string,
): { ok: true; normalizedUrl: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "Empty Base URL" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Base URL must be a valid http:// or https:// URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Base URL must use http:// or https://" };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "Base URL must include a hostname" };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Base URL must not contain embedded credentials; use the API Key field instead",
    };
  }

  const rawHost = parsed.hostname.toLowerCase();
  const unbracketed = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1)
    : rawHost;
  const hostNoTrailingDot = unbracketed.replace(/\.+$/, "");

  if (
    BLOCKED_METADATA_HOSTS.has(hostNoTrailingDot) ||
    hostNoTrailingDot.endsWith(".metadata.google.internal") ||
    hostNoTrailingDot.endsWith(".metadata.goog")
  ) {
    return { ok: false, error: "Blocked cloud metadata hostname in Base URL" };
  }
  if (isBlockedIpv4(hostNoTrailingDot)) {
    return { ok: false, error: "Blocked link-local or metadata IP address in Base URL" };
  }
  if (hostNoTrailingDot.includes(":") && isBlockedIpv6(hostNoTrailingDot)) {
    return { ok: false, error: "Blocked link-local or metadata IPv6 address in Base URL" };
  }

  return { ok: true, normalizedUrl: trimmed.replace(/\/+$/, "") };
}

async function fetchWithValidatedRedirects(
  endpoint: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
  fetchImpl: typeof fetch,
  maxRedirects = 2,
): Promise<Response> {
  let currentUrl = endpoint;
  for (let hops = 0; hops <= maxRedirects; hops += 1) {
    const res = await fetchImpl(currentUrl, {
      ...init,
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.("location");
      if (!location) {
        return res;
      }
      if (hops === maxRedirects) {
        throw new Error("Too many redirects while discovering models");
      }
      const resolved = new URL(location, currentUrl).toString();
      const check = validateProviderDiscoveryUrl(resolved);
      if (!check.ok) {
        throw new Error(`Redirect blocked: ${check.error}`);
      }
      currentUrl = resolved;
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects while discovering models");
}

export function extractEndpointModelIds(payload: unknown): string[] {
  const rawList: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? Array.isArray((payload as { data?: unknown }).data)
        ? (payload as { data: unknown[] }).data
        : Array.isArray((payload as { models?: unknown }).models)
          ? (payload as { models: unknown[] }).models
          : []
      : [];

  const seen = new Set<string>();
  const models: string[] = [];
  for (const item of rawList) {
    let rawId = "";
    if (typeof item === "string") {
      rawId = item.trim();
    } else if (item && typeof item === "object") {
      const candidate = item as { id?: unknown; name?: unknown; model?: unknown };
      if (typeof candidate.id === "string") {
        rawId = candidate.id.trim();
      } else if (typeof candidate.model === "string") {
        rawId = candidate.model.trim();
      } else if (typeof candidate.name === "string") {
        rawId = candidate.name.trim();
      }
    }
    if (rawId && !seen.has(rawId)) {
      seen.add(rawId);
      models.push(rawId);
    }
  }
  return models;
}

export async function fetchCustomEndpointModels(
  baseUrl: string,
  apiKey?: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  callerSignal?: AbortSignal,
): Promise<{ models: string[]; error?: string }> {
  const validated = validateProviderDiscoveryUrl(baseUrl);
  if (!validated.ok) {
    return { models: [], error: validated.error };
  }
  const trimmedUrl = validated.normalizedUrl;
  const candidates = [`${trimmedUrl}/models`];
  if (!/\/v1$/i.test(trimmedUrl)) {
    candidates.push(`${trimmedUrl}/v1/models`);
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  let lastError: string | undefined;
  for (let i = 0; i < candidates.length; i += 1) {
    const endpoint = candidates[i]!;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        return { models: [] };
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    try {
      const res = await fetchWithValidatedRedirects(
        endpoint,
        { headers, signal: controller.signal },
        fetchImpl,
      );
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        if (res.status === 404 && i < candidates.length - 1) {
          continue;
        }
        return { models: [], error: lastError };
      }
      const payload: unknown = await res.json();
      const models = extractEndpointModelIds(payload);
      if (models.length === 0) {
        return { models: [], error: "No models returned by endpoint" };
      }
      return { models };
    } catch (err) {
      if (callerSignal?.aborted) {
        return { models: [] };
      }
      lastError = err instanceof Error ? err.message : String(err);
      if (i < candidates.length - 1) {
        continue;
      }
      return { models: [], error: lastError };
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
  return { models: [], error: lastError };
}

export async function fetchOllamaEndpointModels(
  baseUrl = "http://127.0.0.1:11434",
  fetchImpl: typeof fetch = globalThis.fetch,
  callerSignal?: AbortSignal,
): Promise<{ models: string[]; fallback: boolean; error?: string }> {
  const effectiveUrl = baseUrl.trim() || "http://127.0.0.1:11434";
  const validated = validateProviderDiscoveryUrl(effectiveUrl);
  if (!validated.ok) {
    return {
      models: [...CURATED_OLLAMA_MODELS],
      fallback: true,
      error: validated.error,
    };
  }
  const trimmedUrl = validated.normalizedUrl;
  const endpoint = `${trimmedUrl}/api/tags`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      return { models: [...CURATED_OLLAMA_MODELS], fallback: true };
    }
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    const res = await fetchWithValidatedRedirects(
      endpoint,
      {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      },
      fetchImpl,
    );
    if (!res.ok) {
      return {
        models: [...CURATED_OLLAMA_MODELS],
        fallback: true,
        error: `HTTP ${res.status}`,
      };
    }
    const payload: unknown = await res.json();
    const rawIds = extractEndpointModelIds(payload);
    if (rawIds.length === 0) {
      return {
        models: [...CURATED_OLLAMA_MODELS],
        fallback: true,
        error: "No local Ollama models pulled yet",
      };
    }
    const prefixed = rawIds.map((id) => (id.startsWith("ollama/") ? id : `ollama/${id}`));
    return { models: prefixed, fallback: false };
  } catch (err) {
    return {
      models: [...CURATED_OLLAMA_MODELS],
      fallback: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

function prefixProviderModelId(providerId: string, rawId: string): string {
  const cleaned = rawId.trim().replace(/^models\//, "");
  if (!cleaned) {
    return "";
  }
  const prefix = `${providerId}/`;
  return cleaned.startsWith(prefix) ? cleaned : `${prefix}${cleaned}`;
}

const XIAOMI_TOKEN_PLAN_ENDPOINTS = [
  "https://token-plan-sgp.xiaomimimo.com/v1",
  "https://token-plan-ams.xiaomimimo.com/v1",
  "https://token-plan-cn.xiaomimimo.com/v1",
] as const;

/**
 * Fetches live available models directly from a configured cloud or local provider API
 * (OpenAI-compatible `/models`, Anthropic `/v1/models`, or Google Gemini `/v1beta/models`),
 * enforcing SSRF and redirect validation on every request.
 */
export async function fetchProviderLiveModels(params: {
  providerId: string;
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ models: string[]; resolvedBaseUrl?: string; error?: string }> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const providerId = params.providerId.trim().toLowerCase();
  const known = KNOWN_AUTH_PROVIDERS.find((p) => p.id === providerId);
  const resolvedBaseUrl = params.baseUrl?.trim() || known?.apiBaseUrl;
  const protocol = known?.modelsProtocol ?? "openai";
  const trimmedKey = params.apiKey?.trim();

  if (!resolvedBaseUrl) {
    return { models: [], error: "No live models endpoint defined for provider" };
  }

  if (params.signal?.aborted) {
    return { models: [] };
  }

  const validated = validateProviderDiscoveryUrl(resolvedBaseUrl);
  if (!validated.ok) {
    return { models: [], error: validated.error };
  }

  if (protocol === "anthropic") {
    const endpoint = `${validated.normalizedUrl}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const onAbort = () => controller.abort();
    params.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "anthropic-version": "2023-06-01",
      };
      if (trimmedKey) {
        headers["x-api-key"] = trimmedKey;
      }
      const res = await fetchWithValidatedRedirects(
        endpoint,
        { headers, signal: controller.signal },
        fetchImpl,
      );
      if (!res.ok) {
        return { models: [], error: `HTTP ${res.status}` };
      }
      const payload: unknown = await res.json();
      const rawIds = extractEndpointModelIds(payload);
      if (rawIds.length === 0) {
        return { models: [], error: "No models returned by Anthropic API" };
      }
      return { models: rawIds.map((id) => prefixProviderModelId("anthropic", id)).filter(Boolean) };
    } catch (err) {
      return { models: [], error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
    }
  }

  if (protocol === "google") {
    const endpoint = `${validated.normalizedUrl}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const onAbort = () => controller.abort();
    params.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (trimmedKey) {
        headers["x-goog-api-key"] = trimmedKey;
      }
      const res = await fetchWithValidatedRedirects(
        endpoint,
        { headers, signal: controller.signal },
        fetchImpl,
      );
      if (!res.ok) {
        return { models: [], error: `HTTP ${res.status}` };
      }
      const payload = (await res.json()) as {
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      };
      const items = Array.isArray(payload?.models) ? payload.models : [];
      const filtered = items
        .filter((entry) => {
          if (!entry?.name) return false;
          if (!Array.isArray(entry.supportedGenerationMethods)) return true;
          return entry.supportedGenerationMethods.includes("generateContent");
        })
        .map((entry) => prefixProviderModelId("google", entry.name!))
        .filter(Boolean);
      if (filtered.length === 0) {
        return { models: [], error: "No generateContent models returned by Gemini API" };
      }
      return { models: Array.from(new Set(filtered)) };
    } catch (err) {
      return { models: [], error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
    }
  }

  // Standard OpenAI-compatible `/models` discovery (Xiaomi MiMo, OpenAI, OpenRouter, DeepSeek, Groq, etc.)
  const candidateBaseUrls: string[] = [];
  if (providerId === "xiaomi" && !params.baseUrl?.trim()) {
    const isTokenPlanKey = Boolean(trimmedKey && /^(?:tp|ttp)-/i.test(trimmedKey));
    if (isTokenPlanKey) {
      candidateBaseUrls.push(...XIAOMI_TOKEN_PLAN_ENDPOINTS, validated.normalizedUrl);
    } else {
      candidateBaseUrls.push(validated.normalizedUrl, ...XIAOMI_TOKEN_PLAN_ENDPOINTS);
    }
  } else {
    candidateBaseUrls.push(validated.normalizedUrl);
  }

  let lastError: string | undefined;
  for (const candidateBase of candidateBaseUrls) {
    if (params.signal?.aborted) {
      return { models: [] };
    }
    const result = await fetchCustomEndpointModels(
      candidateBase,
      trimmedKey,
      fetchImpl,
      params.signal,
    );
    if (result.models.length > 0) {
      return {
        models: Array.from(
          new Set(result.models.map((id) => prefixProviderModelId(providerId, id)).filter(Boolean)),
        ),
        resolvedBaseUrl: candidateBase,
      };
    }
    lastError = result.error ?? lastError;
  }
  return { models: [], error: lastError };
}
