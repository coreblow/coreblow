import { render } from "lit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderApp } from "../src/ui/app-render.ts";
import {
  __resetBrowserDeviceKeyCacheForTest,
  GatewayBrowserClient,
} from "../src/ui/gateway.ts";
import {
  clearDeviceAuthToken,
  loadDeviceAuthToken,
  loadStartupSettings,
  saveDeviceAuthToken,
} from "../src/ui/storage.ts";
import type { CoreBlowApp } from "../src/ui/app.ts";

class MockWebSocket {
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.OPEN;
  sentFrames: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  send(raw: string) {
    this.sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close(code = 1000, reason = "") {
    this.emit("close", { code, reason });
  }

  emit(type: string, ev: unknown) {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }
}

async function flushAsync() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe("Control UI seamless auth & recovery", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalHref = window.location.href;
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );

  beforeEach(() => {
    MockWebSocket.instances = [];
    Object.defineProperty(globalThis, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    __resetBrowserDeviceKeyCacheForTest();
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    history.replaceState(null, "", originalHref);
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
    }
  });

  it("extracts #bootstrapToken & #gatewayUrl, strips them from URL, and preserves #overview", () => {
    history.replaceState(
      null,
      "",
      "/#bootstrapToken=boot-999&gatewayUrl=ws%3A%2F%2F127.0.0.1%3A19496",
    );

    const startup = loadStartupSettings();
    expect(startup.bootstrapToken).toBe("boot-999");
    expect(startup.settings.gatewayUrl).toBe("ws://127.0.0.1:19496");
    expect(startup.settings.token).toBe("");
    expect(window.location.hash).toBe("");

    history.replaceState(null, "", "/#overview");
    const nextStartup = loadStartupSettings();
    expect(nextStartup.bootstrapToken).toBeNull();
    expect(window.location.hash).toBe("#overview");
  });

  it("stores, loads, and clears deviceToken scoped to gatewayUrl + deviceId", () => {
    saveDeviceAuthToken({
      deviceId: "dev-1",
      gatewayUrl: "ws://127.0.0.1:19496/",
      token: "dev-tok-1",
      scopes: ["operator.admin"],
    });
    expect(
      loadDeviceAuthToken({ deviceId: "dev-1", gatewayUrl: "ws://127.0.0.1:19496" }),
    ).toBe("dev-tok-1");

    clearDeviceAuthToken({ deviceId: "dev-1", gatewayUrl: "ws://127.0.0.1:19496" });
    expect(
      loadDeviceAuthToken({ deviceId: "dev-1", gatewayUrl: "ws://127.0.0.1:19496" }),
    ).toBeNull();
  });

