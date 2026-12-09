import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isCoreBlowNativeDisabled,
  loadCoreBlowNative,
  resetCoreBlowNativeCacheForTest,
  resolveNativePlatformTriple,
  type CoreBlowNativeBinding,
  type NativeArchiveExtractOptions,
  type NativeArchiveExtractResult,
  type NativeRedactionResult,
  type VectorMatch,
} from "./index.js";

const ORIGINAL_DISABLE_NATIVE = process.env.COREBLOW_DISABLE_NATIVE;

function hasLocalNativeBinary(): boolean {
  const triple = resolveNativePlatformTriple();
  if (!triple) {
    return false;
  }
  const packageDir = path.dirname(fileURLToPath(import.meta.url));
  return fs.existsSync(path.join(packageDir, `coreblow-native.${triple}.node`));
}

describe("@coreblow/native loader", () => {
  beforeEach(() => {
    delete process.env.COREBLOW_DISABLE_NATIVE;
    resetCoreBlowNativeCacheForTest();
  });

  afterEach(() => {
    if (ORIGINAL_DISABLE_NATIVE === undefined) {
      delete process.env.COREBLOW_DISABLE_NATIVE;
    } else {
      process.env.COREBLOW_DISABLE_NATIVE = ORIGINAL_DISABLE_NATIVE;
    }
    resetCoreBlowNativeCacheForTest();
  });

  it("loads the native binding when built or falls back to null when absent", () => {
    expect(isCoreBlowNativeDisabled()).toBe(false);
    const binding = loadCoreBlowNative();
    if (hasLocalNativeBinary()) {
      expect(binding).not.toBeNull();
      expect(binding?.nativeVersion()).toMatch(/^\d+\.\d+\.\d+/);
    } else {
      expect(binding).toBeNull();
    }
  });

  it("returns null when COREBLOW_DISABLE_NATIVE=1 is set", () => {
    process.env.COREBLOW_DISABLE_NATIVE = "1";
    expect(isCoreBlowNativeDisabled()).toBe(true);
    expect(loadCoreBlowNative()).toBeNull();

    process.env.COREBLOW_DISABLE_NATIVE = "TRUE";
    expect(isCoreBlowNativeDisabled()).toBe(true);
    expect(loadCoreBlowNative()).toBeNull();
  });

  it("caches lookup results and supports cache reset", () => {
    const first = loadCoreBlowNative();
    const second = loadCoreBlowNative();
    expect(second).toBe(first);

    resetCoreBlowNativeCacheForTest();
    const third = loadCoreBlowNative();
    expect(third).toBe(first);
  });

  it("resolves supported platform triples accurately", () => {
    expect(resolveNativePlatformTriple("darwin", "arm64", false)).toBe("darwin-arm64");
    expect(resolveNativePlatformTriple("darwin", "x64", false)).toBe("darwin-x64");
    expect(resolveNativePlatformTriple("linux", "x64", false)).toBe("linux-x64-gnu");
    expect(resolveNativePlatformTriple("linux", "x64", true)).toBe("linux-x64-musl");
    expect(resolveNativePlatformTriple("linux", "arm64", false)).toBe("linux-arm64-gnu");
    expect(resolveNativePlatformTriple("linux", "arm64", true)).toBe("linux-arm64-musl");
    expect(resolveNativePlatformTriple("win32", "x64", false)).toBe("win32-x64-msvc");
    expect(resolveNativePlatformTriple("win32", "arm64", false)).toBe("win32-arm64-msvc");
    expect(resolveNativePlatformTriple("freebsd", "x64", false)).toBeNull();
  });

  it("exposes Fase 1B vector, redaction, and safe archive bindings when native binary is built", () => {
    const binding: CoreBlowNativeBinding | null = loadCoreBlowNative();
    if (!hasLocalNativeBinary()) {
      expect(binding).toBeNull();
      return;
    }
    expect(binding).not.toBeNull();
    if (!binding) {
      return;
    }

    // 1. Vector engine: cosineSimilarityF32, batchCosineTopK, binary f32 round-trip
    const sim = binding.cosineSimilarityF32(
      new Float32Array([1, 2, 3]),
      new Float32Array([1, 2, 3]),
    );
    expect(sim).toBeCloseTo(1, 10);
    expect(binding.cosineSimilarityF32(new Float32Array([]), new Float32Array([]))).toBe(0);

    const query = new Float32Array([1, 0, 0, 0]);
    const corpus = new Float32Array([
      0,
      1,
      0,
      0, // idx 0: 0.0
      1,
      0,
      0,
      0, // idx 1: 1.0
      0.5,
      0.5,
      0,
      0, // idx 2: ~0.7071
    ]);
    const matches: VectorMatch[] = binding.batchCosineTopK(query, corpus, 4, 2, 0.5);
    expect(matches).toHaveLength(2);
    expect(matches[0]?.index).toBe(1);
    expect(matches[0]?.score).toBeCloseTo(1, 10);
    expect(matches[1]?.index).toBe(2);
    expect(matches[1]?.score).toBeCloseTo(Math.SQRT1_2, 6);

    const flat = new Float32Array([0.5, -1.25, 3.5, 0]);
    const encoded = binding.encodeF32VectorsBinary(flat);
    expect(Buffer.isBuffer(encoded)).toBe(true);
    expect(encoded.byteLength).toBe(flat.length * 4);
    const decoded = binding.decodeF32VectorsBinary(encoded);
    expect(decoded).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded)).toEqual(Array.from(flat));
    expect(() => binding.decodeF32VectorsBinary(Buffer.alloc(3))).toThrow(/multiple of 4/i);

    // 2. Security redaction: redactSecretsFast & redactDynamicSecretsFast
    const redaction: NativeRedactionResult = binding.redactSecretsFast(
      "token=vault_secret_1234 key=AKIAIOSFODNN7EXAMPLE",
      ["vault_secret_1234"],
    );
    expect(redaction.redacted).toBe("token=[REDACTED_VAULT_SECRET] key=[REDACTED_AWS_KEY]");
    expect(redaction.findingsCount).toBe(2);
    expect(redaction.types).toEqual(["vault_secret", "aws_access_key"]);

    const scrubbed = binding.redactDynamicSecretsFast(
      "a=secret_alpha_long b=secret_alpha",
      ["secret_alpha", "secret_alpha_long"],
      "[REDACTED]",
    );
    expect(scrubbed).toBe("a=[REDACTED] b=[REDACTED]");

    // 3. Safe archive extraction: valid tar.gz + traversal rejection
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-native-test-"));
    try {
      const destDir = path.join(tmpDir, "out");
      fs.mkdirSync(destDir, { recursive: true });
      const tarGzPath = path.join(tmpDir, "valid.tar.gz");
      const validTar = buildTarBuffer([{ name: "pkg/hello.txt", content: "hello native" }]);
      fs.writeFileSync(tarGzPath, zlib.gzipSync(validTar));

      const opts: NativeArchiveExtractOptions = {
        archivePath: tarGzPath,
        destDir,
        kind: "tar",
        stripComponents: 1,
      };
      const extracted: NativeArchiveExtractResult = binding.extractArchiveSafe(opts);
      expect(extracted.entriesExtracted).toBe(1);
      expect(extracted.bytesExtracted).toBe(Buffer.byteLength("hello native"));
      expect(fs.readFileSync(path.join(destDir, "hello.txt"), "utf8")).toBe("hello native");

      const traversalPath = path.join(tmpDir, "evil.tar");
      fs.writeFileSync(
        traversalPath,
        buildTarBuffer([{ name: "../escape.txt", content: "blocked" }]),
      );
      expect(() =>
        binding.extractArchiveSafe({
          archivePath: traversalPath,
          destDir,
          kind: "tar",
        }),
      ).toThrow(/escapes destination/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function buildTarBuffer(entries: Array<{ name: string; content: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(entry.name.length, 100), "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header.write("0", 156, 1, "ascii"); // regular file
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i] ?? 0;
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header);
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}
