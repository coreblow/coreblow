import process from "node:process";
import { detectLightMode } from "./theme.js";

export interface PixelSegment {
  char: string;
  color?: string;
  backgroundColor?: string;
  inverse?: boolean;
  bold?: boolean;
}

export function isMonochromeMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.NO_COLOR && env.NO_COLOR !== "0");
}

export type AnsiColorMode = "truecolor" | "256" | "none";
export type SpiralSize = "lg" | "md" | "sm";
type RGB = readonly [number, number, number];

export interface SpiralPaletteEntry {
  hex: string;
  rgb: readonly [number, number, number];
  ansi256: number;
  mono: string;
}

/**
 * CoreBlow brand swatch tokens used across WelcomeHero swatches and CLI --fetch info panels.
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

export type SpiralPaletteKey = keyof typeof COREBLOW_SPIRAL_PALETTE;

export const COREBLOW_BRAND_SWATCHES: ReadonlyArray<SpiralPaletteEntry> = [
  COREBLOW_SPIRAL_PALETTE.C, // Core Orange #E95420
  COREBLOW_SPIRAL_PALETTE.B, // Bright Orange #FF6E0C
  COREBLOW_SPIRAL_PALETTE.A, // Glossy Amber #FFB238
  COREBLOW_SPIRAL_PALETTE.H, // Slate Steel #4A5460
  COREBLOW_SPIRAL_PALETTE.G, // Metallic Grey #7E8A98
  COREBLOW_SPIRAL_PALETTE.F, // Steel Highlight #B9C6D4
];

// 14-stop vivid studio gradient sampled from apps/desktop/assets/icons/coreblow-studio-1024.png
// (0..9 amber/Core Orange/copper, a..d metallic steel/charcoal).
const SWIRL_PALETTE: readonly RGB[] = [
  [255, 178, 56],
  [255, 148, 40],
  [255, 110, 12],
  [248, 96, 16],
  [233, 84, 32],
  [250, 78, 6],
  [232, 74, 14],
  [216, 92, 44],
  [168, 96, 62],
  [122, 84, 68],
  [185, 198, 212],
  [126, 138, 152],
  [74, 84, 96],
  [42, 50, 58],
];

const WHITE: RGB = [255, 255, 255];
const LIGHT_INK: RGB = [28, 25, 23];

interface BrailleSwirlSpec {
  chars: readonly string[];
  colors: readonly string[];
}

// Supersampled from apps/desktop/assets/icons/coreblow-studio-1024.png with ~2.14 terminal cell aspect compensation.
// Large variant (38 cols x 18 rows = 76x72 effective Braille dots).
const BRAILLE_38X18: BrailleSwirlSpec = {
  chars: [
    "              ⣠⣶⣿⣿⣿⣿⣿⣿⣷⣶⣦⣤⣀           ",
    "              ⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣶⣄⡀       ",
    "               ⠈⠉⠉⠉⠉⠉⠈⠉⠉⠛⠻⢿⣿⣿⣿⣿⣦⡀     ",
    "              ⣀⣤⣤⣶⣶⣶⣶⣶⣶⣦⣤⣄⡀⠈⠙⢿⣿⣿⣿⣦⡀   ",
    "          ⢀⣤⣶⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣦⣀⠈⠻⣿⣿⣷⡄  ",
    "        ⢀⣴⣿⣿⣿⣿⣿⡿⠟⠋⠉⠉⠉⠉⠉⠉⠉⠛⠻⢿⣿⣿⣷⣄⠙⣿⣿⣿⡄ ",
    "       ⣠⣿⣿⣿⣿⣿⠟⠁   ⣀⣠⣤⣤⣴⣤⣤⣄⣀ ⠉⠻⣿⣿⣦⠘⣿⣿⣿⡀",
    " ⣴⣿⣿⣆ ⣷⣿⣿⣿⣿⠟⠁  ⣀⠴⠛⠉⠉⠉⠉⠉⠙⠻⢿⣿⣿⣦⡀⠈⢻⣿⣧⠘⣿⣿⡇",
    "⢸⣿⣿⣿⡏⢠⣿⣿⣿⣿⠏  ⢠⡾⠁          ⠹⣿⣿⣿⣆ ⢻⣿⡆⢻⣿⣷",
    "⣿⣿⣿⣿ ⢸⣿⣿⣿⡏  ⢰⣿             ⠸⣿⣿⣿⣇ ⢿⡇⢸⣿⡟",
    "⢻⣿⣿⣿⡀⢸⣿⣿⣿⡇  ⣿⣏              ⣿⣿⣿⣿ ⢸⡇⢸⣿⡇",
    "⠸⣿⣿⣿⣇⠈⣿⣿⣿⣇  ⣿⣿⡀            ⣸⣿⣿⣿⣿ ⢸⠃⣾⡿ ",
    " ⢻⣿⣿⣿⣆⠘⣿⣿⣿⡄ ⢻⣿⣷⣄         ⢀⣰⣿⣿⣿⣿⠏ ⠎⣰⡿⠁ ",
    "  ⠹⣿⣿⣿⣧⡈⢿⣿⣿⣄ ⠻⣿⣿⣷⣤⣄⣀⣀⣀⣀⣠⣴⣿⣿⣿⣿⣿⠏  ⣰⡟⠁  ",
    "   ⠘⢿⣿⣿⣿⣦⡙⢿⣿⣧⣄⠈⠻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠟⠁ ⢀⡼⠋    ",
    "     ⠙⢿⣿⣿⣿⣦⣈⠛⠿⣷⣦⣄⡉⠛⠻⠿⠿⠿⠿⠛⠋⠉  ⣀⠔⠋      ",
    "       ⠉⠻⢿⣿⣿⣿⣶⣤⣍⣙⡛⠛⠓⠒⠒⠒⢂⣀⣠⣤⠶⠋⠁        ",
    "          ⠈⠙⠛⠿⢿⣿⣿⣿⣿⣿⣿⣿⠿⠟⠛⠉            ",
  ],
  colors: [
    "..............0000000000000...........",
    "..............11222333332222221.......",
    "...............223333333555553333.....",
    "..............aaaaabbbbbbcc45555333...",
    "..........000aa0889cccdddccccc555553..",
    "........000012567899dddddddddddd55553.",
    ".......00012333...666666331.ddddd65554",
    ".0012.0012534..876699999866322dddd6555",
    "00122111553..cd9..........66622.ddd655",
    "0122.12355..cd.............66521.dd665",
    "1223322556..cd..............5522.dd666",
    "2235345555..cdd............22222.dd66.",
    ".3555335566.dddd.........1222123.d666.",
    "..3555646666.dddddccc9887221233..664..",
    "...35678876666ddddcccc98774555.666....",
    ".....77899c966666dddddc9988..d87......",
    ".......89ccdddd986666779dddddd........",
    "..........cccccccccbbbcccc............",
  ],
};

// Default dashboard variant (30 cols x 14 rows = 60x56 effective Braille dots).
const BRAILLE_30X14: BrailleSwirlSpec = {
  chars: [
    "           ⣴⣾⣿⣿⣿⣿⣿⣶⣦⣤⣀        ",
    "           ⠙⠿⠿⠿⠿⠿⠿⠿⣿⣿⣿⣿⣦⣄     ",
    "           ⢀⣀⣠⣤⣤⣤⣤⣄⣀⡈⠙⠻⣿⣿⣷⡄   ",
    "        ⢀⣴⣾⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣦⡈⠻⣿⣿⣦  ",
    "      ⢀⣾⣿⣿⣿⡿⠛⠉⠁    ⠉⠙⠻⢿⣿⣦⡘⢿⣿⣧ ",
    " ⣠⣤⣄ ⣰⣿⣿⣿⡟⠁ ⢀⡠⠶⠚⠛⠛⠿⣿⣶⣦⣀⠙⢿⣷⡌⢿⣿⡆",
    "⢰⣿⣿⡟⢠⣿⣿⣿⠏ ⢀⡴⠉       ⠙⣿⣿⣧⡀⢻⣷⠸⣿⡇",
    "⢸⣿⣿⡇⢸⣿⣿⡟ ⢀⣾⠁         ⠘⣿⣿⣷⠈⣿⡀⣿⡇",
    "⢸⣿⣿⣇⠸⣿⣿⡇ ⢸⣿          ⢀⣿⣿⣿ ⣹⢠⣿⠃",
    " ⢿⣿⣿⣄⢻⣿⣿⡀⠸⣿⣧⡀       ⢀⣾⣿⣿⡿ ⠏⣼⠏ ",
    " ⠈⢿⣿⣿⣦⠹⣿⣷⡀⠹⣿⣿⣦⣄⣀⣀⣀⣤⣶⣿⣿⣿⡿⠁⢀⡼⠋  ",
    "   ⠙⢿⣿⣷⣌⠻⢿⣦⣈⠛⢿⣿⣿⣿⣿⣿⣿⡿⠟⠋ ⣠⠞⠁   ",
    "     ⠙⠿⣿⣿⣦⣍⣛⠻⠶⢤⣭⣭⡭⠍⠁⢀⣠⠴⠊      ",
    "       ⠈⠙⠛⠿⢿⣿⣿⣶⣶⣶⡶⠾⠛⠋⠁        ",
  ],
  colors: [
    "...........00000111111........",
    "...........12233355333222.....",
    "...........aaaabbbbb8555533...",
    "........0000089cccccccc95553..",
    "......000125678....dddddd8555.",
    ".001.001233.86666666632ddd9553",
    "001211253.cd8.......66621dd655",
    "11221255.cdd.........6631ddd65",
    "22332355.cd..........3332.d666",
    ".25535564dddd.......12222.d66.",
    ".355546666dddddcc98722233766..",
    "...567896668dddcc988765.764...",
    ".....89ccd9866689999dddd......",
    ".......cccddcccbbccccc........",
  ],
};

// Compact variant for narrow terminals (24 cols x 11 rows = 48x44 effective Braille dots).
const BRAILLE_24X11: BrailleSwirlSpec = {
  chars: [
    "         ⣾⣿⣿⣿⣿⣷⣶⣤⣄⡀     ",
    "         ⠉⠉⠉⠉⠉⠙⠛⠿⣿⣿⣦⡀   ",
    "       ⣀⣤⣶⣾⣿⣿⣿⣿⣷⣶⣄⡙⢿⣿⣦  ",
    "     ⣠⣾⣿⣿⠿⠛⠉⠉⠉⡉⠉⠛⠿⣿⣦⡹⣿⣧ ",
    " ⣴⣶⡄⣰⣿⣿⠟⠁⢀⠤⠒⠛⠛⠛⠿⣷⣦⡈⢻⣷⣹⣿⡆",
    "⢸⣿⣿⢠⣿⣿⡏ ⣴⠃      ⠈⣿⣿⣆⢹⡇⣿⡇",
    "⢸⣿⣿⠘⣿⣿⡀⢰⣿        ⢸⣿⣿⠈⡇⣿⠇",
    " ⢿⣿⣧⢻⣿⣇⠘⣿⣆      ⣠⣿⣿⡟⠐⣹⠏ ",
    " ⠈⢻⣿⣷⡙⢿⣦⡘⢿⣿⣶⣤⣤⣶⣾⣿⣿⠟ ⡰⠋  ",
    "   ⠙⠿⣿⣶⣝⡻⢶⣭⣛⡛⠿⠟⠛⠋⢀⡠⠊    ",
    "     ⠈⠙⠻⠿⣿⣶⣿⣿⣿⡶⠖⠛⠁      ",
  ],
  colors: [
    ".........0011111111.....",
    ".........223355553333...",
    ".......00abbbccccc6553..",
    ".....00026799ddddddd655.",
    ".012012339766666638dd655",
    "0121155.cd......6631dd65",
    "1232354cd........532dd66",
    ".353556cdd......2222d66.",
    ".35546669dddcc87233.66..",
    "...789c96689cc987dd7....",
    ".....9ccddcc99ccdd......",
  ],
};

export const COREBLOW_SPIRAL_GRIDS: Record<SpiralSize, readonly string[]> = {
  lg: BRAILLE_38X18.colors,
  md: BRAILLE_30X14.colors,
  sm: BRAILLE_24X11.colors,
};

export const COREBLOW_SPIRAL_GRID: readonly string[] = BRAILLE_30X14.colors;

export const SPIRAL_DIMENSIONS: Record<SpiralSize, { width: number; height: number }> = {
  lg: { width: 38, height: 18 },
  md: { width: 30, height: 14 },
  sm: { width: 24, height: 11 },
};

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

function mixRgb(a: RGB, b: RGB, t: number): readonly [number, number, number] {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function rgbToHex(rgb: RGB): string {
  const toHex = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

function rgbToAnsi256(rgb: RGB): number {
  const q = (v: number) => Math.round((v / 255) * 5);
  return 16 + 36 * q(rgb[0]) + 6 * q(rgb[1]) + q(rgb[2]);
}

function resolveSwirlCellRgb(pi: number, lightMode: boolean): RGB {
  const base = SWIRL_PALETTE[pi] ?? SWIRL_PALETTE[4]!;
  const luma = (base[0] * 299 + base[1] * 587 + base[2] * 114) / 1000;
  if (!lightMode) {
    // Keep vivid Core Orange / Bright Orange / Amber stops saturated on dark terminals;
    // lift only dark charcoal/steel stops (luma < 110) so the metallic ribbon stays crisp on #171C1F.
    return luma < 110 ? mixRgb(base, WHITE, 0.28) : base;
  }
  // Deepen bright highlights and metallic silver stops for crisp visibility on light terminals.
  const amount = luma > 180 ? 0.42 : luma > 140 ? 0.28 : 0.14;
  return mixRgb(base, LIGHT_INK, amount);
}

function resolveBrailleSpec(size: SpiralSize): BrailleSwirlSpec {
  if (size === "lg") {
    return BRAILLE_38X18;
  }
  return size === "sm" ? BRAILLE_24X11 : BRAILLE_30X14;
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

// Braille Pattern Blank (U+2800) ensures every row shares identical Braille advance width
// across fonts like Apple Menlo/SF Mono so adjacent columns and dividers stay arrow-straight.
const BRAILLE_BLANK = "\u2800";

function sgrFgRgb(rgb: RGB, mode: AnsiColorMode): string {
  if (mode === "none") {
    return "";
  }
  if (mode === "256") {
    return `\x1b[38;5;${rgbToAnsi256(rgb)}m`;
  }
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}

/**
 * Renders the perfected HD Unicode Braille CoreBlow swirl logo
 * with 24-bit Truecolor (or 256-color / monochrome fallback).
 */
