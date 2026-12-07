import { app, BrowserWindow, ipcMain, dialog, shell, clipboard, safeStorage, desktopCapturer, Notification } from "electron";
import * as path from "node:path";
import * as http from "node:http";
import * as https from "node:https";
import { spawn, exec, execFile, execFileSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { createTrayController, type TrayController } from "./tray";
import { formatUpdateStatusLabel, initUpdater, type UpdaterController } from "./updater";
import { openExternalTerminal, resolveExternalTerminalCwd } from "./terminal-launcher";
import { restartGatewayWithLifecycle, type GatewayRestartResult } from "./gateway-lifecycle";
import {
  assertTrustedIpcSender,
  isSafeExternalUrl,
  isTrustedRendererUrl,
  type TrustedRendererOptions,
} from "./ipc-guard";

let mainWindow: BrowserWindow | null = null;
let gatewayProcess: ChildProcess | null = null;
let isGatewayManagedByDesktop = false;
let isManualGatewayRestart = false;
let gatewayRespawnTimer: ReturnType<typeof setTimeout> | null = null;
let gatewayRespawnTimestamps: number[] = [];
let isHudMode = false;
let isQuitting = false;
let trayController: TrayController | null = null;
let updaterController: UpdaterController | null = null;
let gatewayHealthTimer: ReturnType<typeof setInterval> | null = null;
let savedBounds: { x: number; y: number; width: number; height: number } | null = null;

function extractSessionIdFromArgv(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--session" && argv[i + 1]) {
      return argv[i + 1].trim() || null;
    }
    if (arg && arg.startsWith("--session=")) {
      return arg.slice("--session=".length).trim() || null;
    }
  }
  return null;
}

let currentHandoffSessionId: string | null =
  extractSessionIdFromArgv(process.argv) || process.env.COREBLOW_SESSION_ID?.trim() || null;

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine) => {
    const handedSessionId = extractSessionIdFromArgv(commandLine);
    if (handedSessionId) {
      currentHandoffSessionId = handedSessionId;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("coreblow:session:handoff", handedSessionId);
      }
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

const DEFAULT_GATEWAY_PORT = 19496;

function resolveGatewayTarget(): { baseUrl: string; healthUrl: string; port: number } {
  const raw = process.env.COREBLOW_GATEWAY_URL?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "ws:") parsed.protocol = "http:";
      if (parsed.protocol === "wss:") parsed.protocol = "https:";
      const baseUrl = `${parsed.protocol}//${parsed.host}`;
      const port = parsed.port ? Number.parseInt(parsed.port, 10) || DEFAULT_GATEWAY_PORT : DEFAULT_GATEWAY_PORT;
      return {
        baseUrl,
        healthUrl: `${baseUrl}/health`,
        port,
      };
    } catch {
      // Fall through to default port below
    }
  }
  const envPort = Number.parseInt(process.env.COREBLOW_GATEWAY_PORT ?? "", 10);
  const port = Number.isFinite(envPort) && envPort > 0 ? envPort : DEFAULT_GATEWAY_PORT;
  const baseUrl = `http://127.0.0.1:${port}`;
  return { baseUrl, healthUrl: `${baseUrl}/health`, port };
}

const GATEWAY_TARGET = resolveGatewayTarget();
const GATEWAY_PORT = GATEWAY_TARGET.port;
const GATEWAY_BASE_URL = GATEWAY_TARGET.baseUrl;
const GATEWAY_HEALTH_URL = GATEWAY_TARGET.healthUrl;

/**
 * Resolve the local Gateway shared auth token from environment or ~/.coreblow/coreblow.json
 * so the Desktop renderer can authenticate to 127.0.0.1 without manual token entry.
 */
