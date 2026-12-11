import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoalContract } from "../agents/goals/index.js";
import { isEmbeddedMode, setEmbeddedMode } from "../infra/embedded-mode.js";
import { defaultRuntime } from "../runtime.js";
import { upsertUnifiedSession } from "../sessions/unified-session-store.js";

const agentCommandFromIngressMock = vi.fn();
let registeredListener: ((evt: unknown) => void) | undefined;
const embeddedEventTimestamp = Date.parse("2026-05-09T07:26:00.000Z");

vi.mock("../agents/agent-command.js", () => ({
  agentCommandFromIngress: (...args: unknown[]) => agentCommandFromIngressMock(...args),
}));

vi.mock("../infra/agent-events.js", () => ({
  onAgentEvent: (listener: (evt: unknown) => void) => {
    registeredListener = listener;
    return () => {
      if (registeredListener === listener) {
        registeredListener = undefined;
      }
    };
  },
}));

function deferred<T>() {
  let resolve: ((value: T) => void) | undefined;
  let reject: ((error?: unknown) => void) | undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  if (!resolve || !reject) {
    throw new Error("Expected deferred callbacks to be initialized");
  }
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe("EmbeddedTuiBackend", () => {
  const originalRuntimeLog = defaultRuntime.log;
  const originalRuntimeError = defaultRuntime.error;
  const originalStateDir = process.env.COREBLOW_STATE_DIR;
  let tempStateDir = "";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(embeddedEventTimestamp);
    tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-embedded-tui-test-"));
    process.env.COREBLOW_STATE_DIR = tempStateDir;
    agentCommandFromIngressMock.mockReset();
    registeredListener = undefined;
    setEmbeddedMode(false);
    defaultRuntime.log = originalRuntimeLog;
    defaultRuntime.error = originalRuntimeError;
  });

  afterEach(() => {
    vi.useRealTimers();
    setEmbeddedMode(false);
    defaultRuntime.log = originalRuntimeLog;
    defaultRuntime.error = originalRuntimeError;
    if (originalStateDir === undefined) {
      delete process.env.COREBLOW_STATE_DIR;
    } else {
      process.env.COREBLOW_STATE_DIR = originalStateDir;
    }
    if (tempStateDir) {
      fs.rmSync(tempStateDir, { recursive: true, force: true });
      tempStateDir = "";
    }
  });

  it("bridges assistant and lifecycle events into chat events", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    const pending = deferred<{
      payloads: Array<{ text: string }>;
      meta: Record<string, unknown>;
    }>();
    agentCommandFromIngressMock.mockReturnValueOnce(pending.promise);

    const backend = new EmbeddedTuiBackend();
    const events: Array<{ event: string; payload: unknown }> = [];
    const onConnected = vi.fn();
    backend.onConnected = onConnected;
    backend.onEvent = (evt) => {
      events.push({ event: evt.event, payload: evt.payload });
    };

    backend.start();
    await flushMicrotasks();
    expect(onConnected).toHaveBeenCalledTimes(1);

    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "hello",
      runId: "run-local-1",
    });

    registeredListener?.({
      runId: "run-local-1",
      stream: "assistant",
      data: { text: "hello", delta: "hello" },
    });
    registeredListener?.({
      runId: "run-local-1",
      stream: "lifecycle",
      data: { phase: "end", stopReason: "stop" },
    });

    pending.resolve({ payloads: [{ text: "hello" }], meta: {} });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        event: "agent",
        payload: {
          runId: "run-local-1",
          stream: "assistant",
          data: { text: "hello", delta: "hello" },
        },
      },
      {
        event: "chat",
        payload: {
          runId: "run-local-1",
          sessionKey: "agent:main:main",
          state: "delta",
          deltaText: "hello",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "hello" }],
            timestamp: embeddedEventTimestamp,
          },
        },
      },
      {
        event: "agent",
        payload: {
          runId: "run-local-1",
          stream: "lifecycle",
          data: { phase: "end", stopReason: "stop" },
        },
      },
      {
        event: "chat",
        payload: {
          runId: "run-local-1",
          sessionKey: "agent:main:main",
          state: "final",
          stopReason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "hello" }],
            timestamp: embeddedEventTimestamp,
          },
        },
      },
    ]);
  });

  it("emits side-result events for local /btw runs", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    agentCommandFromIngressMock.mockResolvedValueOnce({
      payloads: [{ text: "nothing important" }],
      meta: {},
    });

    const backend = new EmbeddedTuiBackend();
    const events: Array<{ event: string; payload: unknown }> = [];
    backend.onEvent = (evt) => {
      events.push({ event: evt.event, payload: evt.payload });
    };

    backend.start();
    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "/btw what changed?",
      runId: "run-btw-1",
    });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        event: "chat.side_result",
        payload: {
          kind: "btw",
          runId: "run-btw-1",
          sessionKey: "agent:main:main",
          question: "what changed?",
          text: "nothing important",
        },
      },
      {
        event: "chat",
        payload: {
          runId: "run-btw-1",
          sessionKey: "agent:main:main",
          state: "final",
        },
      },
    ]);
  });

  it("passes explicit chat timeouts to the agent command as seconds", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    agentCommandFromIngressMock.mockResolvedValueOnce({
      payloads: [{ text: "hello" }],
      meta: {},
    });

    const backend = new EmbeddedTuiBackend();
    backend.start();
    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "Wake up, my friend!",
      runId: "run-explicit-timeout",
      timeoutMs: 300_000,
    });
    await flushMicrotasks();

    expect(agentCommandFromIngressMock).toHaveBeenCalledTimes(1);
    const ingressOptions = agentCommandFromIngressMock.mock.calls.at(0)?.[0] as
      | { timeout?: unknown; provider?: unknown }
      | undefined;
    expect(ingressOptions?.timeout).toBe("300");
    expect(ingressOptions?.provider).toBeUndefined();
  });

  it("does not force anthropic default provider override when routing configured or custom models", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    agentCommandFromIngressMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {},
    });

    const backend = new EmbeddedTuiBackend();
    backend.start();
    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "halo",
      runId: "run-no-provider-override",
    });
    await flushMicrotasks();

    const ingressOptions = agentCommandFromIngressMock.mock.calls.at(0)?.[0] as
      | Record<string, unknown>
      | undefined;
    expect(ingressOptions).toBeDefined();
    expect(ingressOptions).not.toHaveProperty("provider");
  });

  it("aborts active local runs and restores embedded mode", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    let capturedSignal: AbortSignal | undefined;
    agentCommandFromIngressMock.mockImplementationOnce((opts: { abortSignal?: AbortSignal }) => {
      capturedSignal = opts.abortSignal;
      return new Promise((_, reject) => {
        opts.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    });

    const backend = new EmbeddedTuiBackend();
    backend.start();
    expect(isEmbeddedMode()).toBe(true);

    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "long task",
      runId: "run-abort-1",
    });

    const result = await backend.abortChat({
      sessionKey: "agent:main:main",
      runId: "run-abort-1",
    });
    await flushMicrotasks();

    expect(result).toEqual({ ok: true, aborted: true });
    expect(capturedSignal?.aborted).toBe(true);

    backend.stop();
    expect(isEmbeddedMode()).toBe(false);
    expect(defaultRuntime.log).toBe(originalRuntimeLog);
    expect(defaultRuntime.error).toBe(originalRuntimeError);
  });

  it("preserves 1-2 character leading fragments before emitting the first >=3 char delta", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    const pending = deferred<{
      payloads: Array<{ text: string }>;
      meta: Record<string, unknown>;
    }>();
    agentCommandFromIngressMock.mockReturnValueOnce(pending.promise);

    const backend = new EmbeddedTuiBackend();
    const deltas: string[] = [];
    backend.onEvent = (evt) => {
      if (evt.event === "chat") {
        const payload = evt.payload as { state?: string; deltaText?: string };
        if (payload.state === "delta" && typeof payload.deltaText === "string") {
          deltas.push(payload.deltaText);
        }
      }
    };

    backend.start();
    await flushMicrotasks();

    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "hi",
      runId: "run-short-lead",
    });

    registeredListener?.({
      runId: "run-short-lead",
      stream: "assistant",
      data: { text: "T" },
    });
    registeredListener?.({
      runId: "run-short-lead",
      stream: "assistant",
      data: { text: "Ti" },
    });
    registeredListener?.({
      runId: "run-short-lead",
      stream: "assistant",
      data: { text: "Tid" },
    });
    registeredListener?.({
      runId: "run-short-lead",
      stream: "assistant",
      data: { text: "Tidak" },
    });

    pending.resolve({ payloads: [{ text: "Tidak" }], meta: {} });
    await flushMicrotasks();

    expect(deltas).toEqual(["Tid", "ak"]);
    expect(deltas.join("")).toBe("Tidak");
  });

  it("persists per-session patchSession overrides and applies model, thinking, verbose, permissionMode, and persona", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    agentCommandFromIngressMock.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: {},
    });

    const backend = new EmbeddedTuiBackend();
    backend.start();

    const patched = await backend.patchSession({
      key: "agent:main:main",
      model: "nvidia/nemotron-3-super-120b-a12b",
      thinkingLevel: "off",
      verboseLevel: "full",
      fastMode: true,
      permissionMode: "plan",
      persona: "coder",
      label: "Refactor sprint",
    });

    expect(patched.ok).toBe(true);
    expect(patched.entry.model).toBe("nemotron-3-super-120b-a12b");
    expect(patched.entry.modelProvider).toBe("nvidia");
    expect(patched.entry.thinkingLevel).toBe("off");
    expect(patched.entry.verboseLevel).toBe("full");
    expect(patched.entry.fastMode).toBe(true);
    expect(patched.entry.label).toBe("Refactor sprint");
    expect(patched.resolved).toEqual({
      modelProvider: "nvidia",
      model: "nemotron-3-super-120b-a12b",
    });
    expect(backend.getPermissionMode("agent:main:main")).toBe("plan");
    expect(backend.getPersona("agent:main:main")).toBe("coder");

    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "inspect architecture",
      runId: "run-patched-1",
    });
    await flushMicrotasks();

    const call1 = agentCommandFromIngressMock.mock.calls.at(0)?.[0] as Record<string, unknown>;
    expect(call1.model).toBe("nvidia/nemotron-3-super-120b-a12b");
    expect(call1.thinking).toBe("off");
    expect(call1.verbose).toBe("full");
    expect(call1.extraSystemPrompt).toEqual(expect.stringContaining("[Permission mode: plan]"));
    expect(call1.extraSystemPrompt).toEqual(expect.stringContaining("expert software engineer"));
    expect(call1.streamParams).toEqual({ temperature: 0.3, fastMode: true });
    expect(call1).not.toHaveProperty("provider");

    // Preserve "max" and "xhigh" thinking levels without dropping or coercing them
    await backend.patchSession({ key: "agent:main:main", thinkingLevel: "max" });
    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "deep analysis",
      runId: "run-patched-max",
    });
    await flushMicrotasks();
    expect(
      (agentCommandFromIngressMock.mock.calls.at(1)?.[0] as Record<string, unknown> | undefined)
        ?.thinking,
    ).toBe("max");

    await backend.patchSession({ key: "agent:main:main", thinkingLevel: "xhigh" });
    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "extra high analysis",
      runId: "run-patched-xhigh",
    });
    await flushMicrotasks();
    expect(
      (agentCommandFromIngressMock.mock.calls.at(2)?.[0] as Record<string, unknown> | undefined)
        ?.thinking,
    ).toBe("xhigh");

    // Explicit per-turn thinking: "off" overrides stored session thinkingLevel
    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "quick reply",
      thinking: "off",
      runId: "run-explicit-off",
    });
    await flushMicrotasks();
    expect(
      (agentCommandFromIngressMock.mock.calls.at(3)?.[0] as Record<string, unknown> | undefined)
        ?.thinking,
    ).toBe("off");

    // Clearing overrides via null and dedicated setters
    await backend.patchSession({
      key: "agent:main:main",
      model: null,
      thinkingLevel: null,
      verboseLevel: null,
      fastMode: null,
    });
    backend.setPermissionMode("agent:main:main", "auto");
    backend.setPersona("agent:main:main", null);

    expect(backend.getPermissionMode("agent:main:main")).toBe("auto");
    expect(backend.getPersona("agent:main:main")).toBeUndefined();

    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "clean turn",
      runId: "run-cleared",
    });
    await flushMicrotasks();

    const clearedCall = agentCommandFromIngressMock.mock.calls.at(4)?.[0] as Record<
      string,
      unknown
    >;
    expect(clearedCall.model).toBeUndefined();
    expect(clearedCall.thinking).toBeUndefined();
    expect(clearedCall.verbose).toBeUndefined();
    expect(clearedCall.extraSystemPrompt).toBeUndefined();
    expect(clearedCall.streamParams).toBeUndefined();
  });

  it("rotates sessionId, increments resetEpoch, clears transcript, and starts subsequent turns clean on resetSession", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    agentCommandFromIngressMock.mockResolvedValue({
      payloads: [{ text: "fresh answer" }],
      meta: {},
    });

    const sessionKey = "agent:main:reset-test";
    upsertUnifiedSession({
      id: sessionKey,
      title: "Old session",
      createdAt: embeddedEventTimestamp,
      updatedAt: embeddedEventTimestamp,
      surface: "cli",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "old question",
          createdAt: embeddedEventTimestamp,
        },
      ],
    });

    const backend = new EmbeddedTuiBackend();
    backend.start();

    const beforeReset = await backend.loadHistory({ sessionKey });
    expect(beforeReset.messages).toHaveLength(1);

    const reset1 = await backend.resetSession(sessionKey, "reset");
    expect(reset1.ok).toBe(true);
    expect(reset1.resetEpoch).toBe(1);
    expect(reset1.sessionId).not.toBe(sessionKey);

    const afterReset = await backend.loadHistory({ sessionKey });
    expect(afterReset.messages).toEqual([]);

    await backend.sendChat({
      sessionKey,
      message: "first turn after reset",
      runId: "run-after-reset-1",
    });
    await flushMicrotasks();

    const ingressAfterReset1 = agentCommandFromIngressMock.mock.calls.at(0)?.[0] as Record<
      string,
      unknown
    >;
    expect(ingressAfterReset1.sessionId).toBe(reset1.sessionId);

    const reset2 = await backend.resetSession(sessionKey, "new");
    expect(reset2.resetEpoch).toBe(2);
    expect(reset2.sessionId).not.toBe(reset1.sessionId);

    await backend.sendChat({
      sessionKey,
      message: "first turn after second reset",
      runId: "run-after-reset-2",
    });
    await flushMicrotasks();

    const ingressAfterReset2 = agentCommandFromIngressMock.mock.calls.at(1)?.[0] as Record<
      string,
      unknown
    >;
    expect(ingressAfterReset2.sessionId).toBe(reset2.sessionId);
  });

  it("runs autonomous /goal continuation turns until completion in embedded mode", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    agentCommandFromIngressMock
      .mockResolvedValueOnce({ payloads: [{ text: "step 1 partial work" }], meta: {} })
      .mockResolvedValueOnce({ payloads: [{ text: "step 2 all checks green" }], meta: {} });

    const mockContract: GoalContract = {
      id: "goal-embed-1",
      sessionId: "agent:main:main",
      objective: "Fix all tests",
      acceptanceCriteria: ["Tests pass"],
      gateCommands: ["pnpm test"],
      status: "active",
      iterations: 1,
      maxIterations: 5,
      consecutiveParseFailures: 0,
      maxParseFailures: 3,
      consecutiveTransportFailures: 0,
      maxTransportFailures: 5,
      waitPid: null,
      lastGateOutput: null,
      pauseReason: null,
      createdAt: "2026-05-09T07:26:00.000Z",
      updatedAt: "2026-05-09T07:26:00.000Z",
    };

    const evaluator = vi
      .fn()
      .mockResolvedValueOnce({
        action: "continue",
        contract: mockContract,
        continuationUserMessage:
          "[Continuing toward your standing CoreFlow goal]\nFix failing test",
      })
      .mockResolvedValueOnce({
        action: "complete",
        contract: { ...mockContract, status: "completed", iterations: 2 },
        summaryText: "[CoreFlow /goal completed (2/5)]: Fix all tests",
      });

    const backend = new EmbeddedTuiBackend({
      goalContinuationEvaluator: evaluator,
    });
    const chatFinals: Array<{ runId?: string; text?: string }> = [];
    backend.onEvent = (evt) => {
      if (evt.event === "chat") {
        const payload = evt.payload as {
          runId?: string;
          state?: string;
          message?: { content?: Array<{ text?: string }> };
        };
        if (payload.state === "final") {
          chatFinals.push({
            runId: payload.runId,
            text: payload.message?.content?.[0]?.text,
          });
        }
      }
    };

    backend.start();
    await backend.sendChat({
      sessionKey: "agent:main:main",
      message: "Start working on the goal",
      runId: "run-goal-root",
    });
    await flushMicrotasks(20);

    expect(agentCommandFromIngressMock).toHaveBeenCalledTimes(2);
    expect(
      (agentCommandFromIngressMock.mock.calls.at(1)?.[0] as Record<string, unknown> | undefined)
        ?.message,
    ).toBe("[Continuing toward your standing CoreFlow goal]\nFix failing test");
    expect(evaluator).toHaveBeenCalledTimes(2);
    expect(chatFinals).toEqual([
      { runId: "run-goal-root", text: "step 1 partial work" },
      { runId: "run-goal-root:goal:1", text: "step 2 all checks green" },
      {
        runId: "run-goal-root:goal-summary",
        text: "[CoreFlow /goal completed (2/5)]: Fix all tests",
      },
    ]);
  });

  it("respects abortChat and maxGoalContinuationsPerTurn in embedded goal continuation", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");

    // 1. Loop cap test
    agentCommandFromIngressMock.mockResolvedValue({
      payloads: [{ text: "still working" }],
      meta: {},
    });
    const endlessContract = {
      id: "goal-cap-1",
      sessionId: "agent:main:cap",
      objective: "Never finishes",
      acceptanceCriteria: [],
      gateCommands: [],
      status: "active" as const,
      iterations: 1,
      maxIterations: 20,
      consecutiveParseFailures: 0,
      maxParseFailures: 3,
      consecutiveTransportFailures: 0,
      maxTransportFailures: 5,
      waitPid: null,
      lastGateOutput: null,
      pauseReason: null,
      createdAt: "2026-05-09T07:26:00.000Z",
      updatedAt: "2026-05-09T07:26:00.000Z",
    };
    const alwaysContinue = vi.fn().mockResolvedValue({
      action: "continue",
      contract: endlessContract,
      continuationUserMessage: "keep going",
    });

    const cappedBackend = new EmbeddedTuiBackend({
      maxGoalContinuationsPerTurn: 2,
      goalContinuationEvaluator: alwaysContinue,
    });
    const capSummaries: string[] = [];
    cappedBackend.onEvent = (evt) => {
      if (evt.event === "chat") {
        const payload = evt.payload as {
          runId?: string;
          message?: { content?: Array<{ text?: string }> };
        };
        if (payload.runId?.endsWith(":goal-cap")) {
          capSummaries.push(payload.message?.content?.[0]?.text ?? "");
        }
      }
    };

    cappedBackend.start();
    await cappedBackend.sendChat({
      sessionKey: "agent:main:cap",
      message: "go",
      runId: "run-cap",
    });
    await flushMicrotasks(25);

    // 1 initial turn + 2 bounded continuations = 3 total calls
    expect(agentCommandFromIngressMock).toHaveBeenCalledTimes(3);
    expect(capSummaries).toEqual([
      "[CoreFlow /goal paused]: Reached embedded turn continuation cap (2).",
    ]);
    cappedBackend.stop();

    // 2. Abort mid-continuation test
    agentCommandFromIngressMock.mockReset();
    let secondTurnSignal: AbortSignal | undefined;
    agentCommandFromIngressMock
      .mockResolvedValueOnce({ payloads: [{ text: "turn 1" }], meta: {} })
      .mockImplementationOnce((opts: { abortSignal?: AbortSignal }) => {
        secondTurnSignal = opts.abortSignal;
        return new Promise((_, reject) => {
          opts.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      });

    const abortBackend = new EmbeddedTuiBackend({
      goalContinuationEvaluator: alwaysContinue,
    });
    abortBackend.start();
    await abortBackend.sendChat({
      sessionKey: "agent:main:abort-goal",
      message: "go",
      runId: "run-abort-goal",
    });
    await flushMicrotasks(10);

    expect(agentCommandFromIngressMock).toHaveBeenCalledTimes(2);
    const abortRes = await abortBackend.abortChat({
      sessionKey: "agent:main:abort-goal",
      runId: "run-abort-goal",
    });
    await flushMicrotasks(10);

    expect(abortRes).toEqual({ ok: true, aborted: true });
    expect(secondTurnSignal?.aborted).toBe(true);
    expect(agentCommandFromIngressMock).toHaveBeenCalledTimes(2);
    abortBackend.stop();
  });

  it("executes /goal subcommands via goalExecuteCommand against isolated goalsDbPath", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    const goalsDbPath = path.join(tempStateDir, "goals", "goals.db");
    const backend = new EmbeddedTuiBackend({ goalsDbPath });

    await backend.goalSet({
      sessionId: "agent:main:goal-cmd",
      objective: "Verify goal commands",
    });

    const addOut = await backend.goalExecuteCommand({
      sessionId: "agent:main:goal-cmd",
      rawArgs: "add Keep types strict",
    });
    expect(addOut).toContain("Added criterion #1: Keep types strict");

    const gateOut = await backend.goalExecuteCommand({
      sessionId: "agent:main:goal-cmd",
      rawArgs: "gate add pnpm check",
    });
    expect(gateOut).toContain("Added gate command #1: pnpm check");

    const pauseOut = await backend.goalExecuteCommand({
      sessionId: "agent:main:goal-cmd",
      rawArgs: "pause Hold for QA",
    });
    expect(pauseOut).toContain("(paused,");

    const resumeOut = await backend.goalExecuteCommand({
      sessionId: "agent:main:goal-cmd",
      rawArgs: "resume",
    });
    expect(resumeOut).toContain("(active,");
  });

  it("evaluates real GoalContractStore contracts end-to-end in sendChat when active", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    const goalsDbPath = path.join(tempStateDir, "goals", "goals.db");
    const markerFile = path.join(tempStateDir, "gate-ready.txt");

    // Turn 1 fails the gate command (marker file missing), Turn 2 creates the marker file and passes
    agentCommandFromIngressMock
      .mockResolvedValueOnce({ payloads: [{ text: "first attempt" }], meta: {} })
      .mockImplementationOnce(async () => {
        fs.writeFileSync(markerFile, "ok", "utf8");
        return { payloads: [{ text: "created marker" }], meta: {} };
      });

    const backend = new EmbeddedTuiBackend({
      goalsDbPath,
      workspaceDir: tempStateDir,
    });
    await backend.goalSet({
      sessionId: "agent:main:real-goal",
      objective: "Create marker file",
      acceptanceCriteria: ["gate-ready.txt exists"],
      gateCommands: [`test -f "${markerFile}"`],
      maxIterations: 4,
    });

    const finals: string[] = [];
    backend.onEvent = (evt) => {
      if (evt.event === "chat") {
        const payload = evt.payload as {
          state?: string;
          message?: { content?: Array<{ text?: string }> };
        };
        if (payload.state === "final" && payload.message?.content?.[0]?.text) {
          finals.push(payload.message.content[0].text);
        }
      }
    };

    vi.useRealTimers();
    backend.start();
    await backend.sendChat({
      sessionKey: "agent:main:real-goal",
      message: "please complete the goal",
      runId: "run-real-goal",
    });

    await vi.waitFor(() => {
      expect(finals.some((line) => line.includes("[CoreFlow /goal completed"))).toBe(true);
    });

    expect(agentCommandFromIngressMock).toHaveBeenCalledTimes(2);
    const secondPrompt =
      (agentCommandFromIngressMock.mock.calls.at(1)?.[0] as Record<string, unknown> | undefined)
        ?.message ?? "";
    expect(String(secondPrompt)).toContain("[Continuing toward your standing CoreFlow goal]");
    expect(String(secondPrompt)).toContain("Create marker file");

    const after = await backend.goalGet({ sessionId: "agent:main:real-goal" });
    expect(after.contract?.status).toBe("completed");
    expect(after.contract?.iterations).toBe(2);
    backend.stop();
  });

  it("supports executeTuiGoalCommand end-to-end with default EmbeddedTuiBackend and COREBLOW_STATE_DIR", async () => {
    const { EmbeddedTuiBackend } = await import("./embedded-backend.js");
    const { executeTuiGoalCommand } = await import("./tui-goal-command.js");
    const isolatedStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-goal-state-"));
    const prevStateDir = process.env.COREBLOW_STATE_DIR;
    process.env.COREBLOW_STATE_DIR = isolatedStateDir;
    try {
      const backend = new EmbeddedTuiBackend();
      const sessionKey = "agent:main:tui:smoke";
      const run = (rawArgs: string) =>
        executeTuiGoalCommand({ client: backend, sessionKey, rawArgs });

      expect(await run("status")).toContain("No active or recent /goal contract");
      expect(await run("draft Verify embedded goal RPCs")).toContain("[CoreFlow /goal draft]");

      const setOut = await run("Verify embedded goal RPCs");
      expect(setOut).toContain("Activated:");
      expect(setOut).toContain("Verify embedded goal RPCs");

      expect(await run("status")).toContain("Verify embedded goal RPCs");
      expect(await run("show")).toContain("Objective: Verify embedded goal RPCs");
      expect(await run("subgoals")).toContain("No subgoals or acceptance criteria defined");
      expect(await run("pause Waiting for review")).toContain("(paused,");
      expect(await run("resume")).toContain("(active,");
      expect(await run("wait 4242")).toContain("Waiting PID: 4242");
      expect(await run("unwait")).toContain("Cleared wait state:");
      expect(await run("clear")).toContain("(cancelled,");
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.COREBLOW_STATE_DIR;
      } else {
        process.env.COREBLOW_STATE_DIR = prevStateDir;
      }
      fs.rmSync(isolatedStateDir, { recursive: true, force: true });
    }
  });
});