export function renderSpiralAnsiLines(opts?: {
  colorMode?: AnsiColorMode;
  lightMode?: boolean;
  size?: SpiralSize;
}): string[] {
  const mode = opts?.colorMode ?? detectAnsiColorMode();
  const lightMode = opts?.lightMode ?? detectLightMode();
  const spec = resolveBrailleSpec(opts?.size ?? "md");
  const lines: string[] = [];

  for (let row = 0; row < spec.chars.length; row += 1) {
    const chRow = spec.chars[row] ?? "";
    const colRow = spec.colors[row] ?? "";
    let line = "";
    let currentStyle = "";

    for (let col = 0; col < chRow.length; col += 1) {
      const ch = chRow[col] ?? " ";
      const symbol = colRow[col];
      if (ch === " " || !symbol || symbol === ".") {
        if (currentStyle) {
          line += "\x1b[0m";
          currentStyle = "";
        }
        line += BRAILLE_BLANK;
        continue;
      }

      if (mode === "none") {
        line += ch;
        continue;
      }

      const pi = Number.parseInt(symbol, 16);
      const style = sgrFgRgb(resolveSwirlCellRgb(pi, lightMode), mode);
      if (style !== currentStyle) {
        line += style;
        currentStyle = style;
      }
      line += ch;
    }

    if (currentStyle) {
      line += "\x1b[0m";
    }
    lines.push(line);
  }

  return lines;
}

/**
 * Renders the perfected HD Unicode Braille CoreBlow swirl logo as merged Ink PixelSegments.
 */
export function renderSpiralInkRows(opts?: {
  monochrome?: boolean;
  lightMode?: boolean;
  size?: SpiralSize;
}): PixelSegment[][] {
  const monochrome = Boolean(opts?.monochrome);
  const lightMode = opts?.lightMode ?? detectLightMode();
  const spec = resolveBrailleSpec(opts?.size ?? "md");
  const rows: PixelSegment[][] = [];

  for (let row = 0; row < spec.chars.length; row += 1) {
    const chRow = spec.chars[row] ?? "";
    const colRow = spec.colors[row] ?? "";
    const segments: PixelSegment[] = [];

    for (let col = 0; col < chRow.length; col += 1) {
      const ch = chRow[col] ?? " ";
      const symbol = colRow[col];
      let next: PixelSegment;
      if (ch === " " || !symbol || symbol === ".") {
        next = { char: BRAILLE_BLANK };
      } else if (monochrome) {
        next = { char: ch };
      } else {
        const pi = Number.parseInt(symbol, 16);
        next = { char: ch, color: rgbToHex(resolveSwirlCellRgb(pi, lightMode)) };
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
