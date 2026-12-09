import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

interface StagedPackageRecord {
  triple: string;
  name: string;
  version: string;
  dir: string;
  manifest: Record<string, unknown>;
  nodeFile: string;
  execdFile: string;
}

interface ExecNpmResult {
  status: number;
  stdout: string;
  stderr: string;
}

type ExecNpmFn = (args: string[], options?: { cwd?: string }) => ExecNpmResult;

interface PublishPackageResult {
  triple: string;
  name: string;
  version: string;
  distTag: string;
  dryRun: boolean;
  provenance: boolean;
  action: "skipped" | "dry-run" | "published";
  args?: string[];
}

const { CANONICAL_NATIVE_PACKAGES, NATIVE_TARGETS, stageNativePlatformPackage } = (await import(
  new URL("../../scripts/stage-native-npm-packages.mjs", import.meta.url).href
)) as unknown as {
  CANONICAL_NATIVE_PACKAGES: readonly string[];
  NATIVE_TARGETS: Record<string, { os: string[]; cpu: string[]; libc?: string[]; exeExt: string }>;
  stageNativePlatformPackage: (opts: {
    triple: string;
    version: string;
    nodeBinaryPath: string;
    execdBinaryPath: string;
    outDir: string;
  }) => { manifest: Record<string, unknown>; outDir: string; files: string[] };
};

const { validateNativeReleaseSync } = (await import(
  new URL("../../scripts/check-release-sync.mjs", import.meta.url).href
)) as unknown as {
  validateNativeReleaseSync: (input: {
    rootPkg: Record<string, unknown>;
    nativePkg: Record<string, unknown>;
    cargoTomlContent: string;
    targetVersion: string;
  }) => string[];
};

