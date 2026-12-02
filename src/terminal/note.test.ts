import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clackNoteMock = vi.hoisted(() => vi.fn());

vi.mock("@clack/prompts", () => ({
  note: clackNoteMock,
}));

const { isNarrowNoteViewport, note, resolvePlainNoteMaxWidth } = await import("./note.js");

describe("note narrow-PTY and unbounded viewport handling", () => {
  const originalColumnsDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");

  function setStdoutColumns(value: number | undefined) {
    Object.defineProperty(process.stdout, "columns", {
      configurable: true,
      writable: true,
      value,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.COREBLOW_SUPPRESS_NOTES;
  });

  afterEach(() => {
    if (originalColumnsDescriptor) {
      Object.defineProperty(process.stdout, "columns", originalColumnsDescriptor);
    } else {
      delete (process.stdout as { columns?: number }).columns;
    }
  });

  it("falls back to plain wrapped text without box-drawing when stdout.columns is undefined", () => {
    setStdoutColumns(undefined);
    let written = "";
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      written += String(chunk);
      return true;
    }) as typeof process.stdout.write);

    try {
      note("Running agents on your computer requires careful security review.", "Security");
    } finally {
      writeSpy.mockRestore();
    }

    expect(isNarrowNoteViewport(undefined)).toBe(true);
    expect(resolvePlainNoteMaxWidth(undefined)).toBe(78);
    expect(clackNoteMock).not.toHaveBeenCalled();
    expect(written).toContain("Security");
    expect(written).toContain("Running agents on your computer");
    expect(written).not.toMatch(/[┌│└┐┘]/);
  });

  it("enforces minimum wrap width without 1-char-per-line collapse on narrow PTY (< 60 cols)", () => {
    setStdoutColumns(20);
    let written = "";
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      written += String(chunk);
      return true;
    }) as typeof process.stdout.write);

    try {
      note("Security warning: review permissions carefully before enabling elevated execution.", "Security");
    } finally {
      writeSpy.mockRestore();
    }

    expect(isNarrowNoteViewport(20)).toBe(true);
    expect(resolvePlainNoteMaxWidth(20)).toBe(24);
    expect(clackNoteMock).not.toHaveBeenCalled();
    expect(written).not.toMatch(/[┌│└┐┘]/);
    const bodyLines = written
      .trim()
      .split("\n")
      .slice(1)
      .filter((line) => line.length > 0);
    expect(bodyLines.every((line) => line.length >= 4)).toBe(true);
    expect(written).toContain("Security warning:");
  });

  it("renders via @clack/prompts note box when stdout.columns >= 60", () => {
    setStdoutColumns(100);

    note("Standard viewport message.", "Notice");

    expect(isNarrowNoteViewport(100)).toBe(false);
    expect(clackNoteMock).toHaveBeenCalledTimes(1);
  });
});
