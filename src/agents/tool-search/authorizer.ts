import type { CoreBlowConfig } from "../../config/config.js";
import { resolveRbacEnforcementMode } from "../../gateway/rbac-runtime.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import { PersistentRbacStore } from "../../security/rbac-store.js";
import {
  isToolAllowedByPolicies,
  resolveEffectiveToolPolicy,
  resolveGroupToolPolicy,
  resolveSubagentToolPolicyForSession,
} from "../pi-tools.policy.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "../tool-policy.js";
import type { ToolSearchRbacAuthorizer } from "./bridge.js";

/**
 * Builds a fail-closed RBAC and CoreBlow tool-policy authorizer for deferred
 * `tool_call` dispatches inside `applyToolSearchAssembly`.
 */
export function createToolSearchAuthorizer(params: {
  config?: CoreBlowConfig;
  sessionKey?: string;
  agentId?: string;
  provider?: string;
  modelId?: string;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  spawnedBy?: string | null;
  messageProvider?: string;
  agentAccountId?: string;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  availableToolNames?: ReadonlySet<string>;
  rbacDbPath?: string;
}): ToolSearchRbacAuthorizer {
  const effective = resolveEffectiveToolPolicy({
    config: params.config,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    modelProvider: params.provider,
    modelId: params.modelId,
  });
  const groupPolicy = resolveGroupToolPolicy({
    config: params.config,
    sessionKey: params.sessionKey,
    spawnedBy: params.spawnedBy,
    messageProvider: params.messageProvider,
    groupId: params.groupId,
    groupChannel: params.groupChannel,
    groupSpace: params.groupSpace,
    accountId: params.agentAccountId,
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
  });
  const subagentPolicy =
    isSubagentSessionKey(params.sessionKey) && params.sessionKey
      ? resolveSubagentToolPolicyForSession(params.config, params.sessionKey)
      : undefined;

  const profilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(effective.profile),
    effective.profileAlsoAllow,
  );
  const providerProfilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(effective.providerProfile),
    effective.providerProfileAlsoAllow,
  );

  const policies = [
    profilePolicyWithAlsoAllow,
    providerProfilePolicyWithAlsoAllow,
    effective.globalPolicy,
    effective.globalProviderPolicy,
    effective.agentPolicy,
    effective.agentProviderPolicy,
    groupPolicy,
    subagentPolicy,
  ];

  return ({ toolName }) => {
    const normalized = toolName.trim();
    if (!normalized) {
      throw new Error("Tool authorization denied: empty tool name.");
    }
    if (params.availableToolNames && !params.availableToolNames.has(normalized)) {
      throw new Error(`Tool "${normalized}" is not registered in this session.`);
    }
    if (!isToolAllowedByPolicies(normalized, policies)) {
      throw new Error(
        `Tool "${normalized}" is denied by active CoreBlow tool policy (fail-closed).`,
      );
    }

    if (resolveRbacEnforcementMode() === "enforced") {
      const principalId = params.senderId?.trim()
        ? `sender:${params.senderId.trim()}`
        : params.sessionKey?.trim()
          ? `session:${params.sessionKey.trim()}`
          : `agent:${effective.agentId ?? params.agentId ?? "main"}`;
      const store = new PersistentRbacStore({ dbPath: params.rbacDbPath });
      try {
        const decision = store.evaluateMethodAccess({
          principalId,
          method: `tool.${normalized}`,
          isLocalBootstrapEligible: !params.senderId?.trim(),
        });
        if (!decision.allowed) {
          throw new Error(
            `RBAC denied deferred tool "${normalized}" for ${principalId}: ${decision.reason}`,
          );
        }
      } finally {
        store.close();
      }
    }
  };
}
