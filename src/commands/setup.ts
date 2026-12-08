import fs from "node:fs/promises";
import JSON5 from "json5";
import { z } from "zod";
import { DEFAULT_AGENT_WORKSPACE_DIR, ensureAgentWorkspace } from "../agents/workspace.js";
import { type CoreBlowConfig, createConfigIO, writeConfigFile } from "../config/config.js";
import { formatConfigPath, logConfigUpdated } from "../config/logging.js";
import { resolveSessionTranscriptsDir } from "../config/sessions.js";
import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import { safeParseWithSchema } from "../utils/zod-parse.js";

const JsonRecordSchema = z.record(z.string(), z.unknown());

async function readConfigFileRaw(configPath: string): Promise<{
  exists: boolean;
  parsed: CoreBlowConfig;
}> {
  try {
    const raw = await fs.readFile(configPath, "utf-8");
    const parsed = safeParseWithSchema(JsonRecordSchema, JSON5.parse(raw));
    return { exists: true, parsed: (parsed ?? {}) as CoreBlowConfig };
  } catch {
    return { exists: false, parsed: {} };
  }
}

export async function setupCommand(
  opts?: { workspace?: string; interactive?: boolean },
  runtime: RuntimeEnv = defaultRuntime,
) {
  const desiredWorkspace =
    typeof opts?.workspace === "string" && opts.workspace.trim()
      ? opts.workspace.trim()
      : undefined;

  const io = createConfigIO();
  const configPath = io.configPath;
  const existingRaw = await readConfigFileRaw(configPath);
  const cfg = existingRaw.parsed;
  const defaults = cfg.agents?.defaults ?? {};

  const workspace = desiredWorkspace ?? defaults.workspace ?? DEFAULT_AGENT_WORKSPACE_DIR;

  const next: CoreBlowConfig = {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...defaults,
        workspace,
      },
    },
    gateway: {
      ...cfg.gateway,
      mode: cfg.gateway?.mode ?? "local",
    },
  };

  const shouldLaunchInteractiveWizard =
    opts?.interactive === true ||
    (opts?.interactive !== false &&
      !desiredWorkspace &&
      Boolean(process.stdin.isTTY) &&
      Boolean(process.stdout.isTTY) &&
      !process.env.VITEST &&
      process.env.CI !== "true");

  if (
    !existingRaw.exists ||
    defaults.workspace !== workspace ||
    cfg.gateway?.mode !== next.gateway?.mode
  ) {
    await writeConfigFile(next);
    if (!shouldLaunchInteractiveWizard) {
      if (!existingRaw.exists) {
        runtime.log(`Wrote ${formatConfigPath(configPath)}`);
      } else {
        const updates: string[] = [];
        if (defaults.workspace !== workspace) {
          updates.push("set agents.defaults.workspace");
        }
        if (cfg.gateway?.mode !== next.gateway?.mode) {
          updates.push("set gateway.mode");
        }
        const suffix = updates.length > 0 ? `(${updates.join(", ")})` : undefined;
        logConfigUpdated(runtime, { path: configPath, suffix });
      }
    }
  } else if (!shouldLaunchInteractiveWizard) {
    runtime.log(`Config OK: ${formatConfigPath(configPath)}`);
  }

  const ws = await ensureAgentWorkspace({
    dir: workspace,
    ensureBootstrapFiles: !next.agents?.defaults?.skipBootstrap,
  });
  if (!shouldLaunchInteractiveWizard) {
    runtime.log(`Workspace OK: ${shortenHomePath(ws.dir)}`);
  }

  const sessionsDir = resolveSessionTranscriptsDir();
  await fs.mkdir(sessionsDir, { recursive: true });
  if (!shouldLaunchInteractiveWizard) {
    runtime.log(`Sessions OK: ${shortenHomePath(sessionsDir)}`);
  }

  if (shouldLaunchInteractiveWizard) {
    const { runInteractiveSetupWizard } = await import("../tui/ink/run-setup-wizard.js");
    const outcome = await runInteractiveSetupWizard();
    if (outcome.action === "completed") {
      if (outcome.setup.provider === "blank") {
        runtime.log(
          "✓ Setup complete (Blank Slate defaults saved). Run: coreblow",
        );
      } else {
        runtime.log(
          `✓ Setup complete: ${outcome.setup.provider}${outcome.setup.model ? ` (${outcome.setup.model})` : ""}. Run: coreblow`,
        );
      }
    } else {
      runtime.log("Setup cancelled. Existing settings were left unchanged.");
    }
  }
}
