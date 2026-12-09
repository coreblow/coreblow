#!/usr/bin/env node

/**
 * CoreBlow — Stage Publish-Ready npm Platform Packages (@coreblow/native-<triple>)
 *
 * Bundles prebuilt N-API v9 `.node` addons and `coreblow-execd` sidecar binaries
 * compiled on native CI runners into per-platform npm package directories with
 * strict `os`, `cpu`, and (Linux-only) `libc` filters.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

export const SEMVER_RELEASE_RE =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:alpha|beta|rc)\.(0|[1-9][0-9]*))?$/;

export const NATIVE_TARGETS = Object.freeze({
  "darwin-arm64": Object.freeze({ os: ["darwin"], cpu: ["arm64"], exeExt: "" }),
  "darwin-x64": Object.freeze({ os: ["darwin"], cpu: ["x64"], exeExt: "" }),
  "linux-x64-gnu": Object.freeze({ os: ["linux"], cpu: ["x64"], libc: ["glibc"], exeExt: "" }),
  "linux-x64-musl": Object.freeze({ os: ["linux"], cpu: ["x64"], libc: ["musl"], exeExt: "" }),
  "linux-arm64-gnu": Object.freeze({ os: ["linux"], cpu: ["arm64"], libc: ["glibc"], exeExt: "" }),
  "linux-arm64-musl": Object.freeze({
    os: ["linux"],
    cpu: ["arm64"],
    libc: ["musl"],
    exeExt: "",
  }),
  "win32-x64-msvc": Object.freeze({ os: ["win32"], cpu: ["x64"], exeExt: ".exe" }),
  "win32-arm64-msvc": Object.freeze({ os: ["win32"], cpu: ["arm64"], exeExt: ".exe" }),
});

export const CANONICAL_NATIVE_PACKAGES = Object.freeze(
  Object.keys(NATIVE_TARGETS)
    .map((triple) => `@coreblow/native-${triple}`)
    .toSorted(),
);

export function parseCargoWorkspaceVersion(cargoTomlContent) {
  if (typeof cargoTomlContent !== "string") {
    return null;
  }
  const workspaceSectionMatch = cargoTomlContent.match(
    /\[workspace\.package\]([\s\S]*?)(?:\n\[[^\]]+\]|\s*$)/,
  );
  if (!workspaceSectionMatch) {
    return null;
  }
  const versionMatch = workspaceSectionMatch[1].match(/^\s*version\s*=\s*"([^"]+)"/m);
  return versionMatch?.[1]?.trim() || null;
}

export function resolveDefaultNativeVersion(rootDir = repoRoot) {
  const nativePkgPath = path.join(rootDir, "packages/native/package.json");
  const cargoTomlPath = path.join(rootDir, "Cargo.toml");
  const nativePkg = JSON.parse(fs.readFileSync(nativePkgPath, "utf-8"));
  const cargoTomlContent = fs.readFileSync(cargoTomlPath, "utf-8");

  const pkgVersion = typeof nativePkg.version === "string" ? nativePkg.version.trim() : "";
  const cargoVersion = parseCargoWorkspaceVersion(cargoTomlContent) ?? "";

  if (!SEMVER_RELEASE_RE.test(pkgVersion)) {
    throw new Error(`Invalid packages/native/package.json version: "${pkgVersion}"`);
  }
  if (pkgVersion !== cargoVersion) {
    throw new Error(
      `Native version mismatch: packages/native/package.json (${pkgVersion}) != Cargo.toml workspace (${cargoVersion})`,
    );
  }
  return pkgVersion;
}

export function buildNativePlatformPackageJson({ triple, version }) {
  if (typeof triple !== "string" || !Object.hasOwn(NATIVE_TARGETS, triple)) {
    throw new Error(
      `Unsupported native target triple "${String(triple)}". Expected one of: ${Object.keys(NATIVE_TARGETS).join(", ")}`,
    );
  }
  if (typeof version !== "string" || !SEMVER_RELEASE_RE.test(version)) {
    throw new Error(`Invalid SemVer release version: "${String(version)}"`);
  }

  const target = NATIVE_TARGETS[triple];
  const nodeFile = `coreblow-native.${triple}.node`;
  const execdFile = `coreblow-execd${target.exeExt}`;

  const manifest = {
    name: `@coreblow/native-${triple}`,
    version,
    description: `Prebuilt N-API v9 native addon and coreblow-execd sandbox sidecar for CoreBlow (${triple})`,
    license: "MIT",
    repository: {
      type: "git",
      url: "git+https://github.com/coreblow/coreblow.git",
    },
    os: [...target.os],
    cpu: [...target.cpu],
  };

  // Strict rule: omit `libc` completely on darwin/win32 so npm/pnpm never rejects installs there.
  if (Array.isArray(target.libc)) {
    manifest.libc = [...target.libc];
  }

  manifest.main = nodeFile;
  manifest.files = [nodeFile, execdFile];
  manifest.engines = { node: ">=22.12.0" };
  manifest.publishConfig = { access: "public", provenance: true };

  return manifest;
}

function assertReadableFile(filePath, label) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Missing ${label} at path: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Expected ${label} to be a regular file: ${filePath}`);
  }
}

export function stageNativePlatformPackage({
  triple,
  version,
  nodeBinaryPath,
  execdBinaryPath,
  outDir,
}) {
  const manifest = buildNativePlatformPackageJson({ triple, version });
  const target = NATIVE_TARGETS[triple];

  assertReadableFile(nodeBinaryPath, ".node native addon binary");
  assertReadableFile(execdBinaryPath, "coreblow-execd sidecar binary");

  fs.mkdirSync(outDir, { recursive: true });

  const destNodePath = path.join(outDir, `coreblow-native.${triple}.node`);
  const destExecdPath = path.join(outDir, `coreblow-execd${target.exeExt}`);
  const destPkgJsonPath = path.join(outDir, "package.json");
  const destReadmePath = path.join(outDir, "README.md");

  fs.copyFileSync(nodeBinaryPath, destNodePath);
  fs.copyFileSync(execdBinaryPath, destExecdPath);

  if (process.platform !== "win32" && target.exeExt === "") {
    fs.chmodSync(destExecdPath, 0o755);
  }

  fs.writeFileSync(destPkgJsonPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  fs.writeFileSync(
    destReadmePath,
    `# ${manifest.name}\n\nPrebuilt native acceleration (\`coreblow-native.${triple}.node\`) and sandbox sidecar (\`coreblow-execd${target.exeExt}\`) for CoreBlow (\`${triple}\`).\n`,
    "utf-8",
  );

  return {
    manifest,
    outDir,
    files: [destPkgJsonPath, destReadmePath, destNodePath, destExecdPath],
  };
}

function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for flag --${key}`);
    }
    parsed[key] = value;
    i++;
  }
  return parsed;
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const triple = args.triple;
  const nodeBinaryPath = args["node-bin"];
  const execdBinaryPath = args["execd-bin"];
  const outDir = args["out-dir"];
  const version = args.version ?? resolveDefaultNativeVersion(repoRoot);

  if (!triple || !nodeBinaryPath || !execdBinaryPath || !outDir) {
    console.error(
      "Usage: node scripts/stage-native-npm-packages.mjs --triple <triple> --node-bin <path> --execd-bin <path> --out-dir <dir> [--version <semver>]",
    );
    process.exit(1);
  }

  const result = stageNativePlatformPackage({
    triple,
    version,
    nodeBinaryPath: path.resolve(nodeBinaryPath),
    execdBinaryPath: path.resolve(execdBinaryPath),
    outDir: path.resolve(outDir),
  });

  console.log(
    `Staged ${result.manifest.name}@${result.manifest.version} -> ${path.relative(repoRoot, result.outDir) || result.outDir}`,
  );
}
