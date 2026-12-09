import type { CoreBlowDesktopApi, UpdateStatus } from "../../electron/preload";

export type TauriInvokeFn = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface TauriEvent<T = unknown> {
  event: string;
  id?: number;
  payload: T;
}

export type TauriUnlistenFn = () => void;

export type TauriEventListenFn = <T = unknown>(
  event: string,
  handler: (event: TauriEvent<T>) => void,
) => Promise<TauriUnlistenFn>;

export interface TauriInternalsLike {
  invoke?: TauriInvokeFn;
}

export interface TauriGlobalLike {
  event?: {
    listen?: TauriEventListenFn;
  };
}

export interface TauriWindowLike {
  coreblowDesktop?: CoreBlowDesktopApi;
  __TAURI_INTERNALS__?: TauriInternalsLike;
  __TAURI__?: TauriGlobalLike;
  navigator?: {
    platform?: string;
    userAgent?: string;
  };
}

export interface TauriDesktopMeta {
  platform: string;
  versions: {
    node: string;
    chrome: string;
    electron: string;
    coreblow: string;
  };
  gatewayUrl?: string;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternalsLike;
    __TAURI__?: TauriGlobalLike;
  }
}

const DEFAULT_GATEWAY_URL = "http://127.0.0.1:19496";
const DEFAULT_COREBLOW_VERSION = "2.6.1-beta.3";

function detectInitialPlatform(win: TauriWindowLike): string {
  const hint = `${win.navigator?.platform ?? ""} ${win.navigator?.userAgent ?? ""}`.toLowerCase();
  if (hint.includes("mac")) {
    return "darwin";
  }
  if (hint.includes("win")) {
    return "win32";
  }
  if (hint.includes("linux") || hint.includes("x11")) {
    return "linux";
  }
  return "linux";
}

function normalizeFileExtensions(
  filters?: { name: string; extensions: string[] }[],
): string[] | null {
  if (!filters || filters.length === 0) {
    return null;
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const filter of filters) {
    for (const rawExt of filter.extensions) {
      const cleaned = rawExt.trim().replace(/^\.+/, "");
      if (cleaned.length > 0 && cleaned !== "*" && !seen.has(cleaned)) {
        seen.add(cleaned);
        normalized.push(cleaned);
      }
    }
  }
  return normalized.length > 0 ? normalized : null;
}

function subscribeTauriEvent<T>(
  win: TauriWindowLike,
  eventName: string,
  callback: (payload: T) => void,
): () => void {
  const listen = win.__TAURI__?.event?.listen;
  if (typeof listen !== "function") {
    return () => {};
  }

  let disposed = false;
  let unlistenFn: TauriUnlistenFn | null = null;

  void Promise.resolve(
    listen<T>(eventName, (event) => {
      if (disposed) {
        return;
      }
      callback(event.payload);
    }),
  )
    .then((unlisten) => {
      if (typeof unlisten !== "function") {
        return;
      }
      if (disposed) {
        try {
          unlisten();
        } catch {
          // Ignore late unlisten errors
        }
        return;
      }
      unlistenFn = unlisten;
    })
    .catch(() => {
      // Gracefully degrade if Tauri event registration is unavailable
    });

  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    const fn = unlistenFn;
    unlistenFn = null;
    if (fn) {
      try {
        fn();
      } catch {
        // Ignore unlisten errors
      }
    }
  };
}

async function refreshTauriDesktopMeta(
  api: CoreBlowDesktopApi,
  invoke: TauriInvokeFn,
): Promise<void> {
  try {
    const meta = await invoke<TauriDesktopMeta>("coreblow_get_meta");
    if (!meta || typeof meta !== "object") {
      return;
    }
    if (typeof meta.platform === "string" && meta.platform.trim().length > 0) {
      api.platform = meta.platform.trim();
    }
    if (meta.versions && typeof meta.versions === "object") {
      if (typeof meta.versions.node === "string") {
        api.versions.node = meta.versions.node;
      }
      if (typeof meta.versions.chrome === "string") {
        api.versions.chrome = meta.versions.chrome;
      }
      if (typeof meta.versions.electron === "string") {
        api.versions.electron = meta.versions.electron;
      }
      if (typeof meta.versions.coreblow === "string") {
        api.versions.coreblow = meta.versions.coreblow;
      }
    }
    if (typeof meta.gatewayUrl === "string" && meta.gatewayUrl.trim().length > 0) {
      api.gateway.url = meta.gatewayUrl.trim();
    }
  } catch {
    // Keep synchronous fallback metadata if coreblow_get_meta fails during startup
  }
}

