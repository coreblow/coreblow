import { spawn, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { resolveNativePlatformTriple } from "../../packages/native/index.js";

export const EXECD_FRAME_HEADER_BYTES = 5;
export const EXECD_MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB

const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_OOM_SCORE_ADJ = 1000;
const MAX_SIDECAR_STDERR_BYTES = 16 * 1024;
const HOST_TIMEOUT_GRACE_MS = 2_000;
const POST_RESULT_KILL_GRACE_MS = 250;

export const DEFAULT_EXECD_PROTECTED_PATHS: readonly string[] = [
  ".coreblow",
  ".git/hooks",
  ".git/config",
  ".zshrc",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".coreblow/.env",
];

export const ExecdFrameType = {
  ControlReq: 0x01,
  ControlResp: 0x02,
  Stdout: 0x03,
  Stderr: 0x04,
  Stdin: 0x05,
} as const;

export type ExecdFrameTypeValue = (typeof ExecdFrameType)[keyof typeof ExecdFrameType];

export interface ExecdFrame {
  type: ExecdFrameTypeValue;
  payload: Buffer;
}

export type ExecdEngine = "seatbelt" | "landlock" | "bwrap" | "job-object" | "direct";

const VALID_EXECD_ENGINES = new Set<string>([
  "seatbelt",
  "landlock",
  "bwrap",
  "job-object",
  "direct",
]);

export interface ExecdProbeRequest {
  op: "probe";
}

export interface ExecdProbeResult {
  op: "probe_result";
  ok: boolean;
  version: string;
  platform: string;
  engine: ExecdEngine;
  sandboxAvailable: boolean;
  landlockAbi: number | null;
  details: string;
}

export interface ExecdExecRequest {
  op: "exec";
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  sandbox: boolean;
  allowWritePaths: string[];
  protectedPaths: string[];
  denyReadCredentials: boolean;
  allowToolchainCaches: boolean;
  oomScoreAdj: number;
}

export interface ExecdExecControlResult {
  op: "exec_result";
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
  sandboxed: boolean;
  engine: ExecdEngine;
  fallbackReason: string | null;
  durationMs: number;
}

export interface ExecdErrorResponse {
  op: "error";
  message: string;
}

export type ExecdControlResponse = ExecdProbeResult | ExecdExecControlResult | ExecdErrorResponse;

export interface ProbeExecdOptions {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface ExecuteViaExecdParams {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  sandbox?: boolean;
  allowWritePaths?: string[];
  protectedPaths?: string[];
  denyReadCredentials?: boolean;
  allowToolchainCaches?: boolean;
  oomScoreAdj?: number;
  env?: NodeJS.ProcessEnv;
  stdin?: Buffer | Uint8Array | string;
  abortSignal?: AbortSignal;
  binaryPath?: string;
  onStdoutChunk?: (chunk: Buffer) => void;
  onStderrChunk?: (chunk: Buffer) => void;
}

export interface ExecuteViaExecdResult {
  stdout: string;
  stderr: string;
  stdoutBuffer: Buffer;
  stderrBuffer: Buffer;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
  sandboxed: boolean;
  engine: ExecdEngine;
  fallbackReason: string | null;
  durationMs: number;
}

const nodeRequire = createRequire(import.meta.url);

export function isValidExecdFrameType(value: number): value is ExecdFrameTypeValue {
  return (
    value === ExecdFrameType.ControlReq ||
    value === ExecdFrameType.ControlResp ||
    value === ExecdFrameType.Stdout ||
    value === ExecdFrameType.Stderr ||
    value === ExecdFrameType.Stdin
  );
}

function toBuffer(payload: Buffer | Uint8Array | string): Buffer {
  if (typeof payload === "string") {
    return Buffer.from(payload, "utf8");
  }
  if (Buffer.isBuffer(payload)) {
    return payload;
  }
  return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
}

/**
 * Encodes a single binary-framed `coreblow-execd` message:
 * `[1 byte frameType][4 bytes u32 big-endian length][payload bytes]`.
 */
export function encodeExecdFrame(
  type: ExecdFrameTypeValue,
  payload: Buffer | Uint8Array | string,
): Buffer {
  if (!isValidExecdFrameType(type)) {
    throw new RangeError(`Invalid coreblow-execd frame type: ${String(type)}`);
  }
  const payloadBuf = toBuffer(payload);
  if (payloadBuf.byteLength > EXECD_MAX_FRAME_BYTES) {
    throw new RangeError(
      `coreblow-execd frame length ${payloadBuf.byteLength} exceeds maximum ${EXECD_MAX_FRAME_BYTES} bytes`,
    );
  }
  const frame = Buffer.allocUnsafe(EXECD_FRAME_HEADER_BYTES + payloadBuf.byteLength);
  frame[0] = type;
  frame.writeUInt32BE(payloadBuf.byteLength, 1);
  if (payloadBuf.byteLength > 0) {
    payloadBuf.copy(frame, EXECD_FRAME_HEADER_BYTES);
  }
  return frame;
}

/**
 * Stateful binary frame decoder for `coreblow-execd` stdio streams.
 * Safely handles arbitrary byte-level fragmentation and coalesced multi-frame chunks,
 * rejecting unknown frame types and frames exceeding `maxFrameBytes` immediately
 * upon inspecting the 5-byte header.
 */
export class ExecdFrameDecoder {
  private readonly maxFrameBytes: number;
  private buffer: Buffer = Buffer.alloc(0);
  private readOffset = 0;
  private writeOffset = 0;

  constructor(maxFrameBytes: number = EXECD_MAX_FRAME_BYTES) {
    if (
      !Number.isInteger(maxFrameBytes) ||
      maxFrameBytes < 0 ||
      maxFrameBytes > EXECD_MAX_FRAME_BYTES
    ) {
      throw new RangeError(
        `maxFrameBytes must be an integer between 0 and ${EXECD_MAX_FRAME_BYTES}`,
      );
    }
    this.maxFrameBytes = maxFrameBytes;
  }

  pendingBytes(): number {
    return this.writeOffset - this.readOffset;
  }

  hasPendingData(): boolean {
    return this.writeOffset > this.readOffset;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.readOffset = 0;
    this.writeOffset = 0;
  }

  private append(chunk: Uint8Array): void {
    const chunkLen = chunk.byteLength;
    if (chunkLen === 0) {
      return;
    }

    const available = this.writeOffset - this.readOffset;
    const tailSpace = this.buffer.length - this.writeOffset;

    if (tailSpace < chunkLen) {
      if (this.buffer.length - available >= chunkLen) {
        if (available > 0) {
          this.buffer.copy(this.buffer, 0, this.readOffset, this.writeOffset);
        }
        this.readOffset = 0;
        this.writeOffset = available;
      } else {
        const nextCapacity = Math.max(4096, this.buffer.length * 2, available + chunkLen);
        const nextBuffer = Buffer.allocUnsafe(nextCapacity);
        if (available > 0) {
          this.buffer.copy(nextBuffer, 0, this.readOffset, this.writeOffset);
        }
        this.buffer = nextBuffer;
        this.readOffset = 0;
        this.writeOffset = available;
      }
    }

    const view = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    view.copy(this.buffer, this.writeOffset);
    this.writeOffset += chunkLen;
  }

  push(chunk: Buffer | Uint8Array): ExecdFrame[] {
    this.append(chunk);
    const frames: ExecdFrame[] = [];

    while (this.writeOffset - this.readOffset >= EXECD_FRAME_HEADER_BYTES) {
      const frameType = this.buffer[this.readOffset];
      if (!isValidExecdFrameType(frameType)) {
        this.reset();
        throw new Error(
          `Invalid coreblow-execd frame type: 0x${frameType.toString(16).padStart(2, "0")}`,
        );
      }

      const payloadLength = this.buffer.readUInt32BE(this.readOffset + 1);
      if (payloadLength > this.maxFrameBytes) {
        this.reset();
        throw new RangeError(
          `coreblow-execd frame length ${payloadLength} exceeds maximum ${this.maxFrameBytes} bytes`,
        );
      }

      const frameTotalBytes = EXECD_FRAME_HEADER_BYTES + payloadLength;
      if (this.writeOffset - this.readOffset < frameTotalBytes) {
        break;
      }

      const payloadStart = this.readOffset + EXECD_FRAME_HEADER_BYTES;
      const payloadEnd = payloadStart + payloadLength;
      const payload =
        payloadLength === 0
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(payloadStart, payloadEnd));

      this.readOffset = payloadEnd;
      frames.push({ type: frameType, payload });
    }

    if (this.readOffset === this.writeOffset) {
      this.readOffset = 0;
      this.writeOffset = 0;
      if (this.buffer.length > 64 * 1024) {
        this.buffer = Buffer.alloc(0);
      }
    }

    return frames;
  }
}

export function isExecdDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.COREBLOW_DISABLE_EXECD?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the `coreblow-execd` sidecar binary path if enabled and available:
 * 1. `env.COREBLOW_EXECD_PATH` (if set and executable)
 * 2. Repo-local `target/release/coreblow-execd(.exe)` then `target/debug/coreblow-execd(.exe)`
 * 3. Platform native package `@coreblow/native-<triple>` directory if installed
 */
export function resolveExecdBinaryPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isExecdDisabled(env)) {
    return null;
  }

  const binaryName = process.platform === "win32" ? "coreblow-execd.exe" : "coreblow-execd";

  // 1. Explicit override via environment variable
  const explicitPath = env.COREBLOW_EXECD_PATH?.trim();
  if (explicitPath && isExecutableFile(explicitPath)) {
    return explicitPath;
  }

  // 2. Repo-local Cargo target artifacts (release first, then debug)
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateRoots = Array.from(
    new Set([path.resolve(moduleDir, "../.."), path.resolve(moduleDir, ".."), process.cwd()]),
  );

  for (const root of candidateRoots) {
    const releasePath = path.join(root, "target", "release", binaryName);
    if (isExecutableFile(releasePath)) {
      return releasePath;
    }
  }

  for (const root of candidateRoots) {
    const debugPath = path.join(root, "target", "debug", binaryName);
    if (isExecutableFile(debugPath)) {
      return debugPath;
    }
  }

  // 3. Platform native package next to @coreblow/native-<triple>
  const triple = resolveNativePlatformTriple();
  if (triple) {
    try {
      const pkgJsonPath = nodeRequire.resolve(`@coreblow/native-${triple}/package.json`);
      const pkgDir = path.dirname(pkgJsonPath);
      const packageCandidates = [
        path.join(pkgDir, binaryName),
        path.join(pkgDir, "bin", binaryName),
      ];
      for (const candidate of packageCandidates) {
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    } catch {
      // Optional native package for this platform is not installed.
    }
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isExecdEngine(value: unknown): value is ExecdEngine {
  return typeof value === "string" && VALID_EXECD_ENGINES.has(value);
}

function parseErrorResponse(value: unknown): ExecdErrorResponse | null {
  if (!isRecord(value) || value.op !== "error" || typeof value.message !== "string") {
    return null;
  }
  return {
    op: "error",
    message: value.message,
  };
}

function parseProbeResult(value: unknown): ExecdProbeResult | null {
  if (!isRecord(value) || value.op !== "probe_result") {
    return null;
  }
  if (
    typeof value.ok !== "boolean" ||
    typeof value.version !== "string" ||
    typeof value.platform !== "string" ||
    !isExecdEngine(value.engine) ||
    typeof value.sandboxAvailable !== "boolean" ||
    typeof value.details !== "string"
  ) {
    return null;
  }
  const landlockAbi =
    value.landlockAbi === null || value.landlockAbi === undefined
      ? null
      : typeof value.landlockAbi === "number"
        ? value.landlockAbi
        : undefined;
  if (landlockAbi === undefined) {
    return null;
  }
  return {
    op: "probe_result",
    ok: value.ok,
    version: value.version,
    platform: value.platform,
    engine: value.engine,
    sandboxAvailable: value.sandboxAvailable,
    landlockAbi,
    details: value.details,
  };
}

function parseExecControlResult(value: unknown): ExecdExecControlResult | null {
  if (!isRecord(value) || value.op !== "exec_result") {
    return null;
  }
  if (
    typeof value.ok !== "boolean" ||
    typeof value.exitCode !== "number" ||
    typeof value.timedOut !== "boolean" ||
    typeof value.truncated !== "boolean" ||
    typeof value.sandboxed !== "boolean" ||
    !isExecdEngine(value.engine) ||
    typeof value.durationMs !== "number"
  ) {
    return null;
  }
  const fallbackReason =
    value.fallbackReason === null || value.fallbackReason === undefined
      ? null
      : typeof value.fallbackReason === "string"
        ? value.fallbackReason
        : undefined;
  if (fallbackReason === undefined) {
    return null;
  }
  return {
    op: "exec_result",
    ok: value.ok,
    exitCode: value.exitCode,
    timedOut: value.timedOut,
    truncated: value.truncated,
    sandboxed: value.sandboxed,
    engine: value.engine,
    fallbackReason,
    durationMs: value.durationMs,
  };
}

function parseControlJson(payload: Buffer): unknown {
  const raw = payload.toString("utf8");
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`Invalid JSON in coreblow-execd control frame: ${String(err)}`);
  }
}

