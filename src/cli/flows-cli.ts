import type { Command } from "commander";
import { defaultRuntime } from "../runtime.js";
import { formatDocsLink } from "../terminal/links.js";
import { theme } from "../terminal/theme.js";

/**
 * Registers the `coreblow flows` CLI command for CoreFlow TaskFlow operations.
 */
export function registerFlowsCli(program: Command): void {
  const flows = program
    .command("flows")
    .description("Inspect and manage CoreFlow task workflows")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/flows", "docs.coreblow.com/cli/flows")}\n`,
    );

  flows
    .command("list")
    .description("List recorded TaskFlows")
    .option("--status <status>", "Filter by flow status")
    .option("--json", "Output as JSON", false)
    .action(async (opts: { status?: string; json?: boolean }) => {
      const { flowsListCommand } = await import("../commands/flows.js");
      await flowsListCommand(opts, defaultRuntime);
    });

  flows
    .command("show")
    .description("Show detailed status and child tasks for a TaskFlow")
    .argument("<lookup>", "Flow id or lookup token")
    .option("--json", "Output as JSON", false)
    .action(async (lookup: string, opts: { json?: boolean }) => {
      const { flowsShowCommand } = await import("../commands/flows.js");
      await flowsShowCommand({ lookup, json: opts.json }, defaultRuntime);
    });

  flows
    .command("cancel")
    .description("Request cancellation of a running TaskFlow")
    .argument("<lookup>", "Flow id or lookup token")
    .option("--json", "Output as JSON", false)
    .action(async (lookup: string, opts: { json?: boolean }) => {
      const { flowsCancelCommand } = await import("../commands/flows.js");
      await flowsCancelCommand({ lookup, json: opts.json }, defaultRuntime);
    });

  flows.action(() => {
    flows.outputHelp();
  });
}
