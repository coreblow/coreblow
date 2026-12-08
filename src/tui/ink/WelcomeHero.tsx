import React from "react";
import { Box, Text } from "ink";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { VERSION } from "../../version.js";
import type { InstalledSkillMetadata } from "../slash-registry.js";
import {
  COREBLOW_BRAND_SWATCHES,
  renderSpiralInkRows,
  SPIRAL_DIMENSIONS,
  type SpiralSize,
} from "./coreblow-spiral.js";
import {
  isMonochromeMode,
  OCTOPUS_COMPACT_GRID,
  OCTOPUS_STANDARD_GRID,
  renderPixelGridRows,
  renderWordmarkRows,
  type OctopusVariant,
  type PixelSegment,
} from "./pixel-octopus.js";
import { inkPalette } from "./theme.js";

const CORE_ORANGE = "#E95420";
const SLASH_COMMANDS = ["model", "sessions", "desktop", "pool", "help"] as const;
const QUICK_COMMANDS = ["model", "resume", "plan", "skills", "help"] as const;
const WIDE_DASHBOARD_MIN_COLUMNS = 94;
const WIDE_DASHBOARD_MIN_ROWS = 30;

const COREBLOW_TOOLSETS: ReadonlyArray<{ group: string; tools: string }> = [
  { group: "browser", tools: "browser_navigate, browser_snapshot, browser_click" },
  { group: "code", tools: "exec, process, apply_patch" },
  { group: "coreflow", tools: "goal, plan, kanban, swarm, sessions_spawn" },
  { group: "file", tools: "read, write, edit, grep, find" },
  { group: "memory", tools: "memory_search, memory_get" },
  { group: "web", tools: "web_search, web_fetch" },
];
const TOTAL_DOMAIN_TOOLSETS = 12;
const SHOWN_TOOL_COUNT = COREBLOW_TOOLSETS.reduce(
  (total, entry) => total + entry.tools.split(",").filter((tool) => tool.trim().length > 0).length,
  0,
);
const EXTRA_TOOLSETS_COUNT = TOTAL_DOMAIN_TOOLSETS - COREBLOW_TOOLSETS.length;

export interface WelcomeHeroProps {
  model: string;
  uiMode: "basic" | "pro";
  backendBadge: string;
  columns?: number;
  rows?: number;
  version?: string;
  cwd?: string;
  sessionKey?: string;
  skills?: readonly InstalledSkillMetadata[];
  lightMode?: boolean;
}

export interface PixelOctopusProps {
  variant?: OctopusVariant;
  monochrome?: boolean;
}

/**
 * Abbreviates a workspace path cleanly with `~` when inside the home directory.
 */
export function abbreviateHomePath(
  targetPath: string = process.cwd(),
  homeDir: string = os.homedir(),
): string {
  const normalizedTarget = path.resolve(targetPath);
  const normalizedHome = path.resolve(homeDir);
  if (normalizedTarget === normalizedHome) {
    return "~";
  }
  const homePrefix = normalizedHome.endsWith(path.sep)
    ? normalizedHome
    : `${normalizedHome}${path.sep}`;
  if (normalizedTarget.startsWith(homePrefix)) {
    const rel = normalizedTarget.slice(homePrefix.length).split(path.sep).join("/");
    return `~/${rel}`;
  }
  return normalizedTarget;
}

/**
 * Truncates long paths from the middle so both root context and repo leaf remain readable.
 */
export function truncateDisplayPath(displayPath: string, maxWidth: number): string {
  if (maxWidth <= 4 || displayPath.length <= maxWidth) {
    return displayPath;
  }
  const lead = displayPath.startsWith("~/") ? "~/" : "";
  const body = lead ? displayPath.slice(2) : displayPath;
  const available = maxWidth - lead.length - 1;
  if (available <= 4) {
    return `${displayPath.slice(0, Math.max(1, maxWidth - 1))}…`;
  }
  return `${lead}…${body.slice(-available)}`;
}