function terminateChildProcess(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
  forceImmediately: boolean,
): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill(forceImmediately ? "SIGKILL" : "SIGTERM");
  } catch {
    return;
  }
  if (!forceImmediately) {
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Child already exited.
        }
      }
    }, POST_RESULT_KILL_GRACE_MS);
    killTimer.unref();
    child.once("exit", () => clearTimeout(killTimer));
  }
}

function schedulePostResultCleanup(child: ChildProcessByStdio<Writable, Readable, Readable>): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const cleanupTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Child already exited.
      }
    }
  }, POST_RESULT_KILL_GRACE_MS);
  cleanupTimer.unref();
  child.once("exit", () => clearTimeout(cleanupTimer));
}

function appendBoundedChunks(
  chunks: Buffer[],
  currentBytes: number,
  incoming: Buffer,
  limitBytes: number,
): number {
  if (incoming.byteLength === 0 || currentBytes >= limitBytes) {
    return currentBytes;
  }
  const remaining = limitBytes - currentBytes;
  if (incoming.byteLength <= remaining) {
    chunks.push(incoming);
    return currentBytes + incoming.byteLength;
  }
  chunks.push(incoming.subarray(0, remaining));
  return limitBytes;
}

/**
 * Probes the `coreblow-execd` sidecar binary for OS sandbox engine capabilities.
 * Returns `null` if `coreblow-execd` is disabled or no binary is available.
 */