export function createTauriDesktopApi(
  invoke: TauriInvokeFn,
  win: TauriWindowLike,
): CoreBlowDesktopApi {
  const api: CoreBlowDesktopApi = {
    platform: detectInitialPlatform(win),
    versions: {
      node: "",
      chrome: "",
      electron: "tauri-2",
      coreblow: DEFAULT_COREBLOW_VERSION,
    },
    dialog: {
      selectDirectory: () => invoke<string | null>("coreblow_dialog_select_directory"),
      selectFiles: (options) =>
        invoke<string[]>("coreblow_dialog_select_files", {
          title: options?.title ?? null,
          extensions: normalizeFileExtensions(options?.filters),
        }),
    },
    clipboard: {
      readText: () => invoke<string>("coreblow_clipboard_read_text"),
      writeText: (text: string) => invoke<boolean>("coreblow_clipboard_write_text", { text }),
    },
    gateway: {
      url: DEFAULT_GATEWAY_URL,
      health: () => invoke<boolean>("coreblow_gateway_health"),
      ensure: () => invoke<boolean>("coreblow_gateway_ensure"),
      restart: () =>
        invoke<{ ok: boolean; managedByDesktop: boolean; message: string }>(
          "coreblow_gateway_restart",
        ),
      getUrl: async () => {
        const url = await invoke<string>("coreblow_gateway_get_url");
        if (typeof url === "string" && url.trim().length > 0) {
          api.gateway.url = url.trim();
        }
        return url;
      },
      getAuthToken: () => invoke<string | null>("coreblow_gateway_get_auth_token"),
    },
    vault: {
      isAvailable: () => invoke<boolean>("coreblow_vault_is_available"),
      encrypt: (plain: string) => invoke<string>("coreblow_vault_encrypt", { plain }),
      decrypt: async (cipherB64: string) => {
        if (!cipherB64) {
          return "";
        }
        try {
          const decrypted = await invoke<string>("coreblow_vault_decrypt", { cipherB64 });
          return typeof decrypted === "string" ? decrypted : "";
        } catch {
          // Return empty string on unreadable or legacy ciphertext so the UI falls back
          // cleanly to Gateway SSOT credentials instead of failing vault init.
          return "";
        }
      },
    },
    window: {
      minimize: () => invoke<void>("coreblow_window_minimize"),
      maximize: () => invoke<void>("coreblow_window_maximize"),
      close: () => invoke<void>("coreblow_window_close"),
      isMaximized: () => invoke<boolean>("coreblow_window_is_maximized"),
      toggleHud: () => invoke<boolean>("coreblow_window_toggle_hud"),
      onFullscreenChange: (callback: (fullscreen: boolean) => void) =>
        subscribeTauriEvent<boolean>(win, "coreblow:window-fullscreen", (fullscreen) => {
          callback(Boolean(fullscreen));
        }),
    },
    session: {
      getInitialSessionId: () => invoke<string | null>("coreblow_session_get_initial_session_id"),
      onHandoff: (callback: (sessionId: string) => void) =>
        subscribeTauriEvent<string>(win, "coreblow:session:handoff", (sessionId) => {
          if (typeof sessionId === "string" && sessionId.length > 0) {
            callback(sessionId);
          }
        }),
    },
    screen: {
      captureActive: () => invoke<string>("coreblow_screen_capture_active"),
    },
    terminal: {
      exec: (command: string, cwd?: string) =>
        invoke<{ stdout: string; stderr: string; exitCode: number }>("coreblow_terminal_exec", {
          command,
          cwd: cwd ?? null,
        }),
      openExternal: (cwd?: string) =>
        invoke<boolean>("coreblow_terminal_open_external", {
          cwd: cwd ?? null,
        }),
      getInfo: (cwd?: string) =>
        invoke<{
          shell: string;
          cwd: string;
          username: string;
          hostname: string;
          platform: string;
        }>("coreblow_terminal_get_info", {
          cwd: cwd ?? null,
        }),
    },
    diagnostics: {
      openLogs: () =>
        invoke<{ ok: boolean; path?: string; error?: string }>("coreblow_diagnostics_open_logs"),
    },
    tray: {
      onNewChat: (callback: () => void) =>
        subscribeTauriEvent<unknown>(win, "coreblow:tray:new-chat", () => {
          callback();
        }),
    },
    updater: {
      getStatus: () => invoke<UpdateStatus>("coreblow_updater_get_status"),
      checkForUpdates: () => invoke<UpdateStatus>("coreblow_updater_check"),
      downloadUpdate: () => invoke<UpdateStatus>("coreblow_updater_download"),
      quitAndInstall: () => invoke<boolean>("coreblow_updater_install"),
      setAutoCheck: (enabled: boolean) =>
        invoke<UpdateStatus>("coreblow_updater_set_auto_check", { enabled: Boolean(enabled) }),
      onStatusChange: (callback: (status: UpdateStatus) => void) =>
        subscribeTauriEvent<UpdateStatus>(win, "coreblow:updater:status", (status) => {
          callback(status);
        }),
    },
  };

  return api;
}

/**
 * Installs a zero-dependency Tauri 2.0 implementation of `window.coreblowDesktop`
 * when running inside a Tauri WebView. Completely inert in Electron (where
 * `window.coreblowDesktop` is already injected by preload) and plain browsers.
 */
export function initTauriDesktopBridge(targetWindow?: TauriWindowLike): boolean {
  const win = targetWindow ?? (typeof window !== "undefined" ? window : undefined);
  if (!win) {
    return false;
  }

  // Electron preload bridge takes precedence and must never be overwritten.
  if (win.coreblowDesktop) {
    return false;
  }

  const invoke = win.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== "function") {
    return false;
  }

  const api = createTauriDesktopApi(invoke, win);
  win.coreblowDesktop = api;
  void refreshTauriDesktopMeta(api, invoke);
  return true;
}
