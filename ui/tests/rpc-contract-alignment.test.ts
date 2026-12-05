import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CoreBlowApp } from "../src/ui/app.ts";
import { AgentsView, buildAgentsCreatePayload } from "../src/ui/views/agents.ts";
import { ChatView, normalizeApprovalDecision } from "../src/ui/views/chat.ts";
import { CommandPalette } from "../src/ui/views/command-palette.ts";
import { CronView, formatCronSchedule, normalizeCronJob } from "../src/ui/views/cron.ts";
import { SessionsView } from "../src/ui/views/sessions.ts";

const UI_ROOT = path.resolve(import.meta.dirname, "../src/ui");

const DISALLOWED_DEAD_RPC_METHODS = [
  "skills.list",
  "cron.patch",
  "cron.trigger",
  "tools.list",
  "tools.approve",
  "agent.search",
  "sys.config",
  "session.list",
] as const;

function readAllTsFiles(dir: string): Array<{ file: string; content: string }> {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: Array<{ file: string; content: string }> = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...readAllTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push({ file: fullPath, content: fs.readFileSync(fullPath, "utf8") });
    }
  }
  return files;
}

describe("Web Control UI Gateway RPC contract alignment", () => {
  it("never invokes unregistered or legacy Gateway RPC method names", () => {
    const uiFiles = [
      ...readAllTsFiles(path.join(UI_ROOT, "views")),
      ...readAllTsFiles(path.join(UI_ROOT, "controllers")),
    ];
    expect(uiFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const { file, content } of uiFiles) {
      const rel = path.relative(UI_ROOT, file);
      for (const method of DISALLOWED_DEAD_RPC_METHODS) {
        if (content.includes(`"${method}"`) || content.includes(`'${method}'`)) {
          violations.push(`${rel} invokes unregistered RPC "${method}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("wires canonical Gateway RPC names in views and controllers", () => {
    const read = (rel: string) => fs.readFileSync(path.join(UI_ROOT, rel), "utf8");
    expect(read("views/skills.ts")).toContain('"skills.status"');
    expect(read("views/cron.ts")).toContain('"cron.update"');
    expect(read("views/cron.ts")).toContain('"cron.run"');
    expect(read("views/agents.ts")).toContain('"tools.catalog"');
    expect(read("views/debug.ts")).toContain('"tools.catalog"');
    expect(read("views/chat.ts")).toContain('"exec.approval.resolve"');
    expect(read("controllers/agents.ts")).toContain('"agents.list"');
    expect(read("controllers/config.ts")).toContain('"config.get"');
    expect(read("controllers/sessions.ts")).toContain('"sessions.list"');
  });

  it("maps modal approval decisions to valid Gateway exec.approval.resolve values", async () => {
    expect(normalizeApprovalDecision("approve")).toBe("allow-once");
    expect(normalizeApprovalDecision("allow")).toBe("allow-once");
    expect(normalizeApprovalDecision("allow-once")).toBe("allow-once");
    expect(normalizeApprovalDecision("allow-always")).toBe("allow-always");
    expect(normalizeApprovalDecision("deny")).toBe("deny");

    const request = vi.fn().mockResolvedValue({ ok: true });
    const chatView = new ChatView();
    chatView.app = {
      approvalQueue: [{ id: "appr-1", toolCallId: "tc-1", sessionKey: "main", name: "bash", riskLevel: "high", expiresAtMs: Date.now() + 30000, requestedAt: Date.now() }],
      gateway: { getClient: () => ({ connected: true, request }) },
    } as unknown as CoreBlowApp;

    (chatView as any).handleApprovalDecision("appr-1", "approve");
    expect(request).toHaveBeenCalledWith("exec.approval.resolve", {
      id: "appr-1",
      decision: "allow-once",
    });
  });

  it("builds schema-compliant agents.create payloads and applies optional model via agents.update", async () => {
    const payload = buildAgentsCreatePayload({ name: "Code Reviewer", workspace: "" });
    expect(payload).toEqual({
      name: "Code Reviewer",
      workspace: "~/.coreblow/workspace-code-reviewer",
    });
    expect(Object.keys(payload).sort()).toEqual(["name", "workspace"]);

    const request = vi.fn(async (method: string) => {
      if (method === "agents.create") {
        return { ok: true, agentId: "code-reviewer", name: "Code Reviewer", workspace: "~/.coreblow/workspace-code-reviewer" };
      }
      if (method === "agents.list") {
        return { agents: [{ id: "code-reviewer", name: "Code Reviewer" }] };
      }
      if (method === "tools.catalog") {
        return { groups: [] };
      }
      return {};
    });

    const view = new AgentsView();
    view.app = {
      gateway: { getClient: () => ({ connected: true, request }) },
    } as unknown as CoreBlowApp;
    view.newName = "Code Reviewer";
    view.newModel = "gpt-5.4";

    await (view as any).createAgent();
    expect(request).toHaveBeenNthCalledWith(1, "agents.create", {
      name: "Code Reviewer",
      workspace: "~/.coreblow/workspace-code-reviewer",
    });
    expect(request).toHaveBeenNthCalledWith(2, "agents.update", {
      agentId: "code-reviewer",
      model: "gpt-5.4",
    });
    expect(view.agents[0]?.name).toBe("Code Reviewer");
    expect(view.agents[0]?.state).toBe("idle");
  });

  it("reads canonical key (or fallback id/sessionId) from sessions.create in SessionsView and CommandPalette", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.create") {
        return { ok: true, key: "agent:main:dashboard:new-1", sessionId: "uuid-new-1" };
      }
      return { sessions: [] };
    });
    const applySettings = vi.fn();
    const setTab = vi.fn();
    const app = {
      settings: { gatewayUrl: "ws://127.0.0.1:19496", token: "", theme: "core", themeMode: "dark", locale: "en", sessionKey: "main" },
      chat: { sessionKey: "main" },
      gateway: { getClient: () => ({ connected: true, request }) },
      applySettings,
      setTab,
      addEventLog: vi.fn(),
    } as unknown as CoreBlowApp;

    const sessionsView = new SessionsView();
    sessionsView.app = app;
    await (sessionsView as any).createNewSession();
    expect(app.chat.sessionKey).toBe("agent:main:dashboard:new-1");
    expect(applySettings).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:main:dashboard:new-1" }));
    expect(setTab).toHaveBeenCalledWith("chat");

    app.chat.sessionKey = "main";
    const palette = new CommandPalette();
    palette.app = app;
    (palette as any).executeItem({ id: "new-session", labelKey: "common.new", category: "action", action: "act:new-session" });
    await vi.waitFor(() => {
      expect(app.chat.sessionKey).toBe("agent:main:dashboard:new-1");
    });
  });

  it("formats Gateway CronSchedule objects, reads job.state, and requests includeDisabled in CronView", async () => {
    expect(formatCronSchedule({ kind: "cron", expr: "0 9 * * *", tz: "Asia/Jakarta" })).toBe("0 9 * * * (Asia/Jakarta)");
    expect(formatCronSchedule({ kind: "every", everyMs: 300_000 })).toBe("every 5m");
    expect(formatCronSchedule({ kind: "at", at: "2026-12-06T00:00:00Z" })).toBe("at 2026-12-06T00:00:00Z");

    const normalized = normalizeCronJob({
      id: "job-1",
      name: "Nightly Digest",
      schedule: { kind: "cron", expr: "0 2 * * *" },
      enabled: false,
      state: { lastRunAtMs: 1733356800000, lastRunStatus: "error" },
    });
    expect(normalized).toEqual({
      id: "job-1",
      name: "Nightly Digest",
      schedule: "0 2 * * *",
      enabled: false,
      lastRun: 1733356800000,
      nextRun: undefined,
      runCount: 0,
      status: "error",
    });

    const request = vi.fn().mockResolvedValue({
      jobs: [{ id: "job-1", name: "Digest", schedule: { kind: "every", everyMs: 60_000 }, enabled: false, state: { runningAtMs: 123 } }],
    });
    const cronView = new CronView();
    cronView.app = {
      gateway: { getClient: () => ({ connected: true, request }) },
      addEventLog: vi.fn(),
    } as unknown as CoreBlowApp;
    await (cronView as any).loadJobs();
    expect(request).toHaveBeenCalledWith("cron.list", { includeDisabled: true });
    expect(cronView.jobs[0]?.schedule).toBe("every 1m");
    expect(cronView.jobs[0]?.status).toBe("running");
  });
});