export async function probeExecd(
  options: ProbeExecdOptions = {},
): Promise<ExecdProbeResult | null> {
  const env = options.env ?? process.env;
  const binaryPath = options.binaryPath ?? resolveExecdBinaryPath(env);
  if (!binaryPath) {
    return null;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  return new Promise<ExecdProbeResult>((resolve, reject) => {
    const child = spawn(binaryPath, [], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const decoder = new ExecdFrameDecoder();
    const sidecarStderrChunks: Buffer[] = [];
    let sidecarStderrBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      fail(new Error(`coreblow-execd probe timed out after ${timeoutMs}ms`), true);
    }, timeoutMs);
    timer.unref();

    const finishCleanup = () => {
      clearTimeout(timer);
    };

    const succeed = (result: ExecdProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      finishCleanup();
      schedulePostResultCleanup(child);
      resolve(result);
    };

    const fail = (error: Error, killChild: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      finishCleanup();
      if (killChild) {
        terminateChildProcess(child, true);
      }
      reject(error);
    };

    child.stdin.on("error", () => {
      // Ignore EPIPE when sidecar closes stdin early; close/error handlers report failure.
    });

    child.stderr.on("data", (chunk: Buffer) => {
      sidecarStderrBytes = appendBoundedChunks(
        sidecarStderrChunks,
        sidecarStderrBytes,
        chunk,
        MAX_SIDECAR_STDERR_BYTES,
      );
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      let frames: ExecdFrame[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)), true);
        return;
      }

      for (const frame of frames) {
        if (frame.type !== ExecdFrameType.ControlResp) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = parseControlJson(frame.payload);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)), true);
          return;
        }
        const errResp = parseErrorResponse(parsed);
        if (errResp) {
          fail(new Error(`coreblow-execd probe error: ${errResp.message}`), true);
          return;
        }
        const probeResult = parseProbeResult(parsed);
        if (!probeResult) {
          fail(new Error("Unexpected control response to coreblow-execd probe"), true);
          return;
        }
        succeed(probeResult);
        return;
      }
    });

    child.on("error", (err) => {
      fail(new Error(`Failed to spawn coreblow-execd (${binaryPath}): ${err.message}`), false);
    });

    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      const stderrText = Buffer.concat(sidecarStderrChunks).toString("utf8").trim();
      const suffix = stderrText ? `: ${stderrText}` : "";
      fail(
        new Error(
          `coreblow-execd exited before probe_result (code=${String(code)}, signal=${String(signal)})${suffix}`,
        ),
        false,
      );
    });

    const probeReq: ExecdProbeRequest = { op: "probe" };
    child.stdin.write(encodeExecdFrame(ExecdFrameType.ControlReq, JSON.stringify(probeReq)));
    child.stdin.end();
  });
}

