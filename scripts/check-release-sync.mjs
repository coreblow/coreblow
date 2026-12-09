#!/usr/bin/env node

/**
 * CoreBlow — Automated Release-Sync Contract Gate
 *
 * Verifies that monorepo surfaces stay aligned on version, docs, brand sovereignty,
 * and required release assets. Zero external dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANONICAL_NATIVE_PACKAGES,
  parseCargoWorkspaceVersion,
  SEMVER_RELEASE_RE,
} from "./stage-native-npm-packages.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const semVerRegex = SEMVER_RELEASE_RE;
const CANONICAL_NATIVE_PACKAGE_SET = new Set(CANONICAL_NATIVE_PACKAGES);

function parseCargoPackageVersion(cargoTomlContent) {
  if (typeof cargoTomlContent !== "string") {
    return null;
  }
  const packageSectionMatch = cargoTomlContent.match(/\[package\]([\s\S]*?)(?:\n\[[^\]]+\]|\s*$)/);
  if (!packageSectionMatch) {
    return null;
  }
  const versionMatch = packageSectionMatch[1].match(/^\s*version\s*=\s*"([^"]+)"/m);
  return versionMatch?.[1]?.trim() || null;
}

/**
 * Validates version alignment and exact pinned `@coreblow/native-<triple>`
 * optionalDependencies synchronization across Rust crates, `@coreblow/native`,
 * root `package.json`, and optional Tauri desktop manifests.
 */
