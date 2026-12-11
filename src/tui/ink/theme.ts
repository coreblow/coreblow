import { execSync } from "node:child_process";
import process from "node:process";
import chalk from "chalk";

export type SkinName = "auto" | "dark" | "light" | "ocean" | "mono";

export type SkinMetadata = {
  name: SkinName;
  label: string;
  description: string;
};

export type InkPalette = {
  text: string | undefined;
  dim: string;
  border: string;
  accent: string;
  accentSoft: string;
  success: string;
  error: string;
  link: string;
  userBg: string;
  userText: string | undefined;
};

export const AVAILABLE_SKINS: readonly SkinName[] = [
  "auto",
  "dark",
  "light",
  "ocean",
  "mono",
] as const;

export const SKIN_METADATA: readonly SkinMetadata[] = [
  {
    name: "auto",
    label: "Auto",
    description: "Adaptive palette following terminal and OS appearance",
  },
  {
    name: "dark",
    label: "Dark",
    description: "Warm orange accent palette tuned for dark terminals",
  },
  {
    name: "light",
    label: "Light",
    description: "High-contrast warm orange palette tuned for light terminals",
  },
  {
    name: "ocean",
    label: "Ocean",
    description: "Cool cyan and emerald palette with deep slate highlights",
  },
  {
    name: "mono",
    label: "Mono",
    description: "Minimalist monochrome grayscale palette",
  },
] as const;

export const inkLightPalette: InkPalette = {
  text: undefined,
  dim: "#57534E",
  border: "#71717A",
  accent: "#EA580C",
  accentSoft: "#C2410C",
  success: "#16A34A",
  error: "#DC2626",
  link: "#0284C7",
  userBg: "#F5F5F4",
  userText: undefined,
};

export const inkDarkPalette: InkPalette = {
  text: undefined,
  dim: "#78716C",
  border: "#71717A",
  accent: "#E95420",
  accentSoft: "#EA580C",
  success: "#16A34A",
  error: "#DC2626",
  link: "#0284C7",
  userBg: "#27272A",
  userText: undefined,
};

export const inkOceanPalette: InkPalette = {
  text: undefined,
  dim: "#64748B",
  border: "#0284C7",
  accent: "#0EA5E9",
  accentSoft: "#0369A1",
  success: "#10B981",
  error: "#EF4444",
  link: "#38BDF8",
  userBg: "#0F172A",
  userText: undefined,
};

export const inkMonoPalette: InkPalette = {
  text: undefined,
  dim: "#71717A",
  border: "#71717A",
  accent: "#8A8A93",
  accentSoft: "#6E6E77",
  success: "#71717A",
  error: "#9CA3AF",
  link: "#71717A",
  userBg: "#27272A",
  userText: undefined,
};

let cachedMacOsStyle: string | null | undefined = undefined;