/**
 * Executes a shell command through the `coreblow-execd` sidecar using raw binary
 * length-prefixed framing for stdout (`0x03`) and stderr (`0x04`).
 */
export async function executeViaExecd(
  params: ExecuteViaExecdParams,
): Promise<ExecuteViaExecdResult> {
  if (params.abortSignal?.aborted) {
    throw new Error("Command aborted");
  }

  const env = params.env ?? process.env;
  const binaryPath = params.binaryPath ?? resolveExecdBinaryPath(env);
  if (!binaryPath) {
    throw new Error("coreblow-execd binary is not available");
  }

  const cwd = path.resolve(params.cwd || process.cwd());
  const timeoutMs = params.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const maxOutputBytes = params.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const hostTimeoutMs = timeoutMs + HOST_TIMEOUT_GRACE_MS;

  const request: ExecdExecRequest = {
    op: "exec",
    command: params.command,
    cwd,
    timeoutMs,
    maxOutputBytes,
    sandbox: params.sandbox ?? true,
    allowWritePaths: params.allowWritePaths ?? [],
    protectedPaths: params.protectedPaths ?? [...DEFAULT_EXECD_PROTECTED_PATHS],
    denyReadCredentials: params.denyReadCredentials ?? false,
    allowToolchainCaches: params.allowToolchainCaches ?? true,
    oomScoreAdj: params.oomScoreAdj ?? DEFAULT_OOM_SCORE_ADJ,
  };

  return new Promise<ExecuteViaExecdResult>((resolve, reject) => {
    const child = spawn(binaryPath, [], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const decoder = new ExecdFrameDecoder();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const sidecarStderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let sidecarStderrBytes = 0;
    let settled = false;

    const onAbort = () => {
      fail(new Error("Command aborted"), true);
    };

    if (params.abortSignal) {
      params.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      fail(new Error(`coreblow-execd timed out after ${hostTimeoutMs}ms`), true);
    }, hostTimeoutMs);
    timer.unref();

    const finishCleanup = () => {
      clearTimeout(timer);
      if (params.abortSignal) {
        params.abortSignal.removeEventListener("abort", onAbort);
      }
    };

    const succeed = (controlResult: ExecdExecControlResult) => {
      if (settled) {
        return;
      }
      settled = true;
      finishCleanup();
      schedulePostResultCleanup(child);

      const stdoutBuffer = Buffer.concat(stdoutChunks);
      const stderrBuffer = Buffer.concat(stderrChunks);
      resolve({
        stdout: stdoutBuffer.toString("utf8"),
        stderr: stderrBuffer.toString("utf8"),
        stdoutBuffer,
        stderrBuffer,
        exitCode: controlResult.exitCode,
        timedOut: controlResult.timedOut,
        truncated: controlResult.truncated,
        sandboxed: controlResult.sandboxed,
        engine: controlResult.engine,
        fallbackReason: controlResult.fallbackReason,
        durationMs: controlResult.durationMs,
      });
    };

    const fail = (error: Error, killChild: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      finishCleanup();
      if (killChild) {
        terminateChildProcess(child, true);
      }
      reject(error);
    };

    child.stdin.on("error", () => {
      // Ignore EPIPE when sidecar closes stdin early; close/error handlers report failure.
    });

    child.stderr.on("data", (chunk: Buffer) => {
      sidecarStderrBytes = appendBoundedChunks(
        sidecarStderrChunks,
        sidecarStderrBytes,
        chunk,
        MAX_SIDECAR_STDERR_BYTES,
      );
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      let frames: ExecdFrame[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)), true);
        return;
      }

      for (const frame of frames) {
        if (frame.type === ExecdFrameType.Stdout) {
          params.onStdoutChunk?.(frame.payload);
          stdoutBytes = appendBoundedChunks(
            stdoutChunks,
            stdoutBytes,
            frame.payload,
            maxOutputBytes,
          );
          continue;
        }

        if (frame.type === ExecdFrameType.Stderr) {
          params.onStderrChunk?.(frame.payload);
          stderrBytes = appendBoundedChunks(
            stderrChunks,
            stderrBytes,
            frame.payload,
            maxOutputBytes,
          );
          continue;
        }

        if (frame.type === ExecdFrameType.ControlResp) {
          let parsed: unknown;
          try {
            parsed = parseControlJson(frame.payload);
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)), true);
            return;
          }
          const errResp = parseErrorResponse(parsed);
          if (errResp) {
            fail(new Error(`coreblow-execd exec error: ${errResp.message}`), true);
            return;
          }
          const execResult = parseExecControlResult(parsed);
          if (!execResult) {
            fail(new Error("Unexpected control response to coreblow-execd exec"), true);
            return;
          }
          succeed(execResult);
          return;
        }
      }
    });

    child.on("error", (err) => {
      fail(new Error(`Failed to spawn coreblow-execd (${binaryPath}): ${err.message}`), false);
    });

    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      const stderrText = Buffer.concat(sidecarStderrChunks).toString("utf8").trim();
      const suffix = stderrText ? `: ${stderrText}` : "";
      fail(
        new Error(
          `coreblow-execd exited before exec_result (code=${String(code)}, signal=${String(signal)})${suffix}`,
        ),
        false,
      );
    });

    child.stdin.write(encodeExecdFrame(ExecdFrameType.ControlReq, JSON.stringify(request)));

    if (params.stdin !== undefined) {
      const stdinBuf = toBuffer(params.stdin);
      for (let offset = 0; offset < stdinBuf.byteLength; offset += EXECD_MAX_FRAME_BYTES) {
        const slice = stdinBuf.subarray(offset, offset + EXECD_MAX_FRAME_BYTES);
        child.stdin.write(encodeExecdFrame(ExecdFrameType.Stdin, slice));
      }
    }

    child.stdin.end();
  });
}
