import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InputHistoryRing,
  PromptQueueManager,
  SessionLoopManager,
  parseLoopArgs,
  parseLoopIntervalMs,
} from "./session-history-store.js";

describe("InputHistoryRing", () => {
  it("navigates up/down, preserves current draft, deduplicates consecutive entries, and bounds capacity", () => {
    const ring = new InputHistoryRing(3);
    expect(ring.navigateUp("draft")).toBeNull();

    ring.push("first prompt");
    ring.push("first prompt"); // consecutive duplicate ignored
    ring.push("   "); // empty ignored
    ring.push("second prompt");
    ring.push("third prompt");
    ring.push("fourth prompt"); // evicts "first prompt"

    expect(ring.size).toBe(3);
    expect(ring.list()).toEqual(["second prompt", "third prompt", "fourth prompt"]);

    // Navigate up from an unsent draft
    expect(ring.navigateUp("wip draft")).toBe("fourth prompt");
    expect(ring.isNavigating).toBe(true);
    expect(ring.navigateUp("ignored while navigating")).toBe("third prompt");
    expect(ring.navigateUp("ignored")).toBe("second prompt");
    // Clamped at oldest entry
    expect(ring.navigateUp("ignored")).toBe("second prompt");

    // Step back down and restore unsent draft
    expect(ring.navigateDown()).toBe("third prompt");
    expect(ring.navigateDown()).toBe("fourth prompt");
    expect(ring.navigateDown()).toBe("wip draft");
    expect(ring.isNavigating).toBe(false);
    expect(ring.navigateDown()).toBeNull();
  });
});

describe("PromptQueueManager", () => {
  it("supports enqueue, list, edit, move, rm, dequeue, and clear", () => {
    const q = new PromptQueueManager();
    expect(q.handleCommand("list").text).toContain("Queue is empty");

    expect(q.handleCommand("Run unit tests").ok).toBe(true);
    expect(q.handleCommand("Check git diff").ok).toBe(true);
    expect(q.handleCommand("Summarize findings").ok).toBe(true);
    expect(q.size).toBe(3);

    const editRes = q.handleCommand("edit 2 Check staged git diff");
    expect(editRes.ok).toBe(true);
    expect(q.list()[1]?.prompt).toBe("Check staged git diff");

    const moveRes = q.handleCommand("move 3 1");
    expect(moveRes.ok).toBe(true);
    expect(q.list().map((i) => i.prompt)).toEqual([
      "Summarize findings",
      "Run unit tests",
      "Check staged git diff",
    ]);

    const rmRes = q.handleCommand("rm 2");
    expect(rmRes.ok).toBe(true);
    expect(q.size).toBe(2);

    expect(q.dequeue()?.prompt).toBe("Summarize findings");
    expect(q.size).toBe(1);

    const clearRes = q.handleCommand("clear");
    expect(clearRes.ok).toBe(true);
    expect(q.size).toBe(0);
  });
});

describe("SessionLoopManager", () => {
  const activeManagers: SessionLoopManager[] = [];

  afterEach(() => {
    while (activeManagers.length > 0) {
      activeManagers.pop()?.dispose();
    }
    vi.useRealTimers();
  });

  it("parses loop intervals and flags cleanly", () => {
    expect(parseLoopIntervalMs("30s")).toBe(30_000);
    expect(parseLoopIntervalMs("5m")).toBe(300_000);
    expect(parseLoopIntervalMs("2h")).toBe(7_200_000);
    expect(parseLoopIntervalMs("invalid")).toBeNull();

    const parsed = parseLoopArgs([
      "5m",
      "Check",
      "CI",
      "build",
      "--times",
      "4",
      "--later",
      "--until",
      "all green",
    ]);
    expect(parsed.subcommand).toBe("start");
    expect(parsed.intervalMs).toBe(300_000);
    expect(parsed.prompt).toBe("Check CI build");
    expect(parsed.maxRuns).toBe(4);
    expect(parsed.later).toBe(true);
    expect(parsed.untilCondition).toBe("all green");
  });

  it("fires immediately unless --later, respects --times, pause, resume, and stop", () => {
    vi.useFakeTimers();
    const mgr = new SessionLoopManager();
    activeManagers.push(mgr);

    const runs: number[] = [];
    const startRes = mgr.handleCommand(["10s", "Check build", "--times", "3"], (ctx) => {
      runs.push(ctx.runNumber);
    });
    expect(startRes.ok).toBe(true);
    expect(runs).toEqual([1]);

    const pauseRes = mgr.handleCommand(["pause"], () => {});
    expect(pauseRes.ok).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(runs).toEqual([1]);

    const resumeRes = mgr.handleCommand(["resume"], () => {});
    expect(resumeRes.ok).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(runs).toEqual([1, 2]);

    vi.advanceTimersByTime(10_000);
    expect(runs).toEqual([1, 2, 3]);
    expect(mgr.getStatus().active).toBe(false);

    // Extra time should not fire after --times reached
    vi.advanceTimersByTime(30_000);
    expect(runs).toEqual([1, 2, 3]);
  });

  it("supports --later and manual stop", () => {
    vi.useFakeTimers();
    const mgr = new SessionLoopManager();
    activeManagers.push(mgr);

    const runs: number[] = [];
    mgr.handleCommand(["5s", "Poll status", "--forever", "--later"], (ctx) => {
      runs.push(ctx.runNumber);
    });
    expect(runs).toEqual([]);
    expect(mgr.getStatus().forever).toBe(true);

    vi.advanceTimersByTime(5_000);
    expect(runs).toEqual([1]);

    mgr.stop();
    vi.advanceTimersByTime(15_000);
    expect(runs).toEqual([1]);
  });
});
