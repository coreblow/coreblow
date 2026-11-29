import { describe, expect, it } from "vitest";
import {
  COREBLOW_BRAND_SWATCHES,
  COREBLOW_SPIRAL_GRID,
  detectAnsiColorMode,
  renderSpiralAnsiLines,
  renderSpiralInkRows,
} from "./coreblow-spiral.js";

describe("coreblow-spiral coreblow symbol renderer", () => {
  it("renders 38x17 official logo grid using coreblow symbols", () => {
    expect(COREBLOW_SPIRAL_GRID).toHaveLength(17);
    for (const row of COREBLOW_SPIRAL_GRID) {
      expect(row).toHaveLength(38);
    }

    const truecolorLines = renderSpiralAnsiLines({ colorMode: "truecolor" });
    expect(truecolorLines).toHaveLength(17);
    expect(truecolorLines.join("\n")).toContain("\x1b[38;2;");
    const strippedTruecolor = truecolorLines
      .join("\n")
      .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
    expect(strippedTruecolor.toLowerCase()).toContain("coreblow");

    const ansi256Lines = renderSpiralAnsiLines({ colorMode: "256" });
    expect(ansi256Lines).toHaveLength(17);
    expect(ansi256Lines.join("\n")).toContain("\x1b[38;5;");

    const monoLines = renderSpiralAnsiLines({ colorMode: "none" });
    expect(monoLines).toHaveLength(17);
    expect(monoLines.join("\n")).not.toContain("\x1b[");
    expect(monoLines.join("\n").toLowerCase()).toContain("coreblow");
  });

  it("detects terminal color capability cleanly with NO_COLOR and TERM overrides", () => {
    expect(detectAnsiColorMode({ NO_COLOR: "1", COLORTERM: "truecolor" }, true)).toBe("none");
    expect(detectAnsiColorMode({ COLORTERM: "truecolor" }, false)).toBe("none");
    expect(detectAnsiColorMode({ COLORTERM: "truecolor" }, true)).toBe("truecolor");
    expect(detectAnsiColorMode({ TERM_PROGRAM: "Apple_Terminal", TERM: "xterm-256color" }, true)).toBe("256");
  });

  it("produces Ink PixelSegments, bold COREBLOW cores, and adaptive light/dark slate tones", () => {
    expect(COREBLOW_BRAND_SWATCHES).toHaveLength(6);
    const darkRows = renderSpiralInkRows({ monochrome: false, lightMode: false });
    expect(darkRows).toHaveLength(17);
    const darkSegs = darkRows.flat();
    expect(darkSegs.some((seg) => seg.color === "#E95420")).toBe(true);
    expect(darkSegs.some((seg) => seg.bold === true && seg.char === "OREBLOWCOR")).toBe(true);
    expect(darkSegs.some((seg) => !seg.bold && seg.char === "wc")).toBe(true);
    expect(darkSegs.some((seg) => seg.color === "#5A6572")).toBe(true);
    expect(darkSegs.some((seg) => seg.color === "#404954")).toBe(true);

    const lightRows = renderSpiralInkRows({ monochrome: false, lightMode: true });
    const lightSegs = lightRows.flat();
    expect(lightSegs.some((seg) => seg.color === "#2A323A")).toBe(true);
    expect(lightSegs.some((seg) => seg.color === "#181E24")).toBe(true);
  });
});
