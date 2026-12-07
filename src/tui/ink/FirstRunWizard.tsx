import { Box, Text, useInput } from "ink";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { fetchCustomEndpointModels } from "../../cli/provider-endpoint-discovery.js";
import {
  normalizeSetupModelId,
  saveProviderSetup,
  type ProviderSetupParams,
} from "../../cli/setup-state.js";
import { KNOWN_AUTH_PROVIDERS } from "../../commands/auth/known-providers.js";
import { VERSION } from "../../version.js";
import { inkPalette } from "./theme.js";

export { fetchCustomEndpointModels };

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

const WIZARD_PROVIDER_ENV_VARS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  mistral: "MISTRAL_API_KEY",
  xai: "XAI_API_KEY",
  moonshot: "MOONSHOT_API_KEY",
  together: "TOGETHER_API_KEY",
  perplexity: "PERPLEXITY_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
};

const WIZARD_PROVIDER_PLACEHOLDERS: Record<string, string> = {
  anthropic: "sk-ant-api03-...",
  openai: "sk-proj-...",
  google: "AIzaSy...",
  openrouter: "sk-or-v1-...",
  groq: "gsk_...",
  deepseek: "sk-...",
};

export const WIZARD_PROVIDERS = [
  ...KNOWN_AUTH_PROVIDERS.map((known) => ({
    id: known.id,
    label: known.name,
    envVar: WIZARD_PROVIDER_ENV_VARS[known.id] ?? `${known.id.toUpperCase()}_API_KEY`,
    placeholder:
      WIZARD_PROVIDER_PLACEHOLDERS[known.id] ?? (known.keyPrefix ? `${known.keyPrefix}...` : ""),
  })),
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

const PROVIDERS = WIZARD_PROVIDERS;

const CURATED_MODELS_BY_PROVIDER: Record<string, string[]> = {
  anthropic: [
    "anthropic/claude-3-7-sonnet",
    "anthropic/claude-3-5-sonnet",
    "anthropic/claude-3-5-haiku",
  ],
  openai: ["openai/gpt-4o", "openai/gpt-4o-mini", "openai/o3-mini"],
  google: ["google/gemini-2.5-flash", "google/gemini-2.5-pro", "google/gemini-2.0-flash"],
  openrouter: [
    "openrouter/anthropic/claude-3.7-sonnet",
    "openrouter/deepseek/deepseek-r1",
    "openrouter/openai/gpt-4o",
  ],
  groq: ["groq/llama-3.3-70b-versatile", "groq/deepseek-r1-distill-llama-70b"],
  deepseek: ["deepseek/deepseek-chat", "deepseek/deepseek-reasoner"],
  mistral: ["mistral/mistral-large-latest", "mistral/codestral-latest"],
  xai: ["xai/grok-3-mini", "xai/grok-3"],
  moonshot: ["moonshot/kimi-k2", "moonshot/moonshot-v1-128k"],
  together: ["together/meta-llama/Llama-3.3-70B-Instruct-Turbo", "together/deepseek-ai/DeepSeek-R1"],
  perplexity: ["perplexity/sonar-pro", "perplexity/sonar"],
  cerebras: ["cerebras/llama-3.3-70b", "cerebras/qwen-3-32b"],
  ollama: ["ollama/llama3.3", "ollama/qwen2.5-coder", "ollama/deepseek-r1"],
};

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
    normalizedInitialProvider === "gemini" ? "google" : normalizedInitialProvider;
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
  const providerIndexRef = useRef(hasInitialProvider ? initialProviderIdx : 0);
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

  // Keep a stable callback for Ink's useInput so stdin listeners are never torn down
  // and re-subscribed across state renders (preventing dropped/stale keystrokes).
  const inputHandlerRef = useRef<(input: string, key: WizardInputKey) => void>(() => {});
  inputHandlerRef.current = (input, key) => {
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
          const nextIdx = Math.max(0, providerIndexRef.current - 1);
          providerIndexRef.current = nextIdx;
          setProviderIndex(nextIdx);
          setModelIndex(0);
        } else if (key.downArrow) {
          const nextIdx = Math.min(PROVIDERS.length - 1, providerIndexRef.current + 1);
          providerIndexRef.current = nextIdx;
          setProviderIndex(nextIdx);
          setModelIndex(0);
        } else if (key.return) {
          const activeProvider = PROVIDERS[providerIndexRef.current] || selectedProvider;
          setErrorMsg(null);
          if (activeProvider.id === "ollama") {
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
    };

  const handleWizardInput = useCallback((input: string, key: WizardInputKey) => {
    inputHandlerRef.current(input, key);
  }, []);

  useInput(handleWizardInput, { isActive });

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
