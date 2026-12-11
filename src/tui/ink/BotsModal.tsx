import { Box, Text, useInput } from "ink";
import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  getBotChannelsStatus,
  getSyncBotChannelsStatus,
  setChannelEnabled,
  type BotChannelStatus,
} from "../../cli/bots-cli.js";
import { loadConfig, resolveGatewayPort } from "../../config/config.js";
import { DEFAULT_GATEWAY_PORT } from "../../config/paths.js";
import { isGatewayReachable } from "../tui-backend.js";
import { getInkPalette } from "./theme.js";

export type BotChannelProbeResult = {
  ok: boolean;
  status: string;
  latencyMs?: number;
  error?: string;
  gatewayOnline?: boolean;
};

export type BotChannelProbeFn = (
  channel: BotChannelStatus,
  gatewayUrl: string,
) => Promise<BotChannelProbeResult>;

export interface BotsModalProps {
  onClose: () => void;
  initialChannels?: BotChannelStatus[];
  isActive?: boolean;
  probeChannel?: BotChannelProbeFn;
}

type CoreHubChannelPayload = {
  ok?: boolean;
  channels?: Array<{
    platform?: string;
    id?: string;
    name?: string;
    enabled?: boolean;
    status?: string;
    error?: string;
  }>;
  error?: string;
};

/**
 * Probes live Gateway channel health via `GET /api/corehub/channels` with timeout
 * and graceful offline/authorization error reporting.
 */
