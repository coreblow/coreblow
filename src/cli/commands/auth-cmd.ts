/**
 * CoreBlow CLI — unified `coreblow auth` command
 *
 * Single canonical entrypoint for managing API keys, OAuth logins,
 * custom provider credentials, cooldown resets, and auth profile order.
 */

import type { Command } from "commander";
import {
  authAddCommand,
  authInteractiveMenuCommand,
  authListCommand,
  authRemoveCommand,
  authResetCommand,
} from "../../commands/auth/service.js";
import { defaultRuntime } from "../../runtime.js";
import { resolveOptionFromCommand, runCommandWithRuntime } from "../cli-utils.js";

function loadModelsCommands() {
  return import("../../commands/models.js");
}

function runAuthCliAction(action: () => Promise<void>) {
  return runCommandWithRuntime(defaultRuntime, action);
}

async function pickModelForProvider(provider: string): Promise<void> {
  const { runModelPickerCommand } = await import("../models-cli.js");
  await runModelPickerCommand({ provider }, defaultRuntime);
}

export function registerAuthCommand(parent: Command): void {
  const cmd = parent
    .command("auth")
    .description("Manage API keys, logins, and provider credentials")
    .option("--agent <id>", "Target agent id (defaults to active agent when single-agent)");

  const resolveAgent = (command: Command, localAgent?: string): string | undefined =>
    localAgent ?? resolveOptionFromCommand<string>(command, "agent");

  cmd
    .command("list [provider]")
    .alias("status")
    .description("List all API keys and provider credentials across sources")
    .option("--provider <id>", "Filter by provider id")
    .option("--agent <id>", "Target agent id")
    .option("--verbose", "Show underlying credential ids and storage sources", false)
    .option("--json", "Output JSON (keys remain masked)", false)
    .action(async (providerArg: string | undefined, opts, command: Command) => {
      await runAuthCliAction(async () => {
        await authListCommand(
          {
            provider: providerArg ?? (opts.provider as string | undefined),
            agent: resolveAgent(command, opts.agent as string | undefined),
            verbose: Boolean(opts.verbose),
            json: Boolean(opts.json),
          },
          defaultRuntime,
        );
      });
    });

  cmd
    .command("add [provider] [key]")
    .alias("set")
    .description("Add or update an API key for a provider (interactive when omitted)")
    .option("--profile-id <id>", "Auth profile id (default: <provider>:default)")
    .option("--agent <id>", "Target agent id")
    .option("--no-model-picker", "Skip offering to pick a model after saving")
    .action(async (provider: string | undefined, key: string | undefined, opts, command: Command) => {
      await runAuthCliAction(async () => {
        await authAddCommand(
          {
            provider,
            apiKey: key,
            profileId: opts.profileId as string | undefined,
            agent: resolveAgent(command, opts.agent as string | undefined),
            offerModelPicker: opts.modelPicker !== false,
            onPickModel: pickModelForProvider,
          },
          defaultRuntime,
        );
      });
    });

  cmd
    .command("remove [target]")
    .aliases(["rm", "logout"])
    .description("Remove an API key, auth profile, or custom provider credential")
    .option("--agent <id>", "Target agent id")
    .option("--yes", "Skip confirmation prompt (required in non-interactive mode)", false)
    .option("--purge-provider", "Also remove custom models.providers.<id> definition from config")
    .action(async (target: string | undefined, opts, command: Command) => {
      await runAuthCliAction(async () => {
        await authRemoveCommand(
          {
            target,
            agent: resolveAgent(command, opts.agent as string | undefined),
            yes: Boolean(opts.yes),
            purgeProvider: opts.purgeProvider === true ? true : undefined,
          },
          defaultRuntime,
        );
      });
    });

  cmd
    .command("reset [target]")
    .description("Reset rate-limit cooldown or billing pause for a provider or profile")
    .option("--agent <id>", "Target agent id")
    .action(async (target: string | undefined, opts, command: Command) => {
      await runAuthCliAction(async () => {
        await authResetCommand(
          {
            target,
            agent: resolveAgent(command, opts.agent as string | undefined),
          },
          defaultRuntime,
        );
      });
    });

  cmd
    .command("login")
    .description("Run provider plugin auth (OAuth / device flow / CLI sync)")
    .option("--provider <id>", "Provider id registered by a plugin")
    .option("--method <id>", "Provider auth method id")
    .option("--set-default", "Apply the provider's default model recommendation", false)
    .action(async (opts) => {
      await runAuthCliAction(async () => {
        await (await loadModelsCommands()).modelsAuthLoginCommand(
          {
            provider: opts.provider as string | undefined,
            method: opts.method as string | undefined,
            setDefault: Boolean(opts.setDefault),
          },
          defaultRuntime,
        );
      });
    });

  cmd
    .command("setup-token")
    .description("Run a provider CLI to create/sync a token (TTY required)")
    .option("--provider <name>", "Provider id")
    .option("--yes", "Skip confirmation", false)
    .action(async (opts) => {
      await runAuthCliAction(async () => {
        await (await loadModelsCommands()).modelsAuthSetupTokenCommand(
          {
            provider: opts.provider as string | undefined,
            yes: Boolean(opts.yes),
          },
          defaultRuntime,
        );
      });
    });

  cmd
    .command("paste-token")
    .description("Paste a token into auth-profiles.json and update config")
    .requiredOption("--provider <name>", "Provider id (e.g. anthropic)")
    .option("--profile-id <id>", "Auth profile id (default: <provider>:manual)")
    .option("--expires-in <duration>", "Optional expiry duration (e.g. 365d, 12h)")
    .action(async (opts) => {
      await runAuthCliAction(async () => {
        await (await loadModelsCommands()).modelsAuthPasteTokenCommand(
          {
            provider: opts.provider as string | undefined,
            profileId: opts.profileId as string | undefined,
            expiresIn: opts.expiresIn as string | undefined,
          },
          defaultRuntime,
        );
      });
    });

  cmd
    .command("login-github-copilot")
    .description("Log in to GitHub Copilot via device flow (TTY required)")
    .option("--yes", "Overwrite existing profile without prompting", false)
    .action(async (opts) => {
      await runAuthCliAction(async () => {
        await (await loadModelsCommands()).modelsAuthLoginCommand(
          {
            provider: "github-copilot",
            method: "device",
            yes: Boolean(opts.yes),
          },
          defaultRuntime,
        );
      });
    });

  const order = cmd
    .command("order")
    .description("Manage per-agent auth profile priority overrides");

  order
    .command("get")
    .description("Show per-agent auth profile order override")
    .requiredOption("--provider <name>", "Provider id (e.g. anthropic)")
    .option("--agent <id>", "Target agent id")
    .option("--json", "Output JSON", false)
    .action(async (opts, command: Command) => {
      await runAuthCliAction(async () => {
        await (await loadModelsCommands()).modelsAuthOrderGetCommand(
          {
            provider: opts.provider as string,
            agent: resolveAgent(command, opts.agent as string | undefined),
            json: Boolean(opts.json),
          },
          defaultRuntime,
        );
      });
    });

  order
    .command("set")
    .description("Set per-agent auth profile order override")
    .requiredOption("--provider <name>", "Provider id (e.g. anthropic)")
    .option("--agent <id>", "Target agent id")
    .argument("<profileIds...>", "Auth profile ids (e.g. anthropic:default)")
    .action(async (profileIds: string[], opts, command: Command) => {
      await runAuthCliAction(async () => {
        await (await loadModelsCommands()).modelsAuthOrderSetCommand(
          {
            provider: opts.provider as string,
            agent: resolveAgent(command, opts.agent as string | undefined),
            order: profileIds,
          },
          defaultRuntime,
        );
      });
    });

  order
    .command("clear")
    .description("Clear per-agent auth profile order override")
    .requiredOption("--provider <name>", "Provider id (e.g. anthropic)")
    .option("--agent <id>", "Target agent id")
    .action(async (opts, command: Command) => {
      await runAuthCliAction(async () => {
        await (await loadModelsCommands()).modelsAuthOrderClearCommand(
          {
            provider: opts.provider as string,
            agent: resolveAgent(command, opts.agent as string | undefined),
          },
          defaultRuntime,
        );
      });
    });

  // Bare `coreblow auth`: open interactive menu in TTY, or print list in non-TTY.
  cmd.action(async (opts, command: Command) => {
    await runAuthCliAction(async () => {
      const agent = resolveAgent(command, opts.agent as string | undefined);
      const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      if (isTTY) {
        await authInteractiveMenuCommand(
          { agent, onPickModel: pickModelForProvider },
          defaultRuntime,
        );
      } else {
        await authListCommand({ agent }, defaultRuntime);
      }
    });
  });
}
