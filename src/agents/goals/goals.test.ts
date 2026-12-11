import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  draftGoalContractText,
  evaluateGoalTurn,
  executeGoalCommand,
  GOAL_GATE_OUTPUT_TAIL_CHARS,
  GOAL_JUDGE_MAX_TOKENS,
  GoalContractStore,
  parseGoalCommand,
} from "./index.js";

describe("persistent /goal loop (CoreFlow 5-Gate Judge)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeStore(): { store: GoalContractStore; env: NodeJS.ProcessEnv } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-goals-test-"));
    tempDirs.push(dir);
    const env = { ...process.env, COREBLOW_STATE_DIR: dir };
    return { store: new GoalContractStore(env), env };
  }

  it("persists goal contracts in SQLite WAL (0o600) across store reloads", () => {
    const { store, env } = makeStore();
    expect(store.getJournalMode()).toBe("wal");
    expect(fs.statSync(store.dbPath).mode & 0o777).toBe(0o600);

    const created = store.createOrReplaceForSession({
      sessionId: "sess-1",
      objective: "Ship Tool Search",
      acceptanceCriteria: ["tsgo passes", "tests pass"],
      gateCommands: ["pnpm check"],
    });
    store.close();

    const reloaded = new GoalContractStore(env);
    try {
      const loaded = reloaded.getLatestForSession("sess-1");
      expect(loaded?.id).toBe(created.id);
      expect(loaded?.objective).toBe("Ship Tool Search");
      expect(loaded?.status).toBe("active");
    } finally {
      reloaded.close();
    }
  });

  it("short-circuits failing CoreFlow gates (3000-char tail) without calling judge LLM", async () => {
    const { store } = makeStore();
    try {
      const contract = store.createOrReplaceForSession({
        sessionId: "sess-gate",
        objective: "Fix build",
        gateCommands: ["corepack pnpm check"],
      });
      const invokeJudge = vi.fn();
      const hugeOutput = `${"x".repeat(4500)}ERROR_AT_TAIL`;

      const result = await evaluateGoalTurn({
        store,
        contractId: contract.id,
        assistantResponse: "Done",
        runGateCommand: async (command) => ({
          command,
          exitCode: 1,
          output: hugeOutput,
        }),
        invokeJudge,
      });

      expect(result.action).toBe("continue");
      expect(result.bypassedJudgeViaCoreFlowGate).toBe(true);
      expect(invokeJudge).not.toHaveBeenCalled();
      expect(result.continuationUserMessage).toContain("ERROR_AT_TAIL");
      expect(result.contract.lastGateOutput?.length).toBe(GOAL_GATE_OUTPUT_TAIL_CHARS);
    } finally {
      store.close();
    }
  });

  it("enforces separate parse (max 3) and transport (max 5) circuit breakers with 4096 judge budget", async () => {
    const { store } = makeStore();
    try {
      const parseContract = store.createOrReplaceForSession({
        sessionId: "sess-parse",
        objective: "Test parse breaker",
      });
      let observedMaxTokens = 0;
      for (let i = 0; i < 3; i += 1) {
        const res = await evaluateGoalTurn({
          store,
          contractId: parseContract.id,
          assistantResponse: "working",
          invokeJudge: async ({ maxTokens }) => {
            observedMaxTokens = maxTokens;
            return "not-json";
          },
        });
        expect(res.action).toBe(i < 2 ? "continue" : "pause");
      }
      expect(observedMaxTokens).toBe(GOAL_JUDGE_MAX_TOKENS);
      expect(store.getById(parseContract.id)?.consecutiveParseFailures).toBe(3);

      const transportContract = store.createOrReplaceForSession({
        sessionId: "sess-transport",
        objective: "Test transport breaker",
      });
      for (let i = 0; i < 5; i += 1) {
        const res = await evaluateGoalTurn({
          store,
          contractId: transportContract.id,
          assistantResponse: "working",
          invokeJudge: async () => {
            throw new Error("HTTP 503 upstream timeout");
          },
        });
        expect(res.action).toBe(i < 4 ? "continue" : "pause");
      }
      expect(store.getById(transportContract.id)?.consecutiveTransportFailures).toBe(5);
    } finally {
      store.close();
    }
  });

  it("parses /goal subcommands cleanly", () => {
    expect(parseGoalCommand("")).toEqual({ action: "status" });
    expect(parseGoalCommand("status")).toEqual({ action: "status" });
    expect(parseGoalCommand("show")).toEqual({ action: "show" });
    expect(parseGoalCommand("subgoals")).toEqual({ action: "subgoals" });
    expect(parseGoalCommand("subgoals list")).toEqual({ action: "subgoals" });
    expect(parseGoalCommand("add All unit tests pass")).toEqual({
      action: "add",
      criterion: "All unit tests pass",
    });
    expect(parseGoalCommand("add")).toEqual({
      action: "error",
      message: "Usage: /goal add <criterion>",
    });
    expect(parseGoalCommand("remove 2")).toEqual({ action: "remove", target: 2 });
    expect(parseGoalCommand("remove all")).toEqual({ action: "remove", target: "all" });
    expect(parseGoalCommand("remove ALL")).toEqual({ action: "remove", target: "all" });
    expect(parseGoalCommand("remove")).toEqual({
      action: "error",
      message: "Usage: /goal remove <N|all>",
    });
    expect(parseGoalCommand("remove 0")).toEqual({
      action: "error",
      message: "Usage: /goal remove <N|all>",
    });
    expect(parseGoalCommand("remove abc")).toEqual({
      action: "error",
      message: "Usage: /goal remove <N|all>",
    });
    expect(parseGoalCommand("gate add pnpm check")).toEqual({
      action: "gate_add",
      command: "pnpm check",
    });
    expect(parseGoalCommand("gate add")).toEqual({
      action: "error",
      message: "Usage: /goal gate add <cmd>",
    });
    expect(parseGoalCommand("gate")).toEqual({
      action: "error",
      message: "Usage: /goal gate add <cmd>",
    });
    expect(parseGoalCommand("pause")).toEqual({ action: "pause" });
    expect(parseGoalCommand("pause waiting for review")).toEqual({
      action: "pause",
      reason: "waiting for review",
    });
    expect(parseGoalCommand("resume")).toEqual({ action: "resume" });
    expect(parseGoalCommand("unwait")).toEqual({ action: "unwait" });
    expect(parseGoalCommand("cancel")).toEqual({ action: "cancel" });
    expect(parseGoalCommand("clear")).toEqual({ action: "cancel" });
    expect(parseGoalCommand("stop")).toEqual({ action: "cancel" });
    expect(parseGoalCommand("wait 4242")).toEqual({ action: "wait", pid: 4242 });
    expect(parseGoalCommand("wait abc")).toEqual({
      action: "error",
      message: "Usage: /goal wait <pid>",
    });
    expect(parseGoalCommand("draft Build Tool Search")).toEqual({
      action: "draft",
      objective: "Build Tool Search",
    });
    expect(parseGoalCommand("-- pause and check tests")).toEqual({
      action: "set",
      objective: "pause and check tests",
    });
    expect(parseGoalCommand("--")).toEqual({
      action: "error",
      message: "Usage: /goal -- <objective>",
    });
    expect(parseGoalCommand("Implement Phase 3")).toEqual({
      action: "set",
      objective: "Implement Phase 3",
    });
    // Sentences starting with single-word commands remain objectives
    expect(parseGoalCommand("Show full coverage report")).toEqual({
      action: "set",
      objective: "Show full coverage report",
    });
    expect(parseGoalCommand("Waiting for deploy script to finish")).toEqual({
      action: "set",
      objective: "Waiting for deploy script to finish",
    });
    expect(draftGoalContractText("Ship it").gateCommands).toEqual(["corepack pnpm check"]);
  });

  it("executes show, add, remove, subgoals, gate add, pause, resume, and unwait end-to-end", () => {
    const { store } = makeStore();
    const sessionId = "sess-subcommands";
    const run = (rawArgs: string) => executeGoalCommand({ rawArgs, sessionId, store });

    try {
      // No active contract edge cases
      expect(run("show")).toContain("No active or recent /goal contract");
      expect(run("subgoals")).toContain("No active or recent /goal contract");
      expect(run("add First criterion")).toContain("Run `/goal <objective>` first");
      expect(run("remove 1")).toContain("No active or recent /goal contract");
      expect(run("gate add pnpm test")).toContain("Run `/goal <objective>` first");
      expect(run("pause")).toContain("No /goal contract found to pause");
      expect(run("resume")).toContain("No /goal contract found to resume");
      expect(run("unwait")).toContain("No /goal contract found");

      // Create goal
      const activated = run("Ship CoreBlow embedded loop");
      expect(activated).toContain("Activated:");
      expect(activated).toContain("Ship CoreBlow embedded loop");

      // Empty subgoals & show
      expect(run("subgoals")).toContain("No subgoals or acceptance criteria defined");
      const emptyShow = run("show");
      expect(emptyShow).toContain("Acceptance criteria: (none)");
      expect(emptyShow).toContain("Gate commands: (none)");

      // Add criteria
      const added1 = run("add Unit tests pass");
      expect(added1).toContain("Added criterion #1: Unit tests pass");
      expect(added1).toContain("1. [ ] Unit tests pass");
      const added2 = run("add Zero tsgo errors");
      expect(added2).toContain("Added criterion #2: Zero tsgo errors");
      expect(added2).toContain("2. [ ] Zero tsgo errors");

      // Subgoals lists numbered checklist
      const subgoals = run("subgoals");
      expect(subgoals).toContain("1. [ ] Unit tests pass");
      expect(subgoals).toContain("2. [ ] Zero tsgo errors");

      // Add gate commands + duplicate protection
      const gate1 = run("gate add pnpm check");
      expect(gate1).toContain("Added gate command #1: pnpm check");
      const gateDup = run("gate add pnpm check");
      expect(gateDup).toContain("Gate command already configured: pnpm check");
      const gate2 = run("gate add pnpm test");
      expect(gate2).toContain("Added gate command #2: pnpm test");

      // Show displays criteria + gates
      const fullShow = run("show");
      expect(fullShow).toContain("1. Unit tests pass");
      expect(fullShow).toContain("2. Zero tsgo errors");
      expect(fullShow).toContain("1. pnpm check");
      expect(fullShow).toContain("2. pnpm test");

      // Remove out-of-range, remove #1, remove all
      expect(run("remove 9")).toContain("Criterion #9 not found (1..2 available)");
      const removed1 = run("remove 1");
      expect(removed1).toContain("Removed criterion #1: Unit tests pass");
      expect(store.getLatestForSession(sessionId)?.acceptanceCriteria).toEqual([
        "Zero tsgo errors",
      ]);
      const removedAll = run("remove all");
      expect(removedAll).toContain("Removed all 1 acceptance criteria");
      expect(store.getLatestForSession(sessionId)?.acceptanceCriteria).toEqual([]);
      expect(run("remove 1")).toContain("No acceptance criteria to remove");

      // Pause with reason + resume clears pauseReason & breaker counters
      const latestBeforePause = store.getLatestForSession(sessionId)!;
      store.update(latestBeforePause.id, {
        consecutiveParseFailures: 2,
        consecutiveTransportFailures: 4,
      });
      const paused = run("pause Waiting on API token");
      expect(paused).toContain("(paused,");
      expect(paused).toContain("Reason: Waiting on API token");
      const resumed = run("resume");
      expect(resumed).toContain("Resumed:");
      expect(resumed).toContain("(active,");
      const afterResume = store.getLatestForSession(sessionId)!;
      expect(afterResume.status).toBe("active");
      expect(afterResume.pauseReason).toBeNull();
      expect(afterResume.consecutiveParseFailures).toBe(0);
      expect(afterResume.consecutiveTransportFailures).toBe(0);

      // Unwait when not waiting
      expect(run("unwait")).toContain("is not waiting");

      // Wait + unwait
      const waiting = run("wait 12345");
      expect(waiting).toContain("(waiting,");
      expect(waiting).toContain("Waiting PID: 12345");
      const unwaited = run("unwait");
      expect(unwaited).toContain("Cleared wait state:");
      expect(unwaited).toContain("(active,");
      expect(store.getLatestForSession(sessionId)?.waitPid).toBeNull();

      // Cancel prevents pause & resume
      const cancelled = run("cancel");
      expect(cancelled).toContain("(cancelled,");
      expect(run("pause")).toContain("already cancelled and cannot be paused");
      expect(run("resume")).toContain("is cancelled and cannot be resumed");
    } finally {
      store.close();
    }
  });
});
