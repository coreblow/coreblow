import { Box, Text, useInput } from "ink";
import React, { useState, useEffect } from "react";
import { getCheckpointManager, type FileCheckpoint } from "../../security/checkpoint-manager.js";
import { getInkPalette } from "./theme.js";

export type RewindMode = "code" | "conversation" | "both" | "fork";

export interface RewindModalProps {
  sessionId?: string;
  initialCheckpoints?: FileCheckpoint[];
  onRollback: (checkpointId: string, mode: RewindMode) => void;
  onClose: () => void;
  isActive?: boolean;
}

export const RewindModal: React.FC<RewindModalProps> = ({
  sessionId,
  initialCheckpoints,
  onRollback,
  onClose,
  isActive = true,
}) => {
  const palette = getInkPalette();
  const [checkpoints, setCheckpoints] = useState<FileCheckpoint[]>(() =>
    initialCheckpoints ? initialCheckpoints.slice(0, 8) : [],
  );
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (initialCheckpoints) {
      setCheckpoints(initialCheckpoints.slice(0, 8));
      return;
    }
    try {
      const list = getCheckpointManager().listCheckpoints(sessionId);
      setCheckpoints(list.slice(0, 8));
    } catch {
      setCheckpoints([]);
    }
  }, [sessionId, initialCheckpoints]);

  useInput(
    (input, key) => {
      if (key.escape) {
        onClose();
        return;
      }

      if (checkpoints.length === 0) {
        return;
      }

      const selected = checkpoints[selectedIndex];
      if (!selected) return;

      if (input === "c") {
        onRollback(selected.id, "code");
        return;
      }

      if (input === "m") {
        onRollback(selected.id, "conversation");
        return;
      }

      if (input === "f") {
        onRollback(selected.id, "fork");
        return;
      }

      if (key.return) {
        onRollback(selected.id, "both");
        return;
      }

      if (key.upArrow) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
        return;
      }

      if (key.downArrow) {
        setSelectedIndex((prev) => Math.min(checkpoints.length - 1, prev + 1));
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
      width={78}
    >
      <Box justifyContent="space-between">
        <Text bold color={palette.accent}>
          CoreBlow Rewind &amp; Checkpoint Restore
        </Text>
        <Text color={palette.dim}>({checkpoints.length} checkpoints)</Text>
      </Box>

      <Box flexDirection="column" marginY={1}>
        {checkpoints.map((cp, idx) => {
          const isSelected = idx === selectedIndex;
          const timeStr = new Date(cp.createdAt).toLocaleTimeString();
          const targetName = cp.filePath.split(/[\\/]/).pop() || cp.filePath;

          return (
            <Box key={cp.id} justifyContent="space-between">
              <Box>
                <Text color={isSelected ? palette.accent : palette.dim}>
                  {isSelected ? "❯ " : "  "}
                </Text>
                <Text bold={isSelected} color={isSelected ? palette.text : palette.dim}>
                  {targetName}
                </Text>
                <Text color={palette.dim}> [{cp.toolName}]</Text>
              </Box>
              <Text color={palette.dim}>{timeStr}</Text>
            </Box>
          );
        })}
        {checkpoints.length === 0 && (
          <Text color={palette.dim}>No checkpoints recorded for this session yet.</Text>
        )}
      </Box>

      <Box
        borderStyle="single"
        borderTop
        borderColor={palette.border}
        justifyContent="space-between"
      >
        <Text color={palette.dim}>
          <Text bold color={palette.text}>
            c
          </Text>
          : code ·{" "}
          <Text bold color={palette.text}>
            m
          </Text>
          : conversation ·{" "}
          <Text bold color={palette.text}>
            Enter
          </Text>
          : both ·{" "}
          <Text bold color={palette.text}>
            f
          </Text>
          : fork ·{" "}
          <Text bold color={palette.text}>
            Esc
          </Text>
          : cancel
        </Text>
      </Box>
    </Box>
  );
};
