import process from "node:process";
import type { PixelSegment } from "./pixel-octopus.js";
import { detectLightMode } from "./theme.js";

export type AnsiColorMode = "truecolor" | "256" | "none";

export interface SpiralPaletteEntry {
  hex: string;
  rgb: readonly [number, number, number];
  ansi256: number;
  mono: string;
}

/**
 * Official CoreBlow brand palette sampled from the HD orbital logo:
 * amber-gold -> bright ember -> Core Orange (#E95420) -> deep rust,
 * paired with steel-silver highlights -> slate grey.
 */
export const COREBLOW_SPIRAL_PALETTE = {
  A: { hex: "#FFB238", rgb: [255, 178, 56], ansi256: 214, mono: "█" },
  B: { hex: "#FF6E0C", rgb: [255, 110, 12], ansi256: 208, mono: "█" },
  C: { hex: "#E95420", rgb: [233, 84, 32], ansi256: 202, mono: "▓" },
  D: { hex: "#B83408", rgb: [184, 52, 8], ansi256: 166, mono: "▒" },
  E: { hex: "#782004", rgb: [120, 32, 4], ansi256: 94, mono: "░" },
  F: { hex: "#B9C6D4", rgb: [185, 198, 212], ansi256: 251, mono: "█" },
  G: { hex: "#7E8A98", rgb: [126, 138, 152], ansi256: 245, mono: "▓" },
  H: { hex: "#4A5460", rgb: [74, 84, 96], ansi256: 240, mono: "▒" },
  I: { hex: "#2A323A", rgb: [42, 50, 58], ansi256: 236, mono: "░" },
  J: { hex: "#181E24", rgb: [24, 30, 36], ansi256: 234, mono: "░" },
} as const satisfies Record<string, SpiralPaletteEntry>;

const DARK_TERMINAL_SLATE_OVERRIDES: Partial<Record<SpiralPaletteKey, SpiralPaletteEntry>> = {
  // Lift very dark slate slightly on dark terminals so the metallic arc remains distinct.
  I: { hex: "#5A6572", rgb: [90, 101, 114], ansi256: 242, mono: "░" },
  J: { hex: "#404954", rgb: [64, 73, 84], ansi256: 238, mono: "░" },
};

export type SpiralPaletteKey = keyof typeof COREBLOW_SPIRAL_PALETTE;

export const COREBLOW_BRAND_SWATCHES: ReadonlyArray<SpiralPaletteEntry> = [
  COREBLOW_SPIRAL_PALETTE.C, // Core Orange #E95420
  COREBLOW_SPIRAL_PALETTE.B, // Bright Orange #FF6E0C
  COREBLOW_SPIRAL_PALETTE.A, // Glossy Amber #FFB238
  COREBLOW_SPIRAL_PALETTE.H, // Slate Steel #4A5460
  COREBLOW_SPIRAL_PALETTE.G, // Metallic Grey #7E8A98
  COREBLOW_SPIRAL_PALETTE.F, // Steel Highlight #B9C6D4
];

/**
 * 38x17 official CoreBlow orbital logo grid rendered with "coreblow" character symbols.
 */
export const COREBLOW_SPIRAL_GRID: readonly string[] = [
  ".............AAAAAAAAAAAA.............",
  "..........BBBBBBBBBBBBBBB.............",
  "........CBBBBBC....F..................",
  ".......BBBCC.HHHHHHGGH.FFF............",
  "......BBBCHIIIIIIIIIHEDCCAAAA.........",
  ".....CCC.IIJJ...CCC.....CBBAAA........",
  ".....CC.IJJ.BBCDDDDDDCC...CBBAAA.AAA..",
  ".....CCIJI.BCDD.........I...CBAA.BBAA.",
  ".....C.IJ.BBC............I...CBB..BAA.",
  ".....C.J.FBBB............JH..CCB.CBBB.",
  ".....CC..FBBBA...........IH..CBB.BBBA.",
  "......CC..BBBBB........IIIH.CCC.BBBB..",
  ".......CC..BBBBCCGHHHIIIII.DDCCCCBB...",
  ".........C...CCDDHHHIIIICDDDDHDCCC....",
  "............I...HHHEDCDDCEIHHHDC......",
  ".............IHHHHHHIIIIIIHHH.........",
  "..................FFFFGG..............",
];

export const COREBLOW_SPIRAL_CHARS: readonly string[] = [
  "             wcOREBLOWCOR             ",
  "          owCOREBLOwcoREb             ",
  "        oWCOReb    o                  ",
  "       wCORe loWCOREBl WCo            ",
  "      CORebLOWCOreblowCOREBLo         ",
  "     oRE lOWc   blo     bLOWCO        ",
  "     EB OWc rEBLowcoreb   cOREBl wco  ",
  "     LOwCo EBLo         c   BLOW OREb ",
  "     W Or BLO            E   WCO  BLO ",
  "     O E lOWC            LO  ORE lOWC ",
  "     eB  wCORe           WC  EBL WCOr ",
  "      ow  REBLo        wCOr BLO CORE  ",
  "       or  lOWCOReblowCORe LOwcOREb   ",
  "         l   oREBLOWCOReblOwcoREBl    ",
  "            r   owcoreblowcOREBl      ",
  "             lowcorebloWCOReb         ",
  "                  blowco              ",
];

