import type { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PersonaEngine } from "../../agents/persona-engine.js";
import { getGlobalMemoryProposalStore } from "../../memory/dialectic-user-model.js";
import { getCheckpointManager } from "../../security/checkpoint-manager.js";
import {
  buildMoaPrompt,
  handleApprovalsCommand,
  handleAutopruneCommand,
  handleBackupCommand,
  handleBgCommand,
  handleBlueprintCommand,
  handleBranchCommand,
  handleBrowserCommand,
  handleBundlesCommand,
  handleBusyCommand,
  handleDebugCommand,
  handleDiscardCommand,
  handleFooterCommand,
  handleHandoffCommand,
  handleHistoryCommand,
  handleImageCommand,
  handleInitCommand,
  handleInsightsCommand,
  handleJourneyCommand,
  handleLearnCommand,
  handleMemoryCommand,
  handleMoaCommand,
  handlePasteCommand,
  handlePauseCommand,
  handlePersonalityCommand,
  handleProfileCommand,
  handlePromptComposeCommand,
  handleRefineCommand,
  handleReloadCommand,
  handleRetryCommand,
  handleReviewCommand,
  handleRollbackCommand,
  handleStatusbarCommand,
  handleSuggestionsCommand,
  handleTimestampsCommand,
  handleTitleCommand,
  handleToolsCommand,
  handleToolsetsCommand,
  handleUndoCommand,
  handleUpdateCommand,
  handleVoiceCommand,
  handleWakeCommand,
  handleWorktreeCommand,
} from "./tui-new-commands.js";

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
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

