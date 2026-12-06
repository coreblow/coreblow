import { isLoopbackHost, normalizeHostHeader } from "./net.js";

type OriginCheckResult =
  | {
      ok: true;
      matchedBy: "allowlist" | "host-header-fallback" | "local-loopback" | "local-file";
    }
  | { ok: false; reason: string };

function isPackagedFileOrigin(originRaw?: string): boolean {
  const trimmed = (originRaw ?? "").trim();
  const lower = trimmed.toLowerCase();
  if (lower === "null" || lower === "file://") {
    return true;
  }
  if (lower.startsWith("file:///")) {
    try {
      const url = new URL(trimmed);
      return url.protocol === "file:" && !url.hostname;
    } catch {
      return false;
    }
  }
  return false;
}

function parseOrigin(
  originRaw?: string,
): { origin: string; host: string; hostname: string } | null {
  const trimmed = (originRaw ?? "").trim();
  if (!trimmed || trimmed === "null") {
    return null;
  }
  try {
    const url = new URL(trimmed);
    return {
      origin: url.origin.toLowerCase(),
      host: url.host.toLowerCase(),
      hostname: url.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
}

export function checkBrowserOrigin(params: {
  requestHost?: string;
  origin?: string;
  allowedOrigins?: string[];
  allowHostHeaderOriginFallback?: boolean;
  isLocalClient?: boolean;
}): OriginCheckResult {
  // Packaged desktop shells loading file://dist/index.html send Origin: null or file://.
  // Allow strictly for genuinely local loopback clients so remote CSRF protection remains intact.
  if (isPackagedFileOrigin(params.origin)) {
    if (params.isLocalClient === true) {
      return { ok: true, matchedBy: "local-file" };
    }
    return { ok: false, reason: "origin missing or invalid" };
  }

  const parsedOrigin = parseOrigin(params.origin);
  if (!parsedOrigin) {
    return { ok: false, reason: "origin missing or invalid" };
  }

  const allowlist = new Set(
    (params.allowedOrigins ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean),
  );
  if (allowlist.has("*") || allowlist.has(parsedOrigin.origin)) {
    return { ok: true, matchedBy: "allowlist" };
  }

  const requestHost = normalizeHostHeader(params.requestHost);
  if (
    params.allowHostHeaderOriginFallback === true &&
    requestHost &&
    parsedOrigin.host === requestHost
  ) {
    return { ok: true, matchedBy: "host-header-fallback" };
  }

  // Dev fallback only for genuinely local socket clients, not Host-header claims.
  if (params.isLocalClient && isLoopbackHost(parsedOrigin.hostname)) {
    return { ok: true, matchedBy: "local-loopback" };
  }

  return { ok: false, reason: "origin not allowed" };
}