function PixelRowBlock({
  rows,
  keyPrefix,
}: {
  rows: readonly PixelSegment[][];
  keyPrefix: string;
}) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {rows.map((segments, rowIndex) => (
        <Box key={`${keyPrefix}-row-${rowIndex}`} flexDirection="row">
          <Text>
            {segments.map((seg, segIndex) => (
              <Text
                key={`${keyPrefix}-seg-${rowIndex}-${segIndex}`}
                {...(seg.color ? { color: seg.color } : {})}
                {...(seg.backgroundColor ? { backgroundColor: seg.backgroundColor } : {})}
                {...(seg.inverse ? { inverse: true } : {})}
                {...(seg.bold ? { bold: true } : {})}
              >
                {seg.char}
              </Text>
            ))}
          </Text>
        </Box>
      ))}
    </Box>
  );
}

export const PixelOctopus: React.FC<PixelOctopusProps> = ({
  variant = "standard",
  monochrome,
}) => {
  const grid = variant === "standard" ? OCTOPUS_STANDARD_GRID : OCTOPUS_COMPACT_GRID;
  const rows = renderPixelGridRows(grid, monochrome === undefined ? {} : { monochrome });
  return <PixelRowBlock rows={rows} keyPrefix="octo" />;
};

export const CoreBlowWordmark: React.FC<{ monochrome?: boolean }> = ({ monochrome }) => {
  const rows = renderWordmarkRows(monochrome === undefined ? {} : { monochrome });
  return <PixelRowBlock rows={rows} keyPrefix="wordmark" />;
};

export const CoreBlowSpiral: React.FC<{
  monochrome?: boolean;
  lightMode?: boolean;
  size?: SpiralSize;
}> = ({ monochrome, lightMode, size }) => {
  const rows = renderSpiralInkRows({
    ...(monochrome !== undefined ? { monochrome } : {}),
    ...(lightMode !== undefined ? { lightMode } : {}),
    ...(size !== undefined ? { size } : {}),
  });
  return <PixelRowBlock rows={rows} keyPrefix="spiral" />;
};

function BrandSwatches({ monochrome }: { monochrome?: boolean }) {
  const mono = monochrome ?? isMonochromeMode();
  return (
    <Box flexDirection="row">
      {COREBLOW_BRAND_SWATCHES.map((swatch, index) => (
        <Text
          key={`swatch-${index}`}
          {...(mono ? {} : { backgroundColor: swatch.hex })}
        >
          {mono ? `${swatch.mono.repeat(3)} ` : "   "}
        </Text>
      ))}
    </Box>
  );
}

function SlashCommandInlineList({ commands }: { commands: readonly string[] }) {
  return (
    <Text>
      {commands.map((name, index) => (
        <React.Fragment key={name}>
          {index > 0 && <Text dimColor> · </Text>}
          <Text bold color={CORE_ORANGE}>
            /
          </Text>
          <Text>{name}</Text>
        </React.Fragment>
      ))}
    </Text>
  );
}

function groupInstalledSkills(
  skills: readonly InstalledSkillMetadata[],
): Array<{ group: string; summary: string }> {
  if (skills.length === 0) {
    return [];
  }
  const buckets = new Map<string, string[]>();
  const assignBucket = (s: InstalledSkillMetadata): string => {
    if (s.source === "workspace") {
      return "workspace";
    }
    const name = s.name.toLowerCase();
    if (/git|gh|docker|tmux|ci|code|skill|mcp/.test(name)) return "devtools";
    if (/apple|obsidian|notion|trello|bear|notes|things|remind/.test(name)) return "productivity";
    if (/slack|discord|imessage|wa|telegram|email|himalaya/.test(name)) return "messaging";
    if (/audio|video|tts|whisper|image|canvas|cam|gif|spotify|sonos|song/.test(name)) return "media";
    if (/search|web|summarize|weather|blog|news|food|places/.test(name)) return "research";
    return "utilities";
  };

  for (const s of skills) {
    const b = assignBucket(s);
    const list = buckets.get(b) ?? [];
    list.push(s.name);
    buckets.set(b, list);
  }

  const order = ["workspace", "devtools", "productivity", "messaging", "media", "research", "utilities"];
  const rows: Array<{ group: string; summary: string }> = [];
  for (const key of order) {
    const list = buckets.get(key);
    if (!list || list.length === 0) continue;
    const shown = list.slice(0, 3).join(", ");
    const extra = list.length > 3 ? `, +${list.length - 3} more` : "";
    rows.push({ group: key, summary: `${shown}${extra}` });
  }
  return rows.slice(0, 6);
}

