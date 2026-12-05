import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getSlashCommands, helpText } from "./commands.js";
import { BUILTIN_SLASH_COMMANDS, filterSlashCommands } from "./ink/input-prefixes.js";
import {
  COREBLOW_SLASH_COMMANDS,
  listSlashCommandsForSurface,
  loadInstalledSkillsMetadata,
  resolveCanonicalSlashCommand,
} from "./slash-registry.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("slash-registry", () => {
  it("registers unique canonical commands across core categories with aliases", () => {
    const cmds = COREBLOW_SLASH_COMMANDS.map((entry) => entry.cmd);
    expect(new Set(cmds).size).toBe(cmds.length);

    expect(resolveCanonicalSlashCommand("/reset")?.cmd).toBe("/new");
    expect(resolveCanonicalSlashCommand("/sessions")?.cmd).toBe("/resume");
    expect(resolveCanonicalSlashCommand("/models")?.cmd).toBe("/model");
    expect(resolveCanonicalSlashCommand("/keys")?.cmd).toBe("/auth");
    expect(resolveCanonicalSlashCommand("/reasoning")?.cmd).toBe("/effort");
    expect(resolveCanonicalSlashCommand("/cost")?.cmd).toBe("/usage");
    expect(resolveCanonicalSlashCommand("/schedule")?.cmd).toBe("/cron");
    expect(resolveCanonicalSlashCommand("/channels")?.cmd).toBe("/bots");
    expect(resolveCanonicalSlashCommand("/quit")?.cmd).toBe("/exit");
  });

  it("keeps Ink TUI, legacy commands.ts, and Gateway surfaces aligned with zero drift", () => {
    const tuiRegistry = listSlashCommandsForSurface("tui");
    expect(BUILTIN_SLASH_COMMANDS.map((c) => c.cmd)).toEqual(tuiRegistry.map((c) => c.cmd));

    const legacyNames = new Set(getSlashCommands().map((c) => `/${c.name}`));
    const legacyHelp = helpText();
    for (const entry of COREBLOW_SLASH_COMMANDS) {
      expect(legacyNames.has(entry.cmd)).toBe(true);
      expect(legacyHelp).toContain(entry.cmd);
    }

    const appSource = fs.readFileSync(
      path.join(process.cwd(), "src/tui/ink/CoreBlowApp.tsx"),
      "utf8",
    );
    for (const entry of tuiRegistry) {
      expect(appSource).toContain(`case "${entry.cmd}"`);
      for (const alias of entry.aliases ?? []) {
        expect(appSource).toContain(`case "${alias}"`);
      }
    }
  });

  it("matches canonical aliases first and installed skills below", () => {
    const matches = filterSlashCommands("/sched", [
      {
        name: "github",
        cmd: "/github",
        desc: "GitHub workflow helper",
        source: "bundled",
      },
    ]);
    expect(matches[0]?.cmd).toBe("/cron");

    const all = filterSlashCommands("/", [
      { name: "z-custom", cmd: "/z-custom", desc: "Custom workspace skill", source: "workspace" },
    ]);
    const last = all[all.length - 1];
    expect(last?.cmd).toBe("/z-custom");
    expect(last?.isSkill).toBe(true);
    expect(last?.skillSource).toBe("workspace");
  });

  it("lazily scans bundled and workspace SKILL.md frontmatter cleanly", () => {
    const tmp = createTempDir("coreblow-slash-skills-");
    const bundled = path.join(tmp, "bundled");
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(path.join(bundled, "alpha"), { recursive: true });
    fs.mkdirSync(path.join(ws, "skills", "beta"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".agents", "skills", "alpha"), { recursive: true });

    fs.writeFileSync(
      path.join(bundled, "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Bundled alpha skill\n---\nBody\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(ws, "skills", "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Workspace beta helper\n---\nBody\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(ws, ".agents", "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Workspace override alpha skill\n---\nBody\n",
      "utf8",
    );

    const skills = loadInstalledSkillsMetadata({
      workspaceDir: ws,
      bundledSkillsDir: bundled,
    });
    expect(skills).toEqual([
      {
        name: "alpha",
        cmd: "/alpha",
        desc: "Workspace override alpha skill",
        source: "workspace",
      },
      {
        name: "beta",
        cmd: "/beta",
        desc: "Workspace beta helper",
        source: "workspace",
      },
    ]);
  });
});
