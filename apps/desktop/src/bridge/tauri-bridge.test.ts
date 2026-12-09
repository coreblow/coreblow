import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreBlowDesktopApi, UpdateStatus } from "../../electron/preload";
import { StorageService } from "../services/storage";
import {
  initTauriDesktopBridge,
  type TauriDesktopMeta,
  type TauriEvent,
  type TauriEventListenFn,
  type TauriInvokeFn,
  type TauriUnlistenFn,
  type TauriWindowLike,
} from "./tauri-bridge";

interface MockInvokeCall {
  cmd: string;
  args?: Record<string, unknown>;
}

function createMockInvoke(
  responder: (cmd: string, args?: Record<string, unknown>) => unknown | Promise<unknown>,
): { invoke: TauriInvokeFn; calls: MockInvokeCall[] } {
  const calls: MockInvokeCall[] = [];
  const invoke: TauriInvokeFn = async <T = unknown>(
    cmd: string,
    args?: Record<string, unknown>,
  ): Promise<T> => {
    calls.push({ cmd, args });
    return (await responder(cmd, args)) as T;
  };
  return { invoke, calls };
}

interface EventBusHarness {
  listen: TauriEventListenFn;
  emit: <T>(eventName: string, payload: T) => void;
  unlistenSpies: Map<string, ReturnType<typeof vi.fn<TauriUnlistenFn>>>;
  registeredEvents: string[];
}

