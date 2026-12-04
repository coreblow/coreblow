import { CONTROL_UI_VERSION } from "./version.ts";
import { generateUUID } from "./uuid.ts";
import {
  clearDeviceAuthToken,
  loadDeviceAuthToken,
  saveDeviceAuthToken,
} from "./storage.ts";

export type GatewayEventFrame = {
  type: "event";
  event: string;
  payload?: unknown;
  seq?: number;
};

export type GatewayResponseFrame = {
  type: "res";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string; details?: unknown };
};

export type GatewayHelloOk = {
  type: "hello-ok";
  protocol: number;
  server?: { version?: string; connId?: string };
  auth?: {
    deviceToken?: string;
    role?: string;
    scopes?: string[];
    issuedAtMs?: number;
  };
};

export type GatewayCloseInfo = {
  code: number;
  reason: string;
  authRequired?: boolean;
  willRetry?: boolean;
};

export type GatewayBrowserClientOptions = {
  url: string;
  token?: string;
  bootstrapToken?: string;
  onHello?: (hello: GatewayHelloOk) => void;
  onEvent?: (evt: GatewayEventFrame) => void;
  onClose?: (info: GatewayCloseInfo) => void;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
};

const DEVICE_IDENTITY_STORAGE_KEY = "coreblow.control.device.ed25519.v1";

type StoredBrowserDeviceKey = {
  deviceId: string;
  publicKey: string;
  privateJwk: JsonWebKey;
};

type BrowserDeviceKey = StoredBrowserDeviceKey & {
  privateKey: CryptoKey;
};

let cachedBrowserDeviceKeyPromise: Promise<BrowserDeviceKey | null> | null = null;

export function __resetBrowserDeviceKeyCacheForTest(): void {
  cachedBrowserDeviceKeyPromise = null;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadOrCreateBrowserDeviceKey(): Promise<BrowserDeviceKey | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    return null;
  }
  try {
    const storedRaw = globalThis.localStorage?.getItem(DEVICE_IDENTITY_STORAGE_KEY);
    if (storedRaw) {
      const parsed = JSON.parse(storedRaw) as Partial<StoredBrowserDeviceKey>;
      if (parsed.deviceId && parsed.publicKey && parsed.privateJwk) {
        const privateKey = await crypto.subtle.importKey(
          "jwk",
          parsed.privateJwk,
          { name: "Ed25519" },
          false,
          ["sign"],
        );
        return {
          deviceId: parsed.deviceId,
          publicKey: parsed.publicKey,
          privateJwk: parsed.privateJwk,
          privateKey,
        };
      }
    }
    const generated = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", generated.publicKey));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", rawPub));
    const deviceId = toHex(digest);
    const publicKey = toBase64Url(rawPub);
    const privateJwk = (await crypto.subtle.exportKey("jwk", generated.privateKey)) as JsonWebKey;
    const privateKey = await crypto.subtle.importKey(
      "jwk",
      privateJwk,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    try {
      globalThis.localStorage?.setItem(
        DEVICE_IDENTITY_STORAGE_KEY,
        JSON.stringify({ deviceId, publicKey, privateJwk }),
      );
    } catch {}
    return { deviceId, publicKey, privateJwk, privateKey };
  } catch {
    return null;
  }
}

async function getBrowserDeviceKey(): Promise<BrowserDeviceKey | null> {
  if (!cachedBrowserDeviceKeyPromise) {
    cachedBrowserDeviceKeyPromise = loadOrCreateBrowserDeviceKey();
  }
  return cachedBrowserDeviceKeyPromise;
}

async function buildControlUiConnectDevice(params: {
  key: BrowserDeviceKey | null;
  nonce: string;
  token?: string;
  role: string;
  scopes: string[];
}): Promise<
  | {
      id: string;
      publicKey: string;
      signature: string;
      signedAt: number;
      nonce: string;
    }
  | undefined
> {
  if (!params.nonce || !params.key) return undefined;
  const { key } = params;
  const signedAt = Date.now();
  const payload = [
    "v3",
    key.deviceId,
    "coreblow-control-ui",
    "ui",
    params.role,
    params.scopes.join(","),
    String(signedAt),
    params.token ?? "",
    params.nonce,
    "web",
    "",
  ].join("|");
  const sigBytes = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      key.privateKey,
      new TextEncoder().encode(payload),
    ),
  );
  return {
    id: key.deviceId,
    publicKey: key.publicKey,
    signature: toBase64Url(sigBytes),
    signedAt,
    nonce: params.nonce,
  };
}

export function isAuthCloseFailure(code: number, reason: string): boolean {
  if (code === 1008) {
    return true;
  }
  const normalized = reason.toLowerCase();
  return (
    normalized.includes("unauthorized") ||
    normalized.includes("token") ||
    normalized.includes("bootstrap_token_invalid")
  );
}

type ConnectAuthKind = "bootstrap-token" | "device-token" | "token" | "none";

export class GatewayBrowserClient {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private closed = false;
  private connectSent = false;
  private pendingBootstrapToken: string | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAuthKind: ConnectAuthKind = "none";
  private lastDeviceId: string | undefined;
  private lastConnectErrorReason: string | undefined;

  constructor(private opts: GatewayBrowserClientOptions) {
    this.pendingBootstrapToken = opts.bootstrapToken?.trim() || undefined;
  }

  start() {
    this.closed = false;
    this.clearReconnectTimer();
    this.connect();
  }

