import React from "react";
import { Box, Text } from "ink";
import { inkPalette } from "./theme.js";

export interface ToolCallItem {
  id: string;
  name: string;
  target?: string;
  status: "running" | "pending_approval" | "success" | "error";
  durationMs?: number;
  linesAdded?: number;
  linesRemoved?: number;
  outputPreview?: string;
}

export interface ToolRowProps {
  tool: ToolCallItem;
  expanded?: boolean;
}

export function formatDuration(ms?: number): string {
  if (ms === undefined || ms < 0) return "";
  const sec = (ms / 1000).toFixed(1);
  return `${sec}s`;
}

export const ToolRow: React.FC<ToolRowProps> = ({ tool, expanded = false }) => {
  const icon =
    tool.status === "running"
      ? "⠹"
      : tool.status === "pending_approval"
        ? "!"
        : tool.status === "success"
          ? "✓"
          : "✗";

  const iconColor =
    tool.status === "running"
      ? inkPalette.accent
      : tool.status === "pending_approval"
        ? inkPalette.accentSoft
        : tool.status === "success"
          ? inkPalette.success
          : inkPalette.error;

  const durationStr = formatDuration(tool.durationMs);
  const diffBadge =
    (tool.linesAdded !== undefined && tool.linesAdded > 0) ||
    (tool.linesRemoved !== undefined && tool.linesRemoved > 0)
      ? ` +${tool.linesAdded || 0} -${tool.linesRemoved || 0}`
      : "";

  return (
    <Box flexDirection="column" marginY={0}>
      <Box justifyContent="space-between" gap={1}>
        <Box flexGrow={1} flexShrink={1}>
          <Box flexShrink={0}>
            <Text bold color={iconColor}>
              {icon}{" "}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text bold color={inkPalette.text}>
              {tool.name}
            </Text>
          </Box>
          {tool.target && (
            <Box flexGrow={1} flexShrink={1} marginLeft={1}>
              <Text color={inkPalette.dim} wrap="truncate-end">
                {tool.target}
              </Text>
            </Box>
          )}
          {tool.status === "pending_approval" && (
            <Box flexShrink={0} marginLeft={1}>
              <Text color={inkPalette.accentSoft}>[approval required]</Text>
            </Box>
          )}
          {diffBadge && (
            <Box flexShrink={0}>
              <Text color={inkPalette.link}>{diffBadge}</Text>
            </Box>
          )}
        </Box>
        {durationStr && (
          <Box flexShrink={0}>
            <Text color={inkPalette.dim}>· {durationStr}</Text>
          </Box>
        )}
      </Box>

      {expanded && tool.outputPreview && (
        <Box paddingLeft={2} marginY={0}>
          <Text color={inkPalette.dim}>{tool.outputPreview.slice(0, 300)}</Text>
        </Box>
      )}
    </Box>
  );
};

export interface TurnSummaryRuleProps {
  durationMs?: number;
  toolsCount?: number;
  filesEdited?: number;
}

export const TurnSummaryRule: React.FC<TurnSummaryRuleProps> = ({
  durationMs = 0,
  toolsCount = 0,
  filesEdited = 0,
}) => {
  const parts = [
    formatDuration(durationMs),
    toolsCount > 0 ? `${toolsCount} tool${toolsCount > 1 ? "s" : ""} used` : null,
    filesEdited > 0 ? `${filesEdited} file${filesEdited > 1 ? "s" : ""} edited` : null,
  ].filter(Boolean);

  const text = parts.length > 0 ? `── ${parts.join(" · ")} ──` : "────";

  return (
    <Box marginY={0}>
      <Text color={inkPalette.dim}>{text}</Text>
    </Box>
  );
};