describe("tui-new-commands: Session & Git", () => {
  it("handles /worktree list, new, prune with safe arg arrays", () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const mockExec = ((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      return "/repo  abc1234 [main]";
    }) as unknown as typeof import("node:child_process").execFileSync;

    const listRes = handleWorktreeCommand({
      args: ["list"],
      cwd: "/tmp/repo",
      execFileSyncFn: mockExec,
    });
    expect(listRes.isError).toBeUndefined();
    expect(calls[0]).toEqual({ cmd: "git", args: ["worktree", "list"] });

    const newRes = handleWorktreeCommand({
      args: ["new", "feat-auth"],
      cwd: "/tmp/repo",
      execFileSyncFn: mockExec,
    });
    expect(newRes.isError).toBeUndefined();
    expect(calls[1]?.args.slice(0, 4)).toEqual(["worktree", "add", "-b", "feat-auth"]);

    const badNew = handleWorktreeCommand({
      args: ["new", "../escape"],
      cwd: "/tmp/repo",
      execFileSyncFn: mockExec,
    });
    expect(badNew.isError).toBe(true);

    const pruneRes = handleWorktreeCommand({
      args: ["prune", "--dry-run"],
      cwd: "/tmp/repo",
      execFileSyncFn: mockExec,
    });
    expect(pruneRes.isError).toBeUndefined();
    expect(calls[2]).toEqual({ cmd: "git", args: ["worktree", "prune", "--dry-run", "-v"] });
  });

  it("handles /backup snapshot create, list, restore, and prune", async () => {
    const stateDir = mkTmp("coreblow-bk-state-");
    const cwd = mkTmp("coreblow-bk-cwd-");
    const env = { ...process.env, COREBLOW_STATE_DIR: stateDir };
    fs.writeFileSync(
      path.join(stateDir, "coreblow.json"),
      JSON.stringify({ uiMode: "pro" }),
      "utf8",
    );

    const createRes = await handleBackupCommand({
      args: ["snapshot", "create", "pre-upgrade"],
      cwd,
      env,
    });
    expect(createRes.isError).toBeUndefined();
    const idMatch = createRes.text.match(/snap_\d+_[a-f0-9]+/);
    expect(idMatch).toBeTruthy();
    const snapId = idMatch![0];

    const listRes = await handleBackupCommand({ args: ["snapshot", "list"], cwd, env });
    expect(listRes.text).toContain(snapId);
    expect(listRes.text).toContain("pre-upgrade");

    // Mutate state file then restore
    fs.writeFileSync(
      path.join(stateDir, "coreblow.json"),
      JSON.stringify({ uiMode: "basic" }),
      "utf8",
    );
    const restoreRes = await handleBackupCommand({
      args: ["snapshot", "restore", snapId],
      cwd,
      env,
    });
    expect(restoreRes.isError).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, "coreblow.json"), "utf8")).uiMode).toBe(
      "pro",
    );

    // Prune keeping 0
    const pruneRes = await handleBackupCommand({ args: ["snapshot", "prune", "0"], cwd, env });
    expect(pruneRes.text).toContain("Pruned 1");

    // Verify /backup export inside a symlinked cwd reports a clean relative filename without `../`
    const realExportRoot = mkTmp("coreblow-backup-real-");
    const linkParent = mkTmp("coreblow-backup-linkparent-");
    const symlinkCwd = path.join(linkParent, "linked-work");
    fs.symlinkSync(realExportRoot, symlinkCwd, "dir");

    const exportRes = await handleBackupCommand({
      args: ["export", "default", "-o", "profile-backup.tar.gz"],
      cwd: symlinkCwd,
      env,
      execFileSyncFn: ((_file: string, tarArgs?: readonly string[]) => {
        const outIdx = tarArgs ? tarArgs.indexOf("-czf") : -1;
        if (outIdx >= 0 && tarArgs?.[outIdx + 1]) {
          fs.writeFileSync(tarArgs[outIdx + 1], "stub-archive", "utf8");
        }
        return "" as unknown as Buffer;
      }) as typeof execFileSync,
    });
    expect(exportRes.isError).toBeUndefined();
    expect(exportRes.text).toContain("to profile-backup.tar.gz.");
    expect(exportRes.text).not.toContain("..");
  });

  it("handles /pause, /title, /branch, /history, /undo, /retry, /discard, /handoff, /review", () => {
    const tmp = mkTmp("coreblow-estop-");
    const estopPath = path.join(tmp, "estop.json");
    expect(handlePauseCommand({ args: ["maintenance"], estopPath }).text).toContain("maintenance");
    expect(handlePauseCommand({ args: ["status"], estopPath }).text).toContain("ACTIVE");
    expect(handlePauseCommand({ args: ["off"], estopPath }).text).toContain("resumed");

    const titleRes = handleTitleCommand({ args: ["Sprint", "42"], sessionKey: "s1" });
    expect(titleRes.action).toEqual({ type: "set_title", title: "Sprint 42" });

    const branchRes = handleBranchCommand({ args: ["--here", "experiment"] });
    expect(branchRes.action).toEqual({ type: "branch_session", name: "experiment", here: true });

    const messages = [
      { id: "1", role: "user" as const, text: "First question" },
      { id: "2", role: "assistant" as const, text: "First answer" },
      { id: "3", role: "user" as const, text: "Second question" },
      { id: "4", role: "error" as const, text: "Timeout" },
    ];

    expect(handleHistoryCommand({ messages, args: ["2"] }).text).toContain("showing 2 of 4");

    const discardRes = handleDiscardCommand({ messages });
    expect(discardRes.action?.type).toBe("discard_messages");
    if (discardRes.action?.type === "discard_messages") {
      expect(discardRes.action.trimmedMessages).toHaveLength(2);
    }

    const retryRes = handleRetryCommand({ messages });
    expect(retryRes.sendPrompt).toBe("Second question");
    expect(retryRes.action?.type).toBe("retry_prompt");

    const undoRes = handleUndoCommand({ messages, args: ["1"] });
    expect(undoRes.action?.type).toBe("undo_messages");
    if (undoRes.action?.type === "undo_messages") {
      expect(undoRes.action.remainingMessages).toHaveLength(2);
    }

    const handoffRes = handleHandoffCommand({
      args: ["telegram"],
      sessionKey: "agent:main:demo",
      activeModel: "openai/gpt-4o",
      messages,
    });
    expect(handoffRes.text).toContain("TELEGRAM");
    expect(handoffRes.text).toContain("/resume agent:main:demo");

    const reviewRes = handleReviewCommand({
      args: ["focus on auth"],
      execFileSyncFn: (() =>
        " src/auth.ts | 12 ++++\n") as unknown as typeof import("node:child_process").execFileSync,
    });
    expect(reviewRes.sendPrompt).toContain("focus on auth");
    expect(reviewRes.sendPrompt).toContain("src/auth.ts");
  });

  it("handles /rollback listing, hand-edit protection, and --all force override", () => {
    const workDir = mkTmp("coreblow-rb-work-");
    const cpDir = mkTmp("coreblow-rb-cp-");
    const targetFile = path.join(workDir, "app.ts");
    fs.writeFileSync(targetFile, "export const v = 1;\n", "utf8");

    const mgr = getCheckpointManager(cpDir);
    const cp = mgr.createCheckpoint(targetFile, "write_file", "sess-1");

    // Agent edits file -> record expected post-edit hash
    const agentContent = "export const v = 2;\n";
    fs.writeFileSync(targetFile, agentContent, "utf8");
    const postAgentHash = crypto.createHash("sha256").update(agentContent).digest("hex");

    // User hand-edits file
    fs.writeFileSync(targetFile, "export const v = 99; // manual\n", "utf8");

    // Bare /rollback lists checkpoints with [hand-edited] marker
    const listRes = handleRollbackCommand({
      args: [],
      sessionId: "sess-1",
      checkpointDir: cpDir,
      expectedPostEditHashes: { [cp.id]: postAgentHash },
    });
    expect(listRes.text).toContain(cp.id);
    expect(listRes.text).toContain("[hand-edited]");

    // Without --all, refuses to overwrite user hand-edit
    const blocked = handleRollbackCommand({
      args: ["1"],
      sessionId: "sess-1",
      checkpointDir: cpDir,
      expectedPostEditHashes: { [cp.id]: postAgentHash },
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("hand-edited");
    expect(fs.readFileSync(targetFile, "utf8")).toContain("manual");

    // With --all, forces rollback
    const forced = handleRollbackCommand({
      args: ["1", "--all"],
      sessionId: "sess-1",
      checkpointDir: cpDir,
      expectedPostEditHashes: { [cp.id]: postAgentHash },
    });
    expect(forced.isError).toBe(false);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("export const v = 1;\n");
  });

  it("handles /prompt ($EDITOR) composer with temp file cleanup", () => {
    let seenTempFile = "";
    const mockSpawn = ((_bin: string, args: readonly string[]) => {
      const filePath = args[args.length - 1]!;
      seenTempFile = filePath;
      fs.appendFileSync(filePath, "\nWrite a benchmark for the parser.\n", "utf8");
      return { status: 0, error: undefined };
    }) as unknown as typeof import("node:child_process").spawnSync;

    const res = handlePromptComposeCommand({
      initialText: "",
      env: { ...process.env, EDITOR: "nano" },
      spawnSyncFn: mockSpawn,
    });
    expect(res.isError).toBeUndefined();
    expect(res.action).toEqual({
      type: "set_composer_text",
      text: "Write a benchmark for the parser.",
    });
    // Temp file must be cleaned up
    expect(fs.existsSync(seenTempFile)).toBe(false);
  });
});

