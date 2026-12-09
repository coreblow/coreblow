import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

interface StagedManifest {
  name: string;
  version: string;
  os: string[];
  cpu: string[];
  libc?: string[];
  main: string;
  files: string[];
  engines: { node: string };
  publishConfig: { access: string; provenance: boolean };
}

const {
  CANONICAL_NATIVE_PACKAGES,
  NATIVE_TARGETS,
  buildNativePlatformPackageJson,
  stageNativePlatformPackage,
} = (await import(
  new URL("../../scripts/stage-native-npm-packages.mjs", import.meta.url).href
)) as unknown as {
  CANONICAL_NATIVE_PACKAGES: readonly string[];
  NATIVE_TARGETS: Record<string, { os: string[]; cpu: string[]; libc?: string[]; exeExt: string }>;
  buildNativePlatformPackageJson: (opts: { triple: string; version: string }) => StagedManifest;
  stageNativePlatformPackage: (opts: {
    triple: string;
    version: string;
    nodeBinaryPath: string;
    execdBinaryPath: string;
    outDir: string;
  }) => { manifest: StagedManifest; outDir: string; files: string[] };
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("stage-native-npm-packages", () => {
  it("defines exactly 8 canonical native triples and package names", () => {
    expect(Object.keys(NATIVE_TARGETS)).toHaveLength(8);
    expect(CANONICAL_NATIVE_PACKAGES).toHaveLength(8);
  });

  it("sets libc=glibc strictly for linux-*-gnu and libc=musl strictly for linux-*-musl", () => {
    for (const triple of ["linux-x64-gnu", "linux-arm64-gnu"]) {
      const pkg = buildNativePlatformPackageJson({ triple, version: "0.1.0" });
      expect(pkg.os).toEqual(["linux"]);
      expect(pkg.libc).toEqual(["glibc"]);
      expect(pkg.files).toEqual([`coreblow-native.${triple}.node`, "coreblow-execd"]);
    }

    for (const triple of ["linux-x64-musl", "linux-arm64-musl"]) {
      const pkg = buildNativePlatformPackageJson({ triple, version: "0.1.0" });
      expect(pkg.os).toEqual(["linux"]);
      expect(pkg.libc).toEqual(["musl"]);
      expect(pkg.files).toEqual([`coreblow-native.${triple}.node`, "coreblow-execd"]);
    }
  });

  it("omits libc completely for darwin-* and win32-* targets so npm/pnpm accept them", () => {
    for (const triple of ["darwin-arm64", "darwin-x64", "win32-x64-msvc", "win32-arm64-msvc"]) {
      const pkg = buildNativePlatformPackageJson({ triple, version: "0.1.0" });
      expect("libc" in pkg).toBe(false);
      expect(pkg.libc).toBeUndefined();
    }

    const winPkg = buildNativePlatformPackageJson({ triple: "win32-x64-msvc", version: "0.1.0" });
    expect(winPkg.os).toEqual(["win32"]);
    expect(winPkg.cpu).toEqual(["x64"]);
    expect(winPkg.files).toEqual(["coreblow-native.win32-x64-msvc.node", "coreblow-execd.exe"]);
  });

  it("stages package.json, README.md, .node, and executable coreblow-execd into outDir", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-stage-native-"));
    tempDirs.push(tmpRoot);

    const nodeBin = path.join(tmpRoot, "input.node");
    const execdBin = path.join(tmpRoot, "execd");
    const outDir = path.join(tmpRoot, "staged");

    fs.writeFileSync(nodeBin, Buffer.from("fake-node-addon"));
    fs.writeFileSync(execdBin, Buffer.from("fake-execd-bin"));

    const staged = stageNativePlatformPackage({
      triple: "darwin-arm64",
      version: "0.1.0",
      nodeBinaryPath: nodeBin,
      execdBinaryPath: execdBin,
      outDir,
    });

    const writtenPkg = JSON.parse(
      fs.readFileSync(path.join(outDir, "package.json"), "utf-8"),
    ) as StagedManifest;
    expect(writtenPkg.name).toBe("@coreblow/native-darwin-arm64");
    expect("libc" in writtenPkg).toBe(false);
    expect(writtenPkg.publishConfig).toEqual({ access: "public", provenance: true });
    expect(fs.existsSync(path.join(outDir, "README.md"))).toBe(true);
    expect(fs.readFileSync(path.join(outDir, "coreblow-native.darwin-arm64.node"), "utf-8")).toBe(
      "fake-node-addon",
    );

    const execdPath = path.join(outDir, "coreblow-execd");
    expect(fs.readFileSync(execdPath, "utf-8")).toBe("fake-execd-bin");
    if (process.platform !== "win32") {
      expect(fs.statSync(execdPath).mode & 0o111).toBe(0o111);
    }
    expect(staged.files).toHaveLength(4);
  });

  it("rejects unknown triples, invalid semver, and missing input binaries", () => {
    expect(() =>
      buildNativePlatformPackageJson({ triple: "freebsd-x64", version: "0.1.0" }),
    ).toThrow(/unsupported native target triple/i);
    expect(() =>
      buildNativePlatformPackageJson({ triple: "linux-x64-gnu", version: "^0.1.0" }),
    ).toThrow(/invalid semver/i);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-stage-missing-"));
    tempDirs.push(tmpRoot);
    expect(() =>
      stageNativePlatformPackage({
        triple: "linux-x64-gnu",
        version: "0.1.0",
        nodeBinaryPath: path.join(tmpRoot, "missing.node"),
        execdBinaryPath: path.join(tmpRoot, "missing-execd"),
        outDir: path.join(tmpRoot, "out"),
      }),
    ).toThrow(/missing \.node/i);
  });
});