export function getMacOsInterfaceStyle(): string | null {
  if (cachedMacOsStyle !== undefined) {
    return cachedMacOsStyle;
  }
  if (process.platform !== "darwin") {
    cachedMacOsStyle = null;
    return null;
  }
  try {
    const out = execSync("defaults read -g AppleInterfaceStyle", {
      timeout: 500,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    cachedMacOsStyle = out;
    return out;
  } catch {
    cachedMacOsStyle = "Light";
    return "Light";
  }
}

export function isValidSkinName(value: string): value is SkinName {
  const normalized = value.trim().toLowerCase();
  return (AVAILABLE_SKINS as readonly string[]).includes(normalized);
}

export function listAvailableSkins(): readonly SkinName[] {
  return AVAILABLE_SKINS;
}

export function listSkinMetadata(): readonly SkinMetadata[] {
  return SKIN_METADATA;
}

/**
 * Pure helper to detect if light mode should be active.
 * 1. Respects COREBLOW_THEME=light|dark first.
 * 2. Checks COLORFGBG if present.
 * 3. On macOS, checks AppleInterfaceStyle (if "Dark", returns false; otherwise returns true).
 */
export function detectLightMode(
  env: NodeJS.ProcessEnv = process.env,
  macOsStyle?: string | null,
): boolean {
  const explicit = env.COREBLOW_THEME?.toLowerCase();
  if (explicit === "light") return true;
  if (explicit === "dark") return false;

  const colorfgbg = env.COLORFGBG;
  if (colorfgbg) {
    const sep = colorfgbg.lastIndexOf(";");
    const bg = Number.parseInt(sep >= 0 ? colorfgbg.slice(sep + 1) : colorfgbg, 10);
    if (!Number.isNaN(bg)) {
      if (bg === 7 || bg === 15 || (bg >= 244 && bg <= 255)) return true;
      return false;
    }
  }

  const effectiveMacStyle =
    macOsStyle !== undefined
      ? macOsStyle
      : process.platform === "darwin"
        ? getMacOsInterfaceStyle()
        : null;

  if (effectiveMacStyle !== null) {
    if (effectiveMacStyle.trim().toLowerCase() === "dark") {
      return false;
    }
    return true;
  }

  return false;
}

function buildAdaptivePalette(
  env: NodeJS.ProcessEnv = process.env,
  macOsStyle?: string | null,
): InkPalette {
  // When COREBLOW_THEME is not explicitly forced, macOS AppleInterfaceStyle="Dark"
  // can still coexist with a light terminal window if COLORFGBG is unset. Leave
  // primary foreground text undefined across all modes to inherit the terminal's native contrast.
  const light = detectLightMode(env, macOsStyle);
  const base = light ? inkLightPalette : inkDarkPalette;
  return {
    ...base,
    text: undefined,
    userText: undefined,
    dim: "#78716C",
    border: "#71717A",
    accent: light ? "#EA580C" : "#E95420",
    accentSoft: light ? "#C2410C" : "#EA580C",
    success: "#16A34A",
    error: "#DC2626",
    link: "#0284C7",
  };
}

export function resolveSkinPalette(
  skin: SkinName,
  env: NodeJS.ProcessEnv = process.env,
  macOsStyle?: string | null,
): InkPalette {
  switch (skin) {
    case "light":
      return { ...inkLightPalette };
    case "dark":
      return { ...inkDarkPalette };
    case "ocean":
      return { ...inkOceanPalette };
    case "mono":
      return { ...inkMonoPalette };
    case "auto":
    default:
      return buildAdaptivePalette(env, macOsStyle);
  }
}

export function resolveInkPalette(
  env: NodeJS.ProcessEnv = process.env,
  macOsStyle?: string | null,
): InkPalette {
  const explicit = env.COREBLOW_THEME?.trim().toLowerCase();
  if (explicit === "light") {
    return inkLightPalette;
  }
  if (explicit === "dark") {
    return inkDarkPalette;
  }
  if (explicit === "ocean") {
    return inkOceanPalette;
  }
  if (explicit === "mono") {
    return inkMonoPalette;
  }

  return buildAdaptivePalette(env, macOsStyle);
}

export type TuiChalk = {
  accent: typeof chalk;
  accentSoft: typeof chalk;
  dim: typeof chalk;
  text: (s: string) => string;
  error: typeof chalk;
  success: typeof chalk;
  link: typeof chalk;
  border: typeof chalk;
  bold: typeof chalk;
};

export function createTuiChalk(palette: InkPalette): TuiChalk {
  return {
    accent: chalk.hex(palette.accent),
    accentSoft: chalk.hex(palette.accentSoft),
    dim: chalk.hex(palette.dim),
    text: palette.text ? chalk.hex(palette.text) : (s: string) => s,
    error: chalk.hex(palette.error),
    success: chalk.hex(palette.success),
    link: chalk.hex(palette.link),
    border: chalk.hex(palette.border),
    bold: chalk.bold,
  };
}

function resolveInitialSkin(env: NodeJS.ProcessEnv = process.env): SkinName {
  const explicit = env.COREBLOW_THEME?.trim().toLowerCase();
  if (explicit && isValidSkinName(explicit)) {
    return explicit;
  }
  return "auto";
}

type SkinChangeListener = (skin: SkinName, palette: InkPalette) => void;

const skinListeners = new Set<SkinChangeListener>();
let activeSkin: SkinName = resolveInitialSkin();

export const isLight = detectLightMode();
export const inkPalette: InkPalette = { ...resolveInkPalette() };
export const tuiChalk: TuiChalk = createTuiChalk(inkPalette);

export function getActiveSkin(): SkinName {
  return activeSkin;
}

export function getInkPalette(): InkPalette {
  return inkPalette;
}

export function getTuiChalk(): TuiChalk {
  return tuiChalk;
}

export function setActiveSkin(name: SkinName): InkPalette {
  const normalized = name.trim().toLowerCase();
  if (!isValidSkinName(normalized)) {
    throw new Error(`Unknown skin "${name}". Available skins: ${AVAILABLE_SKINS.join(", ")}.`);
  }
  activeSkin = normalized;
  const nextPalette = resolveSkinPalette(normalized);
  Object.assign(inkPalette, nextPalette);
  Object.assign(tuiChalk, createTuiChalk(inkPalette));
  for (const listener of skinListeners) {
    try {
      listener(activeSkin, inkPalette);
    } catch {
      // Ignore listener errors so skin updates remain atomic
    }
  }
  return inkPalette;
}

export function subscribeSkinChange(listener: SkinChangeListener): () => void {
  skinListeners.add(listener);
  return () => {
    skinListeners.delete(listener);
  };
}
