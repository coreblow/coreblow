import { Type } from "typebox";
import { searchCoreHubSkills } from "../../infra/corehub.js";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, jsonResult, readStringParam } from "./common.js";
import { callGatewayTool, readGatewayCallOptions } from "./gateway.js";

const PLUGINS_TOOL_ACTIONS = [
  "list",
  "search",
  "inspect",
  "install",
  "enable",
  "disable",
  "uninstall",
  "skills.list",
  "skills.search",
  "skills.install",
  "skills.enable",
  "skills.disable",
] as const;

const PluginsToolSchema = Type.Object({
  action: stringEnum(PLUGINS_TOOL_ACTIONS),
  id: Type.Optional(Type.String()),
  spec: Type.Optional(Type.String()),
  query: Type.Optional(Type.String()),
  kind: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Number()),
  enable: Type.Optional(Type.Boolean()),
  deleteFiles: Type.Optional(Type.Boolean()),
  slug: Type.Optional(Type.String()),
  skillKey: Type.Optional(Type.String()),
  version: Type.Optional(Type.String()),
  force: Type.Optional(Type.Boolean()),
  gatewayUrl: Type.Optional(Type.String()),
  gatewayToken: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Number()),
});

type PluginGatewayResult = Record<string, unknown> & {
  pluginId?: string;
  channels?: string[];
  requiresEnv?: string[];
  restartRequired?: boolean;
  next?: string[];
};

function enrichPluginGuidance(result: unknown): unknown {
  if (!result || typeof result !== "object") {
    return result;
  }
  const record = result as PluginGatewayResult;
  const next = new Set<string>(Array.isArray(record.next) ? record.next : []);
  if (record.restartRequired) {
    next.add(
      'Call gateway(action="restart", note="Applied plugin changes") or ask the user to restart the gateway so changes take effect.',
    );
  }
  if (
    record.pluginId === "whatsapp" ||
    (Array.isArray(record.channels) && record.channels.includes("whatsapp"))
  ) {
    next.add(
      'For WhatsApp Web pairing, call whatsapp_login(action="start") and then whatsapp_login(action="wait").',
    );
  }
  if (Array.isArray(record.requiresEnv) && record.requiresEnv.length > 0) {
    next.add(
      `Ask the user for or configure the required credentials/env vars: ${record.requiresEnv.join(", ")}.`,
    );
  }
  return {
    ...record,
    next: [...next],
  };
}

export function createPluginsTool(): AnyAgentTool {
  return {
    label: "Plugins",
    name: "plugins",
    ownerOnly: true,
    description:
      "Search, inspect, install, enable, disable, or uninstall CoreBlow plugins, channels, providers, and skills. Use plugins.* actions (list, search, inspect, install, enable, disable, uninstall) for plugins/channels/providers and skills.* actions (skills.list, skills.search, skills.install, skills.enable, skills.disable) for skills.",
    parameters: PluginsToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const gatewayOpts = readGatewayCallOptions(params);

      switch (action) {
        case "list": {
          const query = readStringParam(params, "query");
          const kind = readStringParam(params, "kind");
          const result = await callGatewayTool("plugins.list", gatewayOpts, {
            ...(query ? { query } : {}),
            ...(kind ? { kind } : {}),
          });
          return jsonResult(result);
        }
        case "search": {
          const query = readStringParam(params, "query", { required: true });
          const kind = readStringParam(params, "kind");
          const limit =
            typeof params.limit === "number" && Number.isFinite(params.limit)
              ? params.limit
              : undefined;
          const result = await callGatewayTool("plugins.search", gatewayOpts, {
            query,
            ...(kind ? { kind } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          return jsonResult(result);
        }
        case "inspect": {
          const id = readStringParam(params, "id", { required: true });
          const result = await callGatewayTool("plugins.inspect", gatewayOpts, { id });
          return jsonResult(result);
        }
        case "install": {
          const id = readStringParam(params, "id");
          const spec = readStringParam(params, "spec");
          if (!id && !spec) {
            throw new Error("plugins install requires id or spec");
          }
          const result = await callGatewayTool("plugins.install", gatewayOpts, {
            ...(id ? { id } : {}),
            ...(spec ? { spec } : {}),
            ...(typeof params.enable === "boolean" ? { enable: params.enable } : {}),
          });
          return jsonResult(enrichPluginGuidance(result));
        }
        case "enable":
        case "disable": {
          const id = readStringParam(params, "id", { required: true });
          const result = await callGatewayTool("plugins.setEnabled", gatewayOpts, {
            id,
            enabled: action === "enable",
          });
          return jsonResult(enrichPluginGuidance(result));
        }
        case "uninstall": {
          const id = readStringParam(params, "id", { required: true });
          const result = await callGatewayTool("plugins.uninstall", gatewayOpts, {
            id,
            ...(typeof params.deleteFiles === "boolean"
              ? { deleteFiles: params.deleteFiles }
              : {}),
          });
          return jsonResult(enrichPluginGuidance(result));
        }
        case "skills.list": {
          const result = await callGatewayTool("skills.status", gatewayOpts, {});
          return jsonResult(result);
        }
        case "skills.search": {
          const query = readStringParam(params, "query", { required: true });
          const limit =
            typeof params.limit === "number" && Number.isFinite(params.limit)
              ? Math.max(1, Math.min(25, Math.trunc(params.limit)))
              : 10;
          const results = await searchCoreHubSkills({ query, limit });
          return jsonResult({ query, results });
        }
        case "skills.install": {
          const slug =
            readStringParam(params, "slug") ??
            readStringParam(params, "id") ??
            readStringParam(params, "spec");
          if (!slug) {
            throw new Error("skills.install requires slug");
          }
          const version = readStringParam(params, "version");
          const result = await callGatewayTool("skills.install", gatewayOpts, {
            source: "corehub",
            slug,
            ...(version ? { version } : {}),
            ...(typeof params.force === "boolean" ? { force: params.force } : {}),
          });
          return jsonResult(result);
        }
        case "skills.enable":
        case "skills.disable": {
          const skillKey =
            readStringParam(params, "skillKey") ??
            readStringParam(params, "id") ??
            readStringParam(params, "slug");
          if (!skillKey) {
            throw new Error(`${action} requires skillKey`);
          }
          const result = await callGatewayTool("skills.update", gatewayOpts, {
            skillKey,
            enabled: action === "skills.enable",
          });
          return jsonResult(result);
        }
        default:
          throw new Error(`Unknown plugins tool action: ${action}`);
      }
    },
  };
}
