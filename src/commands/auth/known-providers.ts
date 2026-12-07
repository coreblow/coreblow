export type KnownAuthProvider = {
  id: string;
  name: string;
  docsUrl: string;
  keyPrefix?: string;
};

export const KNOWN_AUTH_PROVIDERS: readonly KnownAuthProvider[] = [
  { id: "openrouter", name: "OpenRouter", docsUrl: "https://openrouter.ai/keys", keyPrefix: "sk-or-" },
  { id: "openai", name: "OpenAI", docsUrl: "https://platform.openai.com/api-keys", keyPrefix: "sk-" },
  {
    id: "anthropic",
    name: "Anthropic",
    docsUrl: "https://console.anthropic.com/settings/keys",
    keyPrefix: "sk-ant-",
  },
  {
    id: "google",
    name: "Google AI (Gemini)",
    docsUrl: "https://aistudio.google.com/apikey",
    keyPrefix: "AIza",
  },
  { id: "groq", name: "Groq", docsUrl: "https://console.groq.com/keys", keyPrefix: "gsk_" },
  {
    id: "deepseek",
    name: "DeepSeek",
    docsUrl: "https://platform.deepseek.com/api-keys",
    keyPrefix: "sk-",
  },
  { id: "mistral", name: "Mistral AI", docsUrl: "https://console.mistral.ai/api-keys" },
  { id: "xai", name: "xAI (Grok)", docsUrl: "https://console.x.ai" },
  { id: "moonshot", name: "Moonshot (Kimi)", docsUrl: "https://platform.moonshot.ai" },
  {
    id: "together",
    name: "Together AI",
    docsUrl: "https://api.together.xyz/settings/api-keys",
  },
  { id: "perplexity", name: "Perplexity", docsUrl: "https://www.perplexity.ai/settings/api" },
  { id: "cerebras", name: "Cerebras", docsUrl: "https://cloud.cerebras.ai" },
];
