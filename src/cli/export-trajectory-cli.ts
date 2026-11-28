import type { Command } from "commander";
import { defaultRuntime } from "../runtime.js";
import { formatDocsLink } from "../terminal/links.js";
import { theme } from "../terminal/theme.js";

/**
 * Registers the `coreblow export-trajectory` CLI command for session trajectory bundle exports.
 */
export function registerExportTrajectoryCli(program: Command): void {
  program
    .command("export-trajectory")
    .description("Export a signed session execution trajectory bundle")
    .option("--session-key <key>", "Target session key to export")
    .option("--agent <id>", "Override target agent id")
    .option("--store <path>", "Explicit session store path")
    .option("-o, --output <path>", "Output bundle path")
    .option("--workspace <dir>", "Workspace directory for relative trajectory resolution")
    .option("--request-json-base64 <payload>", "Base64url-encoded JSON export request")
    .option("--json", "Output as JSON", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/export-trajectory", "docs.coreblow.com/cli/export-trajectory")}\n`,
    )
    .action(
      async (opts: {
        sessionKey?: string;
        agent?: string;
        store?: string;
        output?: string;
        workspace?: string;
        requestJsonBase64?: string;
        json?: boolean;
      }) => {
        const { exportTrajectoryCommand } = await import("../commands/export-trajectory.js");
        await exportTrajectoryCommand(opts, defaultRuntime);
      },
    );
}
