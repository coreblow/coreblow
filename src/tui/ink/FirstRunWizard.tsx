import { Box, Text, useInput } from "ink";
import React, { useEffect, useRef, useState } from "react";
import {
  normalizeSetupModelId,
  saveProviderSetup,
  type ProviderSetupParams,
} from "../../cli/setup-state.js";
import { VERSION } from "../../version.js";
import { inkPalette } from "./theme.js";

export interface FirstRunWizardProps {
  onComplete: (setup: ProviderSetupParams) => void;
  onCancel?: () => void;
  isActive?: boolean;
  initialProviderId?: string;
}

type WizardStep = "mode_theme" | "provider" | "credentials" | "model" | "saving";
type CustomCredentialField = "baseUrl" | "apiKey";

type WizardInputKey = {
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  tab?: boolean;
  return?: boolean;
  escape?: boolean;
};

const PROVIDERS = [
  {
    id: "anthropic",
    label: "Anthropic",
    envVar: "ANTHROPIC_API_KEY",
    placeholder: "sk-ant-api03-...",
  },
  { id: "openai", label: "OpenAI", envVar: "OPENAI_API_KEY", placeholder: "sk-proj-..." },
  { id: "gemini", label: "Google Gemini", envVar: "GEMINI_API_KEY", placeholder: "AIzaSy..." },
  {
    id: "openrouter",
    label: "OpenRouter",
    envVar: "OPENROUTER_API_KEY",
    placeholder: "sk-or-v1-...",
  },
  {
    id: "ollama",
    label: "Ollama (Local)",
    envVar: "OLLAMA_HOST",
    placeholder: "http://localhost:11434",
  },
  {
    id: "custom",
    label: "Custom OpenAI-Compatible Endpoint",
    envVar: "COREBLOW_CUSTOM_API_KEY",
    placeholder: "",
  },
];

const CURATED_MODELS_BY_PROVIDER: Record<string, string[]> = {
  anthropic: [
    "anthropic/claude-3-7-sonnet",
    "anthropic/claude-3-5-sonnet",
    "anthropic/claude-3-5-haiku",
  ],
  openai: ["openai/gpt-4o", "openai/gpt-4o-mini", "openai/o3-mini"],
  gemini: ["gemini/gemini-2.0-flash", "gemini/gemini-2.5-flash"],
  openrouter: [
    "openrouter/anthropic/claude-3.7-sonnet",
    "openrouter/deepseek/deepseek-r1",
    "openrouter/openai/gpt-4o",
  ],
  ollama: ["ollama/llama3.3", "ollama/qwen2.5-coder", "ollama/deepseek-r1"],
};

function extractEndpointModelIds(payload: unknown): string[] {
  const rawList: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? Array.isArray((payload as { data?: unknown }).data)
        ? (payload as { data: unknown[] }).data
        : Array.isArray((payload as { models?: unknown }).models)
          ? (payload as { models: unknown[] }).models
          : []
      : [];

  const seen = new Set<string>();
  const models: string[] = [];
  for (const item of rawList) {
    let rawId = "";
    if (typeof item === "string") {
      rawId = item.trim();
    } else if (item && typeof item === "object") {
      const candidate = item as { id?: unknown; name?: unknown; model?: unknown };
      if (typeof candidate.id === "string") {
        rawId = candidate.id.trim();
      } else if (typeof candidate.model === "string") {
        rawId = candidate.model.trim();
      } else if (typeof candidate.name === "string") {
        rawId = candidate.name.trim();
      }
    }
    if (rawId && !seen.has(rawId)) {
      seen.add(rawId);
      models.push(rawId);
    }
  }
  return models;
}