function resolveLocalGatewayAuthToken(): string | null {
  const envToken = process.env.COREBLOW_GATEWAY_TOKEN?.trim();
  if (envToken) {
    return envToken;
  }
  const stateDir = process.env.COREBLOW_STATE_DIR?.trim() || path.join(os.homedir(), ".coreblow");
  const configPath = process.env.COREBLOW_CONFIG_PATH?.trim() || path.join(stateDir, "coreblow.json");
  try {
    if (!fs.existsSync(configPath)) {
      return null;
    }
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as {
      gateway?: { auth?: { token?: unknown } };
    };
    const token = parsed?.gateway?.auth?.token;
    if (typeof token === "string" && token.trim().length > 0) {
      return token.trim();
    }
  } catch {
    // Ignore unreadable or non-JSON config files
  }
  return null;
}

/**
 * Probe whether the CoreBlow Gateway is responding on the configured gateway URL.
 */
function probeGatewayHealth(): Promise<boolean> {
  return new Promise((resolve) => {
    const client = GATEWAY_HEALTH_URL.startsWith("https:") ? https : http;
    const req = client.get(GATEWAY_HEALTH_URL, { timeout: 1500 }, (res: http.IncomingMessage) => {
      resolve(res.statusCode === 200 || res.statusCode === 401);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * Locate project root where coreblow.mjs or package.json lives.
 */
function findProjectRoot(): string {
  let curr = app.getAppPath();
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(curr, "coreblow.mjs")) || fs.existsSync(path.join(curr, "pnpm-workspace.yaml"))) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return app.getAppPath();
}

function resolveSupportedNodeBinary(env: Record<string, string>): string | null {
  const exeName = process.platform === "win32" ? "node.exe" : "node";
  const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  const candidates = new Set<string>(pathDirs.map((dir) => path.join(dir, exeName)));
  if (process.platform === "win32") {
    candidates.add("C:\\Program Files\\nodejs\\node.exe");
  }

  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const versionOut = execFileSync(candidate, ["-p", "process.versions.node"], {
        encoding: "utf8",
        timeout: 2000,
      }).trim();
      const [maj = "0", min = "0"] = versionOut.split(".");
      const major = Number.parseInt(maj, 10);
      const minor = Number.parseInt(min, 10);
      if (major > 22 || (major === 22 && minor >= 12)) {
        return candidate;
      }
    } catch {
      // Ignore unusable node candidate
    }
  }
  return null;
}

/**
 * Ensure the local CoreBlow Gateway daemon is running on 127.0.0.1:19496.
 * If not running, start it as a background process.
 */
async function ensureGatewayDaemon(): Promise<boolean> {
  const isHealthy = await probeGatewayHealth();
  if (isHealthy) {
    return true;
  }

  const projectRoot = findProjectRoot();
  const coreblowMjs = path.join(projectRoot, "coreblow.mjs");
  const spawnArgs = ["gateway", "run", "--port", String(GATEWAY_PORT), "--allow-unconfigured"];
  const augmentedEnv = getAugmentedEnv();

  let spawned: ChildProcess | null = null;
  if (fs.existsSync(coreblowMjs)) {
    const nodeBin = resolveSupportedNodeBinary(augmentedEnv);
    try {
      if (nodeBin) {
        spawned = spawn(nodeBin, [coreblowMjs, ...spawnArgs], {
          cwd: projectRoot,
          detached: false,
          stdio: "ignore",
          env: {
            ...augmentedEnv,
            PORT: String(GATEWAY_PORT),
          },
        });
      } else {
        spawned = spawn(process.execPath, [coreblowMjs, ...spawnArgs], {
          cwd: projectRoot,
          detached: false,
          stdio: "ignore",
          env: {
            ...augmentedEnv,
            ELECTRON_RUN_AS_NODE: "1",
            PORT: String(GATEWAY_PORT),
          },
        });
      }
    } catch {
      spawned = null;
    }
  } else {
    try {
      const cliBin = process.platform === "win32" ? "coreblow.cmd" : "coreblow";
      spawned = spawn(cliBin, spawnArgs, {
        cwd: os.homedir(),
        detached: false,
        stdio: "ignore",
        shell: process.platform === "win32",
        env: {
          ...augmentedEnv,
          PORT: String(GATEWAY_PORT),
        },
      });
    } catch {
      spawned = null;
    }
  }

  if (spawned) {
    try {
      gatewayProcess = spawned;
      isGatewayManagedByDesktop = true;

      gatewayProcess.on("error", () => {
        gatewayProcess = null;
        isGatewayManagedByDesktop = false;
      });

      gatewayProcess.on("exit", () => {
        const wasManaged = isGatewayManagedByDesktop;
        gatewayProcess = null;
        isGatewayManagedByDesktop = false;
        if (wasManaged && !isQuitting && !isManualGatewayRestart && !gatewayRespawnTimer) {
          const now = Date.now();
          gatewayRespawnTimestamps = gatewayRespawnTimestamps.filter((ts) => now - ts < 60_000);
          if (gatewayRespawnTimestamps.length < 5) {
            gatewayRespawnTimestamps.push(now);
            gatewayRespawnTimer = setTimeout(() => {
              gatewayRespawnTimer = null;
              if (!isQuitting && !isManualGatewayRestart) {
                void ensureGatewayDaemon().then((online) => {
                  trayController?.setGatewayOnline(online);
                });
              }
            }, 1_200);
          }
        }
      });

      // Poll until listening or timeout with backoff (up to 30 seconds for cold plugin compilation)
      let delayMs = 300;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, delayMs));
        if (await probeGatewayHealth()) {
          return true;
        }
        delayMs = Math.min(1500, Math.round(delayMs * 1.5));
      }
    } catch {
      // Fall through to return false
    }
  }

  return await probeGatewayHealth();
}

function showAndFocusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
}

async function runCliGatewayRestart(): Promise<boolean> {
  const projectRoot = findProjectRoot();
  const coreblowMjs = path.join(projectRoot, "coreblow.mjs");
  const augmentedEnv = getAugmentedEnv();
  const cliArgs = ["gateway", "restart"];

  if (fs.existsSync(coreblowMjs)) {
    const nodeBin = resolveSupportedNodeBinary(augmentedEnv);
    const cmd = nodeBin ?? process.execPath;
    const env = nodeBin
      ? { ...augmentedEnv, PORT: String(GATEWAY_PORT) }
      : { ...augmentedEnv, ELECTRON_RUN_AS_NODE: "1", PORT: String(GATEWAY_PORT) };
    return await new Promise<boolean>((resolve) => {
      execFile(
        cmd,
        [coreblowMjs, ...cliArgs],
        { cwd: projectRoot, env, timeout: 25_000 },
        (err) => resolve(!err),
      );
    });
  }

  const cliBin = process.platform === "win32" ? "coreblow.cmd" : "coreblow";
  return await new Promise<boolean>((resolve) => {
    execFile(
      cliBin,
      cliArgs,
      {
        cwd: os.homedir(),
        env: { ...augmentedEnv, PORT: String(GATEWAY_PORT) },
        timeout: 25_000,
        shell: process.platform === "win32",
      },
      (err) => resolve(!err),
    );
  });
}

function notifyGatewayRestartOutcome(result: GatewayRestartResult): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("coreblow:gateway:restart-result", result);
  }
  try {
    if (Notification.isSupported()) {
      new Notification({
        title: "CoreBlow Gateway",
        body: result.message,
      }).show();
      return;
    }
  } catch {
    // Fall through to dialog fallback when notifications are unavailable
  }
  if (!result.ok && mainWindow && !mainWindow.isDestroyed()) {
    void dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: "CoreBlow Gateway",
      message: result.message,
    });
  }
}

async function restartGatewayDaemon(): Promise<GatewayRestartResult> {
  isManualGatewayRestart = true;
  if (gatewayRespawnTimer) {
    clearTimeout(gatewayRespawnTimer);
    gatewayRespawnTimer = null;
  }
  try {
    return await restartGatewayWithLifecycle({
      isManagedByDesktop: () => isGatewayManagedByDesktop,
      hasManagedProcess: () => gatewayProcess !== null,
      killManagedProcess: () => {
        gatewayProcess?.kill();
      },
      clearManagedProcess: () => {
        gatewayProcess = null;
        isGatewayManagedByDesktop = false;
      },
      ensureGatewayDaemon,
      probeGatewayHealth,
      runCliGatewayRestart,
      onOnlineChanged: (online) => {
        trayController?.setGatewayOnline(online);
      },
      notifyUser: notifyGatewayRestartOutcome,
    });
  } finally {
    isManualGatewayRestart = false;
  }
}

