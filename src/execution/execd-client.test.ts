import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXECD_FRAME_HEADER_BYTES,
  EXECD_MAX_FRAME_BYTES,
  ExecdFrameDecoder,
  ExecdFrameType,
  encodeExecdFrame,
  executeViaExecd,
  isExecdDisabled,
  probeExecd,
  resolveExecdBinaryPath,
} from "./execd-client.js";
import { executeCommandOnBackend, probeBackendAvailability } from "./execution-backend.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createExecutableScript(dir: string, name: string, source: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, source, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("execd-client binary framing", () => {
  it("encodes exact wire header [frameType:u8][length:u32be][payload]", () => {
    const payload = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
    const frame = encodeExecdFrame(ExecdFrameType.Stdout, payload);

    expect(frame.byteLength).toBe(EXECD_FRAME_HEADER_BYTES + payload.byteLength);
    expect(frame[0]).toBe(0x03);
    expect(frame.readUInt32BE(1)).toBe(6);
    expect(frame.subarray(5)).toEqual(payload);
  });

  it("decodes zero-length payload frames cleanly", () => {
    const encoded = encodeExecdFrame(ExecdFrameType.Stderr, Buffer.alloc(0));
    expect(encoded.byteLength).toBe(5);
    expect(encoded.readUInt32BE(1)).toBe(0);

    const decoder = new ExecdFrameDecoder();
    const frames = decoder.push(encoded);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.type).toBe(ExecdFrameType.Stderr);
    expect(frames[0]?.payload.byteLength).toBe(0);
    expect(decoder.hasPendingData()).toBe(false);
  });

  it("handles fragmented byte-by-byte delivery even when caller reuses a 1-byte scratch buffer", () => {
    const rawBinary = Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef, 0xff, 0x0a]);
    const controlJson = JSON.stringify({ op: "probe" });
    const stream = Buffer.concat([
      encodeExecdFrame(ExecdFrameType.ControlReq, controlJson),
      encodeExecdFrame(ExecdFrameType.Stdout, rawBinary),
      encodeExecdFrame(ExecdFrameType.Stderr, "err-line\n"),
    ]);

    const decoder = new ExecdFrameDecoder();
    const decoded = [];
    const scratch = Buffer.alloc(1);

    for (let i = 0; i < stream.byteLength; i++) {
      scratch[0] = stream[i]!;
      decoded.push(...decoder.push(scratch));
    }

    expect(decoder.hasPendingData()).toBe(false);
    expect(decoded).toHaveLength(3);
    expect(decoded[0]?.type).toBe(ExecdFrameType.ControlReq);
    expect(decoded[0]?.payload.toString("utf8")).toBe(controlJson);
    expect(decoded[1]?.type).toBe(ExecdFrameType.Stdout);
    expect(decoded[1]?.payload).toEqual(rawBinary);
    expect(decoded[2]?.type).toBe(ExecdFrameType.Stderr);
    expect(decoded[2]?.payload.toString("utf8")).toBe("err-line\n");
  });

  it("handles coalesced multi-frame chunks with trailing partial frame", () => {
    const f1 = encodeExecdFrame(ExecdFrameType.Stdout, "chunk-one");
    const f2 = encodeExecdFrame(ExecdFrameType.Stderr, "chunk-two");
    const f3 = encodeExecdFrame(ExecdFrameType.ControlResp, JSON.stringify({ op: "probe_result" }));
    const combined = Buffer.concat([f1, f2, f3]);

    // Split in the middle of f3's payload
    const splitPoint = f1.byteLength + f2.byteLength + 7;
    const decoder = new ExecdFrameDecoder();

    const firstBatch = decoder.push(combined.subarray(0, splitPoint));
    expect(firstBatch).toHaveLength(2);
    expect(firstBatch[0]?.payload.toString("utf8")).toBe("chunk-one");
    expect(firstBatch[1]?.payload.toString("utf8")).toBe("chunk-two");
    expect(decoder.hasPendingData()).toBe(true);
    expect(decoder.pendingBytes()).toBe(7);

    const secondBatch = decoder.push(combined.subarray(splitPoint));
    expect(secondBatch).toHaveLength(1);
    expect(secondBatch[0]?.type).toBe(ExecdFrameType.ControlResp);
    expect(JSON.parse(secondBatch[0]!.payload.toString("utf8"))).toEqual({ op: "probe_result" });
    expect(decoder.hasPendingData()).toBe(false);
  });

  it("rejects oversized frames (> 16 MiB) on decode immediately from the 5-byte header", () => {
    const oversizedHeader = Buffer.alloc(5);
    oversizedHeader[0] = ExecdFrameType.Stdout;
    oversizedHeader.writeUInt32BE(EXECD_MAX_FRAME_BYTES + 1, 1);

    const decoder = new ExecdFrameDecoder();
    expect(() => decoder.push(oversizedHeader)).toThrow(/exceeds maximum/);
    expect(decoder.hasPendingData()).toBe(false);
  });

  it("rejects oversized payloads on encodeExecdFrame", () => {
    const oversized = Buffer.alloc(EXECD_MAX_FRAME_BYTES + 1);
    expect(() => encodeExecdFrame(ExecdFrameType.Stdout, oversized)).toThrow(/exceeds maximum/);
  });

  it("rejects unknown frame types immediately", () => {
    const badHeader = Buffer.from([0x99, 0x00, 0x00, 0x00, 0x01, 0x41]);
    const decoder = new ExecdFrameDecoder();
    expect(() => decoder.push(badHeader)).toThrow(/Invalid coreblow-execd frame type/);
  });
});

