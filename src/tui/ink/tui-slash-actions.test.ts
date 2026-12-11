import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KanbanBoardStore } from "../../agents/kanban/kanban-db.js";
import { loadManagedCuratorSkills, saveManagedCuratorSkills } from "../../agents/skills/curator.js";
import {
  copyAssistantResponse,
  exportTranscriptToFile,
  formatCuratorSummary,
  formatDoctorSummary,
  formatKanbanSummary,
  formatMcpSummary,
  formatPluginsSummary,
  formatSkillsSummary,
  formatTuiStatusReport,
  handlePluginsAction,
  runGitDiffAction,
  selectAssistantMessageForCopy,
} from "./tui-slash-actions.js";

const tempDirs: string[] = [];
const prevStateDir = process.env.COREBLOW_STATE_DIR;

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevStateDir === undefined) {
    delete process.env.COREBLOW_STATE_DIR;
  } else {
    process.env.COREBLOW_STATE_DIR = prevStateDir;
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("tui-slash-actions", () => {
  it("exports transcripts to md, json, and standalone html with optional redaction and usage help", async () => {
    const cwd = mkTmp("coreblow-export-");
    const secretToken = "sk-ant-api03-secretvalue1234567890abcdef";
    const messages = [
      { id: "1", role: "user" as const, text: `Check key ${secretToken}` },
      { id: "2", role: "assistant" as const, text: "All <services> healthy." },
    ];

    const bareRes = await exportTranscriptToFile({
      messages,
      args: [],
      cwd,
      sessionKey: "agent:main:test",
    });
    expect(bareRes.ok).toBe(true);
    expect(bareRes.usage).toBe(true);
    expect(bareRes.message).toContain("/export <md|json|html>");

    const mdRes = await exportTranscriptToFile({
      messages,
      args: ["md", "transcript.md"],
      cwd,
      sessionKey: "agent:main:test",
    });
    expect(mdRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "transcript.md"), "utf8")).toContain(
      "All <services> healthy.",
    );

    const jsonRes = await exportTranscriptToFile({
      messages,
      args: ["json", "transcript.json"],
      cwd,
      sessionKey: "agent:main:test",
    });
    expect(jsonRes.ok).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(path.join(cwd, "transcript.json"), "utf8"));
    expect(parsed.messages).toHaveLength(2);

    const htmlRes = await exportTranscriptToFile({
      messages,
      args: ["html", "report.html", "redact"],
      cwd,
      sessionKey: "agent:main:test",
    });
    expect(htmlRes.ok).toBe(true);
    expect(htmlRes.format).toBe("html");
    expect(htmlRes.redacted).toBe(true);
    const htmlContent = fs.readFileSync(path.join(cwd, "report.html"), "utf8");
    expect(htmlContent).toContain("<!DOCTYPE html>");
    expect(htmlContent).toContain("&lt;services&gt;");
    expect(htmlContent).not.toContain(secretToken);

    const escapeRes = await exportTranscriptToFile({
      messages,
      args: ["md", "../outside.md"],
      cwd,
      sessionKey: "agent:main:test",
    });
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.message).toContain("Export refused");
  });

  it("reports a clean relative path without ../ when exporting inside a symlinked cwd", async () => {
    const realRoot = mkTmp("coreblow-export-real-");
    const linkParent = mkTmp("coreblow-export-link-");
    const symlinkCwd = path.join(linkParent, "workspace-link");
    fs.symlinkSync(realRoot, symlinkCwd, "dir");

    const res = await exportTranscriptToFile({
      messages: [{ id: "1", role: "assistant", text: "Hello from symlinked cwd" }],
      args: ["md", "smoke-export.md"],
      cwd: symlinkCwd,
      sessionKey: "agent:main:symlink-test",
    });
    expect(res.ok).toBe(true);
    expect(res.message).toContain("to smoke-export.md");
    expect(res.message).not.toContain("..");
    expect(fs.existsSync(path.join(realRoot, "smoke-export.md"))).toBe(true);
  });

  it("copies the Nth-from-last assistant response with /copy [number]", () => {
    const messages = [
      { id: "1", role: "user" as const, text: "First" },
      { id: "2", role: "assistant" as const, text: "Reply One" },
      { id: "3", role: "user" as const, text: "Second" },
      { id: "4", role: "assistant" as const, text: "Reply Two" },
      { id: "5", role: "assistant" as const, text: "Reply Three" },
    ];

    let copied = "";
    const copyFn = (text: string) => {
      copied = text;
      return { ok: true, method: "mock-clip" };
    };

    const lastRes = copyAssistantResponse({ messages, args: [], copyFn });
    expect(lastRes.ok).toBe(true);
    expect(copied).toBe("Reply Three");

    const secondLastRes = copyAssistantResponse({ messages, args: ["2"], copyFn });
    expect(secondLastRes.ok).toBe(true);
    expect(copied).toBe("Reply Two");

    const outOfRange = selectAssistantMessageForCopy(messages, "5");
    expect(outOfRange.ok).toBe(false);

    const invalidIndex = selectAssistantMessageForCopy(messages, "abc");
    expect(invalidIndex.ok).toBe(false);
  });

  it("builds safe git diff arg arrays for staged, all, session, --stat, and path filters", () => {
    const captured: Array<{ cmd: string; args: readonly string[] }> = [];
    const mockExec = ((cmd: string, args: readonly string[]) => {
      captured.push({ cmd, args });
      return "diff --git a/foo.ts b/foo.ts\n+hello\n";
    }) as unknown as typeof import("node:child_process").execFileSync;

    const staged = runGitDiffAction({
      args: ["staged", "--stat", "src/foo.ts"],
      execFileSyncFn: mockExec,
    });
    expect(staged.ok).toBe(true);
    expect(staged.mode).toBe("staged");
    expect(staged.isStat).toBe(true);
    expect(captured[0]).toEqual({
      cmd: "git",
      args: ["diff", "--cached", "--stat", "--", "src/foo.ts"],
    });

    const allDiff = runGitDiffAction({
      args: ["all", "README.md"],
      execFileSyncFn: mockExec,
    });
    expect(allDiff.ok).toBe(true);
    expect(captured[1]).toEqual({
      cmd: "git",
      args: ["diff", "HEAD", "--", "README.md"],
    });

    const emptySession = runGitDiffAction({
      args: ["session"],
      sessionFiles: [],
      execFileSyncFn: mockExec,
    });
    expect(emptySession.ok).toBe(true);
    expect(emptySession.summary).toContain("No files have been modified");

    const sessionWithFiles = runGitDiffAction({
      args: ["session"],
      sessionFiles: ["src/a.ts", "src/b.ts"],
      execFileSyncFn: mockExec,
    });
    expect(sessionWithFiles.ok).toBe(true);
    expect(captured[2]).toEqual({
      cmd: "git",
      args: ["diff", "--", "src/a.ts", "src/b.ts"],
    });
  });

  it("supports /skills list (no 12-item truncation), search, info, and check", () => {
    const skills = Array.from({ length: 18 }, (_, i) => ({
      name: `skill-${i + 1}`,
      cmd: `/skill-${i + 1}`,
      desc: `Description for skill ${i + 1}`,
      source: i % 2 === 0 ? ("bundled" as const) : ("workspace" as const),
    }));

    const listOut = formatSkillsSummary(skills, "list");
    expect(listOut).toContain("/skill-1 ");
    expect(listOut).toContain("/skill-18 ");
    expect(listOut).not.toContain("showing 12 of");

    const searchOut = formatSkillsSummary(skills, "search skill-1");
    expect(searchOut).toContain("/skill-18");
    expect(searchOut).toContain("/skill-10");

    const infoOut = formatSkillsSummary(skills, "info skill-7");
    expect(infoOut).toContain("Skill Info: skill-7");
    expect(infoOut).toContain("Description for skill 7");

    const checkOut = formatSkillsSummary(skills, "check");
    expect(checkOut).toContain("Skills Integrity Check (18 skills)");
    expect(checkOut).toContain("Status: OK");
  });

  it("supports /curator status, pin, unpin, archive, and list-archived", async () => {
    const stateDir = mkTmp("coreblow-curator-");
    const env = { ...process.env, COREBLOW_STATE_DIR: stateDir };
    saveManagedCuratorSkills(
      [
        {
          id: "sk-deploy",
          name: "Deploy Helper",
          managedBy: "evoloop",
          state: "active",
          lastUsedAtMs: Date.now(),
          useCount: 5,
        },
        {
          id: "sk-legacy",
          name: "Legacy Migration",
          managedBy: "curator",
          state: "stale",
          lastUsedAtMs: Date.now() - 86_400_000 * 20,
          useCount: 1,
        },
      ],
      env,
    );

    const pinOut = await formatCuratorSummary("pin sk-deploy", env);
    expect(pinOut).toContain("Pinned skill");
    expect(loadManagedCuratorSkills(env).find((s) => s.id === "sk-deploy")?.pinned).toBe(true);

    const archiveOut = await formatCuratorSummary("archive sk-legacy", env);
    expect(archiveOut).toContain("Archived skill");
    expect(loadManagedCuratorSkills(env).find((s) => s.id === "sk-legacy")?.state).toBe("archived");

    const listArchivedOut = await formatCuratorSummary("list-archived", env);
    expect(listArchivedOut).toContain("sk-legacy");
    expect(listArchivedOut).toContain("Legacy Migration");

    const statusOut = await formatCuratorSummary("status", env);
    expect(statusOut).toContain("pinned=1");
    expect(statusOut).toContain("archived=1");
  });

  it("supports /kanban list, add, claim, status, and comment CRUD actions", () => {
    const stateDir = mkTmp("coreblow-kanban-");
    const env = { ...process.env, COREBLOW_STATE_DIR: stateDir };

    const addOut = formatKanbanSummary("add Ship release checklist --board ops", { env });
    expect(addOut).toContain("Created Kanban task");
    const idMatch = addOut.match(/task-[a-f0-9]+/);
    expect(idMatch).toBeTruthy();
    const taskId = idMatch![0];

    const claimOut = formatKanbanSummary(`claim ${taskId} alice --board ops`, { env });
    expect(claimOut).toContain(`Claimed ${taskId} by @alice`);

    const statusOut = formatKanbanSummary(`status ${taskId} review --board ops`, { env });
    expect(statusOut).toContain(`Updated ${taskId} -> [review]`);

    const commentOut = formatKanbanSummary(`comment ${taskId} Ready for QA --board ops`, { env });
    expect(commentOut).toContain("Added comment");

    const listOut = formatKanbanSummary("list --board ops", { env });
    expect(listOut).toContain("CoreFlow Kanban [ops]");
    expect(listOut).toContain("[review]");
    expect(listOut).toContain("Ship release checklist");

    const store = new KanbanBoardStore({ boardSlug: "ops", env });
    try {
      const saved = store.getTask(taskId);
      expect(saved?.description).toContain("Ready for QA");
    } finally {
      store.close();
    }
  });

  it("supports /plugins list, info, enable, disable, and auto-update toggles", async () => {
    const fakeCfg: Record<string, unknown> = {
      plugins: { entries: {} },
      update: { auto: { enabled: false } },
    };
    const mutateConfigFn = async (updater: (draft: Record<string, unknown>) => void) => {
      updater(fakeCfg);
    };
    const loadConfigFn = () => fakeCfg as never;

    const enableRes = await handlePluginsAction("enable browser", {
      loadConfigFn,
      mutateConfigFn,
    });
    expect(enableRes.ok).toBe(true);
    expect(enableRes.text).toContain('Plugin "browser" enabled');
    expect(
      ((fakeCfg.plugins as Record<string, unknown>).entries as Record<string, { enabled: boolean }>)
        .browser.enabled,
    ).toBe(true);

    const disableRes = await handlePluginsAction("disable browser", {
      loadConfigFn,
      mutateConfigFn,
    });
    expect(disableRes.ok).toBe(true);
    expect(
      ((fakeCfg.plugins as Record<string, unknown>).entries as Record<string, { enabled: boolean }>)
        .browser.enabled,
    ).toBe(false);

    const autoOn = await handlePluginsAction("auto-update on", {
      loadConfigFn,
      mutateConfigFn,
    });
    expect(autoOn.ok).toBe(true);
    expect(((fakeCfg.update as Record<string, unknown>).auto as { enabled: boolean }).enabled).toBe(
      true,
    );

    const autoStatus = await handlePluginsAction("auto-update", {
      loadConfigFn,
      mutateConfigFn,
    });
    expect(autoStatus.text).toContain("ON");

    expect(formatPluginsSummary("list")).toContain("CoreBlow Plugins");
  });

  it("formats status, mcp, plugins, and doctor summaries", async () => {
    const stateDir = mkTmp("coreblow-state-");
    process.env.COREBLOW_STATE_DIR = stateDir;

    const board = new KanbanBoardStore({ boardSlug: "ops" });
    try {
      board.createTask({ title: "Verify CoreFlow registry" });
    } finally {
      board.close();
    }

    const kanbanOut = formatKanbanSummary("ops");
    expect(kanbanOut).toContain("CoreFlow Kanban [ops]");
    expect(kanbanOut).toContain("Verify CoreFlow registry");

    const statusOut = await formatTuiStatusReport({
      activeModel: "ollama/gemma4:12b",
      reasoningEffort: "medium",
      backend: {
        connection: { url: "local embedded" },
        getStatus: async () => ({ version: "2.6.0" }),
      } as never,
      backendBadge: "Local",
      sessionKey: "agent:main:main",
      messageCount: 3,
      sandboxMode: "off",
      uiMode: "pro",
    });
    expect(statusOut).toContain("ollama/gemma4:12b");
    expect(statusOut).toContain("effort: medium");

    expect(await formatCuratorSummary("")).toContain("Skill Curator Status");
    expect(await formatMcpSummary()).toContain("MCP Servers");
    expect(formatPluginsSummary()).toContain("Bundled catalog:");
    expect(await formatDoctorSummary(1)).toContain("CoreBlow Diagnostics");
  });
});