function createWindow(): void {
  const isMac = process.platform === "darwin";

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 520,
    minHeight: 600,
    show: false,
    backgroundColor: "#08110F",
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset",
          trafficLightPosition: {
            x: 16,
            y: 16,
          },
          vibrancy: "sidebar",
          visualEffectState: "active",
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedRendererUrl(url, getTrustedRendererOptions())) {
      event.preventDefault();
      if (isSafeExternalUrl(url)) {
        shell.openExternal(url);
      }
    }
  });

  mainWindow.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  const sendFullscreenState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("coreblow:window-fullscreen", mainWindow.isFullScreen());
    }
  };

  mainWindow.on("enter-full-screen", sendFullscreenState);
  mainWindow.on("leave-full-screen", sendFullscreenState);
  mainWindow.webContents.on("did-finish-load", sendFullscreenState);

  // Load URL
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    const distPath = path.join(__dirname, "../dist/index.html");
    if (fs.existsSync(distPath)) {
      mainWindow.loadFile(distPath);
    } else {
      mainWindow.loadFile(path.join(app.getAppPath(), "dist/index.html"));
    }
  }

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  mainWindow.on("close", (event) => {
    if (!isQuitting && trayController) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// ─── IPC Handlers ──────────────────────────────────────────────────────────

function getTrustedRendererOptions(): TrustedRendererOptions {
  return {
    devServerUrl: process.env.VITE_DEV_SERVER_URL,
    allowedDistDirs: [
      path.join(__dirname, "../dist"),
      path.join(app.getAppPath(), "dist"),
    ],
  };
}

function handleTrustedIpc<Args extends unknown[], Result>(
  channel: string,
  handler: (event: Electron.IpcMainInvokeEvent, ...args: Args) => Result | Promise<Result>,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedIpcSender(event, getTrustedRendererOptions());
    return handler(event, ...(args as Args));
  });
}

handleTrustedIpc("coreblow:dialog:selectDirectory", async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory", "createDirectory"],
    title: "Select CoreBlow Project Directory",
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  return result.filePaths[0];
});

handleTrustedIpc("coreblow:dialog:selectFiles", async (_event, options?: { title?: string; filters?: Electron.FileFilter[] }) => {
  if (!mainWindow) return [];
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openFile", "multiSelections"],
    title: options?.title || "Attach Files",
    filters: options?.filters,
  });
  if (result.canceled) {
    return [];
  }
  return result.filePaths;
});

handleTrustedIpc("coreblow:clipboard:readText", () => {
  return clipboard.readText();
});

handleTrustedIpc("coreblow:clipboard:writeText", (_event, text: string) => {
  clipboard.writeText(text);
  return true;
});

handleTrustedIpc("coreblow:gateway:health", async () => {
  return await probeGatewayHealth();
});

handleTrustedIpc("coreblow:gateway:getUrl", () => {
  return GATEWAY_BASE_URL;
});

handleTrustedIpc("coreblow:gateway:getAuthToken", () => {
  return resolveLocalGatewayAuthToken();
});

handleTrustedIpc("coreblow:gateway:ensure", async () => {
  return await ensureGatewayDaemon();
});

handleTrustedIpc("coreblow:gateway:restart", async () => {
  return await restartGatewayDaemon();
});

// ─── Local Terminal Integration ────────────────────────────────────────────

