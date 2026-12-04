import type { ThemeMode, ThemeName } from "./theme.ts";
import { isSupportedLocale } from "../i18n/index.ts";

const STORAGE_KEY = "coreblow.control.settings.v1";
const DEVICE_AUTH_STORAGE_KEY = "coreblow.control.deviceTokens.v1";

export interface UiSettings {
  gatewayUrl: string;
  token: string;
  sessionKey: string;
  lastActiveSessionKey?: string;
  theme: ThemeName;
  themeMode: ThemeMode;
  splitRatio: number;
  locale?: string;
  coreHubRegistryUrl?: string;
  coreHubActor?: string;
  coreHubToken?: string;
  connectionMode?: "local" | "remote" | "ssh";
  activeRemoteNodeId?: string;
  sshTunnelHost?: string;
  sshTunnelUser?: string;
  sshTunnelPort?: number;
  sshTunnelRemotePort?: number;
  sshTunnelIdentityFile?: string;
}

export type StoredDeviceAuthEntry = {
  token: string;
  role: string;
  scopes?: string[];
  updatedAtMs: number;
};

function normalizeGatewayUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:") parsed.protocol = "ws:";
    if (parsed.protocol === "https:") parsed.protocol = "wss:";
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function resolveHashOrQueryParam(key: string): string | null {
  try {
    const search = globalThis.location?.search;
    if (search) {
      const value = new URLSearchParams(search).get(key)?.trim();
      if (value) return value;
    }
    const hash = globalThis.location?.hash;
    if (hash && hash.includes(`${key}=`)) {
      const hashBody = hash.startsWith("#") ? hash.slice(1) : hash;
      const value = new URLSearchParams(hashBody).get(key)?.trim();
      if (value) return value;
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveQueryGatewayUrl(): string | null {
  return normalizeGatewayUrl(resolveHashOrQueryParam("gatewayUrl"));
}

export function resolveDefaultGatewayUrl(): string {
  const queryUrl = resolveQueryGatewayUrl();
  if (queryUrl) return queryUrl;
  try {
    const loc = globalThis.location;
    if (loc?.host && (loc.protocol === "http:" || loc.protocol === "https:")) {
      const wsProtocol = loc.protocol === "https:" ? "wss:" : "ws:";
      return `${wsProtocol}//${loc.host}`;
    }
  } catch {
    // Fallback below when running outside a browser HTTP origin
  }
  return "ws://127.0.0.1:19496";
}

const DEFAULT_SETTINGS: UiSettings = {
  gatewayUrl: resolveDefaultGatewayUrl(),
  token: "",
  sessionKey: "",
  theme: "core",
  themeMode: "system",
  splitRatio: 0.5,
  coreHubRegistryUrl: "https://coreblow.com/corehub",
  coreHubActor: "github:coreblow-admin",
  coreHubToken: "",
  connectionMode: "local",
  activeRemoteNodeId: "local",
  sshTunnelHost: "",
  sshTunnelUser: "",
  sshTunnelPort: 22,
  sshTunnelRemotePort: 19496,
  sshTunnelIdentityFile: "~/.ssh/id_ed25519",
};

export function resolveQueryToken(): string | null {
  return resolveHashOrQueryParam("token");
}

export function resolveQueryBootstrapToken(): string | null {
  return resolveHashOrQueryParam("bootstrapToken");
}

const SENSITIVE_LOCATION_PARAMS = ["token", "bootstrapToken", "gatewayUrl"] as const;

export function stripQueryTokenFromLocation(): void {
  try {
    const loc = globalThis.location;
    const history = globalThis.history;
    if (!loc?.href || typeof history?.replaceState !== "function") return;
    const url = new URL(loc.href);
    let changed = false;
    for (const key of SENSITIVE_LOCATION_PARAMS) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        changed = true;
      }
    }
    if (
      url.hash &&
      SENSITIVE_LOCATION_PARAMS.some((key) => url.hash.includes(`${key}=`))
    ) {
      const hashParams = new URLSearchParams(url.hash.slice(1));
      let hashChanged = false;
      for (const key of SENSITIVE_LOCATION_PARAMS) {
        if (hashParams.has(key)) {
          hashParams.delete(key);
          hashChanged = true;
        }
      }
      if (hashChanged) {
        const nextHash = hashParams.toString();
        url.hash = nextHash ? `#${nextHash}` : "";
        changed = true;
      }
    }
    if (changed) {
      history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    }
  } catch {
    // Ignore history API errors in restricted contexts
  }
}

export function loadStartupSettings(): {
  settings: UiSettings;
  bootstrapToken: string | null;
} {
  const defaultGatewayUrl = resolveDefaultGatewayUrl();
  const queryGatewayUrl = resolveQueryGatewayUrl();
  const queryToken = resolveQueryToken();
  const bootstrapToken = resolveQueryBootstrapToken();
  if (queryToken || bootstrapToken || queryGatewayUrl) {
    stripQueryTokenFromLocation();
  }
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) {
      const initial: UiSettings = {
        ...DEFAULT_SETTINGS,
        gatewayUrl: queryGatewayUrl ?? defaultGatewayUrl,
        ...(queryToken ? { token: queryToken } : {}),
      };
      if (queryToken || queryGatewayUrl) saveSettings(initial);
      return { settings: initial, bootstrapToken };
    }
    const parsed = JSON.parse(raw);
    const normalizedTheme = parsed?.theme === "knot" ? "obsidian" : parsed?.theme;
    const merged: UiSettings = {
      ...DEFAULT_SETTINGS,
      ...parsed,
      gatewayUrl: queryGatewayUrl ?? normalizeGatewayUrl(parsed?.gatewayUrl) ?? defaultGatewayUrl,
      ...(queryToken ? { token: queryToken } : {}),
      ...(normalizedTheme ? { theme: normalizedTheme } : {}),
      locale: isSupportedLocale(parsed?.locale) ? parsed.locale : undefined,
    };
    if (queryToken || queryGatewayUrl) saveSettings(merged);
    return { settings: merged, bootstrapToken };
  } catch {
    return {
      settings: {
        ...DEFAULT_SETTINGS,
        gatewayUrl: queryGatewayUrl ?? defaultGatewayUrl,
        ...(queryToken ? { token: queryToken } : {}),
      },
      bootstrapToken,
    };
  }
}

