import type { Command } from "commander";
import { defaultRuntime } from "../runtime.js";
import { formatDocsLink } from "../terminal/links.js";
import { theme } from "../terminal/theme.js";

/**
 * Registers the `coreblow pause` Emergency Stop CLI command.
 */
export function registerPauseCli(program: Command): void {
  program
    .command("pause")
    .description("Trigger global Emergency Stop to pause autonomous agent execution")
    .option("-r, --reason <reason>", "Operator reason for pausing execution")
    .option("--json", "Output as JSON", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/security/emergency-stop", "docs.coreblow.com/security/emergency-stop")}\n`,
    )
    .action(async (opts: { reason?: string; json?: boolean }) => {
      const { getEmergencyStopController } = await import("../security/emergency-stop.js");
      const reason = opts.reason?.trim() || undefined;
      const state = getEmergencyStopController().pause(reason);
      if (opts.json) {
        defaultRuntime.writeJson(state);
        return;
      }
      defaultRuntime.log(
        `Emergency Stop active: agent execution paused (${state.reason ?? "operator request"}).`,
      );
    });
}

/**
 * Registers the `coreblow resume` Emergency Stop CLI command.
 */
export function registerResumeCli(program: Command): void {
  program
    .command("resume")
    .description("Clear Emergency Stop and resume autonomous agent execution")
    .option("--json", "Output as JSON", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/security/emergency-stop", "docs.coreblow.com/security/emergency-stop")}\n`,
    )
    .action(async (opts: { json?: boolean }) => {
      const { getEmergencyStopController } = await import("../security/emergency-stop.js");
      const state = getEmergencyStopController().resume();
      if (opts.json) {
        defaultRuntime.writeJson(state);
        return;
      }
      defaultRuntime.log("Emergency Stop cleared: agent execution resumed.");
    });
}
