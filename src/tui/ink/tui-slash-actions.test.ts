import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KanbanBoardStore } from "../../agents/kanban/kanban-db.js";
import {
  exportTranscriptToFile,
  formatCuratorSummary,
  formatDoctorSummary,
  formatKanbanSummary,
  formatMcpSummary,
  formatPluginsSummary,
  formatSkillsSummary,
  formatTuiStatusReport,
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
  it("exports transcripts to markdown and json safely within cwd and rejects escape", async () => {
    const cwd = mkTmp("coreblow-export-");
    const messages = [
      { id: "1", role: "user" as const, text: "Check status" },
      { id: "2", role: "assistant" as const, text: "All services healthy." },
    ];

    const mdRes = await exportTranscriptToFile({
      messages,
      args: ["md", "transcript.md"],
      cwd,
      sessionKey: "agent:main:test",
    });
    expect(mdRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "transcript.md"), "utf8")).toContain(
      "All services healthy.",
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

    const escapeRes = await exportTranscriptToFile({
      messages,
      args: ["md", "../outside.md"],
      cwd,
      sessionKey: "agent:main:test",
    });
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.message).toContain("Export refused");
  });

  it("formats status, kanban, skills, curator, mcp, plugins, and doctor summaries", async () => {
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

    const skillsOut = formatSkillsSummary(
      [{ name: "github", cmd: "/github", desc: "GitHub CLI workflow", source: "bundled" }],
      "git",
    );
    expect(skillsOut).toContain("/github [bundled]");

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
