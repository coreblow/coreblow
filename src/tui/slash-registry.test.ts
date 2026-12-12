import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getSlashCommands, helpText } from "./commands.js";
import {
  BUILTIN_SLASH_COMMANDS,
  filterSlashCommands as filterInputSlashCommands,
} from "./ink/input-prefixes.js";
import {
  COREBLOW_SLASH_COMMANDS,
  GATEWAY_PASSTHROUGH_COMMANDS,
  SLASH_CATEGORY_LABELS,
  buildSlashHelpDocument,
  filterSlashCommands,
  formatSlashHelp,
  isGatewayPassthroughCommand,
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
  it("registers unique canonical commands and unique aliases across all categories", () => {
    const cmds = COREBLOW_SLASH_COMMANDS.map((entry) => entry.cmd);
    expect(new Set(cmds).size).toBe(cmds.length);

    const allTokens = new Set<string>();
    for (const entry of COREBLOW_SLASH_COMMANDS) {
      expect(allTokens.has(entry.cmd)).toBe(false);
      allTokens.add(entry.cmd);
      expect(SLASH_CATEGORY_LABELS[entry.category]).toBeTruthy();
      for (const alias of entry.aliases ?? []) {
        expect(allTokens.has(alias)).toBe(false);
        allTokens.add(alias);
      }
    }

    // Core canonical alias mappings
    expect(resolveCanonicalSlashCommand("/reset")?.cmd).toBe("/new");
    expect(resolveCanonicalSlashCommand("/sessions")?.cmd).toBe("/resume");
    expect(resolveCanonicalSlashCommand("/save")?.cmd).toBe("/export");
    expect(resolveCanonicalSlashCommand("/compose")?.cmd).toBe("/prompt");
    expect(resolveCanonicalSlashCommand("/fork")?.cmd).toBe("/branch");
    expect(resolveCanonicalSlashCommand("/compress")?.cmd).toBe("/compact");
    expect(resolveCanonicalSlashCommand("/ctx")?.cmd).toBe("/context");
    expect(resolveCanonicalSlashCommand("/tasks")?.cmd).toBe("/agents");
    expect(resolveCanonicalSlashCommand("/learning")?.cmd).toBe("/journey");
    expect(resolveCanonicalSlashCommand("/memory-graph")?.cmd).toBe("/journey");
    expect(resolveCanonicalSlashCommand("/q")?.cmd).toBe("/queue");
    expect(resolveCanonicalSlashCommand("/s")?.cmd).toBe("/steer");
    expect(resolveCanonicalSlashCommand("/models")?.cmd).toBe("/model");
    expect(resolveCanonicalSlashCommand("/keys")?.cmd).toBe("/auth");
    expect(resolveCanonicalSlashCommand("/reasoning")?.cmd).toBe("/effort");
    expect(resolveCanonicalSlashCommand("/cost")?.cmd).toBe("/usage");
    expect(resolveCanonicalSlashCommand("/schedule")?.cmd).toBe("/cron");
    expect(resolveCanonicalSlashCommand("/channels")?.cmd).toBe("/bots");
    expect(resolveCanonicalSlashCommand("/platforms")?.cmd).toBe("/bots");
    expect(resolveCanonicalSlashCommand("/sb")?.cmd).toBe("/statusbar");
    expect(resolveCanonicalSlashCommand("/ts")?.cmd).toBe("/timestamps");
    expect(resolveCanonicalSlashCommand("/suggest")?.cmd).toBe("/suggestions");
    expect(resolveCanonicalSlashCommand("/bp")?.cmd).toBe("/blueprint");
    expect(resolveCanonicalSlashCommand("/quit")?.cmd).toBe("/exit");
  });

  it("includes every interactive command required across all 7 categories", () => {
    const requiredTokens = [
      // Session
      "/new",
      "/reset",
      "/clear",
      "/redraw",
      "/history",
      "/save",
      "/export",
      "/retry",
      "/prompt",
      "/compose",
      "/undo",
      "/rewind",
      "/title",
      "/handoff",
      "/branch",
      "/fork",
      "/worktree",
      "/rollback",
      "/backup",
      "/stop",
      "/discard",
      "/pause",
      "/review",
      "/plan",
      "/resume",
      "/sessions",
      "/desktop",
      // Context
      "/compress",
      "/compact",
      "/status",
      "/context",
      "/ctx",
      // Background & Automation
      "/bg",
      "/btw",
      "/agents",
      "/tasks",
      "/agent",
      "/journey",
      "/learning",
      "/memory-graph",
      "/queue",
      "/q",
      "/steer",
      "/s",
      "/goal",
      "/refine",
      "/loop",
      "/moa",
      // Info
      "/whoami",
      "/profile",
      "/diff",
      "/help",
      "/palette",
      "/usage",
      "/cost",
      "/auth",
      "/keys",
      "/setup",
      "/insights",
      "/platforms",
      "/bots",
      "/channels",
      "/copy",
      "/paste",
      "/image",
      "/update",
      "/version",
      "/debug",
      "/doctor",
      // Configuration
      "/config",
      "/model",
      "/models",
      "/personality",
      "/statusbar",
      "/sb",
      "/timestamps",
      "/ts",
      "/verbose",
      "/footer",
      "/yolo",
      "/approvals",
      "/effort",
      "/reasoning",
      "/skin",
      "/mode",
      "/voice",
      "/wake",
      "/busy",
      "/autoprune",
      "/sandbox",
      "/backend",
      "/pool",
      // Tools & Skills
      "/tools",
      "/toolsets",
      "/skills",
      "/memory",
      "/bundles",
      "/learn",
      "/init",
      "/cron",
      "/schedule",
      "/suggestions",
      "/suggest",
      "/blueprint",
      "/bp",
      "/curator",
      "/kanban",
      "/reload",
      "/browser",
      "/plugins",
      // Exit
      "/quit",
      "/exit",
    ];

    for (const token of requiredTokens) {
      expect(resolveCanonicalSlashCommand(token), `Missing slash token ${token}`).toBeDefined();
    }
  });

  it("exports GATEWAY_PASSTHROUGH_COMMANDS with all expected auto-reply commands", () => {
    const expected = [
      "/commands",
      "/skill",
      "/allowlist",
      "/approve",
      "/export-session",
      "/tts",
      "/whoami",
      "/id",
      "/session",
      "/subagents",
      "/acp",
      "/focus",
      "/unfocus",
      "/kill",
      "/activation",
      "/send",
      "/think",
      "/thinking",
      "/t",
      "/fast",
      "/elevated",
      "/elev",
      "/exec",
      "/bash",
      "/restart",
      "/reason",
    ];

    for (const cmd of expected) {
      expect(GATEWAY_PASSTHROUGH_COMMANDS.has(cmd)).toBe(true);
      expect(isGatewayPassthroughCommand(cmd)).toBe(true);
      expect(isGatewayPassthroughCommand(cmd.slice(1))).toBe(true);
    }
    expect(isGatewayPassthroughCommand("/not-a-gateway-cmd")).toBe(false);
    expect(isGatewayPassthroughCommand("")).toBe(false);
  });

  it("keeps Ink TUI, legacy commands.ts, and surface filters aligned", () => {
    const tuiRegistry = listSlashCommandsForSurface("tui");
    expect(BUILTIN_SLASH_COMMANDS.map((c) => c.cmd)).toEqual(tuiRegistry.map((c) => c.cmd));

    const legacyNames = new Set(getSlashCommands().map((c) => `/${c.name}`));
    const legacyHelp = helpText();
    for (const entry of COREBLOW_SLASH_COMMANDS) {
      expect(legacyNames.has(entry.cmd)).toBe(true);
      expect(legacyHelp).toContain(entry.cmd);
    }
  });

  it("supports fuzzy subsequence + substring scoring in filterSlashCommands", () => {
    const skills = [
      {
        name: "github",
        cmd: "/github",
        desc: "GitHub workflow helper",
        source: "bundled" as const,
      },
      {
        name: "z-custom",
        cmd: "/z-custom",
        desc: "Custom workspace skill",
        source: "workspace" as const,
      },
    ];

    // Exact match ranks first
    expect(filterSlashCommands("/model", skills)[0]?.cmd).toBe("/model");

    // Alias prefix ranks canonical command first
    expect(filterSlashCommands("/sched", skills)[0]?.cmd).toBe("/cron");

    // Fuzzy subsequence matching (r-w-n-d -> /rewind, p-l-t -> /palette)
    expect(filterSlashCommands("rwnd", skills).some((m) => m.cmd === "/rewind")).toBe(true);
    expect(filterSlashCommands("plt", skills).some((m) => m.cmd === "/palette")).toBe(true);

    // Description / category matching
    expect(filterSlashCommands("worktree", skills)[0]?.cmd).toBe("/worktree");
    expect(filterSlashCommands("theme", skills).some((m) => m.cmd === "/skin")).toBe(true);

    // Skills appear below built-ins for empty / slash query and match directly when queried
    const all = filterSlashCommands("/", skills);
    const last = all[all.length - 1];
    expect(last?.cmd).toBe("/z-custom");
    expect(last?.isSkill).toBe(true);
    expect(last?.skillSource).toBe("workspace");

    expect(filterSlashCommands("ghub", skills).some((m) => m.cmd === "/github")).toBe(true);

    // Existing input-prefixes filter stays consistent
    const inputAll = filterInputSlashCommands("/", skills);
    expect(inputAll[inputAll.length - 1]?.cmd).toBe("/z-custom");
  });

  it("formats bare /help (full categorized), /help <page>, /help skills, and /help <filter>", () => {
    const skills = [
      {
        name: "deploy-check",
        cmd: "/deploy-check",
        desc: "Verify deployment readiness",
        source: "workspace" as const,
      },
    ];

    const fullDoc = buildSlashHelpDocument({ installedSkills: skills });
    expect(fullDoc.mode).toBe("all");
    expect(fullDoc.sections.map((s) => s.id)).toEqual([
      "session",
      "context",
      "automation",
      "info",
      "config",
      "tools",
      "exit",
    ]);

    const fullHelp = formatSlashHelp({ installedSkills: skills });
    expect(fullHelp).toContain("CoreBlow · Available Commands");
    expect(fullHelp).toContain("── Session ──");
    expect(fullHelp).toContain("── Exit ──");
    expect(fullHelp).toContain("/new");
    expect(fullHelp).toContain("(alias for /new)");
    expect(fullHelp).toContain("⚡ Skill Commands: 1 installed — /help skills to list them");
    expect(fullHelp).toContain("Ctrl+K opens command palette");

    const page1 = formatSlashHelp({ installedSkills: skills, pageSize: 20 });
    expect(page1).toContain("Page 1/");
    expect(page1).toContain("── Session ──");
    expect(page1).toContain("/new");
    expect(page1).toContain("1 skills");

    const page2 = formatSlashHelp({ filter: "2", installedSkills: skills, pageSize: 20 });
    expect(page2).toContain("Page 2/");
    expect(page2).not.toBe(page1);

    const skillsHelp = formatSlashHelp({ filter: "skills", installedSkills: skills });
    expect(skillsHelp).toContain("CoreBlow Installed Skills (1 total");
    expect(skillsHelp).toContain("/deploy-check");
    expect(skillsHelp).toContain("[workspace]");

    const emptySkillsHelp = formatSlashHelp({ filter: "skills", installedSkills: [] });
    expect(emptySkillsHelp).toContain("CoreBlow Installed Skills (0)");

    const filtered = formatSlashHelp({ filter: "rwnd", installedSkills: skills });
    expect(filtered).toContain('Filter "rwnd"');
    expect(filtered).toContain("/rewind");

    const noMatch = formatSlashHelp({ filter: "zzzz-no-such-cmd", installedSkills: skills });
    expect(noMatch).toContain("No CoreBlow commands or skills matching");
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
