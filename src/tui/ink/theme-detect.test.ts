import { describe, expect, it } from "vitest";
import {
  createTuiChalk,
  detectLightMode,
  inkDarkPalette,
  inkLightPalette,
  resolveInkPalette,
} from "./theme.js";

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((idx) => {
    const c = Number.parseInt(hex.slice(idx, idx + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("theme light/dark detection", () => {
  describe("explicit COREBLOW_THEME override", () => {
    it("returns true when COREBLOW_THEME=light", () => {
      expect(detectLightMode({ COREBLOW_THEME: "light" }, null)).toBe(true);
      expect(detectLightMode({ COREBLOW_THEME: "Light" }, "Dark")).toBe(true);
    });

    it("returns false when COREBLOW_THEME=dark", () => {
      expect(detectLightMode({ COREBLOW_THEME: "dark" }, "Light")).toBe(false);
      expect(detectLightMode({ COREBLOW_THEME: "DARK" }, null)).toBe(false);
    });
  });

  describe("COLORFGBG detection", () => {
    it("returns true for light backgrounds (bg=15 or bg=7)", () => {
      expect(detectLightMode({ COLORFGBG: "0;15" }, null)).toBe(true);
      expect(detectLightMode({ COLORFGBG: "0;7" }, null)).toBe(true);
    });

    it("returns true for 256-color light backgrounds (bg >= 244)", () => {
      expect(detectLightMode({ COLORFGBG: "0;250" }, null)).toBe(true);
      expect(detectLightMode({ COLORFGBG: "0;255" }, null)).toBe(true);
    });

    it("returns false for dark backgrounds (bg=0, bg=8, bg=232)", () => {
      expect(detectLightMode({ COLORFGBG: "15;0" }, "Light")).toBe(false);
      expect(detectLightMode({ COLORFGBG: "15;8" }, null)).toBe(false);
      expect(detectLightMode({ COLORFGBG: "15;232" }, null)).toBe(false);
    });
  });

  describe("macOS AppleInterfaceStyle fallback", () => {
    it("returns false when macOS appearance is Dark", () => {
      expect(detectLightMode({}, "Dark")).toBe(false);
      expect(detectLightMode({}, "dark")).toBe(false);
    });

    it("returns true when macOS appearance is Light", () => {
      expect(detectLightMode({}, "Light")).toBe(true);
      expect(detectLightMode({}, "")).toBe(true);
    });

    it("defaults to false on non-macOS when style is null", () => {
      expect(detectLightMode({}, null)).toBe(false);
    });
  });

  describe("palette contrast values & COREBLOW_THEME resolution", () => {
    it("has high-contrast primary text and legible border for light mode", () => {
      expect(inkLightPalette.text).toBe("#1C1917");
      expect(inkLightPalette.accent).toBe("#EA580C");
      expect(inkLightPalette.border).toBe("#78716C");
      expect(contrastRatio(inkLightPalette.border, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
    });

    it("has legible dim/border colors on both white and dark backgrounds for dark palette", () => {
      expect(inkDarkPalette.text).toBe("#F5F5F4");
      expect(inkDarkPalette.accent).toBe("#E95420");
      expect(contrastRatio(inkDarkPalette.dim, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(inkDarkPalette.dim, "#18181B")).toBeGreaterThanOrEqual(3.5);
      expect(contrastRatio(inkDarkPalette.border, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(inkDarkPalette.border, "#18181B")).toBeGreaterThanOrEqual(3.5);
    });

    it("inherits terminal foreground (text=undefined) when COREBLOW_THEME is unset even in macOS Dark Mode", () => {
      const palette = resolveInkPalette({}, "Dark");
      expect(palette.text).toBeUndefined();
      expect(palette.userText).toBeUndefined();
      expect(palette.accent).toBe("#E95420");
      expect(contrastRatio(palette.dim, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.dim, "#18181B")).toBeGreaterThanOrEqual(3.5);
      expect(contrastRatio(palette.border, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.border, "#18181B")).toBeGreaterThanOrEqual(3.5);

      const helpers = createTuiChalk(palette);
      expect(helpers.text("not configured")).toBe("not configured");
    });

    it("preserves explicit COREBLOW_THEME=light and COREBLOW_THEME=dark overrides", () => {
      const light = resolveInkPalette({ COREBLOW_THEME: "light" }, "Dark");
      const dark = resolveInkPalette({ COREBLOW_THEME: "dark" }, "Light");
      expect(light).toEqual(inkLightPalette);
      expect(dark).toEqual(inkDarkPalette);
      expect(createTuiChalk(light).text("hi")).toContain("hi");
      expect(createTuiChalk(dark).text("hi")).toContain("hi");
    });
  });
});