export function loadSettings(): UiSettings {
  return loadStartupSettings().settings;
}

export function saveSettings(settings: UiSettings): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

function buildDeviceAuthEntryKey(params: {
  deviceId: string;
  gatewayUrl: string;
  role?: string;
}): string {
  const normalizedUrl =
    normalizeGatewayUrl(params.gatewayUrl) ?? params.gatewayUrl.trim().replace(/\/$/, "");
  const role = (params.role ?? "operator").trim() || "operator";
  return `${normalizedUrl}|${params.deviceId.trim()}|${role}`;
}

function readDeviceAuthMap(): Record<string, StoredDeviceAuthEntry> {
  try {
    const raw = globalThis.localStorage?.getItem(DEVICE_AUTH_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, StoredDeviceAuthEntry>;
  } catch {
    return {};
  }
}

function writeDeviceAuthMap(map: Record<string, StoredDeviceAuthEntry>): void {
  try {
    globalThis.localStorage?.setItem(DEVICE_AUTH_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function loadDeviceAuthToken(params: {
  deviceId: string;
  gatewayUrl: string;
  role?: string;
}): string | null {
  if (!params.deviceId.trim() || !params.gatewayUrl.trim()) {
    return null;
  }
  const map = readDeviceAuthMap();
  const key = buildDeviceAuthEntryKey(params);
  const entry = map[key];
  const token = entry?.token?.trim();
  return token ? token : null;
}

export function saveDeviceAuthToken(params: {
  deviceId: string;
  gatewayUrl: string;
  role?: string;
  token: string;
  scopes?: string[];
}): void {
  const token = params.token.trim();
  if (!params.deviceId.trim() || !params.gatewayUrl.trim() || !token) {
    return;
  }
  const map = readDeviceAuthMap();
  const key = buildDeviceAuthEntryKey(params);
  map[key] = {
    token,
    role: (params.role ?? "operator").trim() || "operator",
    ...(Array.isArray(params.scopes) ? { scopes: [...params.scopes] } : {}),
    updatedAtMs: Date.now(),
  };
  writeDeviceAuthMap(map);
}

export function clearDeviceAuthToken(params: {
  deviceId: string;
  gatewayUrl: string;
  role?: string;
}): void {
  if (!params.deviceId.trim() || !params.gatewayUrl.trim()) {
    return;
  }
  const map = readDeviceAuthMap();
  const key = buildDeviceAuthEntryKey(params);
  if (!(key in map)) {
    return;
  }
  delete map[key];
  writeDeviceAuthMap(map);
}
