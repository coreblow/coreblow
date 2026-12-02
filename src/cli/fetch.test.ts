import net from "node:net";
import { describe, expect, it } from "vitest";
import { collectCoreBlowFetchInfo, formatCoreBlowFetch, resolveFetchGatewayPort } from "./fetch.js";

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

  it("honors COREBLOW_GATEWAY_PORT ahead of config port and default 18789", () => {
    expect(
      resolveFetchGatewayPort({ gateway: { port: 19002 } }, { COREBLOW_GATEWAY_PORT: "19804" }),
    ).toBe(19804);
    expect(resolveFetchGatewayPort({ gateway: { port: 19002 } }, {})).toBe(19002);
    expect(resolveFetchGatewayPort({}, {})).toBe(18789);
    expect(
      resolveFetchGatewayPort({ gateway: { port: 19002 } }, { COREBLOW_GATEWAY_PORT: "70000" }),
    ).toBe(19002);
    expect(resolveFetchGatewayPort({}, { COREBLOW_GATEWAY_PORT: "0" })).toBe(18789);
    expect(resolveFetchGatewayPort({}, { COREBLOW_GATEWAY_PORT: "not-a-port" })).toBe(18789);
  });

  it("probes the port specified by COREBLOW_GATEWAY_PORT during collectCoreBlowFetchInfo", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }
    const openPort = address.port;

    try {
      const online = await collectCoreBlowFetchInfo({
        cfg: {},
        env: { COREBLOW_GATEWAY_PORT: String(openPort) },
        probeGateway: true,
      });
      expect(online.gatewayOnline).toBe(true);
      expect(online.status).toBe(`Gateway Online (:${openPort})`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const offline = await collectCoreBlowFetchInfo({
      cfg: {},
      env: { COREBLOW_GATEWAY_PORT: String(openPort) },
      probeGateway: true,
    });
    expect(offline.gatewayOnline).toBe(false);
    expect(offline.status).toBe("Local (Gateway offline)");
  });
});