describe("tui-new-commands: Background & Automation", () => {
  it("handles /bg, /moa, /journey, /refine, /learn, /suggestions, and /blueprint", async () => {
    const stateDir = mkTmp("coreblow-auto-state-");
    const cwd = mkTmp("coreblow-auto-cwd-");
    const env = { ...process.env, COREBLOW_STATE_DIR: stateDir };

    expect(handleBgCommand({ args: ["Run", "benchmarks"] }).action).toEqual({
      type: "spawn_background",
      prompt: "Run benchmarks",
    });

    const moaRes = handleMoaCommand({ args: ["--models", "gpt-4o,claude-sonnet", "Design cache"] });
    expect(moaRes.sendPrompt).toContain("gpt-4o, claude-sonnet");
    expect(buildMoaPrompt("Test")).toContain("Mixture-of-Agents");

    const proposalStore = getGlobalMemoryProposalStore(stateDir);
    proposalStore.enqueueProposal({
      content: "Always run pnpm check before commit",
      targetLayer: "episodic",
      source: "test",
    });
    const journeyRes = handleJourneyCommand({ env, baseDir: stateDir });
    expect(journeyRes.text).toContain("Always run pnpm check");

    const refineRes = handleRefineCommand({
      args: ["testing"],
      messages: [{ id: "1", role: "user", text: "Hi" }],
    });
    expect(refineRes.sendPrompt).toContain("Focus area: testing");

    fs.writeFileSync(path.join(cwd, "guide.md"), "# Guide\nUse strict types.\n", "utf8");
    const learnRes = await handleLearnCommand({ args: ["guide.md"], cwd });
    expect(learnRes.sendPrompt).toContain("Use strict types.");

    const suggList = handleSuggestionsCommand({ args: [], env });
    expect(suggList.text).toContain("Suggested Automations");
    const suggAccept = handleSuggestionsCommand({ args: ["accept", "1"], env });
    expect(suggAccept.sendPrompt).toContain("cron automation");
    const suggDismiss = handleSuggestionsCommand({ args: ["dismiss", "2"], env });
    expect(suggDismiss.text).toContain("Dismissed");
    expect(handleSuggestionsCommand({ args: ["catalog"], env }).text).toContain("[dismissed]");

    const bpList = handleBlueprintCommand({ args: [] });
    expect(bpList.text).toContain("pr-review");
    const bpRun = handleBlueprintCommand({ args: ["pr-review", "target=main", "focus=security"] });
    expect(bpRun.sendPrompt).toContain("main");
    expect(bpRun.sendPrompt).toContain("security");
  });
});

