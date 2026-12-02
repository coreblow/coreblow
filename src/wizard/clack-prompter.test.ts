import { afterEach, describe, expect, it, vi } from "vitest";
import { createClackPrompter, tokenizedOptionFilter } from "./clack-prompter.js";

const clackMocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
}));

vi.mock("@clack/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clack/prompts")>();
  return {
    ...actual,
    confirm: clackMocks.confirm,
  };
});

describe("tokenizedOptionFilter", () => {
  it("matches tokens regardless of order", () => {
    const option = {
      value: "openai/gpt-5.4",
      label: "openai/gpt-5.4",
      hint: "ctx 400k",
    };

    expect(tokenizedOptionFilter("gpt-5.4 openai/", option)).toBe(true);
    expect(tokenizedOptionFilter("openai/ gpt-5.4", option)).toBe(true);
  });

  it("requires all tokens to match", () => {
    const option = {
      value: "openai/gpt-5.4",
      label: "openai/gpt-5.4",
    };

    expect(tokenizedOptionFilter("gpt-5.4 anthropic/", option)).toBe(false);
  });

  it("matches against label, hint, and value", () => {
    const option = {
      value: "openai/gpt-5.4",
      label: "GPT 5.4",
      hint: "provider openai",
    };

    expect(tokenizedOptionFilter("provider openai", option)).toBe(true);
    expect(tokenizedOptionFilter("openai gpt-5.4", option)).toBe(true);
  });
});

describe("createClackPrompter stdin ref guard", () => {
  const originalIsTTY = process.stdin.isTTY;
  const originalRef = (process.stdin as { ref?: () => unknown }).ref;

  afterEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(process.stdin, "isTTY", {
      value: originalIsTTY,
      configurable: true,
    });
    (process.stdin as { ref?: () => unknown }).ref = originalRef;
  });

  it("calls process.stdin.ref() before prompting when stdin is a TTY", async () => {
    const refSpy = vi.fn(() => process.stdin);
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
    });
    (process.stdin as { ref?: () => unknown }).ref = refSpy;

    const prompter = createClackPrompter();
    const result = await prompter.confirm({ message: "Continue?", initialValue: false });

    expect(result).toBe(true);
    expect(refSpy).toHaveBeenCalledTimes(1);
    expect(clackMocks.confirm).toHaveBeenCalledTimes(1);
  });
});
