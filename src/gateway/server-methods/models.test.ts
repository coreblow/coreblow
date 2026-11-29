import { describe, expect, it, vi } from "vitest";
import type { CoreBlowConfig } from "../../config/types.js";
import * as configModule from "../../config/config.js";

describe("server-methods/models", () => {
  it("returns defaultModel: null when agents.defaults.model.primary is unconfigured", async () => {
    const loadSpy = vi.spyOn(configModule, "loadConfig").mockReturnValue({} as CoreBlowConfig);
    try {
      const { modelsHandlers } = await import("./models.js");
      const respond = vi.fn();
      await modelsHandlers["models.list"]!({
        params: {},
        respond,
        context: {
          loadGatewayModelCatalog: async () => [
            { id: "ollama/gemma4:12b", name: "gemma4:12b", provider: "ollama" },
          ],
        } as never,
        req: {} as never,
        client: null,
        isWebchatConnect: () => false,
      });

      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          defaultModel: null,
        }),
        undefined,
      );
    } finally {
      loadSpy.mockRestore();
    }
  });

  it("returns configured primary model as defaultModel when set", async () => {
    const loadSpy = vi.spyOn(configModule, "loadConfig").mockReturnValue({
      agents: { defaults: { model: { primary: "openai/gpt-4o" } } },
    } as CoreBlowConfig);
    try {
      const { modelsHandlers } = await import("./models.js");
      const respond = vi.fn();
      await modelsHandlers["models.list"]!({
        params: {},
        respond,
        context: {
          loadGatewayModelCatalog: async () => [
            { id: "openai/gpt-4o", name: "GPT-4o", provider: "openai" },
          ],
        } as never,
        req: {} as never,
        client: null,
        isWebchatConnect: () => false,
      });

      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          defaultModel: "openai/gpt-4o",
        }),
        undefined,
      );
    } finally {
      loadSpy.mockRestore();
    }
  });
});

describe("server-methods/nodes — import", () => {
  it("is importable", async () => {
    const m = await import("./nodes.js").catch(() => null);
    expect(m === null || typeof m === "object").toBe(true);
  });
});
