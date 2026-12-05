import { Command } from "commander";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runRegisteredCli } from "../test-utils/command-runner.js";

const modelsStatusCommand = vi.fn().mockResolvedValue(undefined);
const noopAsync = vi.fn(async () => undefined);
const modelsAuthLoginCommand = vi.fn().mockResolvedValue(undefined);
const authRemoveCommand = vi.fn().mockResolvedValue({ removedCount: 1, affectedProviders: [] });
const authResetCommand = vi.fn().mockResolvedValue({ resetCount: 1 });
const modelsRemoveCommand = vi.fn().mockResolvedValue(undefined);

vi.mock("../commands/models.js", () => ({
  authAddCommand: noopAsync,
  authInteractiveMenuCommand: noopAsync,
  authListCommand: noopAsync,
  authRemoveCommand,
  authResetCommand,
  modelsStatusCommand,
  modelsAliasesAddCommand: noopAsync,
  modelsAliasesListCommand: noopAsync,
  modelsAliasesRemoveCommand: noopAsync,
  modelsAuthAddCommand: noopAsync,
  modelsAuthLoginCommand,
  modelsAuthOrderClearCommand: noopAsync,
  modelsAuthOrderGetCommand: noopAsync,
  modelsAuthOrderSetCommand: noopAsync,
  modelsAuthPasteTokenCommand: noopAsync,
  modelsAuthSetupTokenCommand: noopAsync,
  modelsFallbacksAddCommand: noopAsync,
  modelsFallbacksClearCommand: noopAsync,
  modelsFallbacksListCommand: noopAsync,
  modelsFallbacksRemoveCommand: noopAsync,
  modelsImageFallbacksAddCommand: noopAsync,
  modelsImageFallbacksClearCommand: noopAsync,
  modelsImageFallbacksListCommand: noopAsync,
  modelsImageFallbacksRemoveCommand: noopAsync,
  modelsListCommand: noopAsync,
  modelsRemoveCommand,
  modelsScanCommand: noopAsync,
  modelsSetCommand: noopAsync,
  modelsSetImageCommand: noopAsync,
}));

describe("models cli", () => {
  let registerModelsCli: (typeof import("./models-cli.js"))["registerModelsCli"];

  beforeAll(async () => {
    // Load once; vi.mock above ensures command handlers are already mocked.
    ({ registerModelsCli } = await import("./models-cli.js"));
  });

  beforeEach(() => {
    modelsAuthLoginCommand.mockClear();
    modelsStatusCommand.mockClear();
    authRemoveCommand.mockClear();
    authResetCommand.mockClear();
    modelsRemoveCommand.mockClear();
  });

  function createProgram() {
    const program = new Command();
    registerModelsCli(program);
    return program;
  }

  async function runModelsCommand(args: string[]) {
    await runRegisteredCli({
      register: registerModelsCli as (program: Command) => void,
      argv: args,
    });
  }

  it("registers github-copilot login command", async () => {
    const program = createProgram();
    const models = program.commands.find((cmd) => cmd.name() === "models");
    expect(models).toBeTruthy();

    const auth = models?.commands.find((cmd) => cmd.name() === "auth");
    expect(auth).toBeTruthy();

    const login = auth?.commands.find((cmd) => cmd.name() === "login-github-copilot");
    expect(login).toBeTruthy();

    await program.parseAsync(["models", "auth", "login-github-copilot", "--yes"], {
      from: "user",
    });

    expect(modelsAuthLoginCommand).toHaveBeenCalledTimes(1);
    expect(modelsAuthLoginCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "github-copilot",
        method: "device",
        yes: true,
      }),
      expect.any(Object),
    );
  });

  it.each([
    { label: "status flag", args: ["models", "status", "--agent", "poe"] },
    { label: "parent flag", args: ["models", "--agent", "poe", "status"] },
  ])("passes --agent to models status ($label)", async ({ args }) => {
    await runModelsCommand(args);
    expect(modelsStatusCommand).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "poe" }),
      expect.any(Object),
    );
  });

  it("shows help for models auth without error exit", async () => {
    const program = new Command();
    program.exitOverride();
    program.configureOutput({
      writeOut: () => {},
      writeErr: () => {},
    });
    registerModelsCli(program);

    try {
      await program.parseAsync(["models", "auth"], { from: "user" });
      expect.fail("expected help to exit");
    } catch (err) {
      const error = err as { exitCode?: number };
      expect(error.exitCode).toBe(0);
    }
  });

  it("hides models auth from help while routing logout/reset and models remove", async () => {
    const program = createProgram();
    const models = program.commands.find((cmd) => cmd.name() === "models");
    expect(models?.helpInformation()).not.toContain("\n  auth ");

    await runModelsCommand(["models", "auth", "logout", "openrouter:default", "--yes"]);
    expect(authRemoveCommand).toHaveBeenCalledWith(
      expect.objectContaining({ target: "openrouter:default", yes: true }),
      expect.any(Object),
    );

    await runModelsCommand(["models", "auth", "reset", "openrouter"]);
    expect(authResetCommand).toHaveBeenCalledWith(
      expect.objectContaining({ target: "openrouter" }),
      expect.any(Object),
    );

    await runModelsCommand(["models", "remove", "openrouter/test", "--yes"]);
    expect(modelsRemoveCommand).toHaveBeenCalledWith(
      expect.objectContaining({ target: "openrouter/test", yes: true }),
      expect.any(Object),
    );
  });

  it("outputs valid JSON for `model --json` without hanging", async () => {
    const { runModelPickerCommand } = await import("./models-cli.js");
    const logs: string[] = [];
    const runtime = {
      log: (msg: string) => logs.push(msg),
      error: (msg: string) => logs.push(msg),
      exit: () => undefined,
    };

    await runModelPickerCommand({ json: true }, runtime as never);

    expect(logs.length).toBe(1);
    const parsed = JSON.parse(logs[0] ?? "{}") as Record<string, unknown>;
    expect(Array.isArray(parsed.providers)).toBe(true);
    expect(Array.isArray(parsed.models)).toBe(true);
  });
});
