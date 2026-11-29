import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import {
  listSlashCommandsForSurface,
  loadInstalledSkillsMetadata,
  type SlashCommandSurface,
} from "../../tui/slash-registry.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const VALID_SURFACES = new Set<SlashCommandSurface>(["tui", "web", "gateway"]);

export const commandsHandlers: GatewayRequestHandlers = {
  "commands.list": ({ params, respond }) => {
    const rawSurface =
      typeof params?.surface === "string" ? params.surface.trim().toLowerCase() : "web";
    if (!VALID_SURFACES.has(rawSurface as SlashCommandSurface)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid surface "${String(params?.surface)}": expected tui, web, or gateway`,
        ),
      );
      return;
    }

    const surface = rawSurface as SlashCommandSurface;
    const includeSkills = params?.includeSkills !== false;
    const commands = listSlashCommandsForSurface(surface).map((entry) => ({
      cmd: entry.cmd,
      aliases: [...(entry.aliases ?? [])],
      argHint: entry.argHint ?? "",
      category: entry.category,
      desc: entry.desc,
      immediate: Boolean(entry.immediate),
    }));

    let skills: ReturnType<typeof loadInstalledSkillsMetadata> = [];
    if (includeSkills) {
      const cfg = loadConfig();
      const agentId = resolveDefaultAgentId(cfg);
      const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
      skills = loadInstalledSkillsMetadata({ workspaceDir });
    }

    respond(
      true,
      {
        surface,
        commands,
        skills,
        total: commands.length + skills.length,
      },
      undefined,
    );
  },
};
