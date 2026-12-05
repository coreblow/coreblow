import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { listAgentIds, resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  listAllUnifiedCredentials,
  removeUnifiedCredentialEntry,
  resetUnifiedCredentialCooldown,
  type UnifiedCredentialEntry,
} from "../../commands/auth/sources.js";
import { loadConfig } from "../../config/io.js";
import { getGlobalCredentialPoolManager } from "../../providers/credential-pool.js";
import { inkPalette } from "./theme.js";

export interface PoolModalProps {
  onClose: () => void;
  onAddKey?: () => void;
  isActive?: boolean;
}

function loadUnifiedCredentialsSnapshot(): UnifiedCredentialEntry[] {
  try {
    const cfg = loadConfig();
    const agentIds = listAgentIds(cfg);
    const ids = agentIds.length > 0 ? agentIds : [resolveDefaultAgentId(cfg)];
    const targets = ids.map((agentId) => ({
      agentId,
      agentDir: resolveAgentDir(cfg, agentId),
    }));
    return listAllUnifiedCredentials({ cfg, targets });
  } catch {
    return [];
  }
}

export const PoolModal: React.FC<PoolModalProps> = ({
  onClose,
  onAddKey,
  isActive = true,
}) => {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const poolManager = useMemo(() => getGlobalCredentialPoolManager(), [refreshTrigger]);
  const maskedData = useMemo(() => poolManager.getMaskedPools(), [poolManager, refreshTrigger]);
  const credentials = useMemo(() => loadUnifiedCredentialsSnapshot(), [refreshTrigger]);

  const safeIndex = Math.min(Math.max(0, selectedIndex), Math.max(0, credentials.length - 1));
  const activeEntry = credentials[safeIndex];

  useInput(
    (input, key) => {
      if (key.escape) {
        onClose();
        return;
      }

      if (busy) {
        return;
      }

      if (input === "a" && onAddKey) {
        onAddKey();
        return;
      }

      if (input === "c") {
        setBusy(true);
        void resetUnifiedCredentialCooldown({ entries: credentials })
          .then(({ resetCount }) => {
            poolManager.resetCooldown();
            setStatusNotice(
              resetCount > 0
                ? `Reset cooldowns for ${resetCount} credential(s).`
                : "All cooldowns cleared.",
            );
            setRefreshTrigger((prev) => prev + 1);
          })
          .catch((err) => {
            setStatusNotice(`Reset failed: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => setBusy(false));
        return;
      }

      if ((input === "d" || key.delete) && activeEntry) {
        if (!activeEntry.writable) {
          setStatusNotice(
            `${activeEntry.label} is read-only (${activeEntry.sourceDetail}). Unset it in your environment or external CLI.`,
          );
          return;
        }
        setBusy(true);
        void removeUnifiedCredentialEntry({ entry: activeEntry })
          .then((res) => {
            setStatusNotice(
              res.cleaned[0] ?? res.hints[0] ?? `Removed ${activeEntry.provider} credential.`,
            );
            setRefreshTrigger((prev) => prev + 1);
          })
          .catch((err) => {
            setStatusNotice(`Remove failed: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => setBusy(false));
        return;
      }

      if (key.return && activeEntry) {
        if (activeEntry.source === "pool" && activeEntry.rawPoolKeyId) {
          const nextEnabled = activeEntry.status === "disabled";
          poolManager.setCredentialEnabled(activeEntry.rawPoolKeyId, nextEnabled);
          setStatusNotice(
            `Key ${activeEntry.label} is now ${nextEnabled ? "enabled" : "disabled"}.`,
          );
          setRefreshTrigger((prev) => prev + 1);
        } else {
          setStatusNotice(
            `Press 'd' to remove ${activeEntry.provider} (${activeEntry.maskedPreview}) or 'c' to reset cooldowns.`,
          );
        }
        return;
      }

      if (key.upArrow) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
        return;
      }

      if (key.downArrow) {
        setSelectedIndex((prev) => Math.min(Math.max(0, credentials.length - 1), prev + 1));
      }
    },
    { isActive },
  );

  const lifetimeCost = maskedData.telemetry?.lifetime?.estimatedCostUsd || 0;
  const lifetimeTokens = maskedData.telemetry?.lifetime?.totalTokens || 0;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={inkPalette.accent}
      paddingX={2}
      paddingY={1}
      width={78}
    >
      <Box justifyContent="space-between">
        <Text bold color={inkPalette.accent}>
          API Keys & Provider Credentials (/auth)
        </Text>
        <Text color={inkPalette.dim}>({credentials.length} found)</Text>
      </Box>

      {statusNotice && (
        <Box marginY={0}>
          <Text color={inkPalette.link}>{statusNotice}</Text>
        </Box>
      )}

      {/* Unified Credentials List */}
      <Box flexDirection="column" marginY={1}>
        {credentials.map((entry, idx) => {
          const isSelected = idx === safeIndex;
          const statusColor =
            entry.status === "disabled"
              ? inkPalette.error
              : entry.status === "cooldown" || entry.status === "shadowed"
                ? inkPalette.accentSoft
                : inkPalette.text;
          const icon =
            entry.status === "disabled"
              ? "✗"
              : entry.status === "cooldown" || entry.status === "shadowed"
                ? "⚠"
                : "✓";

          return (
            <Box key={`${entry.agentId ?? "global"}:${entry.id}`} justifyContent="space-between">
              <Box>
                <Text color={isSelected ? inkPalette.accent : inkPalette.dim}>
                  {isSelected ? "❯ " : "  "}
                </Text>
                <Text color={statusColor}>{icon} </Text>
                <Text bold={isSelected} color={inkPalette.text}>
                  {entry.provider}
                </Text>
                <Text color={inkPalette.dim}> [{entry.maskedPreview}]</Text>
                <Text color={statusColor}> — {entry.statusText}</Text>
              </Box>
              <Text color={inkPalette.dim}>{entry.source}</Text>
            </Box>
          );
        })}
        {credentials.length === 0 && (
          <Text color={inkPalette.dim}>
            No API keys configured yet. Press &apos;a&apos; to add a key or run `coreblow auth`.
          </Text>
        )}
      </Box>

      {/* Footer & Shortcuts */}
      <Box
        borderStyle="single"
        borderTop
        borderColor={inkPalette.border}
        justifyContent="space-between"
      >
        <Text color={inkPalette.dim}>
          Pool: <Text bold color={inkPalette.accent}>${lifetimeCost.toFixed(4)}</Text> (
          {lifetimeTokens} tok)
        </Text>
        <Text color={inkPalette.dim}>
          {onAddKey && (
            <>
              <Text bold color={inkPalette.text}>a</Text>: Add ·{" "}
            </>
          )}
          <Text bold color={inkPalette.text}>d</Text>: Delete ·{" "}
          <Text bold color={inkPalette.text}>c</Text>: Reset Limit ·{" "}
          <Text bold color={inkPalette.text}>Esc</Text>: Close
        </Text>
      </Box>
    </Box>
  );
};
