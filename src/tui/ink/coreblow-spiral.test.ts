import { describe, expect, it } from "vitest";
import {
  COREBLOW_BRAND_SWATCHES,
  COREBLOW_SPIRAL_GRID,
  COREBLOW_SPIRAL_GRIDS,
  detectAnsiColorMode,
  renderSpiralAnsiLines,
  renderSpiralInkRows,
  SPIRAL_DIMENSIONS,
} from "./coreblow-spiral.js";

const BRAILLE_DOT_BITS: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0x01],
  [0, 1, 0x02],
  [0, 2, 0x04],
  [1, 0, 0x08],
  [1, 1, 0x10],
  [1, 2, 0x20],
  [0, 3, 0x40],
  [1, 3, 0x80],
];

function countIsolatedBrailleDots(lines: readonly string[]): number {
  const height = lines.length * 4;
  const width = (lines[0]?.length ?? 0) * 2;
  const dots: boolean[][] = Array.from({ length: height }, () => Array<boolean>(width).fill(false));

  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row] ?? "";
    for (let col = 0; col < line.length; col += 1) {
      const code = (line.codePointAt(col) ?? 0x2800) - 0x2800;
      if (code <= 0 || code > 0xff) {
        continue;
      }
      for (const [sx, sy, bit] of BRAILLE_DOT_BITS) {
        if ((code & bit) !== 0) {
          dots[row * 4 + sy]![col * 2 + sx] = true;
        }
      }
    }
  }

  let isolated = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!dots[y]?.[x]) {
        continue;
      }
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if ((dy !== 0 || dx !== 0) && dots[y + dy]?.[x + dx]) {
            neighbors += 1;
          }
        }
      }
      if (neighbors === 0) {
        isolated += 1;
      }
    }
  }
  return isolated;
}

describe("coreblow-spiral HD Braille renderer", () => {
  it("renders distinct circular 38x18 (lg), 30x14 (md), and 24x11 (sm) Braille swirl grids with zero isolated dots", () => {
    expect(SPIRAL_DIMENSIONS).toEqual({
      lg: { width: 38, height: 18 },
      md: { width: 30, height: 14 },
      sm: { width: 24, height: 11 },
    });
    expect(COREBLOW_SPIRAL_GRID).toHaveLength(14);
    expect(COREBLOW_SPIRAL_GRIDS.md).not.toBe(COREBLOW_SPIRAL_GRIDS.lg);
    expect(COREBLOW_SPIRAL_GRIDS.sm).not.toBe(COREBLOW_SPIRAL_GRIDS.md);

    for (const [size, grid] of Object.entries(COREBLOW_SPIRAL_GRIDS) as Array<
      [keyof typeof COREBLOW_SPIRAL_GRIDS, readonly string[]]
    >) {
      const dims = SPIRAL_DIMENSIONS[size];
      expect(grid).toHaveLength(dims.height);
      for (const row of grid) {
        expect(row).toHaveLength(dims.width);
      }
      const monoSizeLines = renderSpiralAnsiLines({ colorMode: "none", size });
      expect(monoSizeLines).toHaveLength(dims.height);
      for (const line of monoSizeLines) {
        expect(line).toHaveLength(dims.width);
        expect([...line].every((ch) => {
          const cp = ch.codePointAt(0) ?? 0;
          return cp >= 0x2800 && cp <= 0x28ff;
        })).toBe(true);
      }
      expect(countIsolatedBrailleDots(monoSizeLines)).toBe(0);
    }

    const truecolorLines = renderSpiralAnsiLines({
      colorMode: "truecolor",
      lightMode: false,
      size: "md",
    });
    expect(truecolorLines).toHaveLength(14);
    expect(truecolorLines.join("\n")).toContain("\x1b[38;2;233;84;32m");
    const strippedTruecolor = truecolorLines
      .join("\n")
      .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
    expect(strippedTruecolor).toContain("⣿⣿⣿");

    const ansi256Lines = renderSpiralAnsiLines({ colorMode: "256", size: "md" });
    expect(ansi256Lines).toHaveLength(14);
    expect(ansi256Lines.join("\n")).toContain("\x1b[38;5;");

    const monoLines = renderSpiralAnsiLines({ colorMode: "none", size: "sm" });
    expect(monoLines).toHaveLength(11);
    expect(monoLines.join("\n")).not.toContain("\x1b[");
    expect(monoLines.join("\n")).toContain("⣿⣿⣿");
  });

  it("detects terminal color capability cleanly with NO_COLOR and TERM overrides", () => {
    expect(detectAnsiColorMode({ NO_COLOR: "1", COLORTERM: "truecolor" }, true)).toBe("none");
    expect(detectAnsiColorMode({ COLORTERM: "truecolor" }, false)).toBe("none");
    expect(detectAnsiColorMode({ COLORTERM: "truecolor" }, true)).toBe("truecolor");
    expect(detectAnsiColorMode({ TERM_PROGRAM: "Apple_Terminal", TERM: "xterm-256color" }, true)).toBe("256");
  });

  it("produces Ink PixelSegments with vivid Core Orange and lifted steel on dark terminals", () => {
    expect(COREBLOW_BRAND_SWATCHES).toHaveLength(6);
    const darkRows = renderSpiralInkRows({ monochrome: false, lightMode: false, size: "md" });
    expect(darkRows).toHaveLength(14);
    const darkRowStrings = darkRows.map((row) => row.map((seg) => seg.char).join(""));
    const darkSegs = darkRows.flat();
    expect(darkRowStrings.some((row) => row.includes("⣿⣿⣿⣿"))).toBe(true);
    expect(darkSegs.every((seg) => !seg.backgroundColor)).toBe(true);
    expect(darkSegs.some((seg) => seg.color === "#E95420")).toBe(true);
    expect(darkSegs.some((seg) => seg.color === "#FF6E0C")).toBe(true);
    expect(darkSegs.some((seg) => seg.color === "#FFB238")).toBe(true);
    expect(darkSegs.some((seg) => seg.color === "#666B71")).toBe(true);

    const lightRows = renderSpiralInkRows({ monochrome: false, lightMode: true, size: "md" });
    expect(lightRows).toHaveLength(14);
    const lightSegs = lightRows.flat();
    expect(lightSegs.some((seg) => seg.color === "#A0722A")).toBe(true);
    expect(lightSegs.some((seg) => seg.color === "#CC4C1F")).toBe(true);
  });
});
