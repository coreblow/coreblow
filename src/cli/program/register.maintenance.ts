import type { Command } from "commander";
import { DEFAULT_GATEWAY_PORT } from "../../config/paths.js";
import { t } from "../../infra/i18n/index.js";
import { defaultRuntime } from "../../runtime.js";
import { formatDocsLink } from "../../terminal/links.js";
import { theme } from "../../terminal/theme.js";
import { runCommandWithRuntime } from "../cli-utils.js";

export function registerMaintenanceCommands(program: Command) {
  program
    .command("doctor")
    .description(t("cli_help.commands.doctor"))
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted(t("cli_help.labels.docs"))} ${formatDocsLink("/cli/doctor", "docs.coreblow.com/cli/doctor")}\n`,
    )
    .option("--no-workspace-suggestions", t("cli_help.doctor.options.no_workspace_suggestions"), false)
    .option("--yes", t("cli_help.doctor.options.yes"), false)
    .option("--repair", t("cli_help.doctor.options.repair"), false)
    .option("--fix", t("cli_help.doctor.options.fix"), false)
    .option("--force", t("cli_help.doctor.options.force"), false)
    .option("--non-interactive", t("cli_help.doctor.options.non_interactive"), false)
    .option("--generate-gateway-token", t("cli_help.doctor.options.generate_gateway_credential"), false)
    .option("--deep", t("cli_help.doctor.options.deep"), false)
    .option("--net", "Run network latency and gateway health probe", false)
    .option(
      "--net-url <url>",
      `Gateway URL to probe (default: http://127.0.0.1:${DEFAULT_GATEWAY_PORT}/health)`,
    )
    .option("--net-samples <n>", "Number of RTT samples to collect", "5")
    .option("--json", "Output diagnostics in JSON format", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { doctorCommand } = await import("../../commands/doctor.js");
        await doctorCommand(defaultRuntime, {
          workspaceSuggestions: opts.workspaceSuggestions,
          yes: Boolean(opts.yes),
          repair: Boolean(opts.repair) || Boolean(opts.fix),
          force: Boolean(opts.force),
          nonInteractive: Boolean(opts.nonInteractive),
          generateGatewayToken: Boolean(opts.generateGatewayToken),
          deep: Boolean(opts.deep),
          net: Boolean(opts.net),
          netUrl: typeof opts.netUrl === "string" ? opts.netUrl : undefined,
          netSamples: opts.netSamples ? Number.parseInt(String(opts.netSamples), 10) : undefined,
          json: Boolean(opts.json),
        });
        defaultRuntime.exit(0);
      });
    });

  program
    .command("dashboard")
    .description("Open the Control UI with your current token")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted(t("cli_help.labels.docs"))} ${formatDocsLink("/cli/dashboard", "docs.coreblow.com/cli/dashboard")}\n`,
    )
    .option("--no-open", "Print URL but do not launch a browser")
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { dashboardCommand } = await import("../../commands/dashboard.js");
        await dashboardCommand(defaultRuntime, {
          noOpen: opts.open === false,
        });
      });
    });

  program
    .command("reset")
    .description("Reset local config/state (keeps the CLI installed)")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted(t("cli_help.labels.docs"))} ${formatDocsLink("/cli/reset", "docs.coreblow.com/cli/reset")}\n`,
    )
    .option("--scope <scope>", "config|config+creds+sessions|full (default: interactive prompt)")
    .option("--yes", "Skip confirmation prompts", false)
    .option("--non-interactive", "Disable prompts (requires --scope + --yes)", false)
    .option("--dry-run", "Print actions without removing files", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { resetCommand } = await import("../../commands/reset.js");
        await resetCommand(defaultRuntime, {
          scope: opts.scope,
          yes: Boolean(opts.yes),
          nonInteractive: Boolean(opts.nonInteractive),
          dryRun: Boolean(opts.dryRun),
        });
      });
    });

  program
    .command("uninstall")
    .description("Uninstall the gateway service + local data (CLI remains)")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted(t("cli_help.labels.docs"))} ${formatDocsLink("/cli/uninstall", "docs.coreblow.com/cli/uninstall")}\n`,
    )
    .option("--service", "Remove the gateway service", false)
    .option("--state", "Remove state + config", false)
    .option("--workspace", "Remove workspace dirs", false)
    .option("--app", "Remove the CoreBlow Desktop app and local GUI artifacts", false)
    .option("--all", "Remove service + state + safe workspaces + Desktop app/data + caches + shell RC", false)
    .option("--full", "Full uninstall (service + state + safe workspaces + Desktop app/data + caches + shell RC)", false)
    .option("--data", "Remove active state/config and cache data only", false)
    .option("--gui", "Remove CoreBlow Studio Desktop app and its local user data only", false)
    .option("--keep-data", "Remove gateway service, Desktop app, and shell RC entries while keeping state", false)
    .option("--yes", "Skip confirmation prompts", false)
    .option("--non-interactive", "Disable prompts (requires --yes)", false)
    .option("--dry-run", "Print actions without removing files", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { uninstallCommand } = await import("../../commands/uninstall.js");
        await uninstallCommand(defaultRuntime, {
          service: Boolean(opts.service),
          state: Boolean(opts.state),
          workspace: Boolean(opts.workspace),
          app: Boolean(opts.app),
          all: Boolean(opts.all),
          full: Boolean(opts.full),
          data: Boolean(opts.data),
          gui: Boolean(opts.gui),
          keepData: Boolean(opts.keepData),
          yes: Boolean(opts.yes),
          nonInteractive: Boolean(opts.nonInteractive),
          dryRun: Boolean(opts.dryRun),
        });
      });
    });
}
