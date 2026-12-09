#!/usr/bin/env node

/**
 * CoreBlow — Bootstrap & OIDC Publish Tooling for @coreblow/native-<triple>
 *
 * Validates all 8 staged platform packages, resolves and enforces npm dist-tag
 * guards, idempotently skips already-published versions, and publishes in
 * deterministic order. Defaults to `--dry-run` unless `--execute` is passed.
 *
 * Pure Node ESM, zero external dependencies.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANONICAL_NATIVE_PACKAGES,
  NATIVE_TARGETS,
  SEMVER_RELEASE_RE,
} from "./stage-native-npm-packages.mjs";

export const CANONICAL_NATIVE_TRIPLES = Object.freeze(Object.keys(NATIVE_TARGETS).toSorted());

const PRERELEASE_SUFFIX_RE = /-(?:alpha|beta|rc)\.(?:0|[1-9][0-9]*)$/;
const NEXT_PRERELEASE_SUFFIX_RE = /-(?:alpha|rc)\.(?:0|[1-9][0-9]*)$/;

function arraysEqual(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      return false;
    }
  }
  return true;
}

function assertNonEmptyRegularFile(filePath, label, errors) {
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing ${label}: ${filePath}`);
    return false;
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    errors.push(`Expected ${label} to be a regular file: ${filePath}`);
    return false;
  }
  if (stat.size <= 0) {
    errors.push(`Expected ${label} to be non-empty: ${filePath}`);
    return false;
  }
  return true;
}

/**
 * Resolves the canonical npm dist-tag for a CoreBlow SemVer string.
 * Mirrors `.github/workflows/coreblow-npm-release.yml`:
 *   - `-beta.<n>` -> `beta`
 *   - `-alpha.<n>` / `-rc.<n>` -> `next`
 *   - stable `<maj>.<min>.<pat>` -> `latest`
 */
export function resolveNativeDistTag(version) {
  if (typeof version !== "string" || !SEMVER_RELEASE_RE.test(version)) {
    throw new Error(`Invalid SemVer release version: "${String(version)}"`);
  }
  if (version.includes("-beta.")) {
    return "beta";
  }
  if (NEXT_PRERELEASE_SUFFIX_RE.test(version)) {
    return "next";
  }
  return "latest";
}

/**
 * Enforces release dist-tag safety guards matching `.github/workflows/coreblow-npm-release.yml`.
 */
export function assertNativeDistTagGuard(version, distTag) {
  if (typeof version !== "string" || !SEMVER_RELEASE_RE.test(version)) {
    throw new Error(`Invalid SemVer release version: "${String(version)}"`);
  }
  if (typeof distTag !== "string" || distTag.trim().length === 0) {
    throw new Error(`npm dist-tag must be a non-empty string for version ${version}`);
  }
  const normalizedTag = distTag.trim();
  if (PRERELEASE_SUFFIX_RE.test(version) && normalizedTag === "latest") {
    throw new Error(`Refusing to publish prerelease version ${version} to dist-tag "latest"`);
  }
  if (version.includes("-beta.") && normalizedTag !== "beta") {
    throw new Error(
      `Beta prerelease version ${version} must publish strictly to dist-tag "beta" (got "${normalizedTag}")`,
    );
  }
  return normalizedTag;
}

/**
 * Builds the exact sorted 8-key `optionalDependencies` map for root `package.json`.
 */
export function buildRootOptionalDependenciesSnippet(version) {
  if (typeof version !== "string" || !SEMVER_RELEASE_RE.test(version)) {
    throw new Error(`Invalid exact SemVer version for optionalDependencies: "${String(version)}"`);
  }
  const snippet = {};
  for (const pkgName of CANONICAL_NATIVE_PACKAGES) {
    snippet[pkgName] = version;
  }
  return snippet;
}

/**
 * Validates that `stagingRoot` contains all 8 canonical `@coreblow/native-<triple>`
 * package directories with valid manifests, matching SemVer version, strict `libc`
 * rules, `.node` addon binary, and `coreblow-execd(.exe)` sidecar binary.
 */