const TRUECOLOR_TERM_PROGRAMS = new Set([
  "iTerm.app",
  "WezTerm",
  "vscode",
  "ghostty",
  "Hyper",
  "WarpTerminal",
  "Tabby",
]);

export function detectAnsiColorMode(
  env: NodeJS.ProcessEnv = process.env,
  isTty: boolean = Boolean(process.stdout.isTTY),
): AnsiColorMode {
  if ((env.NO_COLOR && env.NO_COLOR !== "0") || !isTty) {
    return "none";
  }
  const colorTerm = (env.COLORTERM ?? "").toLowerCase();
  const term = (env.TERM ?? "").toLowerCase();
  const termProgram = env.TERM_PROGRAM ?? "";
  if (
    colorTerm === "truecolor" ||
    colorTerm === "24bit" ||
    term.includes("truecolor") ||
    term.includes("direct") ||
    term.includes("kitty") ||
    term.includes("alacritty") ||
    term.includes("wezterm") ||
    term.includes("ghostty") ||
    TRUECOLOR_TERM_PROGRAMS.has(termProgram)
  ) {
    return "truecolor";
  }
  if (term.includes("256color") || termProgram === "Apple_Terminal") {
    return "256";
  }
  return "truecolor";
}

function resolvePaletteEntry(
  symbol: string | undefined,
  lightMode: boolean,
): SpiralPaletteEntry | null {
  if (!symbol || !(symbol in COREBLOW_SPIRAL_PALETTE)) {
    return null;
  }
  const key = symbol as SpiralPaletteKey;
  if (!lightMode && key in DARK_TERMINAL_SLATE_OVERRIDES) {
    return DARK_TERMINAL_SLATE_OVERRIDES[key]!;
  }
  return COREBLOW_SPIRAL_PALETTE[key];
}

function resolveLogoChar(row: number, col: number): { char: string; isCore: boolean } {
  const ch = COREBLOW_SPIRAL_CHARS[row]?.[col] ?? " ";
  const isCore = ch >= "A" && ch <= "Z";
  return { char: ch, isCore };
}

export function ansiFg(entry: SpiralPaletteEntry, mode: AnsiColorMode): string {
  if (mode === "none") {
    return "";
  }
  if (mode === "256") {
    return `\x1b[38;5;${entry.ansi256}m`;
  }
  const [r, g, b] = entry.rgb;
  return `\x1b[38;2;${r};${g};${b}m`;
}

export function ansiBg(entry: SpiralPaletteEntry, mode: AnsiColorMode): string {
  if (mode === "none") {
    return "";
  }
  if (mode === "256") {
    return `\x1b[48;5;${entry.ansi256}m`;
  }
  const [r, g, b] = entry.rgb;
  return `\x1b[48;2;${r};${g};${b}m`;
}

/**
 * Renders the 38x17 official CoreBlow orbital logo using "coreblow" character symbols
 * with 24-bit Truecolor (or 256-color / monochrome fallback).
 */
export function renderSpiralAnsiLines(opts?: {
  colorMode?: AnsiColorMode;
  lightMode?: boolean;
}): string[] {
  const mode = opts?.colorMode ?? detectAnsiColorMode();
  const lightMode = opts?.lightMode ?? detectLightMode();
  const lines: string[] = [];

  for (let row = 0; row < COREBLOW_SPIRAL_GRID.length; row += 1) {
    const gridRow = COREBLOW_SPIRAL_GRID[row] ?? "";
    let line = "";
    for (let col = 0; col < gridRow.length; col += 1) {
      const entry = resolvePaletteEntry(gridRow[col], lightMode);
      if (!entry) {
        line += " ";
        continue;
      }
      const { char, isCore } = resolveLogoChar(row, col);
      if (mode === "none") {
        line += char;
      } else {
        line += `${isCore ? "\x1b[1m" : ""}${ansiFg(entry, mode)}${char}\x1b[0m`;
      }
    }
    lines.push(line);
  }

  return lines;
}

/**
 * Renders the official CoreBlow orbital logo as merged Ink PixelSegments for TUI surfaces.
 */
export function renderSpiralInkRows(opts?: {
  monochrome?: boolean;
  lightMode?: boolean;
}): PixelSegment[][] {
  const monochrome = Boolean(opts?.monochrome);
  const lightMode = opts?.lightMode ?? detectLightMode();
  const rows: PixelSegment[][] = [];

  for (let row = 0; row < COREBLOW_SPIRAL_GRID.length; row += 1) {
    const gridRow = COREBLOW_SPIRAL_GRID[row] ?? "";
    const segments: PixelSegment[] = [];

    for (let col = 0; col < gridRow.length; col += 1) {
      const entry = resolvePaletteEntry(gridRow[col], lightMode);
      let next: PixelSegment;
      if (!entry) {
        next = { char: " " };
      } else {
        const { char, isCore } = resolveLogoChar(row, col);
        next = monochrome
          ? { char, ...(isCore ? { bold: true } : {}) }
          : { char, color: entry.hex, ...(isCore ? { bold: true } : {}) };
      }

      const prev = segments.at(-1);
      if (
        prev &&
        prev.color === next.color &&
        prev.backgroundColor === next.backgroundColor &&
        Boolean(prev.inverse) === Boolean(next.inverse) &&
        Boolean(prev.bold) === Boolean(next.bold)
      ) {
        prev.char += next.char;
      } else {
        segments.push(next);
      }
    }

    rows.push(segments);
  }

  return rows;
}
