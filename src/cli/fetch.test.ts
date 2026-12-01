import { describe, expect, it } from "vitest";
import { collectCoreBlowFetchInfo, formatCoreBlowFetch } from "./fetch.js";

describe("coreblow --fetch card", () => {
  it("reports model as not configured when primary model is unset", async () => {
    const info = await collectCoreBlowFetchInfo({
      cfg: {},
      env: {},
      probeGateway: false,
    });

    expect(info.model).toBe("not configured");
    expect(info.providers).toBe("none configured");
    expect(info.runtime).toBe("CoreFlow AI Gateway");
    expect(info.gatewayOnline).toBe(false);
    expect(info.status).toBe("Local (Gateway offline)");
  });

  it("reports configured primary model and active providers accurately", async () => {
    const info = await collectCoreBlowFetchInfo({
      cfg: {
        agents: {
          defaults: { model: { primary: "ollama/gemma4:12b" } },
          list: [{ id: "main" }, { id: "ops" }],
        },
        models: {
          providers: { ollama: { baseUrl: "http://127.0.0.1:11434/v1", models: [] } },
        },
      },
      env: { GEMINI_API_KEY: "test-key" },
      probeGateway: false,
    });

    expect(info.model).toBe("ollama/gemma4:12b");
    expect(info.agents).toBe("2 (configured)");
    expect(info.providers).toContain("ollama");
    expect(info.providers).toContain("Gemini");
  });

  it("formats wide side-by-side fetch layout with truecolor ANSI and narrow stacked layout", async () => {
    const info = await collectCoreBlowFetchInfo({
      cfg: {},
      env: {},
      probeGateway: false,
    });

    const wide = formatCoreBlowFetch(info, { colorMode: "truecolor", columns: 100 });
    expect(wide).toContain("coreblow");
    expect(wide).toContain("runtime");
    expect(wide).toContain("│");
    expect(wide).toContain("\x1b[38;2;233;84;32m");
    expect(wide).toContain("not configured");

    const narrow = formatCoreBlowFetch(info, { colorMode: "none", columns: 60 });
    expect(narrow).not.toContain("\x1b[");
    expect(narrow).not.toContain("│");
    expect(narrow).toContain("COREBLOW");
    expect(narrow).toContain("○ Local (Gateway offline)");
    expect(narrow).not.toContain("Operational");

    const onlineFormatted = formatCoreBlowFetch(
      { ...info, gatewayOnline: true, status: "Gateway Online (:18789)" },
      { colorMode: "none", columns: 60 },
    );
    expect(onlineFormatted).toContain("● Gateway Online (:18789)");
  });
});