export async function probeGatewayChannelStatus(
  channel: BotChannelStatus,
  gatewayUrl: string,
  opts?: { timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<BotChannelProbeResult> {
  const timeoutMs = opts?.timeoutMs ?? 2500;
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const baseUrl = gatewayUrl.replace(/\/+$/, "");
    const response = await fetchImpl(`${baseUrl}/api/corehub/channels`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: "unauthorized",
        latencyMs,
        gatewayOnline: true,
        error: "Gateway reachable, but channel probe requires authorization",
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        status: "error",
        latencyMs,
        gatewayOnline: true,
        error: `Gateway returned HTTP ${response.status}`,
      };
    }

    const payload = (await response.json().catch(() => ({}))) as CoreHubChannelPayload;
    const rows = Array.isArray(payload.channels) ? payload.channels : [];
    const matched = rows.find(
      (row) =>
        row.platform?.toLowerCase() === channel.id.toLowerCase() ||
        row.id?.toLowerCase() === channel.id.toLowerCase(),
    );

    if (matched) {
      const liveStatus = matched.status ?? (matched.enabled ? "active" : "standby");
      if (liveStatus === "unconfigured") {
        return {
          ok: false,
          status: "unconfigured",
          latencyMs,
          gatewayOnline: true,
          error: "No credentials configured on Gateway",
        };
      }
      if (liveStatus === "error") {
        return {
          ok: false,
          status: "error",
          latencyMs,
          gatewayOnline: true,
          error: matched.error ?? "Channel reported an error on Gateway",
        };
      }
      return {
        ok: true,
        status: liveStatus,
        latencyMs,
        gatewayOnline: true,
      };
    }

    if (channel.id === "webchat") {
      return {
        ok: true,
        status: "online",
        latencyMs,
        gatewayOnline: true,
      };
    }

    return {
      ok: channel.configured && channel.enabled,
      status: channel.status,
      latencyMs,
      gatewayOnline: true,
      error: channel.configured ? undefined : "Channel not registered on Gateway",
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      (typeof err === "object" &&
        err !== null &&
        "name" in err &&
        (err as { name?: unknown }).name === "AbortError");
    if (isAbort) {
      return {
        ok: false,
        status: "timeout",
        latencyMs,
        gatewayOnline: false,
        error: `Gateway probe timed out after ${timeoutMs}ms`,
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: "offline",
      latencyMs,
      gatewayOnline: false,
      error: detail ? `Gateway unreachable (${detail})` : "Gateway offline",
    };
  } finally {
    clearTimeout(timer);
  }
}

export const BotsModal: React.FC<BotsModalProps> = ({
  onClose,
  initialChannels,
  isActive = true,
  probeChannel,
}) => {
  const palette = getInkPalette();
  const unmountedRef = useRef(false);
  const probeSeqRef = useRef(0);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const [channels, setChannels] = useState<BotChannelStatus[]>(
    () => initialChannels || getSyncBotChannelsStatus(),
  );
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [gatewayOnline, setGatewayOnline] = useState(false);
  const [gatewayPort, setGatewayPort] = useState(DEFAULT_GATEWAY_PORT);
  const [pairingNotice, setPairingNotice] = useState<string | null>(null);

  const refreshChannels = useCallback(async () => {
    try {
      const list = await getBotChannelsStatus();
      if (unmountedRef.current) return;
      setChannels(list);
      const port = resolveGatewayPort(loadConfig());
      setGatewayPort(port);
      const isOnline = await isGatewayReachable(`http://127.0.0.1:${port}`, 800);
      if (unmountedRef.current) return;
      setGatewayOnline(isOnline);
    } catch (err) {
      if (unmountedRef.current) return;
      setStatusNotice(`Failed to load channel states: ${String(err)}`);
    }
  }, []);

  useEffect(() => {
    void refreshChannels();
  }, [refreshChannels]);

  const safeIndex = Math.min(Math.max(0, selectedIndex), Math.max(0, channels.length - 1));
  const activeChannel = channels[safeIndex];

  // Toggle channel listener
  const toggleChannel = useCallback(
    async (ch: BotChannelStatus) => {
      const nextEnabled = !ch.enabled;
      try {
        await setChannelEnabled(ch.id, nextEnabled);
        setStatusNotice(`Channel "${ch.name}" is now ${nextEnabled ? "enabled" : "disabled"}.`);
        await refreshChannels();
      } catch (err) {
        setStatusNotice(`Failed to update channel: ${String(err)}`);
      }
    },
    [refreshChannels],
  );

  // Live Gateway health / channel status probe
  const testChannel = useCallback(
    async (ch: BotChannelStatus) => {
      const seq = probeSeqRef.current + 1;
      probeSeqRef.current = seq;
      const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
      setStatusNotice(`Probing ${ch.name} via Gateway :${gatewayPort}...`);

      const runner = probeChannel ?? probeGatewayChannelStatus;
      let result: BotChannelProbeResult;
      try {
        result = await runner(ch, gatewayUrl);
      } catch (err) {
        result = {
          ok: false,
          status: "error",
          gatewayOnline: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (unmountedRef.current || probeSeqRef.current !== seq) {
        return;
      }

      if (typeof result.gatewayOnline === "boolean") {
        setGatewayOnline(result.gatewayOnline);
      }

      const latencyPart = typeof result.latencyMs === "number" ? ` (${result.latencyMs}ms)` : "";
      if (result.ok) {
        setStatusNotice(
          `✓ ${ch.name}: ${result.status}${latencyPart} · Loop-guard: ${ch.loopProtection}${ch.lastError ? ` · Error: ${ch.lastError}` : ""}`,
        );
      } else {
        setStatusNotice(
          `✗ ${ch.name}: ${result.status}${latencyPart}${result.error ? ` · ${result.error}` : ""}`,
        );
      }
    },
    [gatewayPort, probeChannel],
  );

  // Pairing code / flow
  const pairChannel = useCallback((ch: BotChannelStatus) => {
    if (ch.id === "whatsapp") {
      setPairingNotice("WhatsApp Web: Run `coreblow channels login` in terminal to scan QR.");
    } else {
      setPairingNotice(`${ch.name}: Pairing code ready. DM your bot an authorization code.`);
    }
  }, []);

  // Gateway daemon control
  const toggleGateway = useCallback(async () => {
    try {
      if (gatewayOnline) {
        setStatusNotice("Stopping Gateway service...");
        const { runDaemonStop } = await import("../../cli/daemon-cli/runners.js");
        await runDaemonStop({ json: true });
        setStatusNotice("Gateway daemon stopped.");
      } else {
        setStatusNotice("Starting Gateway 24/7 background service...");
        const { runDaemonStart } = await import("../../cli/daemon-cli/runners.js");
        await runDaemonStart({ json: true });
        setStatusNotice("Gateway daemon started.");
      }
      await refreshChannels();
    } catch (err) {
      setStatusNotice(`Gateway service action failed: ${String(err)}`);
    }
  }, [gatewayOnline, refreshChannels]);

  useInput(
    (input, key) => {
      if (key.escape) {
        onClose();
        return;
      }

      if (input === " " && activeChannel) {
        void toggleChannel(activeChannel);
        return;
      }

      if (input === "t" && activeChannel) {
        void testChannel(activeChannel);
        return;
      }

      if (input === "p" && activeChannel) {
        pairChannel(activeChannel);
        return;
      }

      if (input === "g") {
        void toggleGateway();
        return;
      }

      if (key.upArrow) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
        return;
      }

      if (key.downArrow) {
        setSelectedIndex((prev) => Math.min(channels.length - 1, prev + 1));
      }
    },
    { isActive },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.accent}
      paddingX={2}
      paddingY={1}
      width={76}
    >
      <Box justifyContent="space-between">
        <Text bold color={palette.accent}>
          CoreBlow 24/7 Bot Messaging &amp; Gateway
        </Text>
        <Text color={gatewayOnline ? palette.success : palette.dim}>
          ● Gateway :{gatewayPort} {gatewayOnline ? "online" : "offline"}
        </Text>
      </Box>

      {statusNotice && (
        <Box marginY={0}>
          <Text color={palette.link}>{statusNotice}</Text>
        </Box>
      )}

      {pairingNotice && (
        <Box marginY={0}>
          <Text color={palette.accentSoft}>{pairingNotice}</Text>
        </Box>
      )}

      <Box flexDirection="column" marginY={1}>
        <Text color={palette.dim}>
          Connected messaging channels with automatic bot loop-protection:
        </Text>
      </Box>

      {/* Channels List */}
      <Box flexDirection="column" marginY={0}>
        {channels.map((ch, idx) => {
          const isSelected = idx === safeIndex;
          const statusIcon =
            ch.status === "online"
              ? "● online"
              : ch.status === "pairing"
                ? "◐ pairing"
                : "○ offline";
          const statusColor: string =
            ch.status === "online"
              ? palette.success
              : ch.status === "pairing"
                ? palette.accentSoft
                : palette.dim;
          const enabledLabel = ch.enabled ? "[enabled]" : "[disabled]";

          return (
            <Box key={ch.id} flexDirection="column" marginY={0}>
              <Box justifyContent="space-between">
                <Box>
                  <Text color={isSelected ? palette.accent : palette.dim}>
                    {isSelected ? "❯ " : "  "}
                  </Text>
                  <Text bold={isSelected} color={palette.text}>
                    {ch.name}
                  </Text>
                  {ch.identity && <Text color={palette.dim}> ({ch.identity})</Text>}
                </Box>
                <Box>
                  <Text color={statusColor}>{statusIcon} </Text>
                  <Text color={ch.enabled ? palette.link : palette.dim}>{enabledLabel}</Text>
                </Box>
              </Box>
              <Box paddingLeft={4}>
                <Text color={palette.dim}>
                  Loop Guard: {ch.loopProtection} · Configured: {ch.configured ? "yes" : "no"}
                </Text>
              </Box>
            </Box>
          );
        })}
      </Box>

      {/* Actions footer */}
      <Box
        borderStyle="single"
        borderTop
        borderColor={palette.border}
        marginTop={1}
        justifyContent="space-between"
      >
        <Text color={palette.dim}>
          <Text bold color={palette.text}>
            Space
          </Text>
          : Enable/Disable ·{" "}
          <Text bold color={palette.text}>
            p
          </Text>
          : Pair ·{" "}
          <Text bold color={palette.text}>
            t
          </Text>
          : Probe ·{" "}
          <Text bold color={palette.text}>
            g
          </Text>
          : Gateway Toggle ·{" "}
          <Text bold color={palette.text}>
            Esc
          </Text>
          : Close
        </Text>
      </Box>
    </Box>
  );
};
