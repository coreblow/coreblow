import { Box, Text, useInput } from "ink";
import React, { useMemo, useState } from "react";
import {
  SLASH_CATEGORY_LABELS,
  filterSlashCommands,
  listSlashCommandsForSurface,
  type InstalledSkillMetadata,
  type SlashCommandEntry,
  type SlashCommandFilterMatch,
} from "../slash-registry.js";
import { getInkPalette } from "./theme.js";

export interface CommandPaletteModalProps {
  commands?: readonly SlashCommandEntry[];
  installedSkills?: ReadonlyArray<string | InstalledSkillMetadata>;
  initialQuery?: string;
  maxVisible?: number;
  onSelect: (cmd: string) => void;
  onClose: () => void;
  isActive?: boolean;
}

function computeVisibleWindow(
  matches: readonly SlashCommandFilterMatch[],
  selectedIndex: number,
  maxVisible: number,
): { items: readonly SlashCommandFilterMatch[]; windowStart: number; activeIndex: number } {
  if (matches.length === 0) {
    return { items: [], windowStart: 0, activeIndex: 0 };
  }
  const activeIndex = Math.max(0, Math.min(selectedIndex, matches.length - 1));
  const bounded = Math.max(1, maxVisible);
  const maxStart = Math.max(0, matches.length - bounded);
  const windowStart = Math.min(Math.max(0, activeIndex - Math.floor(bounded / 2)), maxStart);
  return {
    items: matches.slice(windowStart, windowStart + bounded),
    windowStart,
    activeIndex,
  };
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  commands,
  installedSkills = [],
  initialQuery = "",
  maxVisible = 10,
  onSelect,
  onClose,
  isActive = true,
}) => {
  const palette = getInkPalette();
  const [query, setQuery] = useState(initialQuery);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const effectiveCommands = useMemo(
    () => commands ?? listSlashCommandsForSurface("tui"),
    [commands],
  );

  const matches = useMemo(
    () => filterSlashCommands(query, installedSkills, { commands: effectiveCommands }),
    [query, installedSkills, effectiveCommands],
  );

  const safeIndex =
    matches.length === 0 ? 0 : Math.max(0, Math.min(selectedIndex, matches.length - 1));

  const visible = useMemo(
    () => computeVisibleWindow(matches, safeIndex, maxVisible),
    [matches, safeIndex, maxVisible],
  );

  useInput(
    (input, key) => {
      if (key.escape) {
        onClose();
        return;
      }

      if (key.return) {
        const selected = matches[safeIndex];
        if (selected) {
          onSelect(selected.cmd);
        }
        return;
      }

      if (key.upArrow) {
        if (matches.length > 0) {
          setSelectedIndex((prev) => (prev <= 0 ? matches.length - 1 : prev - 1));
        }
        return;
      }

      if (key.downArrow) {
        if (matches.length > 0) {
          setSelectedIndex((prev) => (prev >= matches.length - 1 ? 0 : prev + 1));
        }
        return;
      }

      if (key.ctrl && input.toLowerCase() === "u") {
        setQuery("");
        setSelectedIndex(0);
        return;
      }

      if (key.backspace || key.delete) {
        setQuery((prev) => prev.slice(0, -1));
        setSelectedIndex(0);
        return;
      }

      if (input && !key.ctrl && !key.meta && !key.tab) {
        setQuery((prev) => prev + input);
        setSelectedIndex(0);
      }
    },
    { isActive },
  );

  const showingEnd = visible.windowStart + visible.items.length;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.accent}
      paddingX={2}
      paddingY={1}
      width={78}
    >
      <Box justifyContent="space-between">
        <Text bold color={palette.accent}>
          CoreBlow Command Palette
        </Text>
        <Text color={palette.dim}>
          {matches.length} {matches.length === 1 ? "match" : "matches"}
        </Text>
      </Box>

      <Box
        borderStyle="single"
        borderColor={palette.border}
        paddingX={1}
        marginTop={1}
        marginBottom={1}
      >
        <Text color={palette.accent}>❯ </Text>
        {query ? (
          <Text color={palette.text}>{query}</Text>
        ) : (
          <Text color={palette.dim}>Type to fuzzy-filter commands &amp; skills...</Text>
        )}
      </Box>

      <Box flexDirection="column">
        {visible.items.map((item, idx) => {
          const absoluteIdx = visible.windowStart + idx;
          const isSelected = absoluteIdx === visible.activeIndex;
          const badge = item.isSkill
            ? `[Skill:${item.skillSource ?? "workspace"}]`
            : item.category
              ? `[${SLASH_CATEGORY_LABELS[item.category]}]`
              : "";
          return (
            <Box key={item.cmd} flexDirection="column" marginBottom={0}>
              <Box justifyContent="space-between">
                <Box>
                  <Text color={isSelected ? palette.accent : palette.dim}>
                    {isSelected ? "❯ " : "  "}
                  </Text>
                  <Text bold={isSelected} color={isSelected ? palette.accent : palette.text}>
                    {item.cmd}
                  </Text>
                  {item.argHint ? <Text color={palette.dim}> {item.argHint}</Text> : null}
                </Box>
                {badge ? (
                  <Text color={item.isSkill ? palette.accentSoft : palette.dim}>{badge}</Text>
                ) : null}
              </Box>
              <Box paddingLeft={4}>
                <Text color={palette.dim}>{item.desc}</Text>
              </Box>
            </Box>
          );
        })}

        {matches.length === 0 && (
          <Box paddingY={1}>
            <Text color={palette.dim}>No matching commands or skills for &quot;{query}&quot;.</Text>
          </Box>
        )}
      </Box>

      {matches.length > visible.items.length && (
        <Box marginTop={1}>
          <Text color={palette.dim}>
            Showing {visible.windowStart + 1}-{showingEnd} of {matches.length}
          </Text>
        </Box>
      )}

      <Box
        borderStyle="single"
        borderTop
        borderColor={palette.border}
        marginTop={1}
        justifyContent="space-between"
      >
        <Text color={palette.dim}>
          <Text bold color={palette.text}>
            ↑↓
          </Text>
          : Navigate ·{" "}
          <Text bold color={palette.text}>
            Enter
          </Text>
          : Run ·{" "}
          <Text bold color={palette.text}>
            Ctrl+U
          </Text>
          : Clear ·{" "}
          <Text bold color={palette.text}>
            Esc
          </Text>
          : Close
        </Text>
      </Box>
    </Box>
  );
};
