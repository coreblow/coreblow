/**
 * CoreBlow CLI — `coreblow dashboard`
 *
 * Open the CoreBlow Control UI in the default browser via private one-time handoff.
 *
 * @packageDocumentation
 */

import type { Command } from "commander";
import { dashboardCommand } from "../../commands/dashboard.js";
import { defaultRuntime } from "../../runtime.js";

export function registerDashboardCommand(parent: Command): void {
  parent
    .command("dashboard")
    .description("Open the CoreBlow Control UI in your browser")
    .option("--no-open", "Print URL without opening browser")
    .action(async (opts: { open?: boolean }) => {
      await dashboardCommand(defaultRuntime, {
        noOpen: opts.open === false,
      });
    });
}
