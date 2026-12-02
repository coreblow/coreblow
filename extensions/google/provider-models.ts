import type {
  ProviderResolveDynamicModelContext,
  ProviderRuntimeModel,
} from "coreblow/plugin-sdk/plugin-entry";
import { cloneFirstTemplateModel } from "coreblow/plugin-sdk/provider-model-shared";

const GEMINI_3_1_PRO_PREFIX = "gemini-3.1-pro";
const GEMINI_3_1_FLASH_PREFIX = "gemini-3.1-flash";
const GEMINI_3_1_PRO_TEMPLATE_IDS = ["gemini-3-pro-preview"] as const;
const GEMINI_3_1_FLASH_TEMPLATE_IDS = ["gemini-3-flash-preview"] as const;
const GOOGLE_ANTIGRAVITY_PROVIDER_ID = "google-antigravity";
const GOOGLE_ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.sandbox.googleapis.com";
const GOOGLE_ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW = 200_000;
const GOOGLE_ANTIGRAVITY_DEFAULT_MAX_TOKENS = 64_000;
const GOOGLE_ANTIGRAVITY_DEFAULT_COST = {
  input: 5,
  output: 25,
  cacheRead: 0.5,
  cacheWrite: 6.25,
} as const;
const GOOGLE_ANTIGRAVITY_THINKING_TEMPLATES: Record<string, readonly string[]> = {
  "claude-opus-4-6-thinking": ["claude-opus-4-5-thinking"],
  "claude-sonnet-4-6-thinking": ["claude-sonnet-4-5-thinking"],
};

export function resolveGoogle31ForwardCompatModel(params: {
  providerId: string;
  ctx: ProviderResolveDynamicModelContext;
}): ProviderRuntimeModel | undefined {
  const trimmed = params.ctx.modelId.trim();
  const lower = trimmed.toLowerCase();

  let templateIds: readonly string[];
  if (lower.startsWith(GEMINI_3_1_PRO_PREFIX)) {
    templateIds = GEMINI_3_1_PRO_TEMPLATE_IDS;
  } else if (lower.startsWith(GEMINI_3_1_FLASH_PREFIX)) {
    templateIds = GEMINI_3_1_FLASH_TEMPLATE_IDS;
  } else {
    return undefined;
  }

  return cloneFirstTemplateModel({
    providerId: params.providerId,
    modelId: trimmed,
    templateIds,
    ctx: params.ctx,
    patch: { reasoning: true },
  });
}

/**
 * Resolves supported forward-compatible thinking model IDs for google-antigravity.
 */
export function resolveGoogleAntigravityForwardCompatModel(
  ctx: ProviderResolveDynamicModelContext,
): ProviderRuntimeModel | undefined {
  const trimmed = ctx.modelId.trim();
  const lower = trimmed.toLowerCase();
  const templateIds = GOOGLE_ANTIGRAVITY_THINKING_TEMPLATES[lower];
  if (!templateIds) {
    return undefined;
  }

  return (
    cloneFirstTemplateModel({
      providerId: GOOGLE_ANTIGRAVITY_PROVIDER_ID,
      modelId: trimmed,
      templateIds,
      ctx,
      patch: { reasoning: true },
    }) ?? {
      id: trimmed,
      name: trimmed,
      provider: GOOGLE_ANTIGRAVITY_PROVIDER_ID,
      api: "google-gemini-cli",
      baseUrl: GOOGLE_ANTIGRAVITY_BASE_URL,
      reasoning: true,
      input: ["text", "image"],
      cost: { ...GOOGLE_ANTIGRAVITY_DEFAULT_COST },
      contextWindow: GOOGLE_ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW,
      maxTokens: GOOGLE_ANTIGRAVITY_DEFAULT_MAX_TOKENS,
    }
  );
}

export function isModernGoogleModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith("gemini-3");
}
