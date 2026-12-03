#!/usr/bin/env node
/**
 * Permanent Black-Box Stateful E2E User-Journey QC Gate for CoreBlow TUI & Gateway.
 *
 * Exit codes:
 *   0 = CONDITIONAL GO (all automated J1-J8 journeys passed; out-of-scope matrix reported)
 *   1 = NO-GO (one or more journey assertions failed)
 *   2 = harness / infrastructure error
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn as spawnChild } from "node:child_process";

const REPO_ROOT = process.cwd();
const ENTRY_JS = path.resolve(REPO_ROOT, "dist", "entry.js");
const LIVE_GATEWAY_PORT = 19496;
const LEGACY_PORT = 18789;
const UNUSED_EMBEDDED_PORT = 19991;
const COLS = 120;
const ROWS = 36;

const SENSITIVE_PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "SSL_CERT_FILE",
];

const ISOLATED_ENV_KEYS = [
  "CI",
  "GITHUB_ACTIONS",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "OLLAMA_HOST",
  "OLLAMA_BASE_URL",
  "OPENAI_BASE_URL",
  "COREBLOW_CUSTOM_API_KEY",
  "COREBLOW_CUSTOM_BASE_URL",
  "COREBLOW_CONFIG",
  "COREBLOW_PROFILE",
  "COREBLOW_GATEWAY_TOKEN",
  "COREBLOW_GATEWAY_PASSWORD",
  "COREBLOW_GATEWAY_PORT",
  "COREBLOW_STATE_DIR",
  "COREBLOW_CONFIG_PATH",
  "NO_COLOR",
];

class AssertionFailureError extends Error {
  constructor(message) {
    super(message);
    this.name = "AssertionFailureError";
  }
}

class InfraError extends Error {
  constructor(message) {
    super(message);
    this.name = "InfraError";
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new AssertionFailureError(message);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripAnsi(input) {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/**
 * Lightweight 120x36 VT cursor/screen buffer so Ink repaints can be inspected
 * accurately as visible terminal lines rather than merged raw frames.
 */
class VirtualTerminalScreen {
  constructor(cols = COLS, rows = ROWS) {
    this.cols = cols;
    this.rows = rows;
    this.row = 0;
    this.col = 0;
    this.grid = Array.from({ length: rows }, () => Array(cols).fill(" "));
    this.rawChunks = [];
    this.pendingEscape = "";
  }

  feed(chunk) {
    this.rawChunks.push(chunk);
    const data = this.pendingEscape + chunk;
    this.pendingEscape = "";
    let i = 0;

    while (i < data.length) {
      const ch = data[i];
      if (ch === "\x1b") {
        const next = data[i + 1];
        if (next === undefined) {
          this.pendingEscape = data.slice(i);
          break;
        }
        if (next === "[") {
          let j = i + 2;
          while (j < data.length && !(data.charCodeAt(j) >= 0x40 && data.charCodeAt(j) <= 0x7e)) {
            j += 1;
          }
          if (j >= data.length) {
            this.pendingEscape = data.slice(i);
            break;
          }
          const finalCh = data[j];
          const params = data.slice(i + 2, j);
          this.#handleCsi(params, finalCh);
          i = j + 1;
          continue;
        }
        if (next === "]") {
          const bel = data.indexOf("\x07", i + 2);
          const st = data.indexOf("\x1b\\", i + 2);
          let end = -1;
          let step = 0;
          if (bel !== -1 && (st === -1 || bel < st)) {
            end = bel;
            step = 1;
          } else if (st !== -1) {
            end = st;
            step = 2;
          }
          if (end === -1) {
            this.pendingEscape = data.slice(i);
            break;
          }
          i = end + step;
          continue;
        }
        i += 2;
        continue;
      }

      if (ch === "\r") {
        this.col = 0;
        i += 1;
        continue;
      }
      if (ch === "\n") {
        this.#lineFeed();
        i += 1;
        continue;
      }
      if (ch === "\b") {
        this.col = Math.max(0, this.col - 1);
        i += 1;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f) {
        i += 1;
        continue;
      }

      if (this.col >= this.cols) {
        this.col = 0;
        this.#lineFeed();
      }
      this.grid[this.row][this.col] = ch;
      this.col += 1;
      i += 1;
    }
  }

  #lineFeed() {
    if (this.row < this.rows - 1) {
      this.row += 1;
    } else {
      this.grid.shift();
      this.grid.push(Array(this.cols).fill(" "));
    }
  }

  #parseParams(raw, fallback = 1) {
    if (!raw || raw.startsWith("?")) return [fallback];
    return raw.split(";").map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    });
  }

  #handleCsi(params, finalCh) {
    if (params.startsWith("?")) {
      return;
    }
    if (finalCh === "A") {
      const [n] = this.#parseParams(params, 1);
      this.row = Math.max(0, this.row - n);
    } else if (finalCh === "B") {
      const [n] = this.#parseParams(params, 1);
      this.row = Math.min(this.rows - 1, this.row + n);
    } else if (finalCh === "C") {
      const [n] = this.#parseParams(params, 1);
      this.col = Math.min(this.cols - 1, this.col + n);
    } else if (finalCh === "D") {
      const [n] = this.#parseParams(params, 1);
      this.col = Math.max(0, this.col - n);
    } else if (finalCh === "G") {
      const [n] = this.#parseParams(params, 1);
      this.col = Math.min(this.cols - 1, Math.max(0, n - 1));
    } else if (finalCh === "H" || finalCh === "f") {
      const parts = params ? params.split(";") : [];
      const r = Number.parseInt(parts[0] || "1", 10) || 1;
      const c = Number.parseInt(parts[1] || "1", 10) || 1;
      this.row = Math.min(this.rows - 1, Math.max(0, r - 1));
      this.col = Math.min(this.cols - 1, Math.max(0, c - 1));
    } else if (finalCh === "J") {
      const mode = Number.parseInt(params || "0", 10) || 0;
      if (mode === 2 || mode === 3) {
        this.grid = Array.from({ length: this.rows }, () => Array(this.cols).fill(" "));
        this.row = 0;
        this.col = 0;
      } else if (mode === 0) {
        for (let c = this.col; c < this.cols; c += 1) this.grid[this.row][c] = " ";
        for (let r = this.row + 1; r < this.rows; r += 1) this.grid[r].fill(" ");
      }
    } else if (finalCh === "K") {
      const mode = Number.parseInt(params || "0", 10) || 0;
      if (mode === 0) {
        for (let c = this.col; c < this.cols; c += 1) this.grid[this.row][c] = " ";
      } else if (mode === 1) {
        for (let c = 0; c <= Math.min(this.col, this.cols - 1); c += 1) this.grid[this.row][c] = " ";
      } else if (mode === 2) {
        this.grid[this.row].fill(" ");
      }
    }
  }

  getScreenText() {
    return this.grid.map((line) => line.join("").replace(/\s+$/u, "")).join("\n");
  }

  getRawCleanLog() {
    return stripAnsi(this.rawChunks.join(""));
  }
}

