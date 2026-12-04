import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  searchCoreHubSkills: vi.fn(),
}));

vi.mock("./gateway.js", () => ({
  callGatewayTool: mocks.callGatewayTool,
  readGatewayCallOptions: (params: Record<string, unknown>) => ({
    gatewayUrl: typeof params.gatewayUrl === "string" ? params.gatewayUrl : undefined,
    gatewayToken: typeof params.gatewayToken === "string" ? params.gatewayToken : undefined,
    timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
  }),
}));

vi.mock("../../infra/corehub.js", () => ({
  searchCoreHubSkills: mocks.searchCoreHubSkills,
}));

import { createPluginsTool } from "./plugins-tool.js";

describe("createPluginsTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exposes ownerOnly metadata and flattened top-level schema", () => {
    const tool = createPluginsTool();
    expect(tool.name).toBe("plugins");
    expect(tool.ownerOnly).toBe(true);
    const schema = tool.parameters as Record<string, unknown>;
    expect(schema.anyOf).toBeUndefined();
    expect(schema.allOf).toBeUndefined();
    expect(schema.oneOf).toBeUndefined();
  });

  it("routes plugins.install and enriches whatsapp + restart guidance", async () => {
    mocks.callGatewayTool.mockResolvedValueOnce({
      ok: true,
      mode: "bundled-enabled",
      pluginId: "whatsapp",
      channels: ["whatsapp"],
      requiresEnv: [],
      restartRequired: true,
    });
    const tool = createPluginsTool();
    const result = await tool.execute("call-1", { action: "install", id: "whatsapp" });
    expect(mocks.callGatewayTool).toHaveBeenCalledWith(
      "plugins.install",
      expect.any(Object),
      { id: "whatsapp" },
    );
    const details = result.details as { next: string[] };
    expect(details.next.some((step) => step.includes("whatsapp_login"))).toBe(true);
    expect(details.next.some((step) => step.includes("gateway"))).toBe(true);
  });

  it("routes enable/disable and surfaces requiresEnv guidance", async () => {
    mocks.callGatewayTool.mockResolvedValueOnce({
      ok: true,
      pluginId: "anthropic",
      enabled: true,
      channels: [],
      requiresEnv: ["ANTHROPIC_API_KEY"],
      restartRequired: true,
    });
    const tool = createPluginsTool();
    const result = await tool.execute("call-2", { action: "enable", id: "anthropic" });
    expect(mocks.callGatewayTool).toHaveBeenCalledWith(
      "plugins.setEnabled",
      expect.any(Object),
      { id: "anthropic", enabled: true },
    );
    const details = result.details as { next: string[] };
    expect(details.next.some((step) => step.includes("ANTHROPIC_API_KEY"))).toBe(true);
  });

  it("routes skills.search, skills.install, and skills.enable", async () => {
    mocks.searchCoreHubSkills.mockResolvedValueOnce([
      { slug: "github", displayName: "GitHub", summary: "GitHub skill" },
    ]);
    const tool = createPluginsTool();

    const searchRes = await tool.execute("call-3", { action: "skills.search", query: "github" });
    expect(mocks.searchCoreHubSkills).toHaveBeenCalledWith({ query: "github", limit: 10 });
    expect((searchRes.details as { results: unknown[] }).results).toHaveLength(1);

    mocks.callGatewayTool.mockResolvedValueOnce({ ok: true, slug: "github", version: "1.0.0" });
    await tool.execute("call-4", { action: "skills.install", slug: "github" });
    expect(mocks.callGatewayTool).toHaveBeenCalledWith(
      "skills.install",
      expect.any(Object),
      { source: "corehub", slug: "github" },
    );

    mocks.callGatewayTool.mockResolvedValueOnce({ ok: true, skillKey: "github" });
    await tool.execute("call-5", { action: "skills.enable", skillKey: "github" });
    expect(mocks.callGatewayTool).toHaveBeenCalledWith(
      "skills.update",
      expect.any(Object),
      { skillKey: "github", enabled: true },
    );
  });
});