export async function fetchCustomEndpointModels(
  baseUrl: string,
  apiKey?: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  callerSignal?: AbortSignal,
): Promise<{ models: string[]; error?: string }> {
  const trimmedUrl = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmedUrl) {
    return { models: [], error: "Empty Base URL" };
  }
  const candidates = [`${trimmedUrl}/models`];
  if (!/\/v1$/i.test(trimmedUrl)) {
    candidates.push(`${trimmedUrl}/v1/models`);
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  let lastError: string | undefined;
  for (let i = 0; i < candidates.length; i += 1) {
    const endpoint = candidates[i]!;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        return { models: [] };
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    try {
      const res = await fetchImpl(endpoint, { headers, signal: controller.signal });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        if (res.status === 404 && i < candidates.length - 1) {
          continue;
        }
        return { models: [], error: lastError };
      }
      const payload: unknown = await res.json();
      const models = extractEndpointModelIds(payload);
      if (models.length === 0) {
        return { models: [], error: "No models returned by endpoint" };
      }
      return { models };
    } catch (err) {
      if (callerSignal?.aborted) {
        return { models: [] };
      }
      lastError = err instanceof Error ? err.message : String(err);
      if (i < candidates.length - 1) {
        continue;
      }
      return { models: [], error: lastError };
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
  return { models: [], error: lastError };
}

function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.host);
  } catch {
    return false;
  }
}

function applyTextInputEdit(
  current: string,
  input: string,
  key: WizardInputKey,
): { handled: boolean; next: string } {
  if ((key.ctrl && input.toLowerCase() === "u") || input === "\x15") {
    return { handled: true, next: "" };
  }
  if (key.backspace || key.delete || input === "\x7f" || input === "\x08") {
    return { handled: true, next: current.slice(0, -1) };
  }
  if (
    key.leftArrow ||
    key.rightArrow ||
    key.upArrow ||
    key.downArrow ||
    key.tab ||
    key.return ||
    key.escape
  ) {
    return { handled: false, next: current };
  }
  if (input && !key.ctrl && !key.meta) {
    const sanitized = input.replace(/[\r\n\x00-\x1f\x7f]/g, "");
    if (sanitized.length > 0) {
      return { handled: true, next: current + sanitized };
    }
  }
  return { handled: false, next: current };
}

interface WizardTextFieldProps {
  label: string;
  value: string;
  focused: boolean;
  masked?: boolean;
  placeholder?: string;
}

const WizardTextField: React.FC<WizardTextFieldProps> = ({
  label,
  value,
  focused,
  masked = false,
  placeholder,
}) => {
  const displayValue = masked ? "•".repeat(value.length) : value;
  return (
    <Box>
      <Text bold={focused} color={focused ? inkPalette.accent : inkPalette.dim}>
        {focused ? "❯ " : "  "}
      </Text>
      <Text color={focused ? inkPalette.text : inkPalette.dim}>{label}: </Text>
      {displayValue.length > 0 ? (
        <>
          <Text color={focused ? inkPalette.accent : inkPalette.text}>{displayValue}</Text>
          {focused && (
            <Text inverse color={inkPalette.accent}>
              {" "}
            </Text>
          )}
        </>
      ) : (
        <>
          {focused && (
            <Text inverse color={inkPalette.accent}>
              {" "}
            </Text>
          )}
          {placeholder ? (
            <Text color={inkPalette.dim} dimColor italic>
              {focused ? ` ${placeholder}` : placeholder}
            </Text>
          ) : null}
        </>
      )}
    </Box>
  );
};

