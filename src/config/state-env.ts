import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { resolveStateDir } from "./paths.js";
import type { CoreBlowConfig } from "./types.js";

/**
 * Parses KEY=VALUE entries from a CoreBlow-managed `.env` file.
 */
export function readCoreBlowStateEnvFile(
  stateDir: string = resolveStateDir(),
): Record<string, string> {
  const envPath = path.join(stateDir, ".env");
  if (!fs.existsSync(envPath)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(envPath, "utf8");
    const parsed: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) {
        continue;
      }
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      if (key && val) {
        parsed[key] = val;
      }
    }
    return parsed;
  } catch {
    return {};
  }
}

/**
 * Resolves provider environment variables strictly scoped to CoreBlow's own
 * configuration (`~/.coreblow/.env` and `coreblow.json` `env.vars`) by default,
 * preventing ambient host shell exports (e.g. `.zshrc` keys for other tools)
 * from making unconfigured providers appear active on a clean install.
 *
 * Explicit caller `env` overrides or `COREBLOW_IMPORT_SHELL_ENV=1` opt into
 * shell environment inheritance when desired (CI, containers, tests).
 */
export function resolveCoreBlowScopedEnv(params?: {
  explicitEnv?: NodeJS.ProcessEnv;
  cfg?: CoreBlowConfig;
  stateDir?: string;
}): NodeJS.ProcessEnv {
  if (params?.explicitEnv !== undefined) {
    return params.explicitEnv;
  }
  if (process.env.COREBLOW_IMPORT_SHELL_ENV === "1") {
    return process.env;
  }
  const scoped: NodeJS.ProcessEnv = {};
  const fromFile = readCoreBlowStateEnvFile(params?.stateDir);
  for (const [k, v] of Object.entries(fromFile)) {
    scoped[k] = v;
  }
  const cfgVars = params?.cfg?.env?.vars;
  if (cfgVars && typeof cfgVars === "object") {
    for (const [k, v] of Object.entries(cfgVars)) {
      if (typeof v === "string" && v.trim()) {
        scoped[k] = v.trim();
      }
    }
  }
  return scoped;
}