export function validateNativeReleaseSync({
  rootPkg,
  nativePkg,
  cargoTomlContent,
  tauriCargoTomlContent,
  tauriConf,
  targetVersion,
}) {
  const nativeErrors = [];
  const pushError = (category, message) => {
    nativeErrors.push(`[${category}] ${message}`);
  };

  const cargoVersion = parseCargoWorkspaceVersion(cargoTomlContent);
  if (!cargoVersion) {
    pushError("NATIVE_SYNC", "Cargo.toml [workspace.package] is missing a valid version");
  } else if (!semVerRegex.test(cargoVersion)) {
    pushError("NATIVE_SYNC", `Cargo.toml [workspace.package] version (${cargoVersion}) is invalid`);
  }

  const nativePkgVersion = typeof nativePkg?.version === "string" ? nativePkg.version.trim() : "";
  if (!nativePkgVersion) {
    pushError("NATIVE_SYNC", "packages/native/package.json does not define a version");
  } else if (!semVerRegex.test(nativePkgVersion)) {
    pushError(
      "NATIVE_SYNC",
      `packages/native/package.json version (${nativePkgVersion}) is not a valid SemVer string`,
    );
  }

  if (cargoVersion && nativePkgVersion && cargoVersion !== nativePkgVersion) {
    pushError(
      "NATIVE_SYNC",
      `packages/native/package.json version (${nativePkgVersion}) does not match Cargo.toml workspace version (${cargoVersion})`,
    );
  }

  if (
    Array.isArray(nativePkg?.files) &&
    nativePkg.files.some((entry) => typeof entry === "string" && entry.includes(".node"))
  ) {
    pushError(
      "NATIVE_SYNC",
      'packages/native/package.json "files" must not include prebuilt .node binaries',
    );
  }

  if (typeof tauriCargoTomlContent === "string" && targetVersion) {
    const tauriCargoVersion = parseCargoPackageVersion(tauriCargoTomlContent);
    if (!tauriCargoVersion || tauriCargoVersion !== targetVersion) {
      pushError(
        "VERSION",
        `apps/desktop/src-tauri/Cargo.toml version (${tauriCargoVersion ?? "missing"}) does not match root (${targetVersion})`,
      );
    }
  }

  if (tauriConf && typeof tauriConf === "object" && targetVersion) {
    const tauriConfVersion = typeof tauriConf.version === "string" ? tauriConf.version.trim() : "";
    if (!tauriConfVersion || tauriConfVersion !== targetVersion) {
      pushError(
        "VERSION",
        `apps/desktop/src-tauri/tauri.conf.json version (${tauriConfVersion || "missing"}) does not match root (${targetVersion})`,
      );
    }
  }

  for (const depField of ["dependencies", "devDependencies"]) {
    const bag = rootPkg?.[depField];
    if (!bag || typeof bag !== "object") continue;
    for (const key of Object.keys(bag)) {
      if (key.startsWith("@coreblow/native-")) {
        pushError(
          "NATIVE_SYNC",
          `Root package.json "${depField}" must not list ${key}; platform native packages belong strictly in "optionalDependencies"`,
        );
      }
    }
  }

  const rootOptDeps =
    rootPkg?.optionalDependencies && typeof rootPkg.optionalDependencies === "object"
      ? rootPkg.optionalDependencies
      : {};
  const nativeKeys = Object.keys(rootOptDeps).filter((k) => k.startsWith("@coreblow/native-"));

  for (const key of nativeKeys) {
    if (!CANONICAL_NATIVE_PACKAGE_SET.has(key)) {
      pushError(
        "NATIVE_SYNC",
        `Unknown native platform package in root optionalDependencies: ${key}`,
      );
    }
  }

  const expectedNativeVersion = cargoVersion || nativePkgVersion;
  if (nativeKeys.length > 0) {
    const missingPackages = CANONICAL_NATIVE_PACKAGES.filter(
      (pkg) => !Object.hasOwn(rootOptDeps, pkg),
    );
    if (missingPackages.length > 0) {
      pushError(
        "NATIVE_SYNC",
        `Root optionalDependencies is missing canonical native packages: ${missingPackages.join(", ")}`,
      );
    }

    for (const pkgName of CANONICAL_NATIVE_PACKAGES) {
      if (!Object.hasOwn(rootOptDeps, pkgName)) continue;
      const spec = String(rootOptDeps[pkgName] ?? "").trim();
      if (!semVerRegex.test(spec)) {
        pushError(
          "NATIVE_SYNC",
          `Root optionalDependencies["${pkgName}"] (${spec}) must be an exact pinned SemVer without ^ or ~ ranges`,
        );
      } else if (expectedNativeVersion && spec !== expectedNativeVersion) {
        pushError(
          "NATIVE_SYNC",
          `Root optionalDependencies["${pkgName}"] (${spec}) does not match native crate version (${expectedNativeVersion})`,
        );
      }
    }
  }

  // Also ensure packages/native does not carry stale unpublished optionalDependencies absent from root.
  const nativePkgOptDeps =
    nativePkg?.optionalDependencies && typeof nativePkg.optionalDependencies === "object"
      ? Object.keys(nativePkg.optionalDependencies).filter((k) => k.startsWith("@coreblow/native-"))
      : [];
  for (const key of nativePkgOptDeps) {
    if (!Object.hasOwn(rootOptDeps, key)) {
      pushError(
        "NATIVE_SYNC",
        `packages/native/package.json lists ${key} in optionalDependencies while root package.json does not (keep unpublished triples out until published to npm)`,
      );
    }
  }

  return nativeErrors;
}

