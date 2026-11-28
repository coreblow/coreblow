import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GoalContractStore, resolveGoalsDbPath } from "../../agents/goals/index.js";
import { handleCommands } from "./commands-core.js";
import { buildCommandTestParams } from "./commands.test-harness.js";
import { maybeEvaluateGoalContinuation } from "./goal-continuation.js";

describe("/goal chat slash dispatch and post-turn GoalRunner continuation", () => {
  const tempDirs: string[] = [];
  const prevStateDir = process.env.COREBLOW_STATE_DIR;

  function makeTempStateDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-goal-e2e-"));
    tempDirs.push(dir);
    process.env.COREBLOW_STATE_DIR = dir;
    return dir;
  }

  afterEach(() => {
    if (prevStateDir === undefined) {
      delete process.env.COREBLOW_STATE_DIR;
    } else {
      process.env.COREBLOW_STATE_DIR = prevStateDir;
    }
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles /goal set, draft, status, wait, and cancel through shared handleCommands", async () => {
    makeTempStateDir();
    const cfg = { commands: { text: true } };

    const setRes = await handleCommands(buildCommandTestParams("/goal Ship CoreFlow E2E", cfg));
    expect(setRes.shouldContinue).toBe(false);
    expect(setRes.reply?.text).toContain("Activated:");
    expect(setRes.reply?.text).toContain("Objective: Ship CoreFlow E2E");

    const draftRes = await handleCommands(buildCommandTestParams("/goal draft Add tests", cfg));
    expect(draftRes.reply?.text).toContain("[CoreFlow /goal draft] Objective: Add tests");

    const statusRes = await handleCommands(buildCommandTestParams("/goal status", cfg));
    expect(statusRes.reply?.text).toContain("(active, iter 0/20)");

    const waitRes = await handleCommands(buildCommandTestParams("/goal wait 9876", cfg));
    expect(waitRes.reply?.text).toContain("(waiting, iter 0/20)");
    expect(waitRes.reply?.text).toContain("Waiting PID: 9876");

    const cancelRes = await handleCommands(buildCommandTestParams("/goal cancel", cfg));
    expect(cancelRes.reply?.text).toContain("(cancelled, iter 0/20)");
  });

  it("continues via user message until CoreFlow gate passes and emits completion summary", async () => {
    const stateDir = makeTempStateDir();
    const dbPath = resolveGoalsDbPath({ COREBLOW_STATE_DIR: stateDir });
    const store = new GoalContractStore({ COREBLOW_STATE_DIR: stateDir }, dbPath);
    store.createOrReplaceForSession({
      sessionId: "agent:main:main",
      objective: "Make gate pass",
      gateCommands: ["echo verify"],
      maxIterations: 5,
    });
    store.close();

    // Turn 1: deterministic gate fails -> should return continuation user message without modifying system prompt
    const turn1 = await maybeEvaluateGoalContinuation({
      sessionKey: "agent:main:main",
      payloads: [{ text: "Implemented partial fix" }],
      env: { COREBLOW_STATE_DIR: stateDir },
      dbPath,
      runGateCommand: async () => ({
        command: "echo verify",
        exitCode: 1,
        output: "FAIL: assertion mismatch on line 12",
      }),
    });
    expect(turn1.action).toBe("continue");
    if (turn1.action === "continue") {
      expect(turn1.continuationUserMessage).toContain("FAIL: assertion mismatch on line 12");
      expect(turn1.contract.iterations).toBe(1);
    }

    // Turn 2: deterministic gate passes -> should complete and emit summary
    const turn2 = await maybeEvaluateGoalContinuation({
      sessionKey: "agent:main:main",
      payloads: [{ text: "Fixed assertion and verified" }],
      env: { COREBLOW_STATE_DIR: stateDir },
      dbPath,
      runGateCommand: async () => ({
        command: "echo verify",
        exitCode: 0,
        output: "PASS",
      }),
    });
    expect(turn2.action).toBe("complete");
    if (turn2.action === "complete") {
      expect(turn2.summaryText).toContain("[CoreFlow /goal completed (2/5)]: Make gate pass");
      expect(turn2.contract.status).toBe("completed");
    }
  });

  it("halts post-turn loop and emits pause summary when judge parse circuit breaker trips", async () => {
    const stateDir = makeTempStateDir();
    const dbPath = resolveGoalsDbPath({ COREBLOW_STATE_DIR: stateDir });
    const store = new GoalContractStore({ COREBLOW_STATE_DIR: stateDir }, dbPath);
    store.createOrReplaceForSession({
      sessionId: "agent:main:main",
      objective: "Open-ended task",
      maxIterations: 10,
      maxParseFailures: 2,
    });
    store.close();

    const first = await maybeEvaluateGoalContinuation({
      sessionKey: "agent:main:main",
      payloads: [{ text: "Attempt 1" }],
      env: { COREBLOW_STATE_DIR: stateDir },
      dbPath,
      invokeJudge: async () => "not-json",
    });
    expect(first.action).toBe("continue");

    const second = await maybeEvaluateGoalContinuation({
      sessionKey: "agent:main:main",
      payloads: [{ text: "Attempt 2" }],
      env: { COREBLOW_STATE_DIR: stateDir },
      dbPath,
      invokeJudge: async () => "still-not-json",
    });
    expect(second.action).toBe("pause");
    if (second.action === "pause") {
      expect(second.contract.status).toBe("paused");
      expect(second.summaryText).toContain("[CoreFlow /goal paused]:");
      expect(second.summaryText).toContain("Judge parse circuit breaker tripped");
    }
  });
});
