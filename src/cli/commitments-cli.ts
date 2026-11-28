import type { Command } from "commander";
import { defaultRuntime } from "../runtime.js";
import { formatDocsLink } from "../terminal/links.js";
import { theme } from "../terminal/theme.js";

/**
 * Registers the `coreblow commitments` CLI command and subcommands.
 */
export function registerCommitmentsCli(program: Command): void {
  const commitments = program
    .command("commitments")
    .enablePositionalOptions()
    .description("List and dismiss tracked autonomous agent commitments")
    .option("--status <status>", "Filter by status (pending|sent|dismissed|snoozed|expired)")
    .option("--all", "Include dismissed and expired commitments", false)
    .option("--agent <id>", "Filter commitments by agent id")
    .option("--json", "Output as JSON", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/commitments", "docs.coreblow.com/cli/commitments")}\n`,
    )
    .action(async (opts: { status?: string; all?: boolean; agent?: string; json?: boolean }) => {
      const { commitmentsListCommand } = await import("../commands/commitments.js");
      await commitmentsListCommand(opts, defaultRuntime);
    });

  commitments
    .command("list")
    .description("List tracked commitments")
    .option("--status <status>", "Filter by status (pending|sent|dismissed|snoozed|expired)")
    .option("--all", "Include dismissed and expired commitments")
    .option("--agent <id>", "Filter commitments by agent id")
    .option("--json", "Output as JSON")
    .action(async (opts: { status?: string; all?: boolean; agent?: string; json?: boolean }) => {
      const { commitmentsListCommand } = await import("../commands/commitments.js");
      const parentOpts = commitments.opts<{
        status?: string;
        all?: boolean;
        agent?: string;
        json?: boolean;
      }>();
      await commitmentsListCommand(
        {
          status: opts.status ?? parentOpts.status,
          all: opts.all ?? parentOpts.all,
          agent: opts.agent ?? parentOpts.agent,
          json: opts.json ?? parentOpts.json,
        },
        defaultRuntime,
      );
    });

  commitments
    .command("dismiss")
    .description("Dismiss one or more tracked commitments by id")
    .argument("<ids...>", "Commitment identifier(s) to dismiss")
    .option("--json", "Output as JSON")
    .action(async (ids: string[], opts: { json?: boolean }) => {
      const { commitmentsDismissCommand } = await import("../commands/commitments.js");
      const parentOpts = commitments.opts<{ json?: boolean }>();
      await commitmentsDismissCommand(
        { ids, json: opts.json ?? parentOpts.json },
        defaultRuntime,
      );
    });
}
