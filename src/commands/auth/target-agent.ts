import { isCancel, select } from "@clack/prompts";
import { listAgentIds, resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import type { CoreBlowConfig } from "../../config/config.js";
import { resolveKnownAgentId } from "../models/shared.js";

export type AuthTargetAgent = {
  agentId: string;
  agentDir: string;
};

export type ResolveAuthTargetScopeOptions = {
  agent?: string;
  mode: "read" | "mutation";
  isTTY?: boolean;
  selectAgent?: (agents: readonly string[]) => Promise<string | undefined>;
};

export async function resolveAuthTargetScope(
  cfg: CoreBlowConfig,
  opts: ResolveAuthTargetScopeOptions,
): Promise<AuthTargetAgent[]> {
  if (opts.agent !== undefined) {
    const trimmed = opts.agent.trim();
    if (!trimmed) {
      throw new Error("--agent must not be blank.");
    }
    const agentId = resolveKnownAgentId({ cfg, rawAgentId: trimmed }) ?? resolveDefaultAgentId(cfg);
    return [{ agentId, agentDir: resolveAgentDir(cfg, agentId) }];
  }

  const configuredAgents = listAgentIds(cfg);
  if (configuredAgents.length <= 1) {
    const agentId = configuredAgents[0] ?? resolveDefaultAgentId(cfg);
    return [{ agentId, agentDir: resolveAgentDir(cfg, agentId) }];
  }

  if (opts.mode === "read") {
    return configuredAgents.map((agentId) => ({
      agentId,
      agentDir: resolveAgentDir(cfg, agentId),
    }));
  }

  const interactive = opts.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    throw new Error(
      `Multiple agents configured (${configuredAgents.join(", ")}). Pass --agent <id>.`,
    );
  }

  const chosen = opts.selectAgent
    ? await opts.selectAgent(configuredAgents)
    : await promptAgentSelection(configuredAgents, resolveDefaultAgentId(cfg));

  if (!chosen) {
    return [];
  }

  const agentId = resolveKnownAgentId({ cfg, rawAgentId: chosen }) ?? chosen;
  return [{ agentId, agentDir: resolveAgentDir(cfg, agentId) }];
}

async function promptAgentSelection(
  agents: readonly string[],
  defaultAgentId: string,
): Promise<string | undefined> {
  const selection = await select({
    message: "Select target agent",
    initialValue: agents.includes(defaultAgentId) ? defaultAgentId : agents[0],
    options: agents.map((agentId) => ({
      value: agentId,
      label: agentId === defaultAgentId ? `${agentId} (default)` : agentId,
    })),
  });
  if (isCancel(selection)) {
    return undefined;
  }
  return String(selection);
}
