import {
  formatGoalContractSummary,
  formatGoalDraftSummary,
  parseGoalCommand,
} from "../agents/goals/runner.js";
import type { TuiBackend } from "./tui-backend.js";

export async function executeTuiGoalCommand(params: {
  client: TuiBackend;
  sessionKey: string;
  rawArgs: string;
}): Promise<string> {
  const parsed = parseGoalCommand(params.rawArgs);
  if (parsed.action === "error") {
    return parsed.message;
  }
  const sessionId = params.sessionKey.trim() || "main";

  switch (parsed.action) {
    case "status": {
      if (!params.client.goalGet) {
        return "goal status failed: backend does not support goals.get RPC.";
      }
      const res = await params.client.goalGet({ sessionId });
      return res.contract
        ? formatGoalContractSummary(res.contract)
        : "No active or recent /goal contract for this session.";
    }
    case "draft": {
      if (!params.client.goalDraft) {
        return "goal draft failed: backend does not support goals.draft RPC.";
      }
      const draft = await params.client.goalDraft({ objective: parsed.objective });
      return formatGoalDraftSummary(draft);
    }
    case "wait": {
      if (!params.client.goalWait) {
        return "goal wait failed: backend does not support goals.wait RPC.";
      }
      const res = await params.client.goalWait({ sessionId, pid: parsed.pid });
      return res.contract
        ? formatGoalContractSummary(res.contract)
        : "No active /goal contract to mark waiting.";
    }
    case "cancel": {
      if (!params.client.goalCancel) {
        return "goal cancel failed: backend does not support goals.cancel RPC.";
      }
      const res = await params.client.goalCancel({ sessionId });
      return res.contract
        ? formatGoalContractSummary(res.contract)
        : "No /goal contract found to cancel.";
    }
    case "set": {
      if (!params.client.goalSet) {
        return "goal set failed: backend does not support goals.set RPC.";
      }
      const res = await params.client.goalSet({ sessionId, objective: parsed.objective });
      return `Activated:\n${formatGoalContractSummary(res.contract)}`;
    }
  }
}