function createEventBusHarness(options?: { deferResolve?: boolean }): EventBusHarness & {
  resolvePending: () => void;
} {
  const handlers = new Map<string, Set<(event: TauriEvent<unknown>) => void>>();
  const unlistenSpies = new Map<string, ReturnType<typeof vi.fn<TauriUnlistenFn>>>();
  const registeredEvents: string[] = [];
  const pendingResolvers: Array<() => void> = [];

  const listen: TauriEventListenFn = <T = unknown>(
    eventName: string,
    handler: (event: TauriEvent<T>) => void,
  ): Promise<TauriUnlistenFn> => {
    registeredEvents.push(eventName);
    const wrapped = handler as (event: TauriEvent<unknown>) => void;
    let set = handlers.get(eventName);
    if (!set) {
      set = new Set();
      handlers.set(eventName, set);
    }
    set.add(wrapped);

    const unlisten = vi.fn<TauriUnlistenFn>(() => {
      handlers.get(eventName)?.delete(wrapped);
    });
    unlistenSpies.set(eventName, unlisten);

    if (options?.deferResolve) {
      return new Promise<TauriUnlistenFn>((resolve) => {
        pendingResolvers.push(() => resolve(unlisten));
      });
    }
    return Promise.resolve(unlisten);
  };

  return {
    listen,
    unlistenSpies,
    registeredEvents,
    emit<T>(eventName: string, payload: T): void {
      const set = handlers.get(eventName);
      if (!set) {
        return;
      }
      for (const fn of set) {
        fn({ event: eventName, payload });
      }
    },
    resolvePending(): void {
      while (pendingResolvers.length > 0) {
        const resolve = pendingResolvers.shift();
        resolve?.();
      }
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("tauri-bridge", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    delete window.coreblowDesktop;
    delete window.__TAURI_INTERNALS__;
    delete window.__TAURI__;
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("preserves an existing Electron window.coreblowDesktop without touching it", () => {
    const existingElectronApi = {
      platform: "darwin",
      versions: { node: "22.0.0", chrome: "132.0.0", electron: "34.2.0", coreblow: "2.6.1-beta.3" },
    } as CoreBlowDesktopApi;

    const { invoke, calls } = createMockInvoke(() => ({}));
    const win: TauriWindowLike = {
      coreblowDesktop: existingElectronApi,
      __TAURI_INTERNALS__: { invoke },
    };

    const installed = initTauriDesktopBridge(win);

    expect(installed).toBe(false);
    expect(win.coreblowDesktop).toBe(existingElectronApi);
    expect(calls).toHaveLength(0);
  });

  it("is a complete no-op in plain browsers without __TAURI_INTERNALS__.invoke", () => {
    const win: TauriWindowLike = {
      navigator: { platform: "MacIntel", userAgent: "Mozilla/5.0" },
    };

    const installed = initTauriDesktopBridge(win);

    expect(installed).toBe(false);
    expect(win.coreblowDesktop).toBeUndefined();
  });

  it("installs window.coreblowDesktop and refreshes metadata from coreblow_get_meta", async () => {
    const meta: TauriDesktopMeta = {
      platform: "darwin",
      versions: {
        node: "n/a",
        chrome: "webkit",
        electron: "tauri-2",
        coreblow: "2.6.1-beta.3",
      },
      gatewayUrl: "http://127.0.0.1:21234",
    };

    const { invoke, calls } = createMockInvoke((cmd) => {
      if (cmd === "coreblow_get_meta") {
        return meta;
      }
      return null;
    });

    const win: TauriWindowLike = {
      __TAURI_INTERNALS__: { invoke },
      navigator: { platform: "Win32", userAgent: "Windows" },
    };

    const installed = initTauriDesktopBridge(win);
    expect(installed).toBe(true);
    expect(win.coreblowDesktop).toBeDefined();
    expect(win.coreblowDesktop?.platform).toBe("win32");
    expect(win.coreblowDesktop?.versions.electron).toBe("tauri-2");
    expect(win.coreblowDesktop?.gateway.url).toBe("http://127.0.0.1:19496");

    await flushMicrotasks();

    expect(calls).toEqual([{ cmd: "coreblow_get_meta", args: undefined }]);
    expect(win.coreblowDesktop?.platform).toBe("darwin");
    expect(win.coreblowDesktop?.versions).toEqual(meta.versions);
    expect(win.coreblowDesktop?.gateway.url).toBe("http://127.0.0.1:21234");
  });

  it("keeps fallback metadata cleanly if coreblow_get_meta rejects", async () => {
    const { invoke } = createMockInvoke((cmd) => {
      if (cmd === "coreblow_get_meta") {
        return Promise.reject(new Error("meta unavailable"));
      }
      return null;
    });

    const win: TauriWindowLike = {
      __TAURI_INTERNALS__: { invoke },
      navigator: { platform: "MacIntel", userAgent: "Macintosh" },
    };

    expect(initTauriDesktopBridge(win)).toBe(true);
    await flushMicrotasks();

    expect(win.coreblowDesktop?.platform).toBe("darwin");
    expect(win.coreblowDesktop?.versions.electron).toBe("tauri-2");
    expect(win.coreblowDesktop?.gateway.url).toBe("http://127.0.0.1:19496");
  });

  it("maps all 11 CoreBlowDesktopApi namespaces to exact Tauri commands and parameters", async () => {
    const mockStatus: UpdateStatus = {
      phase: "available",
      currentVersion: "2.6.1-beta.3",
      availableVersion: "2.7.0",
      autoCheckEnabled: true,
      supported: true,
    };

    const { invoke, calls } = createMockInvoke((cmd) => {
      switch (cmd) {
        case "coreblow_get_meta":
          return {
            platform: "darwin",
            versions: { node: "", chrome: "", electron: "tauri-2", coreblow: "2.6.1-beta.3" },
            gatewayUrl: "http://127.0.0.1:19496",
          };
        case "coreblow_dialog_select_directory":
          return "/Users/dev/project";
        case "coreblow_dialog_select_files":
          return ["/Users/dev/project/README.md"];
        case "coreblow_clipboard_read_text":
          return "copied text";
        case "coreblow_clipboard_write_text":
          return true;
        case "coreblow_gateway_health":
          return true;
        case "coreblow_gateway_ensure":
          return true;
        case "coreblow_gateway_restart":
          return { ok: true, managedByDesktop: true, message: "restarted" };
        case "coreblow_gateway_get_url":
          return "http://127.0.0.1:19999";
        case "coreblow_gateway_get_auth_token":
          return "secret-token";
        case "coreblow_vault_is_available":
          return true;
        case "coreblow_vault_encrypt":
          return "t2:ciphertext";
        case "coreblow_vault_decrypt":
          return "plaintext-key";
        case "coreblow_window_minimize":
        case "coreblow_window_maximize":
        case "coreblow_window_close":
          return undefined;
        case "coreblow_window_is_maximized":
          return true;
        case "coreblow_window_toggle_hud":
          return true;
        case "coreblow_session_get_initial_session_id":
          return "sess-123";
        case "coreblow_screen_capture_active":
          return "/tmp/capture.png";
        case "coreblow_terminal_exec":
          return { stdout: "ok\n", stderr: "", exitCode: 0 };
        case "coreblow_terminal_open_external":
          return true;
        case "coreblow_terminal_get_info":
          return {
            shell: "/bin/zsh",
            cwd: "/Users/dev/project",
            username: "dev",
            hostname: "workstation",
            platform: "darwin",
          };
        case "coreblow_diagnostics_open_logs":
          return { ok: true, path: "/Users/dev/.coreblow/logs" };
        case "coreblow_updater_get_status":
        case "coreblow_updater_check":
        case "coreblow_updater_download":
        case "coreblow_updater_set_auto_check":
          return mockStatus;
        case "coreblow_updater_install":
          return true;
        default:
          throw new Error(`Unexpected command: ${cmd}`);
      }
    });

    const win: TauriWindowLike = {
      __TAURI_INTERNALS__: { invoke },
    };

    expect(initTauriDesktopBridge(win)).toBe(true);
    const api = win.coreblowDesktop;
    expect(api).toBeDefined();
    if (!api) {
      throw new Error("Expected coreblowDesktop to be defined");
    }

    // 1. dialog
    expect(await api.dialog.selectDirectory()).toBe("/Users/dev/project");
    expect(
      await api.dialog.selectFiles({
        title: "Attach files",
        filters: [
          { name: "Docs", extensions: [".md", "txt", "*"] },
          { name: "Code", extensions: ["ts", "md"] },
        ],
      }),
    ).toEqual(["/Users/dev/project/README.md"]);
    expect(await api.dialog.selectFiles()).toEqual(["/Users/dev/project/README.md"]);

    // 2. clipboard
    expect(await api.clipboard.readText()).toBe("copied text");
    expect(await api.clipboard.writeText("hello")).toBe(true);

    // 3. gateway
    expect(await api.gateway.health()).toBe(true);
    expect(await api.gateway.ensure()).toBe(true);
    expect(await api.gateway.restart?.()).toEqual({
      ok: true,
      managedByDesktop: true,
      message: "restarted",
    });
    expect(await api.gateway.getUrl?.()).toBe("http://127.0.0.1:19999");
    expect(api.gateway.url).toBe("http://127.0.0.1:19999");
    expect(await api.gateway.getAuthToken?.()).toBe("secret-token");

    // 4. vault
    expect(await api.vault.isAvailable()).toBe(true);
    expect(await api.vault.encrypt("plaintext-key")).toBe("t2:ciphertext");
    expect(await api.vault.decrypt("t2:ciphertext")).toBe("plaintext-key");

    // 5. window
    await api.window.minimize();
    await api.window.maximize();
    await api.window.close();
    expect(await api.window.isMaximized()).toBe(true);
    expect(await api.window.toggleHud()).toBe(true);

    // 6. session
    expect(await api.session.getInitialSessionId()).toBe("sess-123");

    // 7. screen
    expect(await api.screen.captureActive()).toBe("/tmp/capture.png");

    // 8. terminal
    expect(await api.terminal.exec("git status", "/Users/dev/project")).toEqual({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
    });
    expect(await api.terminal.exec("pwd")).toEqual({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
    });
    expect(await api.terminal.openExternal("/Users/dev/project")).toBe(true);
    expect(await api.terminal.openExternal()).toBe(true);
    expect(await api.terminal.getInfo("/Users/dev/project")).toEqual({
      shell: "/bin/zsh",
      cwd: "/Users/dev/project",
      username: "dev",
      hostname: "workstation",
      platform: "darwin",
    });
    expect(await api.terminal.getInfo()).toBeDefined();

    // 9. diagnostics
    expect(await api.diagnostics.openLogs()).toEqual({
      ok: true,
      path: "/Users/dev/.coreblow/logs",
    });

    // 10. tray (listener tested thoroughly below; verify method exists)
    expect(typeof api.tray.onNewChat).toBe("function");

    // 11. updater
    expect(await api.updater.getStatus()).toEqual(mockStatus);
    expect(await api.updater.checkForUpdates()).toEqual(mockStatus);
    expect(await api.updater.downloadUpdate()).toEqual(mockStatus);
    expect(await api.updater.quitAndInstall()).toBe(true);
    expect(await api.updater.setAutoCheck(false)).toEqual(mockStatus);

    expect(calls).toEqual([
      { cmd: "coreblow_get_meta", args: undefined },
      { cmd: "coreblow_dialog_select_directory", args: undefined },
      {
        cmd: "coreblow_dialog_select_files",
        args: { title: "Attach files", extensions: ["md", "txt", "ts"] },
      },
      {
        cmd: "coreblow_dialog_select_files",
        args: { title: null, extensions: null },
      },
      { cmd: "coreblow_clipboard_read_text", args: undefined },
      { cmd: "coreblow_clipboard_write_text", args: { text: "hello" } },
      { cmd: "coreblow_gateway_health", args: undefined },
      { cmd: "coreblow_gateway_ensure", args: undefined },
      { cmd: "coreblow_gateway_restart", args: undefined },
      { cmd: "coreblow_gateway_get_url", args: undefined },
      { cmd: "coreblow_gateway_get_auth_token", args: undefined },
      { cmd: "coreblow_vault_is_available", args: undefined },
      { cmd: "coreblow_vault_encrypt", args: { plain: "plaintext-key" } },
      { cmd: "coreblow_vault_decrypt", args: { cipherB64: "t2:ciphertext" } },
      { cmd: "coreblow_window_minimize", args: undefined },
      { cmd: "coreblow_window_maximize", args: undefined },
      { cmd: "coreblow_window_close", args: undefined },
      { cmd: "coreblow_window_is_maximized", args: undefined },
      { cmd: "coreblow_window_toggle_hud", args: undefined },
      { cmd: "coreblow_session_get_initial_session_id", args: undefined },
      { cmd: "coreblow_screen_capture_active", args: undefined },
      {
        cmd: "coreblow_terminal_exec",
        args: { command: "git status", cwd: "/Users/dev/project" },
      },
      { cmd: "coreblow_terminal_exec", args: { command: "pwd", cwd: null } },
      {
        cmd: "coreblow_terminal_open_external",
        args: { cwd: "/Users/dev/project" },
      },
      { cmd: "coreblow_terminal_open_external", args: { cwd: null } },
      {
        cmd: "coreblow_terminal_get_info",
        args: { cwd: "/Users/dev/project" },
      },
      { cmd: "coreblow_terminal_get_info", args: { cwd: null } },
      { cmd: "coreblow_diagnostics_open_logs", args: undefined },
      { cmd: "coreblow_updater_get_status", args: undefined },
      { cmd: "coreblow_updater_check", args: undefined },
      { cmd: "coreblow_updater_download", args: undefined },
      { cmd: "coreblow_updater_install", args: undefined },
      { cmd: "coreblow_updater_set_auto_check", args: { enabled: false } },
    ]);
  });

  it("subscribes to all 4 Tauri events and cleans up listeners on unsubscribe", async () => {
    const bus = createEventBusHarness();
    const { invoke } = createMockInvoke(() => null);
    const win: TauriWindowLike = {
      __TAURI_INTERNALS__: { invoke },
      __TAURI__: { event: { listen: bus.listen } },
    };

    initTauriDesktopBridge(win);
    const api = win.coreblowDesktop;
    if (!api) {
      throw new Error("Expected coreblowDesktop to be defined");
    }

    const onFullscreen = vi.fn<(fullscreen: boolean) => void>();
    const onHandoff = vi.fn<(sessionId: string) => void>();
    const onNewChat = vi.fn<() => void>();
    const onUpdater = vi.fn<(status: UpdateStatus) => void>();

    const unsubFullscreen = api.window.onFullscreenChange(onFullscreen);
    const unsubHandoff = api.session.onHandoff(onHandoff);
    const unsubNewChat = api.tray.onNewChat(onNewChat);
    const unsubUpdater = api.updater.onStatusChange(onUpdater);

    await flushMicrotasks();

    expect(bus.registeredEvents).toEqual([
      "coreblow:window-fullscreen",
      "coreblow:session:handoff",
      "coreblow:tray:new-chat",
      "coreblow:updater:status",
    ]);

    bus.emit("coreblow:window-fullscreen", true);
    bus.emit("coreblow:session:handoff", "session-abc");
    bus.emit("coreblow:tray:new-chat", null);
    const updatePayload: UpdateStatus = {
      phase: "downloaded",
      currentVersion: "2.6.1-beta.3",
      availableVersion: "2.6.2",
      progressPercent: 100,
      autoCheckEnabled: true,
      supported: true,
    };
    bus.emit("coreblow:updater:status", updatePayload);

    expect(onFullscreen).toHaveBeenCalledTimes(1);
    expect(onFullscreen).toHaveBeenCalledWith(true);
    expect(onHandoff).toHaveBeenCalledTimes(1);
    expect(onHandoff).toHaveBeenCalledWith("session-abc");
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onUpdater).toHaveBeenCalledTimes(1);
    expect(onUpdater).toHaveBeenCalledWith(updatePayload);

    // Unsubscribe all and verify unlisten spies are called once (and idempotent on repeat calls)
    unsubFullscreen();
    unsubFullscreen();
    unsubHandoff();
    unsubNewChat();
    unsubUpdater();

    expect(bus.unlistenSpies.get("coreblow:window-fullscreen")).toHaveBeenCalledTimes(1);
    expect(bus.unlistenSpies.get("coreblow:session:handoff")).toHaveBeenCalledTimes(1);
    expect(bus.unlistenSpies.get("coreblow:tray:new-chat")).toHaveBeenCalledTimes(1);
    expect(bus.unlistenSpies.get("coreblow:updater:status")).toHaveBeenCalledTimes(1);

    // Further emissions must not invoke callbacks
    bus.emit("coreblow:window-fullscreen", false);
    bus.emit("coreblow:session:handoff", "session-xyz");
    bus.emit("coreblow:tray:new-chat", null);
    bus.emit("coreblow:updater:status", updatePayload);

    expect(onFullscreen).toHaveBeenCalledTimes(1);
    expect(onHandoff).toHaveBeenCalledTimes(1);
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onUpdater).toHaveBeenCalledTimes(1);
  });

  it("handles unsubscribe called before async Tauri event listen resolves", async () => {
    const bus = createEventBusHarness({ deferResolve: true });
    const { invoke } = createMockInvoke(() => null);
    const win: TauriWindowLike = {
      __TAURI_INTERNALS__: { invoke },
      __TAURI__: { event: { listen: bus.listen } },
    };

    initTauriDesktopBridge(win);
    const api = win.coreblowDesktop;
    if (!api) {
      throw new Error("Expected coreblowDesktop to be defined");
    }

    const onFullscreen = vi.fn<(fullscreen: boolean) => void>();
    const unsubscribe = api.window.onFullscreenChange(onFullscreen);

    // Unsubscribe immediately before listen() resolves
    unsubscribe();

    // Events emitted while listen() is still pending must be ignored
    bus.emit("coreblow:window-fullscreen", true);
    expect(onFullscreen).not.toHaveBeenCalled();

    // Once listen() resolves, the unlisten handle must be invoked immediately
    bus.resolvePending();
    await flushMicrotasks();

    expect(bus.unlistenSpies.get("coreblow:window-fullscreen")).toHaveBeenCalledTimes(1);
  });

  it("returns graceful no-op unsubscribers when window.__TAURI__.event.listen is missing", () => {
    const { invoke } = createMockInvoke(() => null);
    const win: TauriWindowLike = {
      __TAURI_INTERNALS__: { invoke },
    };

    initTauriDesktopBridge(win);
    const api = win.coreblowDesktop;
    if (!api) {
      throw new Error("Expected coreblowDesktop to be defined");
    }

    expect(() => api.window.onFullscreenChange(() => {})()).not.toThrow();
    expect(() => api.session.onHandoff(() => {})()).not.toThrow();
    expect(() => api.tray.onNewChat(() => {})()).not.toThrow();
    expect(() => api.updater.onStatusChange(() => {})()).not.toThrow();
  });

  it("falls back cleanly to empty string on legacy Electron safeStorage or corrupted vault ciphertext", async () => {
    const { invoke, calls } = createMockInvoke((cmd, args) => {
      if (cmd === "coreblow_vault_is_available") {
        return true;
      }
      if (cmd === "coreblow_vault_decrypt") {
        const cipher = String(args?.cipherB64 ?? "");
        if (cipher === "t2:valid-cipher") {
          return "sk-tauri-secret";
        }
        if (cipher === "throw-corrupted") {
          return Promise.reject(new Error("AES-GCM authentication failed"));
        }
        // Legacy Electron safeStorage blobs lack the t2: prefix -> Rust returns ""
        return "";
      }
      if (cmd === "coreblow_vault_encrypt") {
        return `t2:${String(args?.plain ?? "")}`;
      }
      return null;
    });

    window.__TAURI_INTERNALS__ = { invoke };
    expect(initTauriDesktopBridge()).toBe(true);
    const api = window.coreblowDesktop;
    if (!api) {
      throw new Error("Expected window.coreblowDesktop to be installed");
    }

    // Empty input short-circuits without invoking Rust
    expect(await api.vault.decrypt("")).toBe("");
    expect(calls.some((c) => c.cmd === "coreblow_vault_decrypt")).toBe(false);

    // Legacy Electron safeStorage blob returns "" cleanly
    expect(await api.vault.decrypt("v10LegacyElectronSafeStorageBase64==")).toBe("");

    // Corrupted ciphertext that rejects returns "" cleanly
    expect(await api.vault.decrypt("throw-corrupted")).toBe("");

    // Valid Tauri t2: ciphertext decrypts normally
    expect(await api.vault.decrypt("t2:valid-cipher")).toBe("sk-tauri-secret");

    // End-to-end check with StorageService.initVault(): legacy field falls back to ""
    // while valid Tauri t2: secret resolves properly.
    localStorage.setItem(
      "coreblow_studio_preferences_v2",
      JSON.stringify({
        anthropicApiKey: "enc:v1:v10LegacyElectronSafeStorageBase64==",
        openAiApiKey: "enc:v1:t2:valid-cipher",
      }),
    );

    const storage = new StorageService();
    const prefs = await storage.initVault();

    expect(prefs.anthropicApiKey).toBe("");
    expect(prefs.openAiApiKey).toBe("sk-tauri-secret");
  });
});