export const FirstRunWizard: React.FC<FirstRunWizardProps> = ({
  onComplete,
  onCancel,
  isActive = true,
  initialProviderId,
}) => {
  const normalizedInitialProvider = initialProviderId?.trim().toLowerCase();
  const mappedInitialProvider =
    normalizedInitialProvider === "google" ? "gemini" : normalizedInitialProvider;
  const initialProviderIdx = mappedInitialProvider
    ? PROVIDERS.findIndex((p) => p.id === mappedInitialProvider)
    : -1;
  const hasInitialProvider = initialProviderIdx >= 0;

  const [step, setStep] = useState<WizardStep>(() => {
    if (!hasInitialProvider) {
      return "mode_theme";
    }
    return PROVIDERS[initialProviderIdx]?.id === "ollama" ? "model" : "credentials";
  });
  const [mode, setMode] = useState<"basic" | "pro">("pro");
  const [theme, setTheme] = useState<"auto" | "dark" | "light">("auto");
  const [providerIndex, setProviderIndex] = useState(() =>
    hasInitialProvider ? initialProviderIdx : 0,
  );
  const [credentialField, setCredentialField] = useState<CustomCredentialField>("baseUrl");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [customModelMode, setCustomModelMode] = useState<"select" | "manual">("manual");
  const [customModelIndex, setCustomModelIndex] = useState(0);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchModelNote, setFetchModelNote] = useState<string | null>(null);
  const userEditedManualRef = useRef(false);
  const [modelIndex, setModelIndex] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const selectedProvider = PROVIDERS[providerIndex] || PROVIDERS[0]!;
  const isCustomProvider = selectedProvider.id === "custom";
  const availableModels = CURATED_MODELS_BY_PROVIDER[selectedProvider.id] || ["coreblow/native"];

  useEffect(() => {
    if (step !== "model" || !isCustomProvider) {
      return;
    }
    const trimmedBase = baseUrl.trim();
    if (!trimmedBase) {
      return;
    }
    const controller = new AbortController();
    userEditedManualRef.current = false;
    setFetchingModels(true);
    setFetchedModels([]);
    setFetchModelNote(null);
    setCustomModelIndex(0);
    setCustomModelMode("manual");

    void fetchCustomEndpointModels(trimmedBase, apiKey, globalThis.fetch, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) {
          return;
        }
        setFetchingModels(false);
        if (result.models.length > 0) {
          setFetchedModels(result.models);
          setCustomModelIndex(0);
          if (!userEditedManualRef.current) {
            setCustomModelMode("select");
          }
        } else {
          setFetchModelNote(result.error ?? "No models returned by endpoint");
        }
      },
    );

    return () => {
      controller.abort();
      setFetchingModels(false);
    };
  }, [step, isCustomProvider, baseUrl, apiKey]);

  const submitSetup = (chosenModel: string) => {
    setStep("saving");
    const setupParams: ProviderSetupParams = {
      provider: selectedProvider.id,
      apiKey: apiKey.trim() || undefined,
      baseUrl:
        selectedProvider.id === "ollama"
          ? "http://localhost:11434"
          : isCustomProvider
            ? baseUrl.trim() || undefined
            : undefined,
      model: chosenModel,
      theme,
      mode,
    };

    void saveProviderSetup(setupParams)
      .then(() => {
        onComplete(setupParams);
      })
      .catch((err) => {
        setErrorMsg(String(err));
        setStep("model");
      });
  };

  useInput(
    (input, key) => {
      if (step === "saving") {
        return;
      }

      if (key.escape) {
        setErrorMsg(null);
        if (step === "model") {
          if (selectedProvider.id === "ollama") {
            setStep("provider");
            return;
          }
          if (isCustomProvider) {
            setCredentialField("apiKey");
          }
          setStep("credentials");
          return;
        }
        if (step === "credentials") {
          if (isCustomProvider && credentialField === "apiKey") {
            setCredentialField("baseUrl");
            return;
          }
          setStep("provider");
          return;
        }
        if (step === "provider") {
          setStep("mode_theme");
          return;
        }
        onCancel?.();
        return;
      }

      // Step 1: Mode & Theme
      if (step === "mode_theme") {
        if (key.leftArrow || key.rightArrow) {
          setMode((prev) => (prev === "pro" ? "basic" : "pro"));
        } else if (key.upArrow || key.downArrow) {
          setTheme((prev) => (prev === "auto" ? "dark" : prev === "dark" ? "light" : "auto"));
        } else if (key.return) {
          setStep("provider");
        }
        return;
      }

      // Step 2: Provider selection
      if (step === "provider") {
        if (key.upArrow) {
          setProviderIndex((prev) => Math.max(0, prev - 1));
          setModelIndex(0);
        } else if (key.downArrow) {
          setProviderIndex((prev) => Math.min(PROVIDERS.length - 1, prev + 1));
          setModelIndex(0);
        } else if (key.return) {
          setErrorMsg(null);
          if (selectedProvider.id === "ollama") {
            setStep("model");
          } else {
            setCredentialField("baseUrl");
            setStep("credentials");
          }
        }
        return;
      }

      // Step 3: Credentials input
      if (step === "credentials") {
        if (isCustomProvider) {
          if (key.tab) {
            setErrorMsg(null);
            setCredentialField((prev) => (prev === "baseUrl" ? "apiKey" : "baseUrl"));
            return;
          }
          if (key.upArrow) {
            setErrorMsg(null);
            setCredentialField("baseUrl");
            return;
          }
          if (key.downArrow) {
            setErrorMsg(null);
            setCredentialField("apiKey");
            return;
          }
          if (key.return) {
            if (credentialField === "baseUrl") {
              if (!isValidHttpUrl(baseUrl)) {
                setErrorMsg("Base URL must be a valid http:// or https:// URL");
                return;
              }
              setErrorMsg(null);
              setCredentialField("apiKey");
              return;
            }
            if (!isValidHttpUrl(baseUrl)) {
              setErrorMsg("Base URL must be a valid http:// or https:// URL");
              setCredentialField("baseUrl");
              return;
            }
            setErrorMsg(null);
            setStep("model");
            return;
          }

          if (credentialField === "baseUrl") {
            const edit = applyTextInputEdit(baseUrl, input, key);
            if (edit.handled) {
              setBaseUrl(edit.next);
              setErrorMsg(null);
            }
          } else {
            const edit = applyTextInputEdit(apiKey, input, key);
            if (edit.handled) {
              setApiKey(edit.next);
              setErrorMsg(null);
            }
          }
          return;
        }

        if (key.return) {
          if (!apiKey.trim()) {
            setErrorMsg("API Key cannot be empty");
            return;
          }
          setErrorMsg(null);
          setStep("model");
          return;
        }

        const edit = applyTextInputEdit(apiKey, input, key);
        if (edit.handled) {
          setApiKey(edit.next);
          setErrorMsg(null);
        }
        return;
      }

      // Step 4: Model selection / free-text input & Save
      if (step === "model") {
        if (isCustomProvider) {
          if (key.tab && fetchedModels.length > 0) {
            setErrorMsg(null);
            setCustomModelMode((prev) => (prev === "select" ? "manual" : "select"));
            return;
          }

          if (customModelMode === "select" && fetchedModels.length > 0) {
            const totalChoices = fetchedModels.length + 1; // last item triggers manual entry
            if (key.upArrow) {
              setCustomModelIndex((prev) => Math.max(0, prev - 1));
              return;
            }
            if (key.downArrow) {
              setCustomModelIndex((prev) => Math.min(totalChoices - 1, prev + 1));
              return;
            }
            if (key.return) {
              if (customModelIndex === fetchedModels.length) {
                setErrorMsg(null);
                setCustomModelMode("manual");
                return;
              }
              const chosenRaw = fetchedModels[customModelIndex];
              const normalizedModel = normalizeSetupModelId("custom", chosenRaw);
              if (!normalizedModel) {
                setErrorMsg("Model ID cannot be empty");
                return;
              }
              setErrorMsg(null);
              submitSetup(normalizedModel);
              return;
            }
            return;
          }

          if (key.return) {
            const normalizedModel = normalizeSetupModelId("custom", customModel);
            if (!normalizedModel) {
              setErrorMsg("Model ID cannot be empty");
              return;
            }
            setErrorMsg(null);
            submitSetup(normalizedModel);
            return;
          }

          const edit = applyTextInputEdit(customModel, input, key);
          if (edit.handled) {
            userEditedManualRef.current = true;
            setCustomModel(edit.next);
            setErrorMsg(null);
          }
          return;
        }

        if (key.upArrow) {
          setModelIndex((prev) => Math.max(0, prev - 1));
        } else if (key.downArrow) {
          setModelIndex((prev) => Math.min(availableModels.length - 1, prev + 1));
        } else if (key.return) {
          const chosenModel = availableModels[modelIndex] || availableModels[0]!;
          submitSetup(chosenModel);
        }
      }
    },
    { isActive },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="double"
      borderColor={inkPalette.accent}
      paddingX={2}
      paddingY={1}
      width={76}
    >
      <Box justifyContent="space-between">
        <Text bold color={inkPalette.accent}>
          CoreBlow v{VERSION} · First-Run Setup Wizard
        </Text>
        <Text color={inkPalette.dim}>
          Step:{" "}
          {step === "mode_theme"
            ? "1/3"
            : step === "provider" || step === "credentials"
              ? "2/3"
              : "3/3"}
        </Text>
      </Box>

      {errorMsg && (
        <Box marginY={1}>
          <Text color={inkPalette.error}>{errorMsg}</Text>
        </Box>
      )}

      {step === "mode_theme" && (
        <Box flexDirection="column" marginY={1}>
          <Text bold color={inkPalette.text}>
            1. Workspace Mode & Theme
          </Text>
          <Box marginY={1} flexDirection="column">
            <Text color={inkPalette.dim}>
              Mode [◀{" "}
              <Text bold color={inkPalette.accent}>
                {mode.toUpperCase()}
              </Text>{" "}
              ▶]: {mode === "pro" ? "Full developer telemetry & shortcuts" : "Minimal, focused UI"}
            </Text>
            <Text color={inkPalette.dim}>
              Theme [▲▼{" "}
              <Text bold color={inkPalette.accentSoft}>
                {theme.toUpperCase()}
              </Text>
              ]: Terminal color palette
            </Text>
          </Box>
          <Text color={inkPalette.dim}>Use ◀▶ and ▲▼ to toggle, then press Enter to continue.</Text>
        </Box>
      )}

      {step === "provider" && (
        <Box flexDirection="column" marginY={1}>
          <Text bold color={inkPalette.text}>
            2. Choose Your Primary LLM Provider
          </Text>
          <Box flexDirection="column" marginY={1}>
            {PROVIDERS.map((p, idx) => {
              const isSelected = idx === providerIndex;
              return (
                <Box key={p.id}>
                  <Text color={isSelected ? inkPalette.accent : inkPalette.dim}>
                    {isSelected ? "❯ " : "  "}
                  </Text>
                  <Text bold={isSelected} color={isSelected ? inkPalette.text : inkPalette.dim}>
                    {p.label}
                  </Text>
                </Box>
              );
            })}
          </Box>
          <Text color={inkPalette.dim}>Use ▲▼ to select provider, then press Enter.</Text>
        </Box>
      )}

      {step === "credentials" && !isCustomProvider && (
        <Box flexDirection="column" marginY={1}>
          <Text bold color={inkPalette.text}>
            Enter API Key for {selectedProvider.label}
          </Text>
          <Box marginY={1}>
            <WizardTextField
              label={selectedProvider.envVar}
              value={apiKey}
              focused={true}
              masked={true}
              placeholder={selectedProvider.placeholder}
            />
          </Box>
          <Text color={inkPalette.dim} dimColor>
            Keys are stored securely with 0600 permissions in ~/.coreblow/.env.
          </Text>
          <Text color={inkPalette.dim} dimColor>
            Type or paste your key (Ctrl+U to clear), then press Enter.
          </Text>
        </Box>
      )}

      {step === "credentials" && isCustomProvider && (
        <Box flexDirection="column" marginY={1}>
          <Text bold color={inkPalette.text}>
            Configure {selectedProvider.label}
          </Text>
          <Box flexDirection="column" marginY={1}>
            <WizardTextField
              label="Base URL"
              value={baseUrl}
              focused={credentialField === "baseUrl"}
              masked={false}
            />
            <WizardTextField
              label="API Key"
              value={apiKey}
              focused={credentialField === "apiKey"}
              masked={true}
            />
          </Box>
          <Text color={inkPalette.dim} dimColor>
            Base URL example: http://localhost:20128/v1 or https://api.example.com/v1
          </Text>
          <Text color={inkPalette.dim} dimColor>
            Leave API Key empty if your endpoint requires no authentication.
          </Text>
          <Text color={inkPalette.dim} dimColor>
            Tab/▲▼ switch fields · Ctrl+U clear · Enter continue · Esc back
          </Text>
        </Box>
      )}

      {step === "model" && !isCustomProvider && (
        <Box flexDirection="column" marginY={1}>
          <Text bold color={inkPalette.text}>
            3. Select Default Model for {selectedProvider.label}
          </Text>
          <Box flexDirection="column" marginY={1}>
            {availableModels.map((m, idx) => {
              const isSelected = idx === modelIndex;
              return (
                <Box key={m}>
                  <Text color={isSelected ? inkPalette.accent : inkPalette.dim}>
                    {isSelected ? "❯ " : "  "}
                  </Text>
                  <Text bold={isSelected} color={isSelected ? inkPalette.text : inkPalette.dim}>
                    {m}
                  </Text>
                </Box>
              );
            })}
          </Box>
          <Text color={inkPalette.dim}>
            Use ▲▼ to select model, then press Enter to finish setup.
          </Text>
        </Box>
      )}

      {step === "model" && isCustomProvider && (
        <Box flexDirection="column" marginY={1}>
          <Text bold color={inkPalette.text}>
            3.{" "}
            {customModelMode === "select" && fetchedModels.length > 0
              ? "Select Model from Endpoint"
              : "Enter Model ID"}{" "}
            ({selectedProvider.label})
          </Text>
          {fetchingModels && (
            <Box marginTop={1}>
              <Text color={inkPalette.accentSoft}>Fetching available models from endpoint...</Text>
            </Box>
          )}
          {!fetchingModels && fetchModelNote && fetchedModels.length === 0 && (
            <Box marginTop={1}>
              <Text color={inkPalette.dim} dimColor>
                Could not auto-list models ({fetchModelNote}) — enter Model ID manually:
              </Text>
            </Box>
          )}
          {customModelMode === "select" && fetchedModels.length > 0 ? (
            (() => {
              const choices = [...fetchedModels, "Enter Model ID manually..."];
              const windowSize = 8;
              const windowStart = Math.max(
                0,
                Math.min(
                  customModelIndex - Math.floor(windowSize / 2),
                  Math.max(0, choices.length - windowSize),
                ),
              );
              const visibleChoices = choices.slice(windowStart, windowStart + windowSize);
              return (
                <Box flexDirection="column" marginY={1}>
                  {windowStart > 0 && (
                    <Text color={inkPalette.dim} dimColor>
                      ↑ {windowStart} more above
                    </Text>
                  )}
                  {visibleChoices.map((item, offset) => {
                    const idx = windowStart + offset;
                    const isSelected = idx === customModelIndex;
                    const isManualOption = idx === fetchedModels.length;
                    return (
                      <Box key={`${idx}:${item}`}>
                        <Text color={isSelected ? inkPalette.accent : inkPalette.dim}>
                          {isSelected ? "❯ " : "  "}
                        </Text>
                        <Text
                          bold={isSelected}
                          italic={isManualOption}
                          color={
                            isSelected
                              ? inkPalette.text
                              : isManualOption
                                ? inkPalette.accentSoft
                                : inkPalette.dim
                          }
                        >
                          {item}
                        </Text>
                      </Box>
                    );
                  })}
                  {windowStart + windowSize < choices.length && (
                    <Text color={inkPalette.dim} dimColor>
                      ↓ {choices.length - (windowStart + windowSize)} more below
                    </Text>
                  )}
                  <Box marginTop={1}>
                    <Text color={inkPalette.dim} dimColor>
                      ▲▼ select model · Tab type manually · Enter save & finish · Esc back
                    </Text>
                  </Box>
                </Box>
              );
            })()
          ) : (
            <Box flexDirection="column">
              <Box marginY={1}>
                <WizardTextField
                  label="Model ID"
                  value={customModel}
                  focused={true}
                  masked={false}
                />
              </Box>
              <Text color={inkPalette.dim} dimColor>
                Example: ag/gemini-4-hydrogen-medium or gpt-4o-mini (prefixes custom/
                automatically).
              </Text>
              <Text color={inkPalette.dim} dimColor>
                {fetchedModels.length > 0
                  ? "Tab choose from fetched list · Ctrl+U clear · Enter save & finish · Esc back"
                  : "Ctrl+U clear · Enter save & finish · Esc back"}
              </Text>
            </Box>
          )}
        </Box>
      )}

      {step === "saving" && (
        <Box marginY={1}>
          <Text bold color={inkPalette.accent}>
            Saving configuration and starting CoreBlow...
          </Text>
        </Box>
      )}
    </Box>
  );
};