export function runReleaseSyncCli() {
  const errors = [];

  function recordError(category, message) {
    errors.push(`[${category}] ${message}`);
  }

  // ─── 1. Version Alignment Check ──────────────────────────────────────

  const rootPkgPath = path.join(repoRoot, "package.json");
  let targetVersion = "";
  let parsedRootPkg = {};

  try {
    parsedRootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf-8"));
    targetVersion = parsedRootPkg.version;
    if (!targetVersion) {
      recordError("VERSION", "package.json does not define a 'version' field");
    } else if (!semVerRegex.test(targetVersion)) {
      recordError(
        "VERSION",
        `package.json version (${targetVersion}) is not a supported SemVer release or prerelease string`,
      );
    }
  } catch (err) {
    recordError("VERSION", `Failed to read package.json: ${err.message}`);
  }

  if (targetVersion) {
    // apps/desktop/package.json
    const desktopPkgPath = path.join(repoRoot, "apps/desktop/package.json");
    try {
      const desktopPkg = JSON.parse(fs.readFileSync(desktopPkgPath, "utf-8"));
      if (desktopPkg.version !== targetVersion) {
        recordError(
          "VERSION",
          `apps/desktop/package.json version (${desktopPkg.version}) does not match root (${targetVersion})`,
        );
      }
    } catch (err) {
      recordError("VERSION", `Failed to read apps/desktop/package.json: ${err.message}`);
    }

    // ui/package.json
    const uiPkgPath = path.join(repoRoot, "ui/package.json");
    try {
      const uiPkg = JSON.parse(fs.readFileSync(uiPkgPath, "utf-8"));
      if (uiPkg.version !== targetVersion) {
        recordError(
          "VERSION",
          `ui/package.json version (${uiPkg.version}) does not match root (${targetVersion})`,
        );
      }
    } catch (err) {
      recordError("VERSION", `Failed to read ui/package.json: ${err.message}`);
    }

    // apps/desktop/src/components/StatusBar.tsx
    const statusBarPath = path.join(repoRoot, "apps/desktop/src/components/StatusBar.tsx");
    try {
      const statusBarContent = fs.readFileSync(statusBarPath, "utf-8");
      const match = statusBarContent.match(/version\s*=\s*"v([^"]+)"/);
      if (!match) {
        recordError(
          "VERSION",
          "apps/desktop/src/components/StatusBar.tsx missing default version assignment",
        );
      } else if (match[1] !== targetVersion) {
        recordError(
          "VERSION",
          `apps/desktop/src/components/StatusBar.tsx version (v${match[1]}) does not match root (${targetVersion})`,
        );
      }
    } catch (err) {
      recordError(
        "VERSION",
        `Failed to read apps/desktop/src/components/StatusBar.tsx: ${err.message}`,
      );
    }

    // apps/desktop/src/components/SettingsModal.tsx
    const settingsModalPath = path.join(repoRoot, "apps/desktop/src/components/SettingsModal.tsx");
    try {
      const settingsModalContent = fs.readFileSync(settingsModalPath, "utf-8");
      const match = settingsModalContent.match(
        /Version\s+([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[a-zA-Z0-9.]+)?)\s+\((?:Release|Pre-release)\)/,
      );
      if (!match) {
        recordError(
          "VERSION",
          "apps/desktop/src/components/SettingsModal.tsx missing Version (Release/Pre-release) text",
        );
      } else if (match[1] !== targetVersion) {
        recordError(
          "VERSION",
          `apps/desktop/src/components/SettingsModal.tsx version (${match[1]}) does not match root (${targetVersion})`,
        );
      }
    } catch (err) {
      recordError(
        "VERSION",
        `Failed to read apps/desktop/src/components/SettingsModal.tsx: ${err.message}`,
      );
    }

    // scripts/install.sh
    const installShPath = path.join(repoRoot, "scripts/install.sh");
    try {
      const installContent = fs.readFileSync(installShPath, "utf-8");
      const match = installContent.match(/COREBLOW_VERSION="\$\{COREBLOW_VERSION:-([^"}]+)\}"/);
      if (!match) {
        recordError("VERSION", "scripts/install.sh missing COREBLOW_VERSION default assignment");
      } else if (match[1] !== targetVersion) {
        recordError(
          "VERSION",
          `scripts/install.sh COREBLOW_VERSION default (${match[1]}) does not match root (${targetVersion})`,
        );
      }
    } catch (err) {
      recordError("VERSION", `Failed to read scripts/install.sh: ${err.message}`);
    }

    // src/config/schema.base.generated.ts
    const schemaGeneratedPath = path.join(repoRoot, "src/config/schema.base.generated.ts");
    try {
      const schemaContent = fs.readFileSync(schemaGeneratedPath, "utf-8");
      const match = schemaContent.match(/\bversion:\s*"([^"]+)"/);
      if (!match) {
        recordError(
          "VERSION",
          "src/config/schema.base.generated.ts missing GENERATED_BASE_CONFIG_SCHEMA version field",
        );
      } else if (match[1] !== targetVersion) {
        recordError(
          "VERSION",
          `src/config/schema.base.generated.ts version (${match[1]}) does not match root (${targetVersion}). Run: pnpm build:config-schema`,
        );
      }
    } catch (err) {
      recordError("VERSION", `Failed to read src/config/schema.base.generated.ts: ${err.message}`);
    }

    // CHANGELOG.md
    const changelogPath = path.join(repoRoot, "CHANGELOG.md");
    try {
      const changelogContent = fs.readFileSync(changelogPath, "utf-8");
      const escapedVersion = targetVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const headingRegex = new RegExp(`^##\\s+\\[${escapedVersion}\\]`, "m");
      if (!headingRegex.test(changelogContent)) {
        recordError("VERSION", `CHANGELOG.md does not contain heading for ## [${targetVersion}]`);
      }
    } catch (err) {
      recordError("VERSION", `Failed to read CHANGELOG.md: ${err.message}`);
    }
  }

  // ─── 2. Personal Filesystem Path Check ───────────────────────────────

  const personalPathRegex = /\/Users\/[a-zA-Z0-9_-]+/;

  function checkFileForPersonalPaths(filePath) {
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (personalPathRegex.test(lines[i])) {
          const relPath = path.relative(repoRoot, filePath);
          recordError(
            "PERSONAL_PATH",
            `${relPath}:${i + 1} contains hardcoded personal filesystem path`,
          );
        }
      }
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "EISDIR") {
        recordError("PERSONAL_PATH", `Failed reading ${filePath}: ${err.message}`);
      }
    }
  }

  function scanDirForPersonalPaths(dirPath) {
    if (!fs.existsSync(dirPath)) return;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        scanDirForPersonalPaths(fullPath);
      } else if (entry.isFile()) {
        checkFileForPersonalPaths(fullPath);
      }
    }
  }

  // Scan package.json, scripts/, apps/desktop/build/
  checkFileForPersonalPaths(rootPkgPath);
  scanDirForPersonalPaths(path.join(repoRoot, "scripts"));
  scanDirForPersonalPaths(path.join(repoRoot, "apps/desktop/build"));

  // ─── 3. Forbidden Third-Party Brand Strings ──────────────────────────

  const forbiddenBrands = [
    "openclaw",
    "clawhub",
    "hermes",
    "langchain",
    "autogen",
    "crewai",
    "eliza",
  ];

  const brandCheckFiles = [
    "package.json",
    "README.md",
    "docs/ARCHITECTURE.md",
    "apps/desktop/electron-builder.json",
  ];

  for (const relFile of brandCheckFiles) {
    const fullPath = path.join(repoRoot, relFile);
    if (!fs.existsSync(fullPath)) {
      recordError("BRAND", `Required file ${relFile} does not exist for brand check`);
      continue;
    }
    const content = fs.readFileSync(fullPath, "utf-8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const lineLower = lines[i].toLowerCase();
      for (const brand of forbiddenBrands) {
        if (lineLower.includes(brand)) {
          recordError(
            "BRAND",
            `${relFile}:${i + 1} contains forbidden third-party brand "${brand}": "${lines[i].trim()}"`,
          );
        }
      }
    }
  }

  // ─── 4. Required Release Assets ──────────────────────────────────────

  const requiredAssets = ["apps/desktop/build/entitlements.mac.plist", "coreblow.mjs"];

  for (const relAsset of requiredAssets) {
    const fullAssetPath = path.join(repoRoot, relAsset);
    if (!fs.existsSync(fullAssetPath)) {
      recordError("ASSETS", `Missing required release asset: ${relAsset}`);
    }
  }

  // ─── 5. Excluded Extension Import Regression Guard ────────────────────

  try {
    const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf-8"));
    const excludedExtensionDirs = new Set();
    if (Array.isArray(rootPkg.files)) {
      for (const pattern of rootPkg.files) {
        if (typeof pattern !== "string") continue;
        const match = pattern.match(/^!extensions\/([^/*]+)\/\*\*$/);
        if (match?.[1]) {
          excludedExtensionDirs.add(match[1]);
        }
      }
    }

    const skippedDirNames = new Set([
      "node_modules",
      "dist",
      "__tests__",
      "test-fixtures",
      "test-support",
      "test-utils",
      "test-helpers",
    ]);
    const testFilePattern = /\.(test|spec|test-support|test-helpers|test-harness|e2e)\./;
    const importPattern =
      /(?:from\s+["']|import\s*\(\s*["']|import\s+["']|require\s*\(\s*["'])([^"']*extensions\/([^/"']+)\/[^"']*)["']/g;

    const scanNonTestSrcFiles = (dirPath) => {
      if (!fs.existsSync(dirPath)) return;
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || skippedDirNames.has(entry.name)) continue;
        const fullPath = path.join(dirPath, entry.name);
        const relPath = path.relative(repoRoot, fullPath).replace(/\\/g, "/");
        if (entry.isDirectory()) {
          if (relPath === "src/channels/plugins/contracts") continue;
          scanNonTestSrcFiles(fullPath);
          continue;
        }
        if (!/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) continue;
        if (testFilePattern.test(entry.name) || entry.name.endsWith("-test-helpers.ts")) continue;

        const content = fs.readFileSync(fullPath, "utf-8");
        importPattern.lastIndex = 0;
        let match;
        while ((match = importPattern.exec(content)) !== null) {
          const importSpecifier = match[1];
          const extName = match[2];
          if (!excludedExtensionDirs.has(extName)) continue;
          const lineNumber = content.slice(0, match.index).split("\n").length;
          recordError(
            "PACKAGING_BOUNDARY",
            `${relPath}:${lineNumber} imports npm-excluded extension "${extName}" (${importSpecifier})`,
          );
        }
      }
    };

    scanNonTestSrcFiles(path.join(repoRoot, "src"));
    scanNonTestSrcFiles(path.join(repoRoot, "packages"));
  } catch (err) {
    recordError("PACKAGING_BOUNDARY", `Failed excluded-extension import scan: ${err.message}`);
  }

  // ─── 6. Rust Native Crate, Platform OptionalDeps & Tauri Sync ────────

  try {
    const cargoTomlPath = path.join(repoRoot, "Cargo.toml");
    const nativePkgPath = path.join(repoRoot, "packages/native/package.json");
    const tauriCargoPath = path.join(repoRoot, "apps/desktop/src-tauri/Cargo.toml");
    const tauriConfPath = path.join(repoRoot, "apps/desktop/src-tauri/tauri.conf.json");

    const cargoTomlContent = fs.existsSync(cargoTomlPath)
      ? fs.readFileSync(cargoTomlPath, "utf-8")
      : "";
    const nativePkg = fs.existsSync(nativePkgPath)
      ? JSON.parse(fs.readFileSync(nativePkgPath, "utf-8"))
      : {};
    const tauriCargoTomlContent = fs.existsSync(tauriCargoPath)
      ? fs.readFileSync(tauriCargoPath, "utf-8")
      : undefined;
    const tauriConf = fs.existsSync(tauriConfPath)
      ? JSON.parse(fs.readFileSync(tauriConfPath, "utf-8"))
      : undefined;

    for (const nativeErr of validateNativeReleaseSync({
      rootPkg: parsedRootPkg,
      nativePkg,
      cargoTomlContent,
      tauriCargoTomlContent,
      tauriConf,
      targetVersion,
    })) {
      errors.push(nativeErr);
    }
  } catch (err) {
    recordError("NATIVE_SYNC", `Failed native release-sync validation: ${err.message}`);
  }

  // ─── Result Reporting ────────────────────────────────────────────────

  if (errors.length > 0) {
    console.error(
      `\x1b[31mRelease-sync contract check failed with ${errors.length} error(s):\x1b[0m\n`,
    );
    for (const err of errors) {
      console.error(`  ✖ ${err}`);
    }
    console.error("");
    process.exit(1);
  } else {
    console.log(
      `\x1b[32m✓ Release-sync contract verified for CoreBlow v${targetVersion} (versions, paths, brand sovereignty, release assets)\x1b[0m`,
    );
    process.exit(0);
  }
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runReleaseSyncCli();
}