function getDefaultShell(): string {
  if (process.env.SHELL) {
    return process.env.SHELL;
  }
  if (process.platform === "win32") {
    return "powershell.exe";
  }
  return process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

function getAugmentedEnv(): Record<string, string> {
  const home = os.homedir();
  const extraPaths =
    process.platform === "win32"
      ? [
          path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"),
          path.join(home, ".local", "bin"),
          path.join(home, ".cargo", "bin"),
          path.join(home, ".bun", "bin"),
        ]
      : [
          path.join(home, "Library", "pnpm"),
          path.join(home, ".local", "share", "pnpm"),
          path.join(home, ".local", "bin"),
          path.join(home, ".cargo", "bin"),
          path.join(home, ".bun", "bin"),
          ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/opt/homebrew/sbin"] : []),
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
          "/usr/sbin",
          "/sbin",
        ];
  const sep = path.delimiter;
  const existingPath = process.env.PATH || "";
  const combined = existingPath ? `${existingPath}${sep}${extraPaths.join(sep)}` : extraPaths.join(sep);

  return {
    ...process.env,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    PATH: combined,
  } as Record<string, string>;
}

handleTrustedIpc("coreblow:terminal:exec", async (_event, { command, cwd }: { command: string; cwd?: string }) => {
  const targetCwd = cwd && fs.existsSync(cwd) ? cwd : findProjectRoot();
  const shellPath = getDefaultShell();

  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd: targetCwd,
        shell: shellPath,
        env: getAugmentedEnv(),
        maxBuffer: 10 * 1024 * 1024,
        timeout: 60_000,
      },
      (error, stdout, stderr) => {
        resolve({
          stdout: stdout || "",
          stderr: stderr || "",
          exitCode: error ? (error.code ?? 1) : 0,
        });
      },
    );
  });
});

handleTrustedIpc("coreblow:terminal:openExternal", async (_event, { cwd }: { cwd?: string } = {}) => {
  return await openExternalTerminal({
    cwd,
    fallbackDir: findProjectRoot(),
  });
});

handleTrustedIpc("coreblow:terminal:getInfo", async (_event, { cwd }: { cwd?: string } = {}) => {
  const targetCwd = resolveExternalTerminalCwd(cwd, findProjectRoot());
  let username = "user";
  let hostname = "localhost";
  try {
    username = os.userInfo().username;
  } catch {}
  try {
    hostname = os.hostname().split(".")[0];
  } catch {}
  return {
    shell: getDefaultShell(),
    cwd: targetCwd,
    username,
    hostname,
    platform: process.platform,
  };
});

// ─── Session Handoff ───────────────────────────────────────────────────────

handleTrustedIpc("coreblow:session:getInitialSessionId", () => {
  return currentHandoffSessionId;
});

// ─── OS Keychain Encryption (safeStorage) ──────────────────────────────────

handleTrustedIpc("coreblow:vault:isAvailable", () => {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
});

handleTrustedIpc("coreblow:vault:encrypt", (_event, plain: string) => {
  try {
    if (!plain || typeof plain !== "string") return "";
    if (!safeStorage.isEncryptionAvailable()) {
      return plain;
    }
    const buffer = safeStorage.encryptString(plain);
    return buffer.toString("base64");
  } catch {
    return plain;
  }
});

handleTrustedIpc("coreblow:vault:decrypt", (_event, cipherB64: string) => {
  try {
    if (!cipherB64 || typeof cipherB64 !== "string") return "";
    if (!safeStorage.isEncryptionAvailable()) {
      return cipherB64;
    }
    const buffer = Buffer.from(cipherB64, "base64");
    return safeStorage.decryptString(buffer);
  } catch {
    return cipherB64;
  }
});

handleTrustedIpc("coreblow:window:minimize", () => {
  mainWindow?.minimize();
});

handleTrustedIpc("coreblow:window:maximize", () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow?.maximize();
  }
});

handleTrustedIpc("coreblow:window:close", () => {
  mainWindow?.close();
});

handleTrustedIpc("coreblow:window:isMaximized", () => {
  return mainWindow?.isMaximized() ?? false;
});

handleTrustedIpc("coreblow:window:toggleHud", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (!isHudMode) {
    if (mainWindow.isFullScreen()) {
      mainWindow.setFullScreen(false);
    }
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    }
    savedBounds = mainWindow.getBounds();
    mainWindow.setAlwaysOnTop(true, "floating");
    mainWindow.setMinimumSize(320, 480);
    mainWindow.setSize(460, 640);
    mainWindow.center();
    isHudMode = true;
  } else {
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setMinimumSize(520, 600);
    if (savedBounds) {
      mainWindow.setBounds(savedBounds);
    } else {
      mainWindow.setSize(1280, 820);
      mainWindow.center();
    }
    isHudMode = false;
  }
  return isHudMode;
});