  stop() {
    this.closed = true;
    this.clearReconnectTimer();
    this.ws?.close();
    this.ws = null;
    this.flushPending(new Error("gateway client stopped"));
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private connect() {
    if (this.closed) return;
    this.clearReconnectTimer();
    this.lastAuthKind = "none";
    this.lastConnectErrorReason = undefined;
    this.ws = new WebSocket(this.opts.url);
    this.ws.addEventListener("open", () => {
      this.connectSent = false;
    });
    this.ws.addEventListener("message", (ev) => this.handleMessage(String(ev.data ?? "")));
    this.ws.addEventListener("close", (ev) => {
      this.ws = null;
      this.flushPending(new Error(`gateway closed (${ev.code})`));
      if (this.closed) {
        return;
      }
      const reason = ev.reason || this.lastConnectErrorReason || "";
      const authRequired = isAuthCloseFailure(ev.code, reason);
      if (authRequired && this.lastAuthKind === "device-token" && this.lastDeviceId) {
        clearDeviceAuthToken({
          deviceId: this.lastDeviceId,
          gatewayUrl: this.opts.url,
          role: "operator",
        });
      }
      const willRetry = !this.closed && !authRequired;
      this.opts.onClose?.({
        code: ev.code,
        reason,
        authRequired,
        willRetry,
      });

      if (willRetry) {
        this.reconnectTimer = setTimeout(() => this.connect(), 2000);
      }
    });
  }

  private flushPending(err: Error) {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  private async resolveConnectAuth(deviceKey: BrowserDeviceKey | null, role: string): Promise<{
    kind: ConnectAuthKind;
    auth?: { bootstrapToken?: string; deviceToken?: string; token?: string };
    signatureToken?: string;
  }> {
    if (this.pendingBootstrapToken) {
      const bootstrapToken = this.pendingBootstrapToken;
      this.pendingBootstrapToken = undefined;
      return {
        kind: "bootstrap-token",
        auth: { bootstrapToken },
        signatureToken: bootstrapToken,
      };
    }
    if (deviceKey) {
      const storedDeviceToken = loadDeviceAuthToken({
        deviceId: deviceKey.deviceId,
        gatewayUrl: this.opts.url,
        role,
      });
      if (storedDeviceToken) {
        return {
          kind: "device-token",
          auth: { deviceToken: storedDeviceToken },
          signatureToken: storedDeviceToken,
        };
      }
    }
    const manualToken = this.opts.token?.trim();
    if (manualToken) {
      return {
        kind: "token",
        auth: { token: manualToken },
        signatureToken: manualToken,
      };
    }
    return { kind: "none" };
  }

  private async sendConnectHandshake(nonce: string) {
    const role = "operator";
    const scopes = ["operator.admin"];
    const deviceKey = await getBrowserDeviceKey();
    this.lastDeviceId = deviceKey?.deviceId;
    const selectedAuth = await this.resolveConnectAuth(deviceKey, role);
    this.lastAuthKind = selectedAuth.kind;

    const device = await buildControlUiConnectDevice({
      key: deviceKey,
      nonce,
      token: selectedAuth.signatureToken,
      role,
      scopes,
    });
    try {
      const hello = await this.request<GatewayHelloOk>("connect", {
        minProtocol: 3,
        maxProtocol: 3,
        client: {
          id: "coreblow-control-ui",
          version: CONTROL_UI_VERSION,
          platform: "web",
          mode: "ui",
        },
        role,
        scopes,
        ...(device ? { device } : {}),
        ...(selectedAuth.auth ? { auth: selectedAuth.auth } : {}),
        userAgent:
          typeof navigator !== "undefined" ? navigator.userAgent : "coreblow-control-ui",
      });
      if (deviceKey && hello?.auth?.deviceToken) {
        saveDeviceAuthToken({
          deviceId: deviceKey.deviceId,
          gatewayUrl: this.opts.url,
          role: hello.auth.role ?? role,
          token: hello.auth.deviceToken,
          scopes: hello.auth.scopes ?? scopes,
        });
      }
      this.opts.onHello?.(hello);
    } catch (err) {
      if (this.closed) {
        return;
      }
      this.lastConnectErrorReason = err instanceof Error ? err.message : String(err);
      console.error("Connect failed", err);
    }
  }

  private handleMessage(raw: string) {
    let parsed: {
      type?: string;
      event?: string;
      payload?: Record<string, unknown>;
      id?: string;
      ok?: boolean;
      error?: { message?: string };
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    if (parsed.type === "event") {
      if (parsed.event === "connect.challenge" && !this.connectSent) {
        this.connectSent = true;
        const nonce = typeof parsed.payload?.nonce === "string" ? parsed.payload.nonce : "";
        void this.sendConnectHandshake(nonce);
        return;
      }
      this.opts.onEvent?.(parsed as GatewayEventFrame);
      return;
    }

    if (parsed.type === "res" && parsed.id) {
      const pending = this.pending.get(parsed.id);
      if (!pending) return;
      this.pending.delete(parsed.id);
      if (parsed.ok) {
        pending.resolve(parsed.payload);
      } else {
        pending.reject(new Error(parsed.error?.message || "gateway request failed"));
      }
    }
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("gateway not connected"));
    }
    const id = generateUUID();
    const frame = { type: "req", id, method, params };
    const p = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject });
    });
    this.ws.send(JSON.stringify(frame));
    return p;
  }
}