const {
  CANONICAL_NATIVE_TRIPLES,
  assertNativeDistTagGuard,
  buildRootOptionalDependenciesSnippet,
  parseCliArgs,
  publishStagedNativePackages,
  resolveNativeDistTag,
  validateStagedNativePackages,
} = (await import(
  new URL("../../scripts/publish-native-packages.mjs", import.meta.url).href
)) as unknown as {
  CANONICAL_NATIVE_TRIPLES: readonly string[];
  resolveNativeDistTag: (version: string) => "latest" | "beta" | "next";
  assertNativeDistTagGuard: (version: string, distTag: string) => string;
  buildRootOptionalDependenciesSnippet: (version: string) => Record<string, string>;
  validateStagedNativePackages: (stagingRoot: string) => {
    version: string;
    packages: StagedPackageRecord[];
  };
  publishStagedNativePackages: (opts: {
    stagingRoot: string;
    execute?: boolean;
    provenance?: boolean;
    tag?: string;
    execNpm?: ExecNpmFn;
    log?: (msg: string) => void;
  }) => {
    version: string;
    distTag: string;
    dryRun: boolean;
    provenance: boolean;
    results: PublishPackageResult[];
    optionalDependencies: Record<string, string>;
  };
  parseCliArgs: (argv: string[]) => {
    stagingDir: string | null;
    dryRun: boolean;
    execute: boolean;
    provenance: boolean;
    tag: string | null;
    printRootOptionalDeps: boolean;
    version: string | null;
  };
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFullStagedFixture(
  version = "0.1.0",
  options?: {
    omitTriples?: string[];
    versionOverrides?: Record<string, string>;
  },
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-publish-native-"));
  tempDirs.push(root);

  const srcDir = path.join(root, "inputs");
  const stagingRoot = path.join(root, "dist-native");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(stagingRoot, { recursive: true });

  const omitSet = new Set(options?.omitTriples ?? []);

  for (const triple of Object.keys(NATIVE_TARGETS)) {
    if (omitSet.has(triple)) {
      continue;
    }
    const target = NATIVE_TARGETS[triple];
    const nodeBin = path.join(srcDir, `${triple}.node`);
    const execdBin = path.join(srcDir, `${triple}-execd${target.exeExt}`);
    fs.writeFileSync(nodeBin, Buffer.from(`fake-node-binary-${triple}`));
    fs.writeFileSync(execdBin, Buffer.from(`fake-execd-binary-${triple}`));

    stageNativePlatformPackage({
      triple,
      version: options?.versionOverrides?.[triple] ?? version,
      nodeBinaryPath: nodeBin,
      execdBinaryPath: execdBin,
      outDir: path.join(stagingRoot, triple),
    });
  }

  return stagingRoot;
}

describe("publish-native-packages", () => {
  describe("validateStagedNativePackages", () => {
    it("accepts a complete 8-of-8 staged directory in deterministic sorted order", () => {
      const stagingRoot = createFullStagedFixture("0.1.0");
      const validated = validateStagedNativePackages(stagingRoot);

      expect(validated.version).toBe("0.1.0");
      expect(validated.packages).toHaveLength(8);
      expect(validated.packages.map((p) => p.triple)).toEqual([...CANONICAL_NATIVE_TRIPLES]);
      expect(validated.packages.map((p) => p.name)).toEqual([...CANONICAL_NATIVE_PACKAGES]);
    });

    it("rejects a missing staging directory or missing triple (7 of 8)", () => {
      expect(() =>
        validateStagedNativePackages(path.join(os.tmpdir(), "coreblow-does-not-exist-12345")),
      ).toThrow(/does not exist/i);

      const stagingRoot = createFullStagedFixture("0.1.0", {
        omitTriples: ["linux-arm64-musl"],
      });
      expect(() => validateStagedNativePackages(stagingRoot)).toThrow(
        /missing staged platform directory.*@coreblow\/native-linux-arm64-musl/i,
      );
    });

    it("rejects version mismatch across staged packages", () => {
      const stagingRoot = createFullStagedFixture("0.1.0", {
        versionOverrides: { "win32-x64-msvc": "0.2.0" },
      });
      expect(() => validateStagedNativePackages(stagingRoot)).toThrow(
        /version mismatch across staged native packages/i,
      );
    });

    it("enforces the strict libc rule (omitted on darwin/win32, glibc on linux-*-gnu, musl on linux-*-musl)", () => {
      for (const nonLinuxTriple of ["darwin-arm64", "win32-x64-msvc"]) {
        const stagingRoot = createFullStagedFixture("0.1.0");
        const pkgPath = path.join(stagingRoot, nonLinuxTriple, "package.json");
        const manifest = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as Record<string, unknown>;
        manifest.libc = ["glibc"];
        fs.writeFileSync(pkgPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");

        expect(() => validateStagedNativePackages(stagingRoot)).toThrow(
          new RegExp(`"libc" must be omitted for ${nonLinuxTriple}`, "i"),
        );
      }

      // Also reject empty/null libc property on darwin
      const darwinNullRoot = createFullStagedFixture("0.1.0");
      const darwinPkgPath = path.join(darwinNullRoot, "darwin-x64", "package.json");
      const darwinManifest = JSON.parse(fs.readFileSync(darwinPkgPath, "utf-8")) as Record<
        string,
        unknown
      >;
      darwinManifest.libc = null;
      fs.writeFileSync(darwinPkgPath, `${JSON.stringify(darwinManifest, null, 2)}\n`, "utf-8");
      expect(() => validateStagedNativePackages(darwinNullRoot)).toThrow(
        /"libc" must be omitted for darwin-x64/i,
      );

      // Reject wrong libc on linux-x64-gnu and missing libc on linux-x64-musl
      const linuxBadLibcRoot = createFullStagedFixture("0.1.0");
      const gnuPkgPath = path.join(linuxBadLibcRoot, "linux-x64-gnu", "package.json");
      const gnuManifest = JSON.parse(fs.readFileSync(gnuPkgPath, "utf-8")) as Record<
        string,
        unknown
      >;
      gnuManifest.libc = ["musl"];
      fs.writeFileSync(gnuPkgPath, `${JSON.stringify(gnuManifest, null, 2)}\n`, "utf-8");
      expect(() => validateStagedNativePackages(linuxBadLibcRoot)).toThrow(
        /linux-x64-gnu\/package\.json "libc" rule violation/i,
      );

      const muslMissingRoot = createFullStagedFixture("0.1.0");
      const muslPkgPath = path.join(muslMissingRoot, "linux-x64-musl", "package.json");
      const muslManifest = JSON.parse(fs.readFileSync(muslPkgPath, "utf-8")) as Record<
        string,
        unknown
      >;
      delete muslManifest.libc;
      fs.writeFileSync(muslPkgPath, `${JSON.stringify(muslManifest, null, 2)}\n`, "utf-8");
      expect(() => validateStagedNativePackages(muslMissingRoot)).toThrow(
        /linux-x64-musl\/package\.json "libc" rule violation/i,
      );
    });

    it("rejects missing or empty .node addon and coreblow-execd(.exe) binaries", () => {
      const missingNodeRoot = createFullStagedFixture("0.1.0");
      fs.rmSync(path.join(missingNodeRoot, "darwin-arm64", "coreblow-native.darwin-arm64.node"));
      expect(() => validateStagedNativePackages(missingNodeRoot)).toThrow(
        /missing darwin-arm64 \.node addon/i,
      );

      const missingExecdRoot = createFullStagedFixture("0.1.0");
      fs.rmSync(path.join(missingExecdRoot, "win32-arm64-msvc", "coreblow-execd.exe"));
      expect(() => validateStagedNativePackages(missingExecdRoot)).toThrow(
        /missing win32-arm64-msvc execd sidecar/i,
      );

      const emptyFileRoot = createFullStagedFixture("0.1.0");
      fs.writeFileSync(path.join(emptyFileRoot, "linux-x64-gnu", "coreblow-execd"), "");
      expect(() => validateStagedNativePackages(emptyFileRoot)).toThrow(/non-empty/i);
    });
  });

  describe("resolveNativeDistTag & assertNativeDistTagGuard", () => {
    it("maps stable -> latest, -beta.* -> beta, and -alpha.*/-rc.* -> next", () => {
      expect(resolveNativeDistTag("0.1.0")).toBe("latest");
      expect(resolveNativeDistTag("2.6.1")).toBe("latest");
      expect(resolveNativeDistTag("0.1.0-beta.1")).toBe("beta");
      expect(resolveNativeDistTag("2.6.1-beta.3")).toBe("beta");
      expect(resolveNativeDistTag("0.1.0-alpha.0")).toBe("next");
      expect(resolveNativeDistTag("2.6.1-rc.2")).toBe("next");
    });

    it("rejects invalid SemVer versions", () => {
      for (const invalid of ["", "v0.1.0", "^0.1.0", "0.1.0-canary.1", "0.1"]) {
        expect(() => resolveNativeDistTag(invalid)).toThrow(/invalid semver/i);
      }
    });

    it("blocks prereleases from publishing to latest and beta releases from non-beta tags", () => {
      expect(() => assertNativeDistTagGuard("0.1.0-beta.1", "latest")).toThrow(
        /refusing to publish prerelease/i,
      );
      expect(() => assertNativeDistTagGuard("0.1.0-alpha.1", "latest")).toThrow(
        /refusing to publish prerelease/i,
      );
      expect(() => assertNativeDistTagGuard("0.1.0-rc.1", "latest")).toThrow(
        /refusing to publish prerelease/i,
      );
      expect(() => assertNativeDistTagGuard("0.1.0-beta.1", "next")).toThrow(
        /must publish strictly to dist-tag "beta"/i,
      );

      expect(assertNativeDistTagGuard("0.1.0-beta.1", "beta")).toBe("beta");
      expect(assertNativeDistTagGuard("0.1.0-rc.1", "next")).toBe("next");
      expect(assertNativeDistTagGuard("0.1.0", "latest")).toBe("latest");
      expect(assertNativeDistTagGuard("0.1.0", "next")).toBe("next");
    });
  });

  describe("buildRootOptionalDependenciesSnippet", () => {
    it("returns the exact sorted 8-key optionalDependencies map accepted by check-release-sync", () => {
      const snippet = buildRootOptionalDependenciesSnippet("0.1.0");
      const keys = Object.keys(snippet);

      expect(keys).toEqual([
        "@coreblow/native-darwin-arm64",
        "@coreblow/native-darwin-x64",
        "@coreblow/native-linux-arm64-gnu",
        "@coreblow/native-linux-arm64-musl",
        "@coreblow/native-linux-x64-gnu",
        "@coreblow/native-linux-x64-musl",
        "@coreblow/native-win32-arm64-msvc",
        "@coreblow/native-win32-x64-msvc",
      ]);
      expect(keys).toEqual([...CANONICAL_NATIVE_PACKAGES]);
      for (const value of Object.values(snippet)) {
        expect(value).toBe("0.1.0");
      }

      const syncErrors = validateNativeReleaseSync({
        rootPkg: { name: "coreblow", version: "2.6.1-beta.3", optionalDependencies: snippet },
        nativePkg: { name: "@coreblow/native", version: "0.1.0", files: ["index.ts"] },
        cargoTomlContent: '[workspace]\n\n[workspace.package]\nversion = "0.1.0"\n',
        targetVersion: "2.6.1-beta.3",
      });
      expect(syncErrors).toEqual([]);
    });

    it("rejects non-exact SemVer ranges", () => {
      expect(() => buildRootOptionalDependenciesSnippet("^0.1.0")).toThrow(/invalid exact semver/i);
      expect(() => buildRootOptionalDependenciesSnippet("~0.1.0")).toThrow(/invalid exact semver/i);
    });
  });

  describe("publishStagedNativePackages & CLI", () => {
    it("defaults to --dry-run safety, skips already-published packages idempotently, and respects deterministic order", () => {
      const stagingRoot = createFullStagedFixture("0.1.0-beta.2");
      const calls: Array<{ args: string[]; cwd?: string }> = [];

      const execNpm: ExecNpmFn = (args, options) => {
        calls.push({ args, cwd: options?.cwd });
        if (args[0] === "view") {
          // Simulate darwin-arm64 and linux-x64-gnu already published
          if (
            args[1] === "@coreblow/native-darwin-arm64@0.1.0-beta.2" ||
            args[1] === "@coreblow/native-linux-x64-gnu@0.1.0-beta.2"
          ) {
            return { status: 0, stdout: "0.1.0-beta.2\n", stderr: "" };
          }
          return { status: 1, stdout: "", stderr: "E404 Not Found" };
        }
        return { status: 0, stdout: "dry-run ok", stderr: "" };
      };

      const summary = publishStagedNativePackages({
        stagingRoot,
        provenance: true,
        execNpm,
        log: () => {},
      });

      expect(summary.dryRun).toBe(true);
      expect(summary.distTag).toBe("beta");
      expect(summary.results).toHaveLength(8);
      expect(summary.results.filter((r) => r.action === "skipped").map((r) => r.triple)).toEqual([
        "darwin-arm64",
        "linux-x64-gnu",
      ]);

      const publishCalls = calls.filter((c) => c.args[0] === "publish");
      expect(publishCalls).toHaveLength(6);
      for (const call of publishCalls) {
        expect(call.args).toEqual([
          "publish",
          "--access",
          "public",
          "--tag",
          "beta",
          "--provenance",
          "--dry-run",
        ]);
      }
    });

    it("omits --dry-run only when execute: true and omits --provenance when provenance: false", () => {
      const stagingRoot = createFullStagedFixture("0.1.0");
      const publishArgSets: string[][] = [];

      const execNpm: ExecNpmFn = (args) => {
        if (args[0] === "view") {
          return { status: 1, stdout: "", stderr: "E404" };
        }
        publishArgSets.push(args);
        return { status: 0, stdout: "published", stderr: "" };
      };

      const summary = publishStagedNativePackages({
        stagingRoot,
        execute: true,
        provenance: false,
        execNpm,
        log: () => {},
      });

      expect(summary.dryRun).toBe(false);
      expect(summary.distTag).toBe("latest");
      expect(summary.results.every((r) => r.action === "published")).toBe(true);
      expect(publishArgSets).toHaveLength(8);
      for (const args of publishArgSets) {
        expect(args).toEqual(["publish", "--access", "public", "--tag", "latest"]);
      }
    });

    it("throws when npm publish returns a non-zero exit status", () => {
      const stagingRoot = createFullStagedFixture("0.1.0");
      const execNpm: ExecNpmFn = (args) => {
        if (args[0] === "view") {
          return { status: 1, stdout: "", stderr: "E404" };
        }
        return { status: 1, stdout: "", stderr: "E403 Forbidden" };
      };

      expect(() =>
        publishStagedNativePackages({
          stagingRoot,
          execNpm,
          log: () => {},
        }),
      ).toThrow(/E403 Forbidden/);
    });

    it("parses CLI flags safely and rejects conflicting --dry-run with --execute", () => {
      expect(parseCliArgs(["--staging-dir", "dist-native"])).toEqual({
        stagingDir: "dist-native",
        dryRun: false,
        execute: false,
        provenance: false,
        tag: null,
        printRootOptionalDeps: false,
        version: null,
      });

      expect(
        parseCliArgs([
          "--staging-dir",
          "dist-native",
          "--execute",
          "--provenance",
          "--tag",
          "next",
          "--print-root-optional-deps",
        ]),
      ).toEqual({
        stagingDir: "dist-native",
        dryRun: false,
        execute: true,
        provenance: true,
        tag: "next",
        printRootOptionalDeps: true,
        version: null,
      });

      expect(() =>
        parseCliArgs(["--staging-dir", "dist-native", "--dry-run", "--execute"]),
      ).toThrow(/cannot pass both --dry-run and --execute/i);
      expect(() => parseCliArgs(["--unknown-flag"])).toThrow(/unexpected argument/i);
      expect(() => parseCliArgs(["--staging-dir"])).toThrow(/missing value/i);
    });

    it("supports standalone --print-root-optional-deps --version CLI output", () => {
      const scriptPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../scripts/publish-native-packages.mjs",
      );
      const output = execFileSync(
        process.execPath,
        [scriptPath, "--print-root-optional-deps", "--version", "0.1.0"],
        { encoding: "utf-8" },
      );
      const parsed = JSON.parse(output) as { optionalDependencies: Record<string, string> };
      expect(parsed.optionalDependencies).toEqual(buildRootOptionalDependenciesSnippet("0.1.0"));
    });
  });
});
