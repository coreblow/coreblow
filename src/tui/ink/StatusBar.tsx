import React from "react";
import { Box, Text } from "ink";
import process from "node:process";
import {
  calculateContextMetrics,
  type ContextMetrics,
} from "./context-telemetry.js";
import {
  getPermissionModeBadge,
  type PermissionMode,
} from "./input-prefixes.js";
import { inkPalette } from "./theme.js";

export interface StatusBarProps {
  model: string;
  provider?: string;
  permissionMode: PermissionMode;
  backendBadge: string;
  uiMode?: "basic" | "pro";
  usedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  maxTokens?: number;
  isBusy?: boolean;
  statusMsg?: string | null;
  columns?: number;
}

export const StatusBar: React.FC<StatusBarProps> = ({
  model,
  provider,
  permissionMode,
  backendBadge,
  uiMode = "pro",
  usedTokens = 0,
  inputTokens,
  outputTokens,
  maxTokens,
  isBusy = false,
  statusMsg,
  columns = process.stdout.columns || 80,
}) => {
  const metrics: ContextMetrics = calculateContextMetrics({
    usedTokens,
    inputTokens,
    outputTokens,
    maxTokens,
    provider,
  });

  const modeBadge = getPermissionModeBadge(permissionMode);
  const trimmedModel = model.trim();
  const modelShortName =
    !trimmedModel || trimmedModel === "not configured"
      ? "not configured"
      : trimmedModel.split("/").pop() || trimmedModel;

  const statusHintLine =
    !isBusy && statusMsg ? (
      <Box paddingX={1}>
        <Text color={inkPalette.accent}>{statusMsg}</Text>
      </Box>
    ) : null;

  // Basic Mode
  if (uiMode === "basic") {
    return (
      <Box flexDirection="column">
        {statusHintLine}
        <Box paddingX={1} justifyContent="space-between">
          <Text dimColor>
            Shift+Tab {modeBadge.label} · Ctrl+P sessions
          </Text>
          <Text dimColor>
            {modelShortName} · {backendBadge}
          </Text>
        </Box>
      </Box>
    );
  }

  // Minimal (< 56 columns)
  if (columns < 56) {
    return (
      <Box flexDirection="column">
        {statusHintLine}
        <Box paddingX={1} justifyContent="space-between">
          <Text>
            {modelShortName} ·{" "}
            <Text color={metrics.color}>{metrics.percentage}%</Text>
          </Text>
          {isBusy && (
            <Text color={inkPalette.accent}>
              ⠹
            </Text>
          )}
        </Box>
      </Box>
    );
  }

  // Compact (56 - 79 columns)
  if (columns < 80) {
    return (
      <Box flexDirection="column">
        {statusHintLine}
        <Box paddingX={1} justifyContent="space-between">
          <Box>
            <Text>{modelShortName} </Text>
            <Text color={modeBadge.color}>[{modeBadge.label}] </Text>
            <Text color={metrics.color}>{metrics.percentage}% </Text>
            <Text dimColor>· ${metrics.costUsd.toFixed(2)}</Text>
            {isBusy && (
              <Text color={inkPalette.accent}> · ⠹ {statusMsg || "busy"}</Text>
            )}
          </Box>
        </Box>
      </Box>
    );
  }

  // Full (>= 80 columns)
  return (
    <Box flexDirection="column">
      {statusHintLine}
      <Box paddingX={1} justifyContent="space-between">
        <Box>
          <Text>
            {modelShortName}{" "}
          </Text>
          <Text color={modeBadge.color}>[{modeBadge.label}] · </Text>
          <Text dimColor>
            {metrics.formattedUsed}/{metrics.formattedMax}{" "}
          </Text>
          <Text color={metrics.color}>
            {metrics.bar} {metrics.percentage}%{" "}
          </Text>
          <Text dimColor>
            · ${metrics.costUsd.toFixed(2)}
          </Text>
          {isBusy && (
            <Text color={inkPalette.accent}> · ⠹ {statusMsg || "busy"}</Text>
          )}
        </Box>
        <Text color={inkPalette.dim}>
          {backendBadge} · /help
        </Text>
      </Box>
    </Box>
  );
};
