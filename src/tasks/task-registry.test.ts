import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearDetachedTaskLifecycleRuntimeRegistration,
  getDetachedTaskLifecycleRuntimeRegistration,
  getRegisteredDetachedTaskLifecycleRuntime,
  registerDetachedTaskLifecycleRuntime,
  restoreDetachedTaskLifecycleRuntimeRegistration,
  type DetachedTaskLifecycleRuntime,
} from "./detached-task-runtime-state.js";
import { mapTaskFlowDetail, mapTaskRunAggregateSummary, mapTaskRunView } from "./task-domain-views.js";
import {
  cancelTaskByIdForOwner,
  findLatestTaskForRelatedSessionKeyForOwner,
  findTaskByRunIdForOwner,
  getTaskByIdForOwner,
  resolveTaskForLookupTokenForOwner,
  updateTaskNotifyPolicyForOwner,
} from "./task-owner-access.js";
import { createEmptyTaskRegistrySummary, summarizeTaskRecords } from "./task-registry.summary.js";
import {
  createTaskRecord,
  deleteTaskRecordById,
  findTaskByRunId,
  getTaskById,
  hasActiveTaskForChildSessionKey,
  linkTaskToFlowById,
  listTaskRecords,
  listTasksForFlowId,
  markTaskLostById,
  markTaskRunningByRunId,
  markTaskTerminalById,
  recordTaskProgressByRunId,
  resetTaskRegistryForTests,
  setTaskCleanupAfterById,
  setTaskRunDeliveryStatusByRunId,
} from "./task-registry.js";
import { createManagedTaskFlow, resetTaskFlowRegistryForTests } from "./task-flow-registry.js";