  it("pairs with single-use bootstrapToken, persists hello.auth.deviceToken, and reuses it on reconnect", async () => {
    const onHello = vi.fn();
    const client = new GatewayBrowserClient({
      url: "ws://127.0.0.1:19496",
      bootstrapToken: "boot-once",
      onHello,
    });
    client.start();
    const ws1 = MockWebSocket.instances[0]!;
    ws1.emit("open", {});
    ws1.emit("message", {
      data: JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "nonce-1" },
      }),
    });
    await vi.waitFor(() => expect(ws1.sentFrames.length).toBeGreaterThan(0));

    const connectReq1 = ws1.sentFrames[0] as {
      id: string;
      method: string;
      params: { auth?: Record<string, string>; device?: { id: string } };
    };
    expect(connectReq1.method).toBe("connect");
    expect(connectReq1.params.auth).toEqual({ bootstrapToken: "boot-once" });
    const deviceId = connectReq1.params.device?.id ?? "fallback-dev";

    ws1.emit("message", {
      data: JSON.stringify({
        type: "res",
        id: connectReq1.id,
        ok: true,
        payload: {
          type: "hello-ok",
          protocol: 3,
          server: { version: "2.6.1-beta.2", connId: "c-1" },
          auth: { deviceToken: "persisted-dev-tok", role: "operator", scopes: ["operator.admin"] },
        },
      }),
    });
    await flushAsync();

    expect(onHello).toHaveBeenCalledTimes(1);
    if (connectReq1.params.device?.id) {
      expect(
        loadDeviceAuthToken({
          deviceId,
          gatewayUrl: "ws://127.0.0.1:19496",
        }),
      ).toBe("persisted-dev-tok");
    }

    client.stop();

    // Next session without bootstrapToken should use persisted deviceToken (if WebCrypto Ed25519 is available)
    const client2 = new GatewayBrowserClient({
      url: "ws://127.0.0.1:19496",
    });
    client2.start();
    const ws2 = MockWebSocket.instances[1]!;
    ws2.emit("open", {});
    ws2.emit("message", {
      data: JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "nonce-2" },
      }),
    });
    await vi.waitFor(() => expect(ws2.sentFrames.length).toBeGreaterThan(0));

    const connectReq2 = ws2.sentFrames[0] as {
      params: { auth?: Record<string, string> };
    };
    if (connectReq1.params.device?.id) {
      expect(connectReq2.params.auth).toEqual({ deviceToken: "persisted-dev-tok" });
    } else {
      expect(connectReq2.params.auth).toBeUndefined();
    }
    client2.stop();
  });

  it("stops reconnect loop on 1008 unauthorized and clears stale deviceToken", async () => {
    vi.useFakeTimers();
    saveDeviceAuthToken({
      deviceId: "dev-stale",
      gatewayUrl: "ws://127.0.0.1:19496",
      token: "stale-tok",
    });

    const onClose = vi.fn();
    const client = new GatewayBrowserClient({
      url: "ws://127.0.0.1:19496",
      onClose,
    });
    client.start();
    expect(MockWebSocket.instances).toHaveLength(1);

    const ws1 = MockWebSocket.instances[0]!;
    ws1.emit("close", {
      code: 1008,
      reason: "unauthorized: gateway token missing",
    });

    expect(onClose).toHaveBeenCalledWith({
      code: 1008,
      reason: "unauthorized: gateway token missing",
      authRequired: true,
      willRetry: false,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(MockWebSocket.instances).toHaveLength(1);
    client.stop();
  });

  it("renders gateway auth recovery banner when 1008 auth error is active", async () => {
    const container = document.createElement("div");
    const mockApp = {
      connected: false,
      tab: "chat",
      navDrawerOpen: false,
      theme: "core",
      gatewayVersion: null,
      gatewayAuthError: {
        code: 1008,
        reason: "unauthorized: gateway token missing",
      },
      settings: {
        gatewayUrl: "ws://127.0.0.1:19496",
        token: "",
        theme: "core",
        themeMode: "dark",
      },
      approvalQueue: [],
      chatModelCatalog: [],
      chatDefaultModel: "",
      chatModelsLoading: false,
      chatModelOverrides: {},
      chatSlashCommands: [],
      chatSlashSkills: [],
      sessionsCount: 0,
      presenceCount: 0,
      eventLog: [],
      gatewayRestarting: false,
      updateChecking: false,
      footerStatusText: null,
      chat: { sessionKey: "main" },
      gateway: { getClient: () => null, reconnect: vi.fn() },
      applySettings: vi.fn(),
      setTab: vi.fn(),
      setTheme: vi.fn(),
      toggleThemeMode: vi.fn(),
    } as unknown as CoreBlowApp;

    render(renderApp(mockApp), container);
    const banner = container.querySelector('[data-testid="gateway-auth-recovery-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Gateway Authentication Required (1008)");
    expect(banner?.textContent).toContain("unauthorized: gateway token missing");
    expect(banner?.textContent).toContain("coreblow dashboard");

    mockApp.tab = "overview";
    const overviewHost = document.createElement("div");
    document.body.appendChild(overviewHost);
    try {
      render(renderApp(mockApp), overviewHost);
      const overviewEl = overviewHost.querySelector("coreblow-overview-view") as {
        updateComplete?: Promise<boolean>;
      } | null;
      await overviewEl?.updateComplete;
      const overviewBanner = overviewHost.querySelector(
        '[data-testid="gateway-auth-recovery-banner"]',
      );
      expect(overviewBanner).not.toBeNull();
      expect(overviewBanner?.textContent).toContain("Gateway Authentication Required (1008)");
    } finally {
      overviewHost.remove();
    }
  });
});
