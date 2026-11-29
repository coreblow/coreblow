import type { GatewayBrowserClient } from "../gateway.ts";

export type ModelCatalogEntry = {
  id: string;
  name: string;
  provider: string;
  contextWindow?: number;
  reasoning?: boolean;
  input?: string[];
};

export type ModelCatalogState = {
  models: ModelCatalogEntry[];
  defaultModel: string;
};

/**
 * Fetch model catalog and configured default model from gateway.
 * Returns empty state on failure (never throws).
 */
export async function loadModelCatalogState(
  client: GatewayBrowserClient,
): Promise<ModelCatalogState> {
  try {
    const result = await client.request<{
      models?: ModelCatalogEntry[];
      defaultModel?: string | null;
    }>("models.list", {});
    return {
      models: Array.isArray(result?.models) ? result.models : [],
      defaultModel: typeof result?.defaultModel === "string" ? result.defaultModel.trim() : "",
    };
  } catch {
    return { models: [], defaultModel: "" };
  }
}

export async function loadModels(client: GatewayBrowserClient): Promise<ModelCatalogEntry[]> {
  const { models } = await loadModelCatalogState(client);
  return models;
}