describe("execd-client discovery and disable flags", () => {
  it("recognizes COREBLOW_DISABLE_EXECD truthy values", () => {
    expect(isExecdDisabled({ COREBLOW_DISABLE_EXECD: "1" })).toBe(true);
    expect(isExecdDisabled({ COREBLOW_DISABLE_EXECD: "true" })).toBe(true);
    expect(isExecdDisabled({ COREBLOW_DISABLE_EXECD: "TRUE" })).toBe(true);
    expect(isExecdDisabled({ COREBLOW_DISABLE_EXECD: " yes " })).toBe(true);

    expect(isExecdDisabled({ COREBLOW_DISABLE_EXECD: "0" })).toBe(false);
    expect(isExecdDisabled({ COREBLOW_DISABLE_EXECD: "false" })).toBe(false);
    expect(isExecdDisabled({ COREBLOW_DISABLE_EXECD: "" })).toBe(false);
    expect(isExecdDisabled({})).toBe(false);
  });

  it("returns null from resolveExecdBinaryPath when COREBLOW_DISABLE_EXECD=1", () => {
    const tmpDir = createTempDir("execd-disable-");
    const fakeBin = createExecutableScript(tmpDir, "fake-execd", "#!/bin/sh\nexit 0\n");

    expect(
      resolveExecdBinaryPath({
        COREBLOW_DISABLE_EXECD: "1",
        COREBLOW_EXECD_PATH: fakeBin,
      }),
    ).toBeNull();
  });

  it("resolves explicit COREBLOW_EXECD_PATH when file exists and is executable", () => {
    const tmpDir = createTempDir("execd-path-");
    const fakeBin = createExecutableScript(tmpDir, "fake-execd", "#!/bin/sh\nexit 0\n");

    expect(
      resolveExecdBinaryPath({
        COREBLOW_EXECD_PATH: fakeBin,
      }),
    ).toBe(fakeBin);
  });

  it("returns null from probeExecd when disabled via env", async () => {
    const res = await probeExecd({
      env: { ...process.env, COREBLOW_DISABLE_EXECD: "1" },
    });
    expect(res).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")(
  "execd-client protocol & fallback integration",
  () => {
    it("exchanges probe and raw binary exec frames with a framing-compliant sidecar", async () => {
      const tmpDir = createTempDir("execd-mock-");
      const mockSidecar = createExecutableScript(
        tmpDir,
        "mock-execd.mjs",
        `#!${process.execPath}
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const buf = Buffer.concat(chunks);
  const type = buf[0];
  const len = buf.readUInt32BE(1);
  const req = JSON.parse(buf.subarray(5, 5 + len).toString("utf8"));

  function frame(frameType, payload) {
    const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
    const out = Buffer.allocUnsafe(5 + p.length);
    out[0] = frameType;
    out.writeUInt32BE(p.length, 1);
    p.copy(out, 5);
    return out;
  }

  if (type === 0x01 && req.op === "probe") {
    process.stdout.write(frame(0x02, JSON.stringify({
      op: "probe_result",
      ok: true,
      version: "0.1.0-mock",
      platform: process.platform,
      engine: "seatbelt",
      sandboxAvailable: true,
      landlockAbi: null,
      details: "mock seatbelt engine",
    })));
    return;
  }

  if (type === 0x01 && req.op === "exec") {
    process.stdout.write(frame(0x03, Buffer.from([0x68, 0x69, 0x00, 0xff])));
    process.stdout.write(frame(0x04, "mock-stderr"));
    process.stdout.write(frame(0x02, JSON.stringify({
      op: "exec_result",
      ok: true,
      exitCode: 0,
      timedOut: false,
      truncated: false,
      sandboxed: Boolean(req.sandbox),
      engine: "seatbelt",
      fallbackReason: null,
      durationMs: 4,
    })));
  }
});
`,
      );

      const probe = await probeExecd({ binaryPath: mockSidecar });
      expect(probe).toEqual({
        op: "probe_result",
        ok: true,
        version: "0.1.0-mock",
        platform: process.platform,
        engine: "seatbelt",
        sandboxAvailable: true,
        landlockAbi: null,
        details: "mock seatbelt engine",
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      const execRes = await executeViaExecd({
        command: "echo hi",
        cwd: tmpDir,
        binaryPath: mockSidecar,
        onStdoutChunk: (chunk) => stdoutChunks.push(chunk),
        onStderrChunk: (chunk) => stderrChunks.push(chunk),
      });

      expect(execRes.exitCode).toBe(0);
      expect(execRes.sandboxed).toBe(true);
      expect(execRes.engine).toBe("seatbelt");
      expect(execRes.stdoutBuffer).toEqual(Buffer.from([0x68, 0x69, 0x00, 0xff]));
      expect(execRes.stderr).toBe("mock-stderr");
      expect(Buffer.concat(stdoutChunks)).toEqual(Buffer.from([0x68, 0x69, 0x00, 0xff]));
      expect(Buffer.concat(stderrChunks).toString("utf8")).toBe("mock-stderr");
    });

    it("falls back seamlessly to buildSandboxedCommand when execd fails", async () => {
      const tmpDir = createTempDir("execd-fallback-");
      const brokenBin = createExecutableScript(tmpDir, "broken-execd", "#!/bin/sh\nexit 17\n");

      const res = await executeCommandOnBackend(
        "echo fallback-ok",
        { type: "sandbox" },
        {
          cwd: tmpDir,
          env: { COREBLOW_EXECD_PATH: brokenBin },
        },
      );

      expect(res.backend).toBe("sandbox");
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("fallback-ok");
    });

    it("executes sandbox backend via fallback when COREBLOW_DISABLE_EXECD=1", async () => {
      const tmpDir = createTempDir("execd-disabled-backend-");
      const res = await executeCommandOnBackend(
        "echo disabled-ok",
        { type: "sandbox" },
        {
          cwd: tmpDir,
          env: { COREBLOW_DISABLE_EXECD: "1" },
        },
      );

      expect(res.backend).toBe("sandbox");
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("disabled-ok");
    });

    it("rejects with protocol error when sidecar responds with op=error", async () => {
      const tmpDir = createTempDir("execd-err-");
      const errSidecar = createExecutableScript(
        tmpDir,
        "err-execd.mjs",
        `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  const payload = Buffer.from(JSON.stringify({ op: "error", message: "simulated failure" }), "utf8");
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = 0x02;
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  process.stdout.write(out);
});
`,
      );

      await expect(
        executeViaExecd({
          command: "echo fail",
          cwd: tmpDir,
          binaryPath: errSidecar,
        }),
      ).rejects.toThrow("simulated failure");
    });

    it("cleanly kills sidecar and rejects when abortSignal fires", async () => {
      const tmpDir = createTempDir("execd-abort-");
      const hangSidecar = createExecutableScript(
        tmpDir,
        "hang-execd.mjs",
        `#!${process.execPath}
setInterval(() => {}, 10_000);
`,
      );

      const controller = new AbortController();
      const promise = executeViaExecd({
        command: "sleep 10",
        cwd: tmpDir,
        binaryPath: hangSidecar,
        abortSignal: controller.signal,
      });

      setTimeout(() => controller.abort(), 50);
      await expect(promise).rejects.toThrow("Command aborted");
    });
  },
);

const liveExecdBinary = resolveExecdBinaryPath();

describe.skipIf(!liveExecdBinary)("execd-client live binary integration", () => {
  it("probes the compiled coreblow-execd binary", async () => {
    const probe = await probeExecd({ binaryPath: liveExecdBinary! });
    expect(probe).not.toBeNull();
    expect(probe!.ok).toBe(true);
    expect(probe!.op).toBe("probe_result");
    expect(probe!.version.length).toBeGreaterThan(0);
    expect(["seatbelt", "landlock", "bwrap", "job-object", "direct"]).toContain(probe!.engine);

    const backendProbe = await probeBackendAvailability("sandbox");
    expect(backendProbe.type).toBe("sandbox");
    expect(typeof backendProbe.available).toBe("boolean");
  });

  it("captures raw binary stdout and stderr streams and exit codes", async () => {
    const tmpDir = createTempDir("execd-live-stdio-");
    const res = await executeViaExecd({
      command: "printf 'out-payload\\000\\377' && printf 'err-payload' >&2",
      cwd: tmpDir,
      sandbox: true,
      binaryPath: liveExecdBinary!,
    });

    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.stdoutBuffer).toEqual(
      Buffer.concat([Buffer.from("out-payload", "utf8"), Buffer.from([0x00, 0xff])]),
    );
    expect(res.stderr).toBe("err-payload");
  });

  it("enforces timeout and terminates long-running child commands", async () => {
    const tmpDir = createTempDir("execd-live-timeout-");
    const started = Date.now();
    const res = await executeViaExecd({
      command: "sleep 10",
      cwd: tmpDir,
      timeoutMs: 300,
      sandbox: true,
      binaryPath: liveExecdBinary!,
    });
    const elapsed = Date.now() - started;

    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
    expect(elapsed).toBeLessThan(5_000);
  });

  it("runs sandboxed commands through executeCommandOnBackend", async () => {
    const tmpDir = createTempDir("execd-live-backend-");
    const res = await executeCommandOnBackend(
      "echo sandbox-live-ok",
      { type: "sandbox", timeoutMs: 5_000 },
      { cwd: tmpDir },
    );

    expect(res.backend).toBe("sandbox");
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe("sandbox-live-ok");
  });
});
