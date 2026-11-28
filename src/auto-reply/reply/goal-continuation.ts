import fs from "node:fs";
import path from "node:path";
import type { GateCommandResult, GoalContract } from "../../agents/goals/index.js";
import { resolveStateDir } from "../../config/paths.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import type { ReplyPayload } from "../types.js";

export type GoalContinuationDecision =
  | { action: "none" }
  | {
      action: "continue";
      contract: GoalContract;
      continuationUserMessage: string;
    }
  | {
      action: "complete" | "pause" | "wait";
      contract: GoalContract;
      summaryText: string;
    };

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export function extractAssistantTextFromPayloads(payloads: ReplyPayload[]): string {
  return payloads
    .map((p) => (typeof p.text === "string" ? p.text.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
}

function formatTerminalGoalSummary(params: {
  action: "complete" | "pause" | "wait";
  contract: GoalContract;
  reason?: string;
}): string {
  const { contract } = params;
  if (params.action === "complete") {
    return `[CoreFlow /goal completed (${contract.iterations}/${contract.maxIterations})]: ${contract.objective}`;
  }
  if (params.action === "wait") {
    const reasonSuffix = params.reason ? ` (${params.reason})` : "";
    return `[CoreFlow /goal waiting]: ${contract.objective}${reasonSuffix}`;
  }
  const pauseDetail =
    params.reason ?? contract.pauseReason ?? "circuit breaker or max iterations reached";
  return `[CoreFlow /goal paused]: ${pauseDetail}`;
}

export async function maybeEvaluateGoalContinuation(params: {
  sessionKey?: string;
  sessionId?: string;
  payloads: ReplyPayload[];
  isHeartbeat?: boolean;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  dbPath?: string;
  runGateCommand?: (command: string) => Promise<GateCommandResult>;
  invokeJudge?: (input: {
    objective: string;
    acceptanceCriteria: string[];
    assistantResponse: string;
    maxTokens: number;
  }) => Promise<string>;
}): Promise<GoalContinuationDecision> {
  if (params.isHeartbeat) {
    return { action: "none" };
  }
  const lookupIds = [params.sessionKey?.trim(), params.sessionId?.trim()].filter((v): v is string =>
    Boolean(v),
  );
  if (lookupIds.length === 0) {
    return { action: "none" };
  }

  const targetDbPath = params.dbPath ?? path.join(resolveStateDir(params.env), "goals", "goals.db");
  if (!fs.existsSync(targetDbPath)) {
    return { action: "none" };
  }

  const { GoalContractStore, evaluateGoalTurn, runDefaultGoalGateCommand } =
    await import("../../agents/goals/index.js");
  const store = new GoalContractStore(params.env, targetDbPath);
  try {
    let contract: GoalContract | null = null;
    for (const candidateId of lookupIds) {
      const found = store.getLatestForSession(candidateId);
      if (found) {
        contract = found;
        break;
      }
    }
    if (!contract) {
      return { action: "none" };
    }
    if (contract.status === "waiting" && contract.waitPid && !isProcessAlive(contract.waitPid)) {
      contract = store.update(contract.id, { status: "active", waitPid: null }) ?? contract;
    }
    if (contract.status !== "active") {
      return { action: "none" };
    }

    const assistantResponse = extractAssistantTextFromPayloads(params.payloads);
    const evaluation = await evaluateGoalTurn({
      store,
      contractId: contract.id,
      assistantResponse,
      runGateCommand:
        params.runGateCommand ??
        ((command) => runDefaultGoalGateCommand(command, params.workspaceDir ?? process.cwd())),
      invokeJudge: params.invokeJudge,
    });

    if (evaluation.action === "continue" && evaluation.continuationUserMessage) {
      return {
        action: "continue",
        contract: evaluation.contract,
        continuationUserMessage: evaluation.continuationUserMessage,
      };
    }

    const terminalAction = evaluation.action === "continue" ? "pause" : evaluation.action;
    const summaryText = formatTerminalGoalSummary({
      action: terminalAction,
      contract: evaluation.contract,
      reason: evaluation.reason,
    });
    if (params.sessionKey) {
      enqueueSystemEvent(summaryText, { sessionKey: params.sessionKey });
    }
    return {
      action: terminalAction,
      contract: evaluation.contract,
      summaryText,
    };
  } finally {
    store.close();
  }
}
