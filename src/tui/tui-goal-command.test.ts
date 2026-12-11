import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EmbeddedTuiBackend } from "./embedded-backend.js";
import { executeTuiGoalCommand } from "./tui-goal-command.js";

describe("executeTuiGoalCommand", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeBackend() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-tui-goal-cmd-"));
    tempDirs.push(dir);
    return new EmbeddedTuiBackend({
      goalsDbPath: path.join(dir, "goals.db"),
      workspaceDir: dir,
    });
  }

  it("handles all /goal subcommands end-to-end against EmbeddedTuiBackend", async () => {
    const client = makeBackend();
    const sessionKey = "agent:main:tui-goal";
    const run = (rawArgs: string) => executeTuiGoalCommand({ client, sessionKey, rawArgs });

    expect(await run("status")).toContain("No active or recent /goal contract");
    expect(await run("draft Ship TUI goal controls")).toContain("[CoreFlow /goal draft]");

    const activated = await run("Ship TUI goal controls");
    expect(activated).toContain("Activated:");
    expect(activated).toContain("Ship TUI goal controls");

    expect(await run("add All tests pass")).toContain("Added criterion #1: All tests pass");
    expect(await run("add Clean tsgo output")).toContain("Added criterion #2: Clean tsgo output");

    const subgoals = await run("subgoals");
    expect(subgoals).toContain("1. [ ] All tests pass");
    expect(subgoals).toContain("2. [ ] Clean tsgo output");

    expect(await run("gate add pnpm check")).toContain("Added gate command #1: pnpm check");

    const shown = await run("show");
    expect(shown).toContain("Objective: Ship TUI goal controls");
    expect(shown).toContain("1. All tests pass");
    expect(shown).toContain("1. pnpm check");

    expect(await run("remove 1")).toContain("Removed criterion #1: All tests pass");
    expect(await run("remove all")).toContain("Removed all 1 acceptance criteria");

    expect(await run("pause Checking CI")).toContain("(paused,");
    expect(await run("resume")).toContain("(active,");

    expect(await run("wait 9999")).toContain("Waiting PID: 9999");
    expect(await run("unwait")).toContain("Cleared wait state:");

    expect(await run("cancel")).toContain("(cancelled,");
  });
});
