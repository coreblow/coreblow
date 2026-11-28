import { GoalContractStore, executeGoalCommand } from "../../agents/goals/index.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { rejectUnauthorizedCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";
import { stripMentions, stripStructuralPrefixes } from "./mentions.js";

function extractGoalArgs(params: Parameters<CommandHandler>[0]): string | null {
  const normalized = params.command.commandBodyNormalized;
  if (normalized !== "/goal" && !normalized.startsWith("/goal ")) {
    return null;
  }
  const raw = stripStructuralPrefixes(
    params.ctx.CommandBody ?? params.ctx.RawBody ?? params.ctx.Body ?? normalized,
  );
  const stripped = (
    params.isGroup ? stripMentions(raw, params.ctx, params.cfg, params.agentId) : raw
  ).trim();
  if (stripped.toLowerCase() === "/goal") {
    return "";
  }
  if (stripped.toLowerCase().startsWith("/goal ")) {
    let rest = stripped.slice(5).trimStart();
    if (rest.startsWith(":")) {
      rest = rest.slice(1).trimStart();
    }
    return rest;
  }
  return normalized.slice(5).trim();
}

export const handleGoalCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const rawArgs = extractGoalArgs(params);
  if (rawArgs === null) {
    return null;
  }
  const unauthorized = rejectUnauthorizedCommand(params, "/goal");
  if (unauthorized) {
    return unauthorized;
  }

  const sessionId = params.sessionKey?.trim() || params.sessionEntry?.sessionId?.trim() || "main";
  const text = executeGoalCommand({
    rawArgs,
    sessionId,
    resolveStore: () => new GoalContractStore(),
  });
  if (params.sessionKey) {
    enqueueSystemEvent(text.split("\n")[0] ?? "[CoreFlow /goal] updated", {
      sessionKey: params.sessionKey,
    });
  }
  return {
    shouldContinue: false,
    reply: { text },
  };
};
