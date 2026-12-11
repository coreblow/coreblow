import { Box, Text, useInput } from "ink";
import React, { useState } from "react";
import { getInkPalette } from "./theme.js";

export type ApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny";

export interface ApprovalModalProps {
  tool: string;
  commandOrPath: string;
  description?: string;
  onDecision: (decision: ApprovalDecision, comment?: string) => void;
  isActive?: boolean;
}

export const ApprovalModal: React.FC<ApprovalModalProps> = ({
  tool,
  commandOrPath,
  description,
  onDecision,
  isActive = true,
}) => {
  const palette = getInkPalette();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isCommentActive, setIsCommentActive] = useState(false);
  const [comment, setComment] = useState("");

  const choices: Array<{ id: ApprovalDecision; label: string; shortcut: string }> = [
    { id: "allow_once", label: "Allow once", shortcut: "1 / o" },
    { id: "allow_session", label: "Allow for this session", shortcut: "2 / s" },
    { id: "allow_always", label: "Always allow pattern", shortcut: "3 / a" },
    { id: "deny", label: "Deny", shortcut: "4 / d / Esc" },
  ];

  const submitDecision = (decision: ApprovalDecision) => {
    const trimmed = comment.trim();
    onDecision(decision, trimmed.length > 0 ? trimmed : undefined);
  };

  useInput(
    (input, key) => {
      // If entering steering comment
      if (isCommentActive) {
        if (key.escape || key.tab) {
          setIsCommentActive(false);
          return;
        }
        if (key.return) {
          const decision = choices[selectedIndex]?.id ?? "deny";
          submitDecision(decision);
          return;
        }
        if (key.backspace || key.delete) {
          setComment((prev) => prev.slice(0, -1));
          return;
        }
        if (input && !key.ctrl && !key.meta) {
          setComment((prev) => prev + input);
        }
        return;
      }

      // Toggle steering comment with Tab
      if (key.tab) {
        setIsCommentActive(true);
        return;
      }

      if (key.escape || input === "d" || input === "4") {
        submitDecision("deny");
        return;
      }

      if (input === "1" || input === "o") {
        submitDecision("allow_once");
        return;
      }

      if (input === "2" || input === "s") {
        submitDecision("allow_session");
        return;
      }

      if (input === "3" || input === "a") {
        submitDecision("allow_always");
        return;
      }

      if (key.upArrow) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
        return;
      }

      if (key.downArrow) {
        setSelectedIndex((prev) => Math.min(choices.length - 1, prev + 1));
        return;
      }

      if (key.return) {
        const decision = choices[selectedIndex]?.id ?? "deny";
        submitDecision(decision);
      }
    },
    { isActive },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="double"
      borderColor={palette.accent}
      paddingX={2}
      paddingY={1}
      width={76}
    >
      <Box justifyContent="space-between">
        <Text bold color={palette.accent}>
          CoreBlow Security Approval
        </Text>
        <Text color={palette.dim}>[{tool}]</Text>
      </Box>

      <Box marginY={1} flexDirection="column">
        <Text bold color={palette.text}>
          Action requires approval:
        </Text>
        <Text color={palette.accentSoft}> {commandOrPath}</Text>
        {description && <Text color={palette.dim}> {description}</Text>}
      </Box>

      <Box flexDirection="column" marginY={1}>
        {choices.map((c, idx) => {
          const isSelected = idx === selectedIndex;
          return (
            <Box key={c.id} justifyContent="space-between">
              <Box>
                <Text color={isSelected ? palette.accent : palette.dim}>
                  {isSelected ? "❯ " : "  "}
                </Text>
                <Text bold={isSelected} color={isSelected ? palette.text : palette.dim}>
                  {c.label}
                </Text>
              </Box>
              <Text color={palette.dim}>[{c.shortcut}]</Text>
            </Box>
          );
        })}
      </Box>

      {isCommentActive ? (
        <Box
          flexDirection="column"
          borderStyle="single"
          borderTop
          borderColor={palette.border}
          paddingTop={1}
        >
          <Text bold color={palette.link}>
            Tell CoreBlow what to do instead (Enter to submit · Tab/Esc to return):
          </Text>
          <Box marginY={0}>
            <Text color={palette.accent}>❯ </Text>
            <Text color={palette.text}>{comment || "type steering instruction..."}</Text>
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column" borderStyle="single" borderTop borderColor={palette.border}>
          {comment.trim().length > 0 && (
            <Text color={palette.link}>Steering comment queued: &quot;{comment.trim()}&quot;</Text>
          )}
          <Text color={palette.dim}>
            Press{" "}
            <Text bold color={palette.text}>
              Tab
            </Text>{" "}
            to give steering instructions ·{" "}
            <Text bold color={palette.text}>
              Enter
            </Text>{" "}
            to confirm
          </Text>
        </Box>
      )}
    </Box>
  );
};
