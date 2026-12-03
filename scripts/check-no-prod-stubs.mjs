#!/usr/bin/env node
/**
 * Gate: forbids dead empty-path stubs and deprecated config-io imports in production code.
 * Exit codes:
 *   0 = pass (no violations)
 *   1 = violation found
 *   2 = script/usage error
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".build"]);
const TEST_FILE_RE = /\.(?:test|spec)\.[^.]+$/i;

const DEAD_STUB_PATTERNS = [
  { label: "dead stub marker (`// Stub functions`)", re: /\/\/\s*Stub functions\b/ },
  { label: "dead stub marker (`// STUB:`)", re: /\/\/\s*STUB:/ },
  {
    label: 'dead unimplemented throw (`throw new Error("Not implemented")`)',
    re: /throw\s+new\s+Error\(\s*(?:"Not implemented"|'Not implemented')\s*\)/,
  },
];

const IMPORT_SPEC_RE =
  /(?:import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|export\s+(?:type\s+)?[\s\S]*?\s+from\s+|import\s*\(|require\s*\()\s*["']([^"']+)["']/g;

function stripKnownExtension(targetPath) {
  return targetPath.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/i, "");
}

function collectProdFiles(dir, stubsRoot, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Failed to read directory ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (fullPath === stubsRoot || fullPath.startsWith(`${stubsRoot}${path.sep}`)) {
      continue;
    }
    if (entry.isDirectory()) {
      collectProdFiles(fullPath, stubsRoot, out);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (!EXTS.has(path.extname(entry.name))) {
      continue;
    }
    if (TEST_FILE_RE.test(entry.name)) {
      continue;
    }
    out.push(fullPath);
  }
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function main() {
  const args = process.argv.slice(2);
  let repoRoot = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--root") {
      const next = args[i + 1];
      if (!next) {
        console.error("Usage error: --root requires a directory path");
        return 2;
      }
      repoRoot = path.resolve(next);
      i += 1;
    } else {
      console.error(`Usage error: unknown argument "${arg}"`);
      return 2;
    }
  }

  const srcRoot = path.resolve(repoRoot, "src");
  const stubsRoot = path.resolve(srcRoot, "stubs");
  const forbiddenConfigIoBase = path.resolve(srcRoot, "config", "config-io");

  if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) {
    console.error(`Usage error: missing src directory at ${srcRoot}`);
    return 2;
  }

  const files = [];
  collectProdFiles(srcRoot, stubsRoot, files);
  const violations = [];

  for (const filePath of files) {
    let text;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      console.error(
        `Usage error: cannot read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 2;
    }

    const relPath = path.relative(repoRoot, filePath);
    const fileDir = path.dirname(filePath);

    // 1. Check for imports targeting src/config/config-io
    IMPORT_SPEC_RE.lastIndex = 0;
    for (let match = IMPORT_SPEC_RE.exec(text); match !== null; match = IMPORT_SPEC_RE.exec(text)) {
      const spec = match[1] ?? "";
      if (!spec.includes("config-io")) {
        continue;
      }
      let targetsDeprecatedConfigIo = false;
      if (spec.startsWith(".")) {
        const resolvedBase = stripKnownExtension(path.resolve(fileDir, spec));
        targetsDeprecatedConfigIo = resolvedBase === forbiddenConfigIoBase;
      } else if (
        stripKnownExtension(spec) === "src/config/config-io" ||
        stripKnownExtension(spec).endsWith("/src/config/config-io")
      ) {
        targetsDeprecatedConfigIo = true;
      }
      if (targetsDeprecatedConfigIo) {
        const line = lineNumberAt(text, match.index);
        violations.push(
          `${relPath}:${line} forbidden import of deprecated src/config/config-io ("${spec}")`,
        );
      }
    }

    // 2. Check explicit dead-stub markers line-by-line
    const lines = text.split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx] ?? "";
      for (const pattern of DEAD_STUB_PATTERNS) {
        if (pattern.re.test(lineText)) {
          violations.push(`${relPath}:${idx + 1} ${pattern.label}`);
        }
      }
    }
  }

  if (violations.length > 0) {
    console.error(`check-no-prod-stubs: FAILED (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    return 1;
  }

  console.log(`check-no-prod-stubs: passed (${files.length} production files scanned)`);
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(
    `check-no-prod-stubs error: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exitCode = 2;
}
