import process from "node:process";
import { Box, Text } from "ink";
import React from "react";
import { calculateContextMetrics, type ContextMetrics } from "./context-telemetry.js";
import { getPermissionModeBadge, type PermissionMode } from "./input-prefixes.js";
import { getInkPalette } from "./theme.js";
import type { TuiStatusbarConfig } from "./tui-new-commands.js";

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
  statusbarConfig?: TuiStatusbarConfig;
  footerEnabled?: boolean;
  skinVersion?: number;
  queueCount?: number;
  loopActive?: boolean;
}

function getBusyGlyph(indicator: TuiStatusbarConfig["indicator"]): string {
  if (indicator === "ascii") return "*";
  if (indicator === "emoji") return "⏳";
  return "⠹";
}

function formatBatteryBadge(
  percentage: number,
  indicator: TuiStatusbarConfig["indicator"],
): string {
  const remaining = Math.max(0, Math.min(100, 100 - percentage));
  if (indicator === "ascii") return `[BAT ${remaining}%]`;
  if (indicator === "emoji") return `🔋${remaining}%`;
  return `⚡${remaining}%`;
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
  statusbarConfig,
  footerEnabled = true,
  skinVersion: _skinVersion,
  queueCount = 0,
  loopActive = false,
}) => {
  const palette = getInkPalette();
  const effectiveBar: TuiStatusbarConfig = statusbarConfig ?? {
    enabled: true,
    battery: false,
    indicator: "unicode",
  };
  const busyGlyph = getBusyGlyph(effectiveBar.indicator);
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
        <Text color={palette.accent}>{statusMsg}</Text>
      </Box>
    ) : null;

  if (!effectiveBar.enabled) {
    return statusHintLine ? <Box flexDirection="column">{statusHintLine}</Box> : null;
  }

  const extraTags = [
    ...(queueCount > 0 ? [`Q:${queueCount}`] : []),
    ...(loopActive ? ["LOOP"] : []),
    ...(effectiveBar.battery
      ? [formatBatteryBadge(metrics.percentage, effectiveBar.indicator)]
      : []),
  ];
  const extraTagStr = extraTags.length > 0 ? ` · ${extraTags.join(" · ")}` : "";

  // Basic Mode
  if (uiMode === "basic") {
    return (
      <Box flexDirection="column">
        {statusHintLine}
        <Box paddingX={1} justifyContent="space-between">
          <Text dimColor>Shift+Tab {modeBadge.label} · Ctrl+P sessions</Text>
          <Text dimColor>
            {modelShortName} · {backendBadge}
            {extraTagStr}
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
            {modelShortName}
            {footerEnabled ? (
              <>
                {" "}
                · <Text color={metrics.color}>{metrics.percentage}%</Text>
              </>
            ) : null}
          </Text>
          {isBusy && <Text color={palette.accent}>{busyGlyph}</Text>}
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
            {footerEnabled && (
              <>
                <Text color={metrics.color}>{metrics.percentage}% </Text>
                <Text dimColor>· ${metrics.costUsd.toFixed(2)}</Text>
              </>
            )}
            {extraTagStr ? <Text dimColor>{extraTagStr}</Text> : null}
            {isBusy && (
              <Text color={palette.accent}>
                {" "}
                · {busyGlyph} {statusMsg || "busy"}
              </Text>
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
          <Text>{modelShortName} </Text>
          <Text color={modeBadge.color}>
            [{modeBadge.label}]{footerEnabled ? " · " : ""}
          </Text>
          {footerEnabled && (
            <>
              <Text dimColor>
                {metrics.formattedUsed}/{metrics.formattedMax}{" "}
              </Text>
              <Text color={metrics.color}>
                {metrics.bar} {metrics.percentage}%{" "}
              </Text>
              <Text dimColor>· ${metrics.costUsd.toFixed(2)}</Text>
            </>
          )}
          {extraTagStr ? <Text dimColor>{extraTagStr}</Text> : null}
          {isBusy && (
            <Text color={palette.accent}>
              {" "}
              · {busyGlyph} {statusMsg || "busy"}
            </Text>
          )}
        </Box>
        <Text color={palette.dim}>{backendBadge} · /help</Text>
      </Box>
    </Box>
  );
};