export const WelcomeHero: React.FC<WelcomeHeroProps> = ({
  model,
  uiMode,
  backendBadge,
  columns = process.stdout.columns || 80,
  rows = process.stdout.isTTY ? process.stdout.rows || 24 : 40,
  version = VERSION,
  cwd = process.cwd(),
  sessionKey = "main",
  skills = [],
  lightMode,
}) => {
  const normalizedVersion = version.replace(/^v/i, "");
  const trimmedModel = model.trim();
  const modelShortName =
    !trimmedModel || trimmedModel === "not configured"
      ? "not configured"
      : trimmedModel.split("/").pop() || trimmedModel;
  const isHealthy = backendBadge === "Local" || backendBadge.startsWith("Gateway :");
  const showWideDashboard =
    columns >= WIDE_DASHBOARD_MIN_COLUMNS && rows >= WIDE_DASHBOARD_MIN_ROWS;
  const isNarrow = columns < 64;
  const maxSkillGroups = rows >= 34 ? 6 : 3;
  const skillGroups = groupInstalledSkills(skills).slice(0, maxSkillGroups);
  const shortSession = sessionKey.split(":").pop() || sessionKey;

  if (showWideDashboard) {
    const spiralSize: SpiralSize = "md";
    const spiralWidth = SPIRAL_DIMENSIONS[spiralSize].width;
    const leftBudget = Math.max(30, spiralWidth);
    const columnGutter = columns >= 104 ? 5 : 3;
    // Account for CoreBlowApp paddingX(2) + WelcomeHero outer paddingX(2) + bordered box paddingX(4).
    const maxSafeWidth = Math.max(40, columns - 8);
    const contentWidth = Math.min(maxSafeWidth, 108);
    const sessionLinePrefix = ` · Session: ${shortSession}`;
    const cwdBudget = Math.max(10, leftBudget - sessionLinePrefix.length);
    const displayCwd = truncateDisplayPath(abbreviateHomePath(cwd), cwdBudget);

    return (
      <Box flexDirection="column" paddingX={1} paddingY={0}>
        <Box
          flexDirection="column"
          borderStyle="round"
          borderLeft={false}
          borderRight={false}
          borderColor={inkPalette.border}
          paddingX={2}
          paddingY={0}
        >
          <Box flexDirection="column" width={contentWidth} alignSelf="center">
            {/* Centered Top Identity Line over Hero Content */}
            <Box width={contentWidth} justifyContent="center" marginBottom={1}>
              <Text bold color={CORE_ORANGE}>
                CoreBlow v{normalizedVersion}
              </Text>
              <Text dimColor> · CoreFlow · {backendBadge} · </Text>
              <Text color={isHealthy ? inkPalette.success : inkPalette.error}>●</Text>
            </Box>

            {/* Symmetrical Two-Column Dashboard */}
            <Box flexDirection="row" alignItems="flex-start">
              {/* Left Column: Centered Circular 30x14 Braille Swirl + Wordmark + Context + Swatches */}
              <Box
                flexDirection="column"
                width={leftBudget}
                marginRight={columnGutter}
                flexShrink={0}
              >
                <CoreBlowSpiral lightMode={lightMode} size={spiralSize} />
                <Box width={leftBudget} justifyContent="center" marginTop={1}>
                  <Text bold color={CORE_ORANGE}>
                    C O R E B L O W
                  </Text>
                </Box>
                <Box flexDirection="column" marginTop={1}>
                  <Box width={leftBudget} justifyContent="center">
                    <Text
                      bold={modelShortName !== "not configured"}
                      color={modelShortName !== "not configured" ? CORE_ORANGE : undefined}
                      dimColor={modelShortName === "not configured"}
                    >
                      {modelShortName}
                    </Text>
                    <Text dimColor> · {uiMode}</Text>
                  </Box>
                  <Box width={leftBudget} justifyContent="center">
                    <Text dimColor>
                      {displayCwd}
                      {sessionLinePrefix}
                    </Text>
                  </Box>
                </Box>
                <Box width={leftBudget} justifyContent="center">
                  <BrandSwatches />
                </Box>
              </Box>

              {/* Right Column: Available Tools + Available Skills + Quick Commands */}
              <Box flexDirection="column" flexGrow={1} flexShrink={1}>
                <Text bold color={CORE_ORANGE}>
                  Available Tools
                </Text>
                {COREBLOW_TOOLSETS.map((entry) => (
                  <Box key={entry.group}>
                    <Text dimColor>{entry.group}: </Text>
                    <Text>{entry.tools}</Text>
                  </Box>
                ))}
                <Text dimColor>(and {EXTRA_TOOLSETS_COUNT} more toolsets...)</Text>

                <Box marginTop={1} flexDirection="column">
                  <Text bold color={CORE_ORANGE}>
                    Available Skills
                  </Text>
                  {skillGroups.length > 0 ? (
                    skillGroups.map((entry) => (
                      <Box key={entry.group}>
                        <Box flexShrink={0}>
                          <Text dimColor>{entry.group}: </Text>
                        </Box>
                        <Text>{entry.summary}</Text>
                      </Box>
                    ))
                  ) : (
                    <Text dimColor>Run /skills to browse installed skills</Text>
                  )}
                </Box>

                <Box marginTop={1}>
                  <Text bold color={CORE_ORANGE}>
                    Quick Commands:{" "}
                  </Text>
                  <SlashCommandInlineList commands={QUICK_COMMANDS} />
                </Box>

                <Box marginTop={1}>
                  <Text dimColor>
                    {SHOWN_TOOL_COUNT} tools · {skills.length} skills ·{" "}
                  </Text>
                  <Text bold color={CORE_ORANGE}>
                    /
                  </Text>
                  <Text dimColor>help for commands</Text>
                </Box>
              </Box>
            </Box>
          </Box>
        </Box>
      </Box>
    );
  }

  const compactBudget = Math.max(20, columns - 6);
  const displayCwd = truncateDisplayPath(abbreviateHomePath(cwd), compactBudget);

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1}>
      <Box>
        <Text bold color={CORE_ORANGE}>
          ▌ CoreBlow
        </Text>
        <Text dimColor> v{normalizedVersion} · CoreFlow</Text>
      </Box>

      <Box>
        <Text>{modelShortName}</Text>
        <Text dimColor>
          {" "}
          · {backendBadge} · {uiMode}{" "}
        </Text>
        <Text color={isHealthy ? inkPalette.success : inkPalette.error}>●</Text>
      </Box>

      <Box>
        <Text dimColor>
          {displayCwd} · {SHOWN_TOOL_COUNT} tools · {skills.length} skills
        </Text>
      </Box>

      <Box flexDirection="column">
        {isNarrow ? (
          <>
            <SlashCommandInlineList commands={SLASH_COMMANDS.slice(0, 3)} />
            <SlashCommandInlineList commands={SLASH_COMMANDS.slice(3)} />
          </>
        ) : (
          <SlashCommandInlineList commands={SLASH_COMMANDS} />
        )}
      </Box>
    </Box>
  );
};
