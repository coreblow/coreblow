import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authListCommand = vi.fn().mockResolvedValue([]);
const authAddCommand = vi.fn().mockResolvedValue(null);
const authRemoveCommand = vi.fn().mockResolvedValue({ removedCount: 1, affectedProviders: [] });
const authResetCommand = vi.fn().mockResolvedValue({ resetCount: 1 });
const authInteractiveMenuCommand = vi.fn().mockResolvedValue(undefined);

vi.mock("../../commands/auth/service.js", () => ({
  authListCommand,
  authAddCommand,
  authRemoveCommand,
  authResetCommand,
  authInteractiveMenuCommand,
}));

const { registerAuthCommand } = await import("./auth-cmd.js");

describe("coreblow auth CLI routing (src/cli/commands/auth-cmd.ts)", () => {
  beforeEach(() => {
    authListCommand.mockClear();
    authAddCommand.mockClear();
    authRemoveCommand.mockClear();
    authResetCommand.mockClear();
    authInteractiveMenuCommand.mockClear();
  });

  async function runAuth(args: string[]) {
    const program = new Command();
    program.exitOverride();
    registerAuthCommand(program);
    await program.parseAsync(["auth", ...args], { from: "user" });
  }

  it("routes list/status aliases with provider, agent, verbose, and json flags", async () => {
    await runAuth(["status", "openrouter", "--agent", "coder", "--verbose", "--json"]);
    expect(authListCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openrouter",
        agent: "coder",
        verbose: true,
        json: true,
      }),
      expect.any(Object),
    );
  });

  it("routes add/set aliases with provider, key, and --no-model-picker", async () => {
    await runAuth(["set", "openai", "sk-test-1234", "--no-model-picker"]);
    expect(authAddCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        apiKey: "sk-test-1234",
        offerModelPicker: false,
      }),
      expect.any(Object),
    );
  });

  it("routes remove/rm/logout aliases with --yes and --purge-provider", async () => {
    await runAuth(["logout", "openrouter:default", "--yes"]);
    expect(authRemoveCommand).toHaveBeenCalledWith(
      expect.objectContaining({ target: "openrouter:default", yes: true }),
      expect.any(Object),
    );

    await runAuth(["rm", "custom", "--yes", "--purge-provider"]);
    expect(authRemoveCommand).toHaveBeenCalledWith(
      expect.objectContaining({ target: "custom", yes: true, purgeProvider: true }),
      expect.any(Object),
    );
  });

  it("routes reset command with target and agent", async () => {
    await runAuth(["--agent", "main", "reset", "groq"]);
    expect(authResetCommand).toHaveBeenCalledWith(
      expect.objectContaining({ target: "groq", agent: "main" }),
      expect.any(Object),
    );
  });
});
