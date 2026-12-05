import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerAuthCommand } from "./auth-cmd.js";
import { registerChatCommand } from "./chat-cmd.js";

const COMMANDS_DIR = import.meta.dirname;
const PROGRAM_DIR = path.resolve(COMMANDS_DIR, "../program");

describe("src/cli/commands wired command contract", () => {
  it("ensures every *-cmd.ts module in src/cli/commands/ is wired into src/cli/program/", () => {
    const cmdModules = fs
      .readdirSync(COMMANDS_DIR)
      .filter((name) => name.endsWith("-cmd.ts"))
      .toSorted();

    expect(cmdModules).toEqual(["auth-cmd.ts", "chat-cmd.ts"]);

    const programSource = fs
      .readdirSync(PROGRAM_DIR)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .map((name) => fs.readFileSync(path.join(PROGRAM_DIR, name), "utf8"))
      .join("\n");

    for (const file of cmdModules) {
      const stem = file.replace(/\.ts$/, "");
      expect(programSource).toContain(`../commands/${stem}.js`);
    }
  });

  it("registers auth and chat commands cleanly on Commander", () => {
    const program = new Command();
    registerAuthCommand(program);
    registerChatCommand(program);

    const names = program.commands.map((cmd) => cmd.name());
    expect(names).toContain("auth");
    expect(names).toContain("chat");
  });
});