describe("src/tasks task-registry, owner access, views & detached runtime state", () => {
  beforeEach(() => {
    resetTaskRegistryForTests();
    resetTaskFlowRegistryForTests();
    clearDetachedTaskLifecycleRuntimeRegistration();
  });

  afterEach(() => {
    resetTaskRegistryForTests();
    resetTaskFlowRegistryForTests();
    clearDetachedTaskLifecycleRuntimeRegistration();
  });

  it("tracks task lifecycle transitions, flow links, delivery state, and deletion", () => {
    const task = createTaskRecord({
      runtime: "subagent",
      ownerKey: "session:owner-a",
      requesterSessionKey: "session:owner-a",
      childSessionKey: "session:child-1",
      runId: "run-101",
      task: "Analyze workspace dependencies",
    });

    expect(getTaskById(task.taskId)?.status).toBe("queued");
    expect(findTaskByRunId("run-101")?.taskId).toBe(task.taskId);
    expect(hasActiveTaskForChildSessionKey("session:child-1")).toBe(true);

    const running = markTaskRunningByRunId("run-101");
    expect(running?.status).toBe("running");

    const progressed = recordTaskProgressByRunId({
      runId: "run-101",
      progressSummary: "50% scanned",
    });
    expect(progressed?.progressSummary).toBe("50% scanned");

    const delivered = setTaskRunDeliveryStatusByRunId({
      runId: "run-101",
      deliveryStatus: "delivered",
    });
    expect(delivered?.deliveryStatus).toBe("delivered");

    const linked = linkTaskToFlowById({ taskId: task.taskId, flowId: "flow_abc" });
    expect(linked?.parentFlowId).toBe("flow_abc");
    expect(listTasksForFlowId("flow_abc")).toHaveLength(1);

    const cleaned = setTaskCleanupAfterById({ taskId: task.taskId, cleanupAfter: 1_900_000_000_000 });
    expect(cleaned?.cleanupAfter).toBe(1_900_000_000_000);

    const terminal = markTaskTerminalById({
      taskId: task.taskId,
      status: "succeeded",
      endedAt: Date.now(),
      terminalSummary: "Completed dependency scan",
    });
    expect(terminal?.status).toBe("succeeded");
    expect(terminal?.terminalSummary).toBe("Completed dependency scan");
    expect(hasActiveTaskForChildSessionKey("session:child-1")).toBe(false);

    expect(deleteTaskRecordById(task.taskId)).toBe(true);
    expect(listTaskRecords()).toHaveLength(0);
  });

  it("marks tasks as lost with error and endedAt metadata", () => {
    const task = createTaskRecord({
      runtime: "cli",
      ownerKey: "session:owner-a",
      task: "Run background export",
    });
    const lost = markTaskLostById({
      taskId: task.taskId,
      endedAt: 1_750_000_000_000,
      error: "worker exited unexpectedly",
    });
    expect(lost?.status).toBe("lost");
    expect(lost?.endedAt).toBe(1_750_000_000_000);
    expect(lost?.error).toBe("worker exited unexpectedly");
  });

  it("enforces strict session owner isolation across lookup, policy update, and cancellation", () => {
    const ownerTask = createTaskRecord({
      runtime: "acp",
      ownerKey: "session:alice",
      requesterSessionKey: "session:alice",
      childSessionKey: "session:alice-child",
      runId: "run-alice",
      scopeKind: "session",
      task: "Alice private task",
    });
    const systemTask = createTaskRecord({
      runtime: "cron",
      ownerKey: "session:alice",
      scopeKind: "system",
      runId: "run-system",
      task: "System maintenance task",
    });

    // Cross-owner caller cannot view or mutate Alice's task
    expect(getTaskByIdForOwner({ taskId: ownerTask.taskId, callerOwnerKey: "session:bob" })).toBeUndefined();
    expect(findTaskByRunIdForOwner({ runId: "run-alice", callerOwnerKey: "session:bob" })).toBeUndefined();
    expect(
      updateTaskNotifyPolicyForOwner({
        taskId: ownerTask.taskId,
        callerOwnerKey: "session:bob",
        notifyPolicy: "silent",
      }),
    ).toBeNull();
    expect(
      cancelTaskByIdForOwner({
        taskId: ownerTask.taskId,
        callerOwnerKey: "session:bob",
        endedAt: Date.now(),
      }),
    ).toBeNull();

    // System-scoped tasks are not accessible via session owner helpers
    expect(getTaskByIdForOwner({ taskId: systemTask.taskId, callerOwnerKey: "session:alice" })).toBeUndefined();

    // Legitimate owner can lookup by id, runId, child session key, update policy, and cancel
    expect(getTaskByIdForOwner({ taskId: ownerTask.taskId, callerOwnerKey: "session:alice" })?.taskId).toBe(
      ownerTask.taskId,
    );
    expect(
      findLatestTaskForRelatedSessionKeyForOwner({
        relatedSessionKey: "session:alice-child",
        callerOwnerKey: "session:alice",
      })?.taskId,
    ).toBe(ownerTask.taskId);
    expect(
      resolveTaskForLookupTokenForOwner({
        token: "run-alice",
        callerOwnerKey: "session:alice",
      })?.taskId,
    ).toBe(ownerTask.taskId);

    const updated = updateTaskNotifyPolicyForOwner({
      taskId: ownerTask.taskId,
      callerOwnerKey: "session:alice",
      notifyPolicy: "state_changes",
    });
    expect(updated?.notifyPolicy).toBe("state_changes");

    const cancelled = cancelTaskByIdForOwner({
      taskId: ownerTask.taskId,
      callerOwnerKey: "session:alice",
      endedAt: 1_750_000_001_000,
      terminalSummary: "Cancelled by user",
    });
    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.terminalSummary).toBe("Cancelled by user");
  });

  it("summarizes task records and maps domain views accurately", () => {
    expect(createEmptyTaskRegistrySummary().total).toBe(0);

    const flow = createManagedTaskFlow({
      ownerKey: "session:alice",
      controllerId: "controller-1",
      goal: "Ship release",
      currentStep: "verify",
      blockedSummary: "waiting on approval",
    });

    const t1 = createTaskRecord({
      runtime: "subagent",
      ownerKey: "session:alice",
      parentFlowId: flow.flowId,
      task: "Run tests",
      status: "running",
    });
    const t2 = createTaskRecord({
      runtime: "cron",
      ownerKey: "session:alice",
      parentFlowId: flow.flowId,
      task: "Nightly check",
      status: "failed",
    });
    const t3 = createTaskRecord({
      runtime: "cli",
      ownerKey: "session:alice",
      parentFlowId: flow.flowId,
      task: "Build artifact",
      status: "succeeded",
    });

    const summary = summarizeTaskRecords([t1, t2, t3]);
    expect(summary.total).toBe(3);
    expect(summary.active).toBe(1);
    expect(summary.terminal).toBe(2);
    expect(summary.failures).toBe(1);
    expect(summary.byStatus.running).toBe(1);
    expect(summary.byStatus.failed).toBe(1);
    expect(summary.byStatus.succeeded).toBe(1);
    expect(summary.byRuntime.subagent).toBe(1);
    expect(summary.byRuntime.cron).toBe(1);
    expect(summary.byRuntime.cli).toBe(1);

    const runView = mapTaskRunView(t1);
    expect(runView.id).toBe(t1.taskId);
    expect(runView.flowId).toBe(flow.flowId);
    expect(runView.title).toBe("Run tests");

    const detail = mapTaskFlowDetail({ flow, tasks: [t1, t2, t3] });
    expect(detail.id).toBe(flow.flowId);
    expect(detail.blocked?.summary).toBe("waiting on approval");
    expect(detail.tasks).toHaveLength(3);
    expect(detail.taskSummary).toEqual(mapTaskRunAggregateSummary(summary));
  });

  it("registers, clones, restores, and clears detached task lifecycle runtime state", () => {
    const fakeRuntime = { id: "fake-rt" } as unknown as DetachedTaskLifecycleRuntime;
    expect(getDetachedTaskLifecycleRuntimeRegistration()).toBeUndefined();
    expect(getRegisteredDetachedTaskLifecycleRuntime()).toBeUndefined();

    registerDetachedTaskLifecycleRuntime("plugin-tasks", fakeRuntime);
    const snapshot = getDetachedTaskLifecycleRuntimeRegistration();
    expect(snapshot).toEqual({ pluginId: "plugin-tasks", runtime: fakeRuntime });
    expect(getRegisteredDetachedTaskLifecycleRuntime()).toBe(fakeRuntime);

    clearDetachedTaskLifecycleRuntimeRegistration();
    expect(getDetachedTaskLifecycleRuntimeRegistration()).toBeUndefined();

    restoreDetachedTaskLifecycleRuntimeRegistration(snapshot);
    expect(getDetachedTaskLifecycleRuntimeRegistration()?.pluginId).toBe("plugin-tasks");
  });
});
