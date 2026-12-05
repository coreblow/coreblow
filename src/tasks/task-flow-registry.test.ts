import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findLatestTaskFlowForOwner,
  getTaskFlowByIdForOwner,
  listTaskFlowsForOwner,
  resolveTaskFlowForLookupTokenForOwner,
} from "./task-flow-owner-access.js";
import {
  createManagedTaskFlow,
  deleteTaskFlowRecordById,
  failFlow,
  finishFlow,
  getTaskFlowById,
  listTaskFlowRecords,
  requestFlowCancel,
  resetTaskFlowRegistryForTests,
  resumeFlow,
  setFlowWaiting,
  updateFlowRecordByIdExpectedRevision,
} from "./task-flow-registry.js";

describe("src/tasks task-flow-registry & owner access", () => {
  beforeEach(() => {
    resetTaskFlowRegistryForTests();
  });

  afterEach(() => {
    resetTaskFlowRegistryForTests();
  });

  it("advances revisions across wait, resume, cancel-request, and finish transitions while rejecting stale revisions", () => {
    const flow = createManagedTaskFlow({
      ownerKey: "session:ops",
      controllerId: "ctrl-1",
      goal: "Deploy release",
      currentStep: "preflight",
    });
    expect(flow.revision).toBe(1);
    expect(flow.status).toBe("queued");

    // Stale revision rejected
    const staleWait = setFlowWaiting({
      flowId: flow.flowId,
      expectedRevision: 99,
      blockedSummary: "stale",
    });
    expect(staleWait.applied).toBe(false);
    if (!staleWait.applied) {
      expect(staleWait.reason).toBe("revision_conflict");
      expect(staleWait.current?.revision).toBe(1);
    }

    // Valid wait (rev 1 -> 2)
    const waited = setFlowWaiting({
      flowId: flow.flowId,
      expectedRevision: 1,
      currentStep: "approval",
      blockedSummary: "awaiting operator",
      waitJson: { kind: "approval" },
    });
    expect(waited.applied).toBe(true);
    expect(getTaskFlowById(flow.flowId)?.status).toBe("waiting");
    expect(getTaskFlowById(flow.flowId)?.revision).toBe(2);

    // Valid resume (rev 2 -> 3)
    const resumed = resumeFlow({
      flowId: flow.flowId,
      expectedRevision: 2,
      currentStep: "rollout",
    });
    expect(resumed.applied).toBe(true);
    expect(getTaskFlowById(flow.flowId)?.status).toBe("running");
    expect(getTaskFlowById(flow.flowId)?.revision).toBe(3);

    // Request cancel (rev 3 -> 4)
    const cancelReq = requestFlowCancel({
      flowId: flow.flowId,
      expectedRevision: 3,
      cancelRequestedAt: 1_750_000_010_000,
    });
    expect(cancelReq.applied).toBe(true);
    expect(getTaskFlowById(flow.flowId)?.cancelRequestedAt).toBe(1_750_000_010_000);
    expect(getTaskFlowById(flow.flowId)?.revision).toBe(4);

    // Finish (rev 4 -> 5)
    const finished = finishFlow({
      flowId: flow.flowId,
      expectedRevision: 4,
      stateJson: { deployed: true },
      endedAt: 1_750_000_020_000,
    });
    expect(finished.applied).toBe(true);
    expect(getTaskFlowById(flow.flowId)?.status).toBe("succeeded");
    expect(getTaskFlowById(flow.flowId)?.endedAt).toBe(1_750_000_020_000);
    expect(getTaskFlowById(flow.flowId)?.revision).toBe(5);
  });

  it("handles failFlow, generic revision updates, missing flows, and deletion", () => {
    const missing = failFlow({ flowId: "flow_missing", expectedRevision: 1 });
    expect(missing).toEqual({ applied: false, reason: "not_found" });

    const flow = createManagedTaskFlow({
      ownerKey: "session:ops",
      controllerId: "ctrl-2",
      goal: "Run migration",
    });

    const patched = updateFlowRecordByIdExpectedRevision({
      flowId: flow.flowId,
      expectedRevision: 1,
      patch: { currentStep: "migrate" },
    });
    expect(patched.applied).toBe(true);
    expect(getTaskFlowById(flow.flowId)?.currentStep).toBe("migrate");

    const failed = failFlow({
      flowId: flow.flowId,
      expectedRevision: 2,
      blockedTaskId: "task_99",
      blockedSummary: "migration error",
      endedAt: 1_750_000_030_000,
    });
    expect(failed.applied).toBe(true);
    expect(getTaskFlowById(flow.flowId)?.status).toBe("failed");
    expect(getTaskFlowById(flow.flowId)?.blockedTaskId).toBe("task_99");

    expect(deleteTaskFlowRecordById(flow.flowId)).toBe(true);
    expect(listTaskFlowRecords()).toHaveLength(0);
  });

  it("isolates task flows strictly by callerOwnerKey", () => {
    const aliceFirst = createManagedTaskFlow({
      ownerKey: "session:alice",
      controllerId: "ctrl-a",
      goal: "First goal",
    });
    const aliceSecond = createManagedTaskFlow({
      ownerKey: "session:alice",
      controllerId: "ctrl-a",
      goal: "Second goal",
    });
    const bobFlow = createManagedTaskFlow({
      ownerKey: "session:bob",
      controllerId: "ctrl-b",
      goal: "Bob goal",
    });

    expect(getTaskFlowByIdForOwner({ flowId: aliceFirst.flowId, callerOwnerKey: "session:bob" })).toBeUndefined();
    expect(getTaskFlowByIdForOwner({ flowId: bobFlow.flowId, callerOwnerKey: "session:bob" })?.flowId).toBe(
      bobFlow.flowId,
    );

    const aliceFlows = listTaskFlowsForOwner({ callerOwnerKey: "session:alice" });
    expect(aliceFlows.map((f) => f.flowId)).toEqual([aliceFirst.flowId, aliceSecond.flowId]);
    expect(findLatestTaskFlowForOwner({ callerOwnerKey: "session:alice" })?.flowId).toBe(aliceSecond.flowId);

    expect(
      resolveTaskFlowForLookupTokenForOwner({
        token: aliceFirst.flowId,
        callerOwnerKey: "session:alice",
      })?.flowId,
    ).toBe(aliceFirst.flowId);
    expect(
      resolveTaskFlowForLookupTokenForOwner({
        token: bobFlow.flowId,
        callerOwnerKey: "session:alice",
      }),
    ).toBeUndefined();
  });
});
