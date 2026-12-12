import { Box, Text } from "ink";
import React from "react";
import type { SlashHelpDocument } from "../slash-registry.js";
import type { InkPalette } from "./theme.js";

export interface HelpViewProps {
  doc: SlashHelpDocument;
  palette: InkPalette;
  terminalColumns?: number;
  showCloseHint?: boolean;
}

function buildBannerLines(
  title: string,
  maxWidth: number,
): {
  border: string;
  padLeft: string;
  padRight: string;
} {
  const innerWidth = Math.max(title.length + 4, Math.min(55, Math.max(30, maxWidth - 6)));
  const totalPad = Math.max(0, innerWidth - title.length);
  const left = Math.floor(totalPad / 2);
  const right = totalPad - left;
  return {
    border: `+${"-".repeat(innerWidth)}+`,
    padLeft: " ".repeat(left),
    padRight: " ".repeat(right),
  };
}

/**
 * Structured, color-coded, column-aligned CoreBlow `/help` reference view.
 * Shared between inline `/help` transcript output and `modal === "help"`.
 */
export function HelpView({
  doc,
  palette,
  terminalColumns = 100,
  showCloseHint = false,
}: HelpViewProps) {
  const safeCols = Math.max(52, terminalColumns);
  const cmdColWidth = safeCols < 80 ? 15 : 17;
  const banner = buildBannerLines(doc.bannerTitle, safeCols);

  return (
    <Box flexDirection="column" paddingX={1} marginY={1} width="100%">
      {/* ASCII header banner (no rounded box borders to keep output compact and border-clean) */}
      <Box flexDirection="column">
        <Text color={palette.dim}>{banner.border}</Text>
        <Text>
          <Text color={palette.dim}>|</Text>
          <Text bold color={palette.accent}>
            {banner.padLeft}
            {doc.bannerTitle}
            {banner.padRight}
          </Text>
          <Text color={palette.dim}>|</Text>
        </Text>
        <Text color={palette.dim}>{banner.border}</Text>
      </Box>

      {doc.subtitle ? (
        <Box marginTop={1}>
          <Text color={palette.dim}>{doc.subtitle}</Text>
        </Box>
      ) : null}

      {doc.emptyMessage ? (
        <Box marginTop={1}>
          <Text color={palette.text}>{doc.emptyMessage}</Text>
        </Box>
      ) : (
        doc.sections.map((section) => (
          <Box key={section.id} flexDirection="column" marginTop={1}>
            <Text bold color={palette.text}>
              {"  ── "}
              {section.title}
              {" ──"}
            </Text>
            {section.rows.map((row, idx) => (
              <Box key={`${section.id}:${row.cmd}:${idx}`} flexDirection="row">
                <Box width={cmdColWidth + 4} flexShrink={0}>
                  <Text color={palette.accent}>
                    {"    "}
                    {row.cmd}
                  </Text>
                </Box>
                <Box width={2} flexShrink={0}>
                  <Text color={palette.dim}>- </Text>
                </Box>
                <Box flexGrow={1} flexShrink={1}>
                  <Text wrap="wrap">
                    {row.badge ? <Text color={palette.accentSoft}>{row.badge} </Text> : null}
                    <Text color={palette.text}>{row.desc}</Text>
                    {row.aliasFor ? (
                      <Text color={palette.dim}>{` (alias for ${row.aliasFor})`}</Text>
                    ) : row.usage ? (
                      <Text color={palette.dim}>{` (usage: ${row.usage})`}</Text>
                    ) : null}
                  </Text>
                </Box>
              </Box>
            ))}
          </Box>
        ))
      )}

      {(doc.mode === "all" || doc.mode === "page") && (
        <Box marginTop={1}>
          <Text>
            <Text bold color={palette.accent}>
              {"  ⚡ Skill Commands: "}
            </Text>
            <Text color={palette.text}>{doc.totalSkills} installed</Text>
            <Text color={palette.dim}> — /help skills to list them</Text>
          </Text>
        </Box>
      )}

      {doc.tips.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {doc.tips.map((tip, idx) => (
            <Text key={idx} color={palette.dim}>
              {"  "}
              {tip}
            </Text>
          ))}
        </Box>
      )}

      {showCloseHint && (
        <Box marginTop={1}>
          <Text color={palette.dim}>{"  "}Esc, q, or Enter to close.</Text>
        </Box>
      )}
    </Box>
  );
}