function buildCleanEnv(overrides = {}, { isCliChild = false } = {}) {
  const env = { ...process.env };
  for (const key of SENSITIVE_PROXY_ENV_KEYS) {
    delete env[key];
  }
  for (const key of ISOLATED_ENV_KEYS) {
    delete env[key];
  }
  return {
    ...env,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    ...(isCliChild ? { CI: "true" } : {}),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    ...overrides,
  };
}

function runCommandSyncLike(args, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnChild(process.execPath, args, {
      cwd: REPO_ROOT,
      env: buildCleanEnv(envOverrides, { isCliChild: true }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function startOpenAiStub(fixturePath) {
  const modelRequests = [];
  const chatRequests = [];

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && (urlPath === "/v1/models" || urlPath === "/models")) {
      modelRequests.push({ method: req.method, url: req.url });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "ag/e2e-model-alpha", object: "model", owned_by: "coreblow-e2e" },
            { id: "ag/e2e-model-beta", object: "model", owned_by: "coreblow-e2e" },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && (urlPath === "/v1/chat/completions" || urlPath === "/chat/completions")) {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try {
        body = JSON.parse(rawBody);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid JSON request body" } }));
        return;
      }

      chatRequests.push(body);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastMsg = messages[messages.length - 1] || {};
      const modelName = typeof body.model === "string" ? body.model : "ag/e2e-model-alpha";
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const stream = body.stream !== false;

      let assistantText = null;
      let streamChunks = null;
      let toolCall = null;

      if (lastMsg.role === "tool") {
        const trailingTools = [];
        for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
          if (messages[idx]?.role === "tool") {
            trailingTools.push(messages[idx]);
          } else {
            break;
          }
        }
        const combinedToolText = trailingTools
          .map((m) =>
            typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
          )
          .join("\n");

        if (combinedToolText.includes("E2E_FIXTURE_TOKEN_19496")) {
          assistantText = "READ_OK: E2E_FIXTURE_TOKEN_19496";
        } else if (combinedToolText.includes("E2E_EXEC_19496")) {
          assistantText = "EXEC_OK: E2E_EXEC_19496";
        } else {
          assistantText = `TOOL_DONE: ${combinedToolText.slice(0, 80)}`;
        }
      } else {
        const userMessages = messages.filter((m) => m?.role === "user");
        const lastUser = userMessages[userMessages.length - 1];
        const promptText =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : JSON.stringify(lastUser?.content ?? "");

        if (promptText.includes("e2e-fixture.txt")) {
          const readSchema = tools.find((t) => (t?.function?.name || t?.name) === "read");
          const readProps = readSchema?.function?.parameters?.properties ?? {};
          const pathArgKey = "path" in readProps ? "path" : "file_path";
          toolCall = {
            id: `call_read_${chatRequests.length}`,
            name: "read",
            arguments: JSON.stringify({ [pathArgKey]: fixturePath }),
          };
        } else if (promptText.includes("E2E_EXEC_19496")) {
          toolCall = {
            id: `call_exec_${chatRequests.length}`,
            name: "exec",
            arguments: JSON.stringify({ command: "echo E2E_EXEC_19496" }),
          };
        } else if (promptText.toLowerCase().includes("stream multi chunk gateway")) {
          streamChunks = [
            "GATEWAY_STREAM_START_19496",
            " :: CHUNK_2",
            " :: CHUNK_3",
            " :: GATEWAY_STREAM_END_19496",
          ];
        } else if (promptText.toLowerCase().includes("confirm model")) {
          assistantText = `MODEL_CONFIRMED: ${modelName}`;
        } else {
          assistantText = `ACK: ${modelName}`;
        }
      }

      if (!stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: `chatcmpl-e2e-${chatRequests.length}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: modelName,
            choices: [
              {
                index: 0,
                message: toolCall
                  ? {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: toolCall.id,
                          type: "function",
                          function: { name: toolCall.name, arguments: toolCall.arguments },
                        },
                      ],
                    }
                  : { role: "assistant", content: assistantText ?? "" },
                finish_reason: toolCall ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
        );
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      const chunkId = `chatcmpl-e2e-${chatRequests.length}`;
      const created = Math.floor(Date.now() / 1000);
      const sendSse = (delta, finishReason = null, usage = undefined) => {
        const payload = {
          id: chunkId,
          object: "chat.completion.chunk",
          created,
          model: modelName,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(usage ? { usage } : {}),
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      if (toolCall) {
        sendSse({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: toolCall.id,
              type: "function",
              function: { name: toolCall.name, arguments: toolCall.arguments },
            },
          ],
        });
        sendSse({}, "tool_calls");
      } else if (Array.isArray(streamChunks) && streamChunks.length > 0) {
        for (let idx = 0; idx < streamChunks.length; idx += 1) {
          sendSse(idx === 0 ? { role: "assistant", content: streamChunks[idx] } : { content: streamChunks[idx] });
          if (idx < streamChunks.length - 1) {
            await delay(180);
          }
        }
        sendSse({}, "stop", { prompt_tokens: 16, completion_tokens: 24, total_tokens: 40 });
      } else {
        const full = assistantText ?? "";
        const midpoint = Math.max(1, Math.floor(full.length / 2));
        sendSse({ role: "assistant", content: full.slice(0, midpoint) });
        if (midpoint < full.length) {
          sendSse({ content: full.slice(midpoint) });
        }
        sendSse({}, "stop", { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 });
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `Unhandled route: ${req.method} ${urlPath}` }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    modelRequests,
    chatRequests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function spawnPtySession(ptySpawn, args, envOverrides, cwd = REPO_ROOT) {
  const screen = new VirtualTerminalScreen(COLS, ROWS);
  const pty = ptySpawn(process.execPath, args, {
    name: "xterm-256color",
    cols: COLS,
    rows: ROWS,
    cwd,
    env: buildCleanEnv(envOverrides),
  });

  let exited = false;
  let exitInfo = null;
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  pty.onData((data) => {
    screen.feed(data);
  });

  pty.onExit((evt) => {
    exited = true;
    exitInfo = evt;
    resolveExit(evt);
  });

  async function waitFor(predicate, timeoutMs, description) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const text = screen.getScreenText();
      if (predicate(text, screen)) {
        return text;
      }
      if (exited) {
        throw new AssertionFailureError(
          `PTY exited prematurely (code=${exitInfo?.exitCode}, signal=${exitInfo?.signal}) while waiting for: ${description}\n--- Last Screen ---\n${text}`,
        );
      }
      await delay(35);
    }
    throw new AssertionFailureError(
      `Timed out after ${timeoutMs}ms waiting for: ${description}\n--- Last Screen ---\n${screen.getScreenText()}`,
    );
  }

  async function typeSlowly(text, keyDelayMs = 12) {
    for (const ch of text) {
      pty.write(ch);
      await delay(keyDelayMs);
    }
  }

  async function pressKey(seq, waitMs = 45) {
    pty.write(seq);
    await delay(waitMs);
  }

  async function closeGracefully(timeoutMs = 5000) {
    if (exited) return exitInfo;
    pty.write("\x04");
    const result = await Promise.race([
      exitPromise,
      delay(timeoutMs).then(() => null),
    ]);
    if (!result && !exited) {
      pty.kill("SIGTERM");
      await Promise.race([exitPromise, delay(1500)]);
    }
    return exitInfo;
  }

  function forceKill() {
    if (!exited) {
      try {
        pty.kill("SIGKILL");
      } catch {
        // Ignore already-dead process
      }
    }
  }

  return {
    pty,
    screen,
    waitFor,
    typeSlowly,
    pressKey,
    closeGracefully,
    forceKill,
    isExited: () => exited,
  };
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function allocateEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

async function stopChildProcess(child, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    };
    child.once("exit", finish);
    child.once("close", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // Ignore kill error
      }
      finish();
    }, timeoutMs);
  });
}

async function runJourney(results, id, name, fn) {
  const start = Date.now();
  try {
    const details = await fn();
    results.push({ id, name, status: "PASS", elapsedMs: Date.now() - start, details: details || "" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ id, name, status: "FAIL", elapsedMs: Date.now() - start, details: msg });
  }
}

function printReport(results, exitCode) {
  console.log("\n=== CoreBlow Black-Box Stateful TUI E2E QC Results ===");
  console.log("| Journey | Description | Status | Elapsed |");
  console.log("| --- | --- | --- | ---: |");
  for (const r of results) {
    console.log(`| ${r.id} | ${r.name} | ${r.status} | ${r.elapsedMs}ms |`);
  }
  const failures = results.filter((r) => r.status !== "PASS");
  if (failures.length > 0) {
    console.log("\n=== Failure Diagnostics ===");
    for (const f of failures) {
      console.log(`[${f.id}] ${f.name}: ${f.details}`);
    }
  }

  const jStatus = (id) => {
    const row = results.find((r) => r.id === id);
    if (!row) return "Not Executed";
    return row.status === "PASS" ? "Black-Box E2E (PASS)" : "Black-Box E2E (FAIL)";
  };

  console.log("\n=== Coverage Matrix ===");
  console.log("| User Journey | Verification Status |");
  console.log("| --- | --- |");
  console.log(`| J1 Live Host Gateway :19496 healthz & CLI status | ${jStatus("J1")} |`);
  console.log(`| J2 Fresh First-Run /setup Custom Endpoint + /v1/models | ${jStatus("J2")} |`);
  console.log(`| J3 Stateful Chat + read Tool + ToolRow Lifecycle | ${jStatus("J3")} |`);
  console.log(`| J4 Embedded exec Tool + ApprovalModal Allow Once | ${jStatus("J4")} |`);
  console.log(`| J5 Sequential /setup -> /model -> /mode basic Persistence | ${jStatus("J5")} |`);
  console.log(`| J6 Cold Restart Persistence & Model Confirmation | ${jStatus("J6")} |`);
  console.log(`| J7 Legacy :18789 Rejection + Live Gateway :19496 Coexistence | ${jStatus("J7")} |`);
  console.log(`| Gateway WebSocket Multi-Chunk Streaming | ${jStatus("J8")} |`);
  console.log("| CoreBlowApp /sandbox & /backend Persistence Error Handling | Unit Only (Vitest) |");
  console.log("| Live Cloud Provider APIs / Electron Desktop GUI / Mid-stream Ctrl+C / Windows & Linux Terminals | Not Tested |");

  console.log("\n=== Not Tested (Out of Scope) ===");
  console.log("- Live cloud provider APIs (using deterministic loopback OpenAI-compatible HTTP stub)");
  console.log("- Electron Desktop GUI clicks");
  console.log("- Mid-stream Ctrl+C abort");
  console.log("- Windows / Linux host terminals");

  const verdict = exitCode === 0 ? "CONDITIONAL GO (exit 0)" : "NO-GO (exit 1)";
  console.log(`\nQC Verdict: ${verdict}`);
}

async function main() {
  if (!fs.existsSync(ENTRY_JS)) {
    throw new InfraError(`Compiled binary missing at ${ENTRY_JS}. Run \`pnpm build\` first.`);
  }

  let ptyModule;
  try {
    ptyModule = await import("@lydell/node-pty");
  } catch (err) {
    throw new InfraError(
      `Failed to resolve @lydell/node-pty: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const ptySpawn = ptyModule.spawn ?? ptyModule.default?.spawn;
  if (typeof ptySpawn !== "function") {
    throw new InfraError("@lydell/node-pty does not export spawn().");
  }

  const tempDirs = [];
  const activeSessions = [];
  let stub = null;
  const results = [];

  try {
    const realHome = os.homedir();
    const mainTmpDir = fs.mkdtempSync("/tmp/cb-e2e-main-");
    tempDirs.push(mainTmpDir);
    const mainHomeDir = path.join(mainTmpDir, "home");
    const mainWorkDir = path.join(mainTmpDir, "workspace");
    fs.mkdirSync(mainHomeDir, { recursive: true });
    fs.mkdirSync(mainWorkDir, { recursive: true });
    const mainConfigPath = path.join(mainTmpDir, "coreblow.json");
    const fixturePath = path.join(mainTmpDir, "e2e-fixture.txt");
    fs.writeFileSync(fixturePath, "E2E_FIXTURE_TOKEN_19496\n", "utf8");

    stub = await startOpenAiStub(fixturePath);

    // ── J1: Live Host Gateway :19496 ──────────────────────────────────────────
    await runJourney(results, "J1", "Live Host Gateway :19496", async () => {
      const res = await fetch(`http://127.0.0.1:${LIVE_GATEWAY_PORT}/healthz`, {
        signal: AbortSignal.timeout(3000),
      });
      assert(res.status === 200, `Expected HTTP 200 on :${LIVE_GATEWAY_PORT}/healthz, got ${res.status}`);
      const serviceHeader = res.headers.get("x-coreblow-service");
      const json = await res.json();
      assert(
        json && json.ok === true && json.status === "live",
        `Unexpected /healthz JSON payload: ${JSON.stringify(json)}`,
      );
      assert(
        serviceHeader?.trim().toLowerCase() === "gateway",
        `Expected X-CoreBlow-Service: gateway header, got ${String(serviceHeader)}`,
      );

      const statusRes = await runCommandSyncLike([ENTRY_JS, "gateway", "status", "--json"]);
      assert(
        statusRes.code === 0,
        `gateway status --json exited ${statusRes.code}: ${statusRes.stderr}`,
      );
      assert(
        !statusRes.stdout.includes(String(LEGACY_PORT)),
        `gateway status --json leaked legacy port ${LEGACY_PORT}: ${statusRes.stdout}`,
      );
      const jsonStart = statusRes.stdout.indexOf("{");
      assert(jsonStart >= 0, `Could not parse JSON from gateway status output: ${statusRes.stdout}`);
      const statusJson = JSON.parse(statusRes.stdout.slice(jsonStart));
      assert(statusJson?.rpc?.ok === true, `Expected rpc.ok === true, got ${JSON.stringify(statusJson?.rpc)}`);
      assert(
        statusJson?.gateway?.port === LIVE_GATEWAY_PORT,
        `Expected gateway.port === ${LIVE_GATEWAY_PORT}, got ${String(statusJson?.gateway?.port)}`,
      );
      return `X-CoreBlow-Service=${serviceHeader}`;
    });

    // Shared stateful PTY for J2 -> J3 -> J4 -> J5
    let sharedPty = null;
    try {
      // ── J2: Fresh First-Run /setup in [Local] Embedded Mode ──────────────────
      await runJourney(results, "J2", "Fresh First-Run /setup in [Local] Embedded Mode", async () => {
        sharedPty = await spawnPtySession(
          ptySpawn,
          [ENTRY_JS, "tui"],
          {
            HOME: mainHomeDir,
            COREBLOW_STATE_DIR: mainTmpDir,
            COREBLOW_CONFIG_PATH: mainConfigPath,
            COREBLOW_GATEWAY_PORT: String(UNUSED_EMBEDDED_PORT),
          },
          mainWorkDir,
        );
        activeSessions.push(sharedPty);

        await sharedPty.waitFor(
          (text) => text.includes("First-Run Setup Wizard") && text.includes("Workspace Mode & Theme"),
          12000,
          "First-Run Setup Wizard step 1",
        );

        // Step 1 -> Provider list
        await sharedPty.pressKey("\r", 80);
        await sharedPty.waitFor(
          (text) => text.includes("Choose Your Primary LLM Provider") && text.includes("Custom OpenAI-Compatible Endpoint"),
          5000,
          "Provider list",
        );

        // Navigate to 6th provider: Custom OpenAI-Compatible Endpoint
        for (let i = 0; i < 5; i += 1) {
          await sharedPty.pressKey("\x1b[B", 25);
        }
        await sharedPty.pressKey("\r", 80);

        const credScreen = await sharedPty.waitFor(
          (text) => text.includes("Configure Custom OpenAI-Compatible Endpoint") && text.includes("Base URL:"),
          5000,
          "Custom credentials screen",
        );
        const baseUrlLine = credScreen.split("\n").find((l) => l.includes("Base URL:")) || "";
        assert(
          !/https?:\/\//i.test(baseUrlLine),
          `Expected Base URL input to start strictly empty, got line: ${baseUrlLine}`,
        );

        await sharedPty.typeSlowly(stub.baseUrl);
        await sharedPty.pressKey("\r", 60); // move focus to API Key
        await sharedPty.pressKey("\r", 100); // leave API Key empty -> trigger GET /v1/models

        await sharedPty.waitFor(
          (text) =>
            text.includes("Select Model from Endpoint") &&
            text.includes("ag/e2e-model-alpha") &&
            text.includes("ag/e2e-model-beta"),
          8000,
          "GET /v1/models auto-discovered models",
        );
        assert(stub.modelRequests.length >= 1, "HTTP stub did not receive GET /v1/models");

        // Select first model: ag/e2e-model-alpha
        await sharedPty.pressKey("\r", 150);
        await sharedPty.waitFor(
          (text) =>
            text.includes("Type a message, /command") &&
            text.includes("e2e-model-alpha") &&
            text.includes("Local"),
          8000,
          "Post-setup idle TUI screen with [Local] & e2e-model-alpha",
        );

        assert(fs.existsSync(mainConfigPath), `Expected ${mainConfigPath} to be created on disk`);
        const persisted = readJson(mainConfigPath);
        assert(
          persisted?.agents?.defaults?.model?.primary === "custom/ag/e2e-model-alpha",
          `Expected primary custom/ag/e2e-model-alpha, got ${JSON.stringify(persisted?.agents?.defaults?.model)}`,
        );
        assert(
          persisted?.models?.providers?.custom?.baseUrl === stub.baseUrl,
          `Expected persisted baseUrl ${stub.baseUrl}, got ${String(persisted?.models?.providers?.custom?.baseUrl)}`,
        );
      });

      // ── J3: Stateful Chat + Real read Tool + ToolRow Lifecycle ───────────────
      await runJourney(results, "J3", "Stateful Chat + Real read Tool + ToolRow Lifecycle", async () => {
        assert(sharedPty && !sharedPty.isExited(), "Shared PTY unavailable for J3");
        const chatStartCount = stub.chatRequests.length;
        await sharedPty.typeSlowly(`Please read ${fixturePath}`);
        await sharedPty.pressKey("\r", 80);

        const screenAfterRead = await sharedPty.waitFor(
          (text) => text.includes("READ_OK: E2E_FIXTURE_TOKEN_19496") && !text.includes("Thinking..."),
          15000,
          "READ_OK response and cleared Thinking status",
        );

        const round1Req = stub.chatRequests[chatStartCount];
        assert(round1Req, "Expected round-1 POST /v1/chat/completions request");
        const toolNames = (round1Req.tools || []).map((t) => t?.function?.name || t?.name).filter(Boolean);
        for (const requiredTool of ["read", "exec", "edit", "web_fetch"]) {
          assert(
            toolNames.includes(requiredTool),
            `Round-1 tools missing "${requiredTool}": ${JSON.stringify(toolNames)}`,
          );
        }

        const round2Req = stub.chatRequests[stub.chatRequests.length - 1];
        const toolMsgs = (round2Req?.messages || []).filter((m) => m?.role === "tool");
        assert(
          toolMsgs.some((m) => JSON.stringify(m.content || "").includes("E2E_FIXTURE_TOKEN_19496")),
          "Stub round-2 request did not receive E2E_FIXTURE_TOKEN_19496 in role:tool",
        );

        const readCompletionRows = screenAfterRead
          .split("\n")
          .filter((l) => l.includes("✓") && /\bread\b/.test(l));
        assert(
          readCompletionRows.length === 1,
          `Expected exactly 1 ✓ read ToolRow without duplicates, got ${readCompletionRows.length}:\n${screenAfterRead}`,
        );
        const stuckSpinners = screenAfterRead.split("\n").filter((l) => l.includes("⠹") && /\bread\b/.test(l));
        assert(
          stuckSpinners.length === 0,
          `Detected stuck ⠹ spinner for read tool:\n${screenAfterRead}`,
        );
        assert(!screenAfterRead.includes("Thinking..."), "Thinking... status did not clear");
      });

      // ── J4: Stateful Embedded exec Tool + ApprovalModal ──────────────────────
      await runJourney(results, "J4", "Stateful Embedded exec Tool + ApprovalModal", async () => {
        assert(sharedPty && !sharedPty.isExited(), "Shared PTY unavailable for J4");
        const reqBefore = stub.chatRequests.length;
        await sharedPty.typeSlowly("Run echo E2E_EXEC_19496");
        await sharedPty.pressKey("\r", 80);

        await sharedPty.waitFor(
          (text) => text.includes("CoreBlow Security Approval") && text.includes("echo E2E_EXEC_19496"),
          10000,
          "CoreBlow Security Approval modal for exec",
        );

        // Press "1" -> Allow once
        await sharedPty.pressKey("1", 100);

        const screenAfterExec = await sharedPty.waitFor(
          (text) => text.includes("EXEC_OK: E2E_EXEC_19496") && !text.includes("Thinking..."),
          12000,
          "EXEC_OK response after exec approval",
        );

        const rawLog = sharedPty.screen.getRawCleanLog();
        assert(
          !/websocket|:18790|connect ECONNREFUSED 127\.0\.0\.1:18790/i.test(rawLog),
          `Detected unexpected WebSocket / :18790 error during embedded exec:\n${rawLog.slice(-1000)}`,
        );

        const newChatReqs = stub.chatRequests.slice(reqBefore);
        const hasExecToolResult = newChatReqs.some((reqBody) =>
          (reqBody.messages || []).some(
            (m) => m?.role === "tool" && JSON.stringify(m.content || "").includes("E2E_EXEC_19496"),
          ),
        );
        assert(hasExecToolResult, "Stub did not receive E2E_EXEC_19496 inside role:\"tool\" message");
        assert(screenAfterExec.includes("EXEC_OK: E2E_EXEC_19496"), "PTY did not render EXEC_OK: E2E_EXEC_19496");
      });

      // ── J5: Sequence-Dependent State Transitions ─────────────────────────────
      await runJourney(results, "J5", "Sequence Transitions (/setup -> /model -> /mode basic)", async () => {
        assert(sharedPty && !sharedPty.isExited(), "Shared PTY unavailable for J5");

        // 5a: /setup again -> select ag/e2e-model-beta
        await sharedPty.typeSlowly("/setup");
        await sharedPty.pressKey("\r", 80);
        await sharedPty.waitFor(
          (text) => text.includes("First-Run Setup Wizard") && text.includes("Workspace Mode & Theme"),
          6000,
          "Re-opened /setup wizard",
        );
        await sharedPty.pressKey("\r", 80); // -> Provider list
        for (let i = 0; i < 5; i += 1) {
          await sharedPty.pressKey("\x1b[B", 25);
        }
        await sharedPty.pressKey("\r", 80); // -> Custom credentials
        await sharedPty.typeSlowly(stub.baseUrl);
        await sharedPty.pressKey("\r", 60);
        await sharedPty.pressKey("\r", 100);
        await sharedPty.waitFor(
          (text) => text.includes("Select Model from Endpoint") && text.includes("ag/e2e-model-beta"),
          8000,
          "Model selection list in second /setup",
        );
        await sharedPty.pressKey("\x1b[B", 40); // move to ag/e2e-model-beta
        await sharedPty.pressKey("\r", 150);

        await sharedPty.waitFor(
          (text) => text.includes("custom/ag/e2e-model-beta"),
          8000,
          "Setup completion updating active model to custom/ag/e2e-model-beta",
        );
        const afterSetup2 = readJson(mainConfigPath);
        assert(
          afterSetup2?.agents?.defaults?.model?.primary === "custom/ag/e2e-model-beta",
          `Expected custom/ag/e2e-model-beta on disk, got ${JSON.stringify(afterSetup2?.agents?.defaults?.model)}`,
        );
        assert(
          afterSetup2?.models?.providers?.custom?.baseUrl === stub.baseUrl,
          `Second /setup did not preserve baseUrl ${stub.baseUrl}`,
        );

        // 5b: /model -> select custom/ag/e2e-model-alpha
        await sharedPty.typeSlowly("/model");
        await sharedPty.pressKey("\r", 80);
        await sharedPty.waitFor(
          (text) => text.includes("Model Selector") && text.includes("Custom"),
          6000,
          "Model Selector provider list",
        );
        await sharedPty.pressKey("4", 80); // Custom provider is row 4 in canonical list
        await sharedPty.waitFor(
          (text) => text.includes("ag/e2e-model-alpha"),
          5000,
          "Custom models list in Model Selector",
        );
        await sharedPty.pressKey("1", 150); // Select 1st custom model (ag/e2e-model-alpha)
        await sharedPty.waitFor(
          (text) => text.includes("Model switched to custom/ag/e2e-model-alpha"),
          6000,
          "Model switch confirmation message",
        );
        const afterModelSwitch = readJson(mainConfigPath);
        assert(
          afterModelSwitch?.agents?.defaults?.model?.primary === "custom/ag/e2e-model-alpha",
          `Expected switch back to custom/ag/e2e-model-alpha, got ${JSON.stringify(afterModelSwitch?.agents?.defaults?.model)}`,
        );

        // 5c: /mode basic -> verify uiMode === "basic" on disk
        await sharedPty.typeSlowly("/mode basic");
        await sharedPty.pressKey("\r", 150);
        await sharedPty.waitFor(
          (text) => text.includes("UI mode changed to [BASIC]."),
          6000,
          "UI mode basic confirmation",
        );
        const afterModeBasic = readJson(mainConfigPath);
        assert(
          afterModeBasic?.uiMode === "basic",
          `Expected coreblow.json uiMode === "basic", got ${String(afterModeBasic?.uiMode)}`,
        );
      });

      // Exit cleanly with Ctrl+D before J6
      if (sharedPty && !sharedPty.isExited()) {
        await sharedPty.closeGracefully(5000);
      }
    } finally {
      sharedPty?.forceKill();
    }

    // ── J6: Cold Restart Persistence ──────────────────────────────────────────
    await runJourney(results, "J6", "Cold Restart Persistence", async () => {
      const ptyJ6 = await spawnPtySession(
        ptySpawn,
        [ENTRY_JS, "tui"],
        {
          HOME: mainHomeDir,
          COREBLOW_STATE_DIR: mainTmpDir,
          COREBLOW_CONFIG_PATH: mainConfigPath,
          COREBLOW_GATEWAY_PORT: String(UNUSED_EMBEDDED_PORT),
        },
        mainWorkDir,
      );
      activeSessions.push(ptyJ6);

      try {
        const readyScreen = await ptyJ6.waitFor(
          (text) => text.includes("CoreBlow v") && text.includes("Type a message, /command"),
          10000,
          "Cold restart idle TUI",
        );
        assert(
          !readyScreen.includes("First-Run Setup Wizard"),
          "First-Run Setup Wizard unexpectedly reopened on configured state dir",
        );

        await delay(250);
        const reqBefore = stub.chatRequests.length;
        await ptyJ6.typeSlowly("confirm model");
        await ptyJ6.waitFor(
          (text) => text.includes("confirm model"),
          4000,
          "Typed confirm model visible in J6 input box",
        );
        await ptyJ6.pressKey("\r", 80);

        await ptyJ6.waitFor(
          (text) => text.includes("MODEL_CONFIRMED:"),
          10000,
          "MODEL_CONFIRMED response on cold restart",
        );
        const lastReq = stub.chatRequests[stub.chatRequests.length - 1];
        assert(stub.chatRequests.length > reqBefore && lastReq, "Stub did not receive cold-restart chat call");
        assert(
          String(lastReq.model || "").includes("ag/e2e-model-alpha"),
          `Expected cold restart request model ag/e2e-model-alpha, got ${String(lastReq.model)}`,
        );
        const exitEvt = await ptyJ6.closeGracefully(5000);
        assert(exitEvt?.exitCode === 0, `Expected J6 Ctrl+D clean exit 0, got ${JSON.stringify(exitEvt)}`);
      } finally {
        ptyJ6.forceKill();
      }
    });

    // ── J7: Dirty / Legacy State Dir + Live Gateway :19496 Coexistence ────────
    await runJourney(results, "J7", "Dirty Legacy :18789 Fallback + Live Gateway :19496", async () => {
      // Part A: Legacy state dir pointing at gateway.port: 18789
      const legacyTmpDir = fs.mkdtempSync("/tmp/cb-e2e-legacy-");
      tempDirs.push(legacyTmpDir);
      const legacyHomeDir = path.join(legacyTmpDir, "home");
      const legacyWorkDir = path.join(legacyTmpDir, "workspace");
      fs.mkdirSync(legacyHomeDir, { recursive: true });
      fs.mkdirSync(legacyWorkDir, { recursive: true });
      const legacyConfigPath = path.join(legacyTmpDir, "coreblow.json");
      fs.writeFileSync(
        legacyConfigPath,
        JSON.stringify(
          {
            gateway: {
              port: LEGACY_PORT,
              mode: "local",
              bind: "loopback",
              auth: { token: "e2e-legacy-probe-token" },
            },
            agents: { defaults: { model: { primary: "custom/ag/e2e-model-alpha" } } },
            models: {
              providers: {
                custom: {
                  baseUrl: stub.baseUrl,
                  api: "openai-completions",
                  models: [{ id: "ag/e2e-model-alpha", name: "ag/e2e-model-alpha" }],
                },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // First verify foreign mock HTTP responder (200 {ok:true,status:"live"} without X-CoreBlow-Service) is rejected
      const foreignServer = http.createServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, status: "live" }));
      });
      await new Promise((resolve) => foreignServer.listen(0, "127.0.0.1", resolve));
      const foreignAddr = foreignServer.address();
      const foreignPort = typeof foreignAddr === "object" && foreignAddr ? foreignAddr.port : 0;
      try {
        const foreignConfigPath = path.join(legacyTmpDir, "coreblow-foreign.json");
        fs.writeFileSync(
          foreignConfigPath,
          JSON.stringify(
            {
              agents: { defaults: { model: { primary: "custom/ag/e2e-model-alpha" } } },
              models: {
                providers: {
                  custom: {
                    baseUrl: stub.baseUrl,
                    api: "openai-completions",
                    models: [{ id: "ag/e2e-model-alpha", name: "ag/e2e-model-alpha" }],
                  },
                },
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        const ptyForeign = await spawnPtySession(
          ptySpawn,
          [ENTRY_JS, "tui"],
          {
            HOME: legacyHomeDir,
            COREBLOW_STATE_DIR: legacyTmpDir,
            COREBLOW_CONFIG_PATH: foreignConfigPath,
            COREBLOW_GATEWAY_PORT: String(foreignPort),
            COREBLOW_GATEWAY_TOKEN: "e2e-foreign-probe-token",
          },
          legacyWorkDir,
        );
        activeSessions.push(ptyForeign);
        try {
          const foreignScreen = await ptyForeign.waitFor(
            (text) => text.includes("CoreBlow v") && text.includes("Type a message, /command"),
            10000,
            "Foreign HTTP probe rejection TUI fallback screen",
          );
          assert(
            foreignScreen.includes("non-CoreBlow service") &&
              foreignScreen.includes("Local") &&
              !foreignScreen.includes(`Gateway :${foreignPort}`),
            `Expected foreign HTTP responder rejection notice and [Local] fallback, got:\n${foreignScreen}`,
          );
          await ptyForeign.closeGracefully(5000);
        } finally {
          ptyForeign.forceKill();
        }

        // Test real legacy :18789 state dir spawn
        const ptyLegacy = await spawnPtySession(
          ptySpawn,
          [ENTRY_JS, "tui"],
          {
            HOME: legacyHomeDir,
            COREBLOW_STATE_DIR: legacyTmpDir,
            COREBLOW_CONFIG_PATH: legacyConfigPath,
          },
          legacyWorkDir,
        );
        activeSessions.push(ptyLegacy);
        try {
          const legacyScreen = await ptyLegacy.waitFor(
            (text) => text.includes("CoreBlow v") && text.includes("Type a message, /command"),
            10000,
            "Legacy state dir TUI fallback screen",
          );
          assert(
            legacyScreen.includes("Local") && !legacyScreen.includes("Gateway :18789"),
            `Expected clean fallback to [Local] without Gateway :18789 connection, got:\n${legacyScreen}`,
          );
          await ptyLegacy.closeGracefully(5000);
        } finally {
          ptyLegacy.forceKill();
        }
      } finally {
        await new Promise((resolve) => foreignServer.close(() => resolve()));
      }

      // Part B: Isolated state dir connecting cleanly to Live Host Gateway :19496
      const gwTmpDir = fs.mkdtempSync("/tmp/cb-e2e-gw19496-");
      tempDirs.push(gwTmpDir);
      const gwHomeDir = path.join(gwTmpDir, "home");
      const gwWorkDir = path.join(gwTmpDir, "workspace");
      fs.mkdirSync(gwHomeDir, { recursive: true });
      fs.mkdirSync(gwWorkDir, { recursive: true });
      // Read-only copy of paired device identity so isolated state dir can complete Gateway :19496 auth without writing $HOME/.coreblow
      const hostIdentityDir = path.join(realHome, ".coreblow", "identity");
      if (fs.existsSync(hostIdentityDir)) {
        fs.cpSync(hostIdentityDir, path.join(gwTmpDir, "identity"), { recursive: true });
      }
      const gwConfigPath = path.join(gwTmpDir, "coreblow.json");
      let hostToken;
      try {
        const hostCfgPath = path.join(realHome, ".coreblow", "coreblow.json");
        if (fs.existsSync(hostCfgPath)) {
          hostToken = readJson(hostCfgPath)?.gateway?.auth?.token;
        }
      } catch {
        hostToken = undefined;
      }

      fs.writeFileSync(
        gwConfigPath,
        JSON.stringify(
          {
            gateway: {
              port: LIVE_GATEWAY_PORT,
              mode: "local",
              bind: "loopback",
              ...(hostToken ? { auth: { token: hostToken } } : {}),
            },
            agents: { defaults: { model: { primary: "custom/ag/e2e-model-alpha" } } },
            models: {
              providers: {
                custom: {
                  baseUrl: stub.baseUrl,
                  api: "openai-completions",
                  models: [{ id: "ag/e2e-model-alpha", name: "ag/e2e-model-alpha" }],
                },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const ptyLive = await spawnPtySession(
        ptySpawn,
        [ENTRY_JS, "tui"],
        {
          HOME: gwHomeDir,
          COREBLOW_STATE_DIR: gwTmpDir,
          COREBLOW_CONFIG_PATH: gwConfigPath,
          COREBLOW_GATEWAY_PORT: String(LIVE_GATEWAY_PORT),
          ...(hostToken ? { COREBLOW_GATEWAY_TOKEN: hostToken } : {}),
        },
        gwWorkDir,
      );
      activeSessions.push(ptyLive);
      try {
        const liveScreen = await ptyLive.waitFor(
          (text) => text.includes("Gateway :19496") && text.includes("Type a message, /command"),
          10000,
          "Live Gateway :19496 badge in TUI",
        );
        assert(
          !liveScreen.includes(String(LEGACY_PORT)),
          `Detected legacy port ${LEGACY_PORT} leakage on Gateway :19496 screen:\n${liveScreen}`,
        );
        const exitEvt = await ptyLive.closeGracefully(5000);
        assert(exitEvt?.exitCode === 0, `Expected J7 Gateway :19496 Ctrl+D exit 0, got ${JSON.stringify(exitEvt)}`);
      } finally {
        ptyLive.forceKill();
      }
      return `foreignMockPortTested=${foreignPort}`;
    });

    // ── J8: Real Gateway WebSocket Multi-Chunk Streaming ──────────────────────
    await runJourney(results, "J8", "Real Gateway WebSocket Multi-Chunk Streaming", async () => {
      const j8TmpDir = fs.mkdtempSync("/tmp/cb-e2e-j8-");
      tempDirs.push(j8TmpDir);
      const j8HomeDir = path.join(j8TmpDir, "home");
      const j8WorkDir = path.join(j8TmpDir, "workspace");
      fs.mkdirSync(j8HomeDir, { recursive: true });
      fs.mkdirSync(j8WorkDir, { recursive: true });

      const j8Port = await allocateEphemeralPort();
      const j8Token = `e2e-j8-token-${process.pid}-${Date.now()}`;
      const j8ConfigPath = path.join(j8TmpDir, "coreblow.json");
      fs.writeFileSync(
        j8ConfigPath,
        JSON.stringify(
          {
            gateway: {
              port: j8Port,
              mode: "local",
              bind: "loopback",
              auth: { mode: "token", token: j8Token },
            },
            agents: { defaults: { model: { primary: "custom/ag/e2e-model-alpha" } } },
            models: {
              providers: {
                custom: {
                  baseUrl: stub.baseUrl,
                  api: "openai-completions",
                  models: [{ id: "ag/e2e-model-alpha", name: "ag/e2e-model-alpha" }],
                },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      let gwLogs = "";
      const gwChild = spawnChild(
        process.execPath,
        [ENTRY_JS, "gateway", "--port", String(j8Port), "--bind", "loopback", "--token", j8Token],
        {
          cwd: j8WorkDir,
          env: buildCleanEnv(
            {
              HOME: j8HomeDir,
              COREBLOW_STATE_DIR: j8TmpDir,
              COREBLOW_CONFIG_PATH: j8ConfigPath,
              COREBLOW_GATEWAY_PORT: String(j8Port),
              COREBLOW_GATEWAY_TOKEN: j8Token,
            },
            { isCliChild: true },
          ),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      gwChild.stdout?.on("data", (chunk) => {
        gwLogs += chunk.toString("utf8");
      });
      gwChild.stderr?.on("data", (chunk) => {
        gwLogs += chunk.toString("utf8");
      });

      let ptyJ8 = null;
      try {
        const readyDeadline = Date.now() + 15000;
        let gwReady = false;
        while (Date.now() < readyDeadline) {
          if (gwChild.exitCode !== null) {
            throw new Error(
              `Isolated Gateway exited prematurely with code ${gwChild.exitCode}. Logs:\n${gwLogs.slice(-1500)}`,
            );
          }
          try {
            const healthRes = await fetch(`http://127.0.0.1:${j8Port}/healthz`, {
              signal: AbortSignal.timeout(500),
            });
            const svc = healthRes.headers.get("x-coreblow-service")?.trim().toLowerCase();
            if (healthRes.status === 200 && svc === "gateway") {
              gwReady = true;
              break;
            }
          } catch {
            // Gateway still starting
          }
          await delay(150);
        }
        assert(
          gwReady,
          `Isolated Gateway did not become healthy on port ${j8Port} within 15s. Logs:\n${gwLogs.slice(-1500)}`,
        );

        ptyJ8 = await spawnPtySession(
          ptySpawn,
          [ENTRY_JS, "tui"],
          {
            HOME: j8HomeDir,
            COREBLOW_STATE_DIR: j8TmpDir,
            COREBLOW_CONFIG_PATH: j8ConfigPath,
            COREBLOW_GATEWAY_PORT: String(j8Port),
            COREBLOW_GATEWAY_TOKEN: j8Token,
          },
          j8WorkDir,
        );
        activeSessions.push(ptyJ8);

        await ptyJ8.waitFor(
          (text) => text.includes(`Gateway :${j8Port}`) && text.includes("Type a message, /command"),
          10000,
          `Live Gateway :${j8Port} badge in J8 TUI`,
        );

        await delay(250);
        const reqBefore = stub.chatRequests.length;
        await ptyJ8.typeSlowly("stream multi chunk gateway");
        await ptyJ8.waitFor(
          (text) => text.includes("stream multi chunk gateway"),
          4000,
          "Typed J8 stream prompt in input box",
        );
        await ptyJ8.pressKey("\r", 80);

        await ptyJ8.waitFor(
          (text) =>
            text.includes("GATEWAY_STREAM_END_19496") &&
            !text.includes("Thinking..."),
          15000,
          "Complete Gateway WebSocket streamed message on J8 screen",
        );
        // Settle briefly after final event to verify post-final VT buffer
        await delay(250);

        const finalScreen = ptyJ8.screen.getScreenText();
        const startMarker = "GATEWAY_STREAM_START_19496";
        const expectedFullPhrase =
          "GATEWAY_STREAM_START_19496 :: CHUNK_2 :: CHUNK_3 :: GATEWAY_STREAM_END_19496";
        const startCount = finalScreen.split(startMarker).length - 1;
        const endCount = finalScreen.split("GATEWAY_STREAM_END_19496").length - 1;

        assert(
          stub.chatRequests.length > reqBefore,
          "HTTP stub did not receive J8 streaming chat request via Gateway",
        );
        assert(
          startCount === 1,
          `Expected ${startMarker} to appear EXACTLY ONCE on J8 screen, got count=${startCount}.\nScreen:\n${finalScreen}`,
        );
        assert(
          endCount === 1,
          `Expected GATEWAY_STREAM_END_19496 to appear EXACTLY ONCE on J8 screen, got count=${endCount}.\nScreen:\n${finalScreen}`,
        );
        assert(
          finalScreen.includes(expectedFullPhrase),
          `Expected complete assembled phrase "${expectedFullPhrase}" on J8 screen.\nScreen:\n${finalScreen}`,
        );

        const exitEvt = await ptyJ8.closeGracefully(5000);
        assert(
          exitEvt?.exitCode === 0,
          `Expected J8 Ctrl+D clean exit 0, got ${JSON.stringify(exitEvt)}`,
        );
        console.log(`[J8 Verified] port=${j8Port} GATEWAY_STREAM_START_19496 occurrences=${startCount}`);
        return `port=${j8Port} GATEWAY_STREAM_START_19496=${startCount}`;
      } finally {
        ptyJ8?.forceKill();
        await stopChildProcess(gwChild, 3000);
      }
    });

    const anyFailed = results.some((r) => r.status !== "PASS");
    const exitCode = anyFailed ? 1 : 0;
    printReport(results, exitCode);
    return exitCode;
  } finally {
    for (const s of activeSessions) {
      try {
        s.forceKill();
      } catch {
        // Ignore cleanup errors
      }
    }
    if (stub) {
      await stub.close().catch(() => {});
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  if (err instanceof AssertionFailureError) {
    console.error(`QC Assertion Failure: ${err.message}`);
    process.exitCode = 1;
  } else {
    console.error(`QC Harness Error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    process.exitCode = 2;
  }
}