export function validateStagedNativePackages(stagingRoot) {
  if (typeof stagingRoot !== "string" || stagingRoot.trim().length === 0) {
    throw new Error("stagingRoot must be a non-empty directory path");
  }

  const resolvedRoot = path.resolve(stagingRoot);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Staging root directory does not exist: ${resolvedRoot}`);
  }

  const errors = [];
  const packages = [];
  const versionsByTriple = new Map();

  for (const triple of CANONICAL_NATIVE_TRIPLES) {
    const target = NATIVE_TARGETS[triple];
    const expectedName = `@coreblow/native-${triple}`;
    const expectedNodeFile = `coreblow-native.${triple}.node`;
    const expectedExecdFile = `coreblow-execd${target.exeExt}`;
    const pkgDir = path.join(resolvedRoot, triple);

    if (!fs.existsSync(pkgDir) || !fs.statSync(pkgDir).isDirectory()) {
      errors.push(`Missing staged platform directory for ${expectedName}: ${triple}/`);
      continue;
    }

    const pkgJsonPath = path.join(pkgDir, "package.json");
    let manifest = null;
    if (!fs.existsSync(pkgJsonPath) || !fs.statSync(pkgJsonPath).isFile()) {
      errors.push(`Missing package.json for ${expectedName}: ${triple}/package.json`);
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          errors.push(`Invalid package.json for ${expectedName}: expected JSON object`);
        } else {
          manifest = parsed;
        }
      } catch (err) {
        errors.push(`Failed to parse ${triple}/package.json: ${err.message}`);
      }
    }

    if (manifest) {
      if (manifest.name !== expectedName) {
        errors.push(
          `${triple}/package.json name mismatch: expected "${expectedName}", got "${String(manifest.name)}"`,
        );
      }

      if (typeof manifest.version !== "string" || !SEMVER_RELEASE_RE.test(manifest.version)) {
        errors.push(
          `${triple}/package.json has invalid SemVer version: "${String(manifest.version)}"`,
        );
      } else {
        const triplesForVersion = versionsByTriple.get(manifest.version) ?? [];
        triplesForVersion.push(triple);
        versionsByTriple.set(manifest.version, triplesForVersion);
      }

      if (!arraysEqual(manifest.os, target.os)) {
        errors.push(
          `${triple}/package.json "os" mismatch: expected ${JSON.stringify(target.os)}, got ${JSON.stringify(manifest.os)}`,
        );
      }

      if (!arraysEqual(manifest.cpu, target.cpu)) {
        errors.push(
          `${triple}/package.json "cpu" mismatch: expected ${JSON.stringify(target.cpu)}, got ${JSON.stringify(manifest.cpu)}`,
        );
      }

      if (Array.isArray(target.libc)) {
        if (!arraysEqual(manifest.libc, target.libc)) {
          errors.push(
            `${triple}/package.json "libc" rule violation: expected ${JSON.stringify(target.libc)}, got ${JSON.stringify(manifest.libc)}`,
          );
        }
      } else if (Object.hasOwn(manifest, "libc")) {
        errors.push(
          `${triple}/package.json "libc" rule violation: "libc" must be omitted for ${triple} (got ${JSON.stringify(manifest.libc)})`,
        );
      }

      if (manifest.main !== expectedNodeFile) {
        errors.push(
          `${triple}/package.json "main" mismatch: expected "${expectedNodeFile}", got "${String(manifest.main)}"`,
        );
      }

      if (
        !Array.isArray(manifest.files) ||
        !manifest.files.includes(expectedNodeFile) ||
        !manifest.files.includes(expectedExecdFile)
      ) {
        errors.push(
          `${triple}/package.json "files" must include "${expectedNodeFile}" and "${expectedExecdFile}"`,
        );
      }
    }

    assertNonEmptyRegularFile(
      path.join(pkgDir, expectedNodeFile),
      `${triple} .node addon (${expectedNodeFile})`,
      errors,
    );
    assertNonEmptyRegularFile(
      path.join(pkgDir, expectedExecdFile),
      `${triple} execd sidecar (${expectedExecdFile})`,
      errors,
    );

    if (manifest && typeof manifest.version === "string") {
      packages.push({
        triple,
        name: expectedName,
        version: manifest.version,
        dir: pkgDir,
        manifest,
        nodeFile: expectedNodeFile,
        execdFile: expectedExecdFile,
      });
    }
  }

  if (versionsByTriple.size > 1) {
    const summary = [...versionsByTriple.entries()]
      .map(([ver, triples]) => `${ver} (${triples.join(", ")})`)
      .join("; ");
    errors.push(`Version mismatch across staged native packages: ${summary}`);
  }

  if (errors.length > 0) {
    throw new Error(
      `Staged native package validation failed with ${errors.length} error(s):\n${errors
        .map((err) => `  - ${err}`)
        .join("\n")}`,
    );
  }

  const [version] = versionsByTriple.keys();
  return {
    version,
    packages,
  };
}

function defaultExecNpm(args, options = {}) {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npmBin, args, {
    cwd: options.cwd,
    encoding: "utf-8",
    env: options.env ?? process.env,
  });
  if (result.error) {
    throw new Error(`Failed to execute ${npmBin} ${args.join(" ")}: ${result.error.message}`);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/**
 * Validates all 8 staged packages and publishes each unpublished package in
 * deterministic order. Defaults to dry-run safety unless `execute: true`.
 */
export function publishStagedNativePackages({
  stagingRoot,
  execute = false,
  provenance = false,
  tag,
  execNpm = defaultExecNpm,
  log = console.log,
}) {
  const { version, packages } = validateStagedNativePackages(stagingRoot);
  const distTag = assertNativeDistTagGuard(version, tag ?? resolveNativeDistTag(version));
  const dryRun = execute !== true;
  const results = [];

  log(
    `Validated ${packages.length}/${CANONICAL_NATIVE_TRIPLES.length} staged native packages for v${version} (dist-tag: "${distTag}", mode: ${dryRun ? "dry-run" : "execute"}, provenance: ${provenance ? "enabled" : "disabled"})`,
  );

  for (const pkg of packages) {
    const spec = `${pkg.name}@${pkg.version}`;
    const viewResult = execNpm(["view", spec, "version"], { cwd: pkg.dir });
    if (viewResult.status === 0 && viewResult.stdout.trim() === pkg.version) {
      log(`[skip] ${spec} is already published on npm`);
      results.push({
        triple: pkg.triple,
        name: pkg.name,
        version: pkg.version,
        distTag,
        dryRun,
        provenance,
        action: "skipped",
      });
      continue;
    }

    const publishArgs = ["publish", "--access", "public", "--tag", distTag];
    if (provenance) {
      publishArgs.push("--provenance");
    }
    if (dryRun) {
      publishArgs.push("--dry-run");
    }

    log(`[${dryRun ? "dry-run" : "publish"}] ${spec} -> npm ${publishArgs.join(" ")}`);
    const publishResult = execNpm(publishArgs, { cwd: pkg.dir });
    if (publishResult.status !== 0) {
      const detail = (publishResult.stderr || publishResult.stdout || "").trim();
      throw new Error(
        `npm ${publishArgs.join(" ")} failed for ${spec} (exit ${publishResult.status})${detail ? `:\n${detail}` : ""}`,
      );
    }

    results.push({
      triple: pkg.triple,
      name: pkg.name,
      version: pkg.version,
      distTag,
      dryRun,
      provenance,
      action: dryRun ? "dry-run" : "published",
      args: publishArgs,
    });
  }

  return {
    version,
    distTag,
    dryRun,
    provenance,
    results,
    optionalDependencies: buildRootOptionalDependenciesSnippet(version),
  };
}

export function parseCliArgs(argv) {
  const parsed = {
    stagingDir: null,
    dryRun: false,
    execute: false,
    provenance: false,
    tag: null,
    printRootOptionalDeps: false,
    version: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--dry-run":
        parsed.dryRun = true;
        break;
      case "--execute":
        parsed.execute = true;
        break;
      case "--provenance":
        parsed.provenance = true;
        break;
      case "--print-root-optional-deps":
        parsed.printRootOptionalDeps = true;
        break;
      case "--staging-dir":
      case "--tag":
      case "--version": {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error(`Missing value for flag ${arg}`);
        }
        if (arg === "--staging-dir") {
          parsed.stagingDir = value;
        } else if (arg === "--tag") {
          parsed.tag = value;
        } else if (arg === "--version") {
          parsed.version = value;
        }
        i++;
        break;
      }
      default:
        throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (parsed.dryRun && parsed.execute) {
    throw new Error("Cannot pass both --dry-run and --execute");
  }

  return parsed;
}

function formatOptionalDependenciesBlock(optionalDependencies) {
  return JSON.stringify({ optionalDependencies }, null, 2);
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const args = parseCliArgs(process.argv.slice(2));

    if (!args.stagingDir && args.printRootOptionalDeps && args.version) {
      const snippet = buildRootOptionalDependenciesSnippet(args.version);
      console.log(formatOptionalDependenciesBlock(snippet));
      process.exit(0);
    }

    if (!args.stagingDir) {
      console.error(
        "Usage: node scripts/publish-native-packages.mjs --staging-dir <dir> [--dry-run | --execute] [--provenance] [--tag <tag>] [--print-root-optional-deps]",
      );
      process.exit(1);
    }

    const summary = publishStagedNativePackages({
      stagingRoot: args.stagingDir,
      execute: args.execute,
      provenance: args.provenance,
      tag: args.tag ?? undefined,
    });

    const publishedCount = summary.results.filter((r) => r.action === "published").length;
    const dryRunCount = summary.results.filter((r) => r.action === "dry-run").length;
    const skippedCount = summary.results.filter((r) => r.action === "skipped").length;

    console.log(
      `Summary (${summary.dryRun ? "DRY-RUN" : "EXECUTED"}): published=${publishedCount}, dryRun=${dryRunCount}, skipped=${skippedCount}`,
    );

    if (args.printRootOptionalDeps) {
      console.log("\nRoot package.json optionalDependencies snippet:");
      console.log(formatOptionalDependenciesBlock(summary.optionalDependencies));
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
