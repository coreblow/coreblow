import { describe, expect, it } from "vitest";
import { formatCliParseErrorOutput } from "./error-output.js";

describe("formatCliParseErrorOutput", () => {
  it("explains unknown commands with root help and plugin hints", () => {
    const output = formatCliParseErrorOutput("error: unknown command 'wat'\n", {
      argv: ["node", "coreblow", "wat"],
    });

    expect(output).toContain('CoreBlow does not know the command "wat".');
    expect(output).toContain("coreblow --help");
    expect(output).toContain("Plugin command?");
    expect(output).toContain("coreblow plugins list");
    expect(output).toContain("https://docs.coreblow.com/cli");
  });

  it("provides actionable TUI and Web Control UI hint for unknown 'goal' command", () => {
    const output = formatCliParseErrorOutput("error: unknown command 'goal'\n", {
      argv: ["node", "coreblow", "goal"],
    });

    expect(output).toContain('does not have a top-level "goal" CLI subcommand');
    expect(output).toContain("/goal");
    expect(output).toContain("coreblow tui");
    expect(output).toContain("coreblow dashboard");
    expect(output).toContain("Goal Contracts");
    expect(output).toContain("coreblow --help");
  });

  it("points unknown options at the active command help", () => {
    const output = formatCliParseErrorOutput("error: unknown option '--wat'\n", {
      argv: ["node", "coreblow", "channels", "status", "--wat"],
    });

    expect(output).toContain('CoreBlow does not recognize option "--wat".');
    expect(output).toContain("coreblow channels status --help");
  });

  it("points missing required arguments at command help", () => {
    const output = formatCliParseErrorOutput("error: missing required argument 'name'\n", {
      argv: ["node", "coreblow", "plugins", "install"],
    });

    expect(output).toContain('Missing required argument "name".');
    expect(output).toContain("coreblow plugins install --help");
  });
});