handleTrustedIpc("coreblow:screen:captureActive", async () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const consent = await dialog.showMessageBox(mainWindow, {
      type: "question",
      buttons: ["Allow", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      title: "Screen Capture Permission",
      message:
        "CoreBlow Studio is requesting permission to capture a screenshot of your active screen/window for analysis. Do you want to allow this?",
    });
    if (consent.response !== 0) {
      throw new Error("Screen capture permission denied by user");
    }
  }

  const sources = await desktopCapturer.getSources({
    types: ["screen", "window"],
    thumbnailSize: { width: 1280, height: 800 },
  });
  if (!sources || sources.length === 0) {
    throw new Error("No screen capture source available");
  }
  const primarySource = sources[0];
  const pngBuffer = primarySource.thumbnail.toPNG();
  const capturePath = path.join(os.tmpdir(), `coreblow-capture-${Date.now()}.png`);
  await fs.promises.writeFile(capturePath, pngBuffer);
  return capturePath;
});

handleTrustedIpc("coreblow:diagnostics:openLogs", async () => {
  try {
    const logsDir = app.getPath("logs");
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }
    const logFilePath = path.join(logsDir, "desktop.log");
    if (fs.existsSync(logFilePath)) {
      shell.showItemInFolder(logFilePath);
      return { ok: true, path: logFilePath };
    }
    await shell.openPath(logsDir);
    return { ok: true, path: logsDir };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// ─── App Lifecycle ─────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  updaterController = initUpdater({
    getMainWindow: () => mainWindow,
    beforeQuitInstall: () => {
      isQuitting = true;
    },
  });

  const gatewayReady = await ensureGatewayDaemon();
  createWindow();

  trayController = createTrayController(
    { gatewayOnline: gatewayReady },
    {
      onOpenWindow: () => showAndFocusMainWindow(),
      onNewChat: () => {
        showAndFocusMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("coreblow:tray:new-chat");
        }
      },
      onRestartGateway: () => {
        void restartGatewayDaemon();
      },
      onCheckForUpdates: () => {
        showAndFocusMainWindow();
        if (updaterController) {
          void updaterController.checkForUpdates({ manual: true }).then((nextStatus) => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            if (nextStatus.phase === "not-available" || nextStatus.phase === "error") {
              void dialog.showMessageBox(mainWindow, {
                type: nextStatus.phase === "error" ? "warning" : "info",
                title: "CoreBlow Updates",
                message: formatUpdateStatusLabel(nextStatus),
                detail:
                  nextStatus.phase === "not-available"
                    ? `You are running CoreBlow v${nextStatus.currentVersion}.`
                    : "Unable to reach the update feed right now. Your offline workspace continues normally.",
              });
            }
          });
        }
      },
      onQuit: () => {
        isQuitting = true;
        app.quit();
      },
    },
  );

  gatewayHealthTimer = setInterval(() => {
    void probeGatewayHealth().then((online) => {
      trayController?.setGatewayOnline(online);
    });
  }, 8_000);

  app.on("activate", () => {
    showAndFocusMainWindow();
  });
});

app.on("before-quit", () => {
  isQuitting = true;
  if (gatewayRespawnTimer) {
    clearTimeout(gatewayRespawnTimer);
    gatewayRespawnTimer = null;
  }
  if (gatewayHealthTimer) {
    clearInterval(gatewayHealthTimer);
    gatewayHealthTimer = null;
  }
  updaterController?.dispose();
  trayController?.destroy();
  trayController = null;
});

app.on("window-all-closed", () => {
  if (isQuitting || (!trayController && process.platform !== "darwin")) {
    app.quit();
  }
});

app.on("will-quit", () => {
  isQuitting = true;
  if (isGatewayManagedByDesktop && gatewayProcess) {
    try {
      gatewayProcess.kill();
    } catch {
      // Ignore cleanup error
    }
  }
});