describe("tui-new-commands: Info, Config & Tools", () => {
  it("handles /profile, /insights, /debug, /update, /personality, /toolsets, /tools", async () => {
    const stateDir = mkTmp("coreblow-info-state-");
    const env = { ...process.env, COREBLOW_STATE_DIR: stateDir, COREBLOW_PROFILE: "work" };

    const profileRes = handleProfileCommand({ env });
    expect(profileRes.text).toContain("Profile: work");
    expect(profileRes.text).toContain(stateDir);

    const logsDir = path.join(stateDir, "sessions");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "s1.jsonl"),
      [
        JSON.stringify({ timestamp: Date.now(), role: "user", text: "hi" }),
        JSON.stringify({ timestamp: Date.now(), role: "assistant", text: "hello" }),
        JSON.stringify({ timestamp: Date.now(), role: "tool", text: "ok" }),
      ].join("\n"),
      "utf8",
    );
    const insightsRes = handleInsightsCommand({ args: ["7"], env });
    expect(insightsRes.text).toContain("user=1, assistant=1, tools=1");

    const debugRes = handleDebugCommand({ env, errorCount: 2 });
    expect(debugRes.text).toContain("Privacy-Safe Debug Summary");
    expect(debugRes.text).toContain("Session Error Count: 2");

    const updateRes = await handleUpdateCommand({ fetchLatestVersion: async () => "9.9.9" });
    expect(updateRes.text).toContain("v9.9.9");
    expect(updateRes.text).toContain("Update available");

    const engine = new PersonaEngine();
    expect(handlePersonalityCommand({ args: [], sessionKey: "s1", engine }).text).toContain(
      "coder",
    );
    const pAct = handlePersonalityCommand({ args: ["coder"], sessionKey: "s1", engine });
    expect(pAct.action?.type).toBe("set_persona");
    expect(engine.getActive("s1")?.id).toBe("coder");

    expect(handleToolsetsCommand({ args: [] }).text).toContain("CoreBlow Toolsets");
    expect(handleToolsetsCommand({ args: ["coding"] }).text).toContain("Toolset Profile: coding");

    const disRes = handleToolsCommand({ args: ["disable", "exec"], disabledTools: new Set() });
    expect(disRes.action).toEqual({ type: "set_disabled_tools", disabledTools: ["exec"] });
    const enRes = handleToolsCommand({
      args: ["enable", "exec"],
      disabledTools: new Set(["exec"]),
    });
    expect(enRes.action).toEqual({ type: "set_disabled_tools", disabledTools: [] });
  });

  it("handles toggles (/approvals, /statusbar, /timestamps, /footer, /busy, /autoprune, /wake, /voice, /browser, /reload, /bundles, /init, /memory)", async () => {
    const stateDir = mkTmp("coreblow-cfg-state-");
    const cwd = mkTmp("coreblow-init-cwd-");

    expect(handleApprovalsCommand({ args: ["smart"], currentMode: "manual" }).action).toEqual({
      type: "set_approvals_mode",
      mode: "smart",
    });

    const sb = { enabled: true, battery: false, indicator: "unicode" as const };
    expect(handleStatusbarCommand({ args: ["battery", "on"], current: sb }).action).toEqual({
      type: "update_statusbar",
      patch: { battery: true },
    });
    expect(handleStatusbarCommand({ args: ["indicator", "ascii"], current: sb }).action).toEqual({
      type: "update_statusbar",
      patch: { indicator: "ascii" },
    });

    expect(handleTimestampsCommand({ args: ["on"], current: false }).action).toEqual({
      type: "set_timestamps",
      enabled: true,
    });
    expect(handleFooterCommand({ args: ["off"], current: true }).action).toEqual({
      type: "set_footer",
      enabled: false,
    });
    expect(handleBusyCommand({ args: ["steer"], current: "queue" }).action).toEqual({
      type: "set_busy_mode",
      mode: "steer",
    });
    expect(handleAutopruneCommand({ args: ["later"], current: "off" }).action).toEqual({
      type: "set_autoprune",
      mode: "later",
    });

    const wakeOn = await handleWakeCommand({ args: ["on"], baseDir: stateDir });
    expect(wakeOn.text).toContain("ENABLED");
    const wakeTriggers = await handleWakeCommand({
      args: ["triggers", "hey", "coreblow"],
      baseDir: stateDir,
    });
    expect(wakeTriggers.text).toContain("hey, coreblow");
    const wakeStatus = await handleWakeCommand({ args: ["status"], baseDir: stateDir });
    expect(wakeStatus.text).toContain("ON");

    expect(handleVoiceCommand({ args: ["tts"], current: "off" }).action).toEqual({
      type: "set_voice_mode",
      mode: "tts",
    });
    const browserCalls: Array<{ command: string; args: string[]; timeoutMs: number }> = [];
    const mockBrowserRunner = async (params: {
      command: string;
      args: string[];
      timeoutMs: number;
      cwd: string;
    }) => {
      browserCalls.push({
        command: params.command,
        args: params.args,
        timeoutMs: params.timeoutMs,
      });
      const sub = params.args.at(-1);
      if (sub === "status") {
        return { stdout: "Browser running (profile: default, cdp: 127.0.0.1:9222)", stderr: "" };
      }
      if (sub === "start") {
        return { stdout: "Started CoreBlow browser profile default", stderr: "" };
      }
      if (sub === "stop") {
        return { stdout: "Stopped CoreBlow browser profile default", stderr: "" };
      }
      if (sub === "tabs") {
        return { stdout: "1. https://docs.coreblow.com (active)", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const statusRes = await handleBrowserCommand({
      args: ["status"],
      cwd,
      runBrowserCli: mockBrowserRunner,
    });
    expect(statusRes.isError).toBeUndefined();
    expect(statusRes.text).toContain("CoreBlow Browser Control");
    expect(statusRes.text).toContain("Browser running");
    expect(browserCalls.at(-1)?.args.slice(-3)).toEqual(["--browser-profile", "default", "status"]);

    const connectRes = await handleBrowserCommand({
      args: ["connect"],
      cwd,
      runBrowserCli: mockBrowserRunner,
    });
    expect(connectRes.isError).toBeUndefined();
    expect(connectRes.text).toContain("Started CoreBlow browser");
    expect(browserCalls.at(-1)?.args.slice(-3)).toEqual(["--browser-profile", "default", "start"]);

    const disconnectRes = await handleBrowserCommand({
      args: ["disconnect"],
      cwd,
      runBrowserCli: mockBrowserRunner,
    });
    expect(disconnectRes.isError).toBeUndefined();
    expect(disconnectRes.text).toContain("Stopped CoreBlow browser");
    expect(browserCalls.at(-1)?.args.slice(-3)).toEqual(["--browser-profile", "default", "stop"]);

    const tabsRes = await handleBrowserCommand({
      args: ["tabs"],
      cwd,
      runBrowserCli: mockBrowserRunner,
    });
    expect(tabsRes.isError).toBeUndefined();
    expect(tabsRes.text).toContain("https://docs.coreblow.com");
    expect(browserCalls.at(-1)?.args.slice(-3)).toEqual(["--browser-profile", "default", "tabs"]);

    const failedBrowserRes = await handleBrowserCommand({
      args: ["connect"],
      cwd,
      runBrowserCli: async () => {
        const err = Object.assign(new Error("Command failed"), {
          stderr: "Gateway unreachable at ws://127.0.0.1:19496",
        });
        throw err;
      },
    });
    expect(failedBrowserRes.isError).toBe(true);
    expect(failedBrowserRes.text).toContain("Browser connect failed");
    expect(failedBrowserRes.text).toContain("Gateway unreachable");

    const invalidBrowserRes = await handleBrowserCommand({
      args: ["invalid"],
      cwd,
      runBrowserCli: mockBrowserRunner,
    });
    expect(invalidBrowserRes.isError).toBe(true);
    expect(invalidBrowserRes.text).toContain("Usage: /browser");
    expect(handleReloadCommand({ args: ["skills"] }).action).toEqual({
      type: "reload_subsystem",
      target: "skills",
    });

    const bundlesRes = handleBundlesCommand({
      skills: [
        { name: "github", cmd: "/github", desc: "GitHub PR workflow", source: "bundled" },
        { name: "docker", cmd: "/docker", desc: "Docker deploy helper", source: "bundled" },
      ],
      args: ["engineering"],
    });
    expect(bundlesRes.text).toContain("/github");

    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({ name: "demo-app", scripts: { test: "vitest" } }),
      "utf8",
    );
    const initRes = await handleInitCommand({ args: ["Use", "strict", "TS"], cwd });
    expect(initRes.text).toContain("Generated AGENTS.md");
    const agentsMd = fs.readFileSync(path.join(cwd, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("demo-app");
    expect(agentsMd).toContain("Use strict TS");

    const propStore = getGlobalMemoryProposalStore(stateDir);
    const prop = propStore.enqueueProposal({
      content: "Prefer concise replies",
      targetLayer: "episodic",
      source: "tui",
    });
    expect(handleMemoryCommand({ args: ["pending"], baseDir: stateDir }).text).toContain(prop.id);
    expect(handleMemoryCommand({ args: ["approve", prop.id], baseDir: stateDir }).text).toContain(
      "Approved",
    );
    expect(handleMemoryCommand({ args: ["approval", "off"], baseDir: stateDir }).action).toEqual({
      type: "set_memory_approval",
      enabled: false,
    });
  });

  it("handles /image validation and /paste clipboard capture", () => {
    const cwd = mkTmp("coreblow-img-");
    const pngPath = path.join(cwd, "sample.png");
    // Minimal PNG header bytes
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    fs.writeFileSync(pngPath, pngHeader);

    const imgRes = handleImageCommand({ args: ["sample.png"], cwd });
    expect(imgRes.isError).toBeUndefined();
    expect(imgRes.action?.type).toBe("attach_image");
    if (imgRes.action?.type === "attach_image") {
      expect(imgRes.action.attachment.mimeType).toBe("image/png");
      expect(imgRes.action.attachment.source).toBe("file");
    }

    const txtPath = path.join(cwd, "notes.txt");
    fs.writeFileSync(txtPath, "plain text", "utf8");
    expect(handleImageCommand({ args: ["notes.txt"], cwd }).isError).toBe(true);

    // Mock macOS pngpaste writing a valid PNG file
    const pasteRes = handlePasteCommand({
      platform: "darwin",
      tempDir: cwd,
      execFileSyncFn: ((cmd: string, args: readonly string[]) => {
        if (cmd === "pngpaste" && args[0]) {
          fs.writeFileSync(args[0], pngHeader);
          return "";
        }
        throw new Error("unexpected");
      }) as unknown as typeof import("node:child_process").execFileSync,
    });
    expect(pasteRes.isError).toBeUndefined();
    expect(pasteRes.action?.type).toBe("attach_image");
    if (pasteRes.action?.type === "attach_image") {
      expect(pasteRes.action.attachment.source).toBe("clipboard");
      expect(pasteRes.action.attachment.temporary).toBe(true);
    }
  });
});
