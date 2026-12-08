import { Box, Text, useInput } from "ink";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchCustomEndpointModels,
  fetchOllamaEndpointModels,
  fetchProviderLiveModels,
} from "../../cli/provider-endpoint-discovery.js";
import {
  detectConfiguredSetupState,
  normalizeSetupModelId,
  saveProviderSetup,
  type ProviderSetupParams,
  type SetupSecurityPreset,
  type SetupThinkingLevel,
} from "../../cli/setup-state.js";
import { VERSION } from "../../version.js";
import {
  CURATED_MODELS_BY_PROVIDER,
  DEFAULT_OLLAMA_HOST,
  REASONING_EFFORT_OPTIONS,
  SECURITY_PRESET_OPTIONS,
  WIZARD_PROVIDERS,
  WIZARD_SETUP_PATHS,
  applyTextInputEdit,
  isValidHttpUrl,
  type WizardInputKey,
  type WizardProviderOption,
} from "./first-run-wizard-data.js";
import { inkPalette } from "./theme.js";

export {
  WIZARD_PROVIDERS,
  WIZARD_SETUP_PATHS,
  fetchCustomEndpointModels,
  fetchOllamaEndpointModels,
  fetchProviderLiveModels,
};

export interface FirstRunWizardProps {
  onComplete: (setup: ProviderSetupParams) => void;
  onCancel?: () => void;
  isActive?: boolean;
  initialProviderId?: string;
}

type WizardStep =
  | "path"
  | "provider"
  | "credentials"
  | "model"
  | "reasoning"
  | "environment"
  | "saving";
type CustomCredentialField = "baseUrl" | "apiKey";
type ProviderScope = "all" | "local_custom";

type ProviderMenuItem =
  | { kind: "provider"; provider: WizardProviderOption }
  | { kind: "cancel"; label: string; description: string };

interface RadioOptionRow {
  key: string;
  label: string;
  description?: string;
  badge?: string;
  italic?: boolean;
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
    <Text>
      <Text bold={focused} color={focused ? inkPalette.success : inkPalette.dim}>
        {focused ? "→ " : "  "}
      </Text>
      <Text bold={focused} color={focused ? inkPalette.text : inkPalette.dim}>
        {label}:{" "}
      </Text>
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
    </Text>
  );
};

interface RadioOptionListProps {
  items: ReadonlyArray<RadioOptionRow>;
  selectedIndex: number;
  windowSize?: number;
}

const RadioOptionList: React.FC<RadioOptionListProps> = ({
  items,
  selectedIndex,
  windowSize = 12,
}) => {
  const clampedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, items.length - 1)));
  const windowStart = Math.max(
    0,
    Math.min(
      clampedIndex - Math.floor(windowSize / 2),
      Math.max(0, items.length - windowSize),
    ),
  );
  const visibleItems = items.slice(windowStart, windowStart + windowSize);
  const hiddenBelow = items.length - (windowStart + visibleItems.length);

  return (
    <Box flexDirection="column" marginTop={1}>
      {windowStart > 0 && (
        <Text color={inkPalette.dim} dimColor>
          {"  "}↑ {windowStart} more above
        </Text>
      )}
      {visibleItems.map((item, offset) => {
        const idx = windowStart + offset;
        const isSelected = idx === clampedIndex;
        return (
          <Text key={item.key}>
            <Text bold={isSelected} color={isSelected ? inkPalette.success : inkPalette.text}>
              {isSelected ? "→ (●) " : "  (○) "}
            </Text>
            <Text
              bold={isSelected}
              italic={item.italic}
              color={isSelected ? inkPalette.success : inkPalette.text}
            >
              {item.label}
            </Text>
            {item.description ? (
              <Text
                bold={isSelected}
                color={isSelected ? inkPalette.success : inkPalette.dim}
              >
                {" "}
                {item.description}
              </Text>
            ) : null}
            {item.badge ? (
              <Text bold color={inkPalette.success}>
                {" "}
                {item.badge}
              </Text>
            ) : null}
          </Text>
        );
      })}
      {hiddenBelow > 0 && (
        <Text color={inkPalette.dim} dimColor>
          {"  "}↓ {hiddenBelow} more below
        </Text>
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
  const detectedState = useMemo(() => detectConfiguredSetupState(), []);

  const normalizedInitialProvider = initialProviderId?.trim().toLowerCase();
  const mappedInitialProvider =
    normalizedInitialProvider === "gemini" ? "google" : normalizedInitialProvider;
  const initialProvider = mappedInitialProvider
    ? WIZARD_PROVIDERS.find((p) => p.id === mappedInitialProvider)
    : undefined;

  const [step, setStep] = useState<WizardStep>(() => (initialProvider ? "credentials" : "path"));
  const [pathIndex, setPathIndex] = useState(0);
  const [providerScope, setProviderScope] = useState<ProviderScope>("all");
  const [isFullSetup, setIsFullSetup] = useState(false);

  const [selectedProvider, setSelectedProvider] = useState<WizardProviderOption>(
    () => initialProvider ?? WIZARD_PROVIDERS[0]!,
  );
  const [providerIndex, setProviderIndex] = useState(0);
  const providerIndexRef = useRef(0);

  const [credentialField, setCredentialField] = useState<CustomCredentialField>("baseUrl");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [ollamaHost, setOllamaHost] = useState(DEFAULT_OLLAMA_HOST);

  const [modelIndex, setModelIndex] = useState(0);
  const [manualModel, setManualModel] = useState("");
  const [modelInputMode, setModelInputMode] = useState<"select" | "manual">("select");
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelsSyncedLive, setModelsSyncedLive] = useState(false);
  const [discoveredBaseUrl, setDiscoveredBaseUrl] = useState<string | undefined>(undefined);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchModelNote, setFetchModelNote] = useState<string | null>(null);
  const lastFetchedKeyRef = useRef<string | null>(null);
  const userEditedManualRef = useRef(false);
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const defaultReasoningLevel = detectedState.activeThinkingDefault ?? "medium";
  const defaultReasoningIndex = Math.max(
    0,
    REASONING_EFFORT_OPTIONS.findIndex((o) => o.id === defaultReasoningLevel),
  );
  const [reasoningIndex, setReasoningIndex] = useState(defaultReasoningIndex);
  const [pendingThinkingDefault, setPendingThinkingDefault] = useState<
    SetupThinkingLevel | undefined
  >(undefined);

  const [envRowIndex, setEnvRowIndex] = useState(0);
  const [mode, setMode] = useState<"basic" | "pro">("pro");
  const [theme, setTheme] = useState<"auto" | "dark" | "light">("auto");
  const [securityPreset, setSecurityPreset] = useState<SetupSecurityPreset>("coding-safe");

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const isCustomProvider = selectedProvider.id === "custom";
  const isOllamaProvider = selectedProvider.id === "ollama";

  const providerMenuItems = useMemo<ReadonlyArray<ProviderMenuItem>>(() => {
    const filtered =
      providerScope === "local_custom"
        ? WIZARD_PROVIDERS.filter((p) => p.category === "local")
        : WIZARD_PROVIDERS;
    return [
      ...filtered.map((provider): ProviderMenuItem => ({ kind: "provider", provider })),
      {
        kind: "cancel",
        label: "Leave unchanged",
        description: "",
      },
    ];
  }, [providerScope]);

  const curatedModels = CURATED_MODELS_BY_PROVIDER[selectedProvider.id] ?? ["coreblow/native"];
  const selectableModels = isCustomProvider
    ? fetchedModels
    : fetchedModels.length > 0
      ? fetchedModels
      : curatedModels;

  useEffect(() => {
    if (step !== "model") {
      return;
    }
    const targetUrl = isCustomProvider
      ? baseUrl.trim()
      : isOllamaProvider
        ? ollamaHost.trim()
        : selectedProvider.apiBaseUrl?.trim() ?? "";

    const fetchCacheKey = `${selectedProvider.id}|${targetUrl}|${apiKey.trim()}`;
    if (lastFetchedKeyRef.current === fetchCacheKey) {
      return;
    }
    lastFetchedKeyRef.current = fetchCacheKey;

    setFetchedModels([]);
    setModelsSyncedLive(false);
    setDiscoveredBaseUrl(undefined);
    setFetchModelNote(null);
    setModelIndex(0);
    setModelInputMode(isCustomProvider ? "manual" : "select");
    userEditedManualRef.current = false;

    if (!targetUrl) {
      setFetchingModels(false);
      return;
    }

    let cancelled = false;
    let settled = false;
    const controller = new AbortController();
    setFetchingModels(true);

    const discover = async (): Promise<{
      models: string[];
      live: boolean;
      resolvedBaseUrl?: string;
      error?: string;
    }> => {
      if (isCustomProvider) {
        const res = await fetchCustomEndpointModels(
          targetUrl,
          apiKey.trim() || undefined,
          undefined,
          controller.signal,
        );
        return { models: res.models, live: res.models.length > 0, error: res.error };
      }
      if (isOllamaProvider) {
        const res = await fetchOllamaEndpointModels(targetUrl, undefined, controller.signal);
        return {
          models: res.models,
          live: res.models.length > 0 && !res.fallback,
          error: res.error,
        };
      }
      const res = await fetchProviderLiveModels({
        providerId: selectedProvider.id,
        apiKey: apiKey.trim() || undefined,
        signal: controller.signal,
      });
      return {
        models: res.models,
        live: res.models.length > 0,
        resolvedBaseUrl: res.resolvedBaseUrl,
        error: res.error,
      };
    };

    void discover().then((result) => {
      if (cancelled) {
        return;
      }
      settled = true;
      setFetchingModels(false);
      if (result.models.length > 0) {
        setFetchedModels(result.models);
        setModelsSyncedLive(result.live);
        setDiscoveredBaseUrl(result.resolvedBaseUrl);
        setModelIndex(0);
        if (!userEditedManualRef.current) {
          setModelInputMode("select");
        }
        setFetchModelNote(result.live ? null : (result.error ?? null));
      } else {
        setModelsSyncedLive(false);
        setDiscoveredBaseUrl(undefined);
        setFetchModelNote(result.error ?? "no models returned");
        setModelInputMode(isCustomProvider ? "manual" : "select");
      }
    });

    return () => {
      cancelled = true;
      if (!settled) {
        lastFetchedKeyRef.current = null;
      }
      controller.abort();
    };
  }, [
    step,
    selectedProvider.id,
    selectedProvider.apiBaseUrl,
    isCustomProvider,
    isOllamaProvider,
    baseUrl,
    ollamaHost,
    apiKey,
  ]);

  const persistAndComplete = useCallback(
    (params: ProviderSetupParams) => {
      setStep("saving");
      setErrorMsg(null);
      void saveProviderSetup(params)
        .then(() => {
          onComplete(params);
        })
        .catch((err) => {
          setStep(params.provider === "blank" ? "path" : "model");
          setErrorMsg(err instanceof Error ? err.message : String(err));
        });
    },
    [onComplete],
  );

  const finalizeProviderModel = useCallback(
    (chosenModel: string) => {
      setPendingModel(chosenModel);
      setReasoningIndex(defaultReasoningIndex);
      setErrorMsg(null);
      setStep("reasoning");
    },
    [defaultReasoningIndex],
  );

  const finalizeReasoningChoice = useCallback(
    (thinkingDefault: SetupThinkingLevel | undefined) => {
      if (!pendingModel) {
        setStep("model");
        return;
      }
      if (isFullSetup) {
        setPendingThinkingDefault(thinkingDefault);
        setEnvRowIndex(0);
        setErrorMsg(null);
        setStep("environment");
        return;
      }
      persistAndComplete({
        provider: selectedProvider.id,
        apiKey: isOllamaProvider ? undefined : apiKey.trim() || undefined,
        baseUrl: isCustomProvider
          ? baseUrl.trim()
          : isOllamaProvider
            ? ollamaHost.trim() || DEFAULT_OLLAMA_HOST
            : discoveredBaseUrl && discoveredBaseUrl !== selectedProvider.apiBaseUrl
              ? discoveredBaseUrl
              : undefined,
        model: pendingModel,
        ...(modelsSyncedLive && fetchedModels.length > 0
          ? { discoveredModels: fetchedModels }
          : {}),
        ...(thinkingDefault ? { thinkingDefault } : {}),
        mode,
        theme,
        securityPreset,
      });
    },
    [
      pendingModel,
      isFullSetup,
      persistAndComplete,
      selectedProvider.id,
      selectedProvider.apiBaseUrl,
      isOllamaProvider,
      isCustomProvider,
      apiKey,
      baseUrl,
      ollamaHost,
      discoveredBaseUrl,
      modelsSyncedLive,
      fetchedModels,
      mode,
      theme,
      securityPreset,
    ],
  );

  // Keep a stable callback for Ink's useInput so stdin listeners are never torn down
  // and re-subscribed across state renders (preventing dropped/stale keystrokes).
  const inputHandlerRef = useRef<(input: string, key: WizardInputKey) => void>(() => {});
  inputHandlerRef.current = (input, key) => {
    if (step === "saving") {
      return;
    }

    const isSelectKey = Boolean(key.return) || input === " ";
    const isUp = Boolean(key.upArrow) || input === "k";
    const isDown = Boolean(key.downArrow) || input === "j";

    if (key.escape) {
      setErrorMsg(null);
      setStatusNote(null);
      if (step === "environment") {
        if (pendingModel) {
          setStep("reasoning");
        } else {
          setStep("provider");
        }
        return;
      }
      if (step === "reasoning") {
        setPendingModel(null);
        setStep("model");
        return;
      }
      if (step === "model") {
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
        if (initialProvider) {
          onCancel?.();
          return;
        }
        setStep("provider");
        return;
      }
      if (step === "provider") {
        if (initialProvider) {
          onCancel?.();
          return;
        }
        setStep("path");
        return;
      }
      onCancel?.();
      return;
    }

    // Step 1: Entry path selection ("How do you want to power CoreBlow?")
    if (step === "path") {
      if (isUp) {
        setPathIndex((prev) => Math.max(0, prev - 1));
      } else if (isDown) {
        setPathIndex((prev) => Math.min(WIZARD_SETUP_PATHS.length - 1, prev + 1));
      } else if (isSelectKey) {
        const chosen = WIZARD_SETUP_PATHS[pathIndex] ?? WIZARD_SETUP_PATHS[0]!;
        setErrorMsg(null);
        setStatusNote(null);
        if (chosen.id === "blank") {
          persistAndComplete({
            provider: "blank",
            mode,
            theme,
            securityPreset,
          });
          return;
        }
        const nextScope: ProviderScope = chosen.id === "local_custom" ? "local_custom" : "all";
        setProviderScope(nextScope);
        setIsFullSetup(chosen.id === "full");
        providerIndexRef.current = 0;
        setProviderIndex(0);
        setStep("provider");
      }
      return;
    }

    // Step 2: Provider selection
    if (step === "provider") {
      if (isUp) {
        const nextIdx = Math.max(0, providerIndexRef.current - 1);
        providerIndexRef.current = nextIdx;
        setProviderIndex(nextIdx);
        setModelIndex(0);
      } else if (isDown) {
        const nextIdx = Math.min(providerMenuItems.length - 1, providerIndexRef.current + 1);
        providerIndexRef.current = nextIdx;
        setProviderIndex(nextIdx);
        setModelIndex(0);
      } else if (isSelectKey) {
        const chosen = providerMenuItems[providerIndexRef.current] ?? providerMenuItems[0]!;
        setErrorMsg(null);
        setStatusNote(null);
        if (chosen.kind === "cancel") {
          onCancel?.();
          return;
        }
        setSelectedProvider(chosen.provider);
        setApiKey("");
        setBaseUrl("");
        setManualModel("");
        setModelIndex(0);
        setModelInputMode(chosen.provider.id === "custom" ? "manual" : "select");
        setCredentialField("baseUrl");
        setStep("credentials");
      }
      return;
    }

    // Step 3: Credentials / Host input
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

      if (isOllamaProvider) {
        if (key.return) {
          const candidateHost = ollamaHost.trim() || DEFAULT_OLLAMA_HOST;
          if (!isValidHttpUrl(candidateHost)) {
            setErrorMsg("Ollama Host must be a valid http:// or https:// URL");
            return;
          }
          setOllamaHost(candidateHost);
          setErrorMsg(null);
          setStep("model");
          return;
        }
        const edit = applyTextInputEdit(ollamaHost, input, key);
        if (edit.handled) {
          setOllamaHost(edit.next);
          setErrorMsg(null);
        }
        return;
      }

      if (key.return) {
        if (!apiKey.trim()) {
          setErrorMsg("API Key cannot be empty");
          return;
        }
        setErrorMsg(null);
        setModelIndex(0);
        setModelInputMode("select");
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

    // Step 4: Model selection / manual entry
    if (step === "model") {
      const hasSelectChoices = selectableModels.length > 0;
      if (key.tab && hasSelectChoices) {
        setErrorMsg(null);
        setModelInputMode((prev) => (prev === "select" ? "manual" : "select"));
        return;
      }

      if (modelInputMode === "select" && hasSelectChoices) {
        const totalChoices = selectableModels.length + 1; // trailing manual entry option
        if (isUp) {
          setModelIndex((prev) => Math.max(0, prev - 1));
          return;
        }
        if (isDown) {
          setModelIndex((prev) => Math.min(totalChoices - 1, prev + 1));
          return;
        }
        if (isSelectKey) {
          if (modelIndex === selectableModels.length) {
            setErrorMsg(null);
            setModelInputMode("manual");
            return;
          }
          const chosenRaw = selectableModels[modelIndex];
          const normalized = normalizeSetupModelId(selectedProvider.id, chosenRaw);
          if (!normalized) {
            setErrorMsg("Model ID cannot be empty");
            return;
          }
          setErrorMsg(null);
          finalizeProviderModel(normalized);
          return;
        }
        return;
      }

      if (key.return) {
        const normalized = normalizeSetupModelId(selectedProvider.id, manualModel);
        if (!normalized) {
          setErrorMsg("Model ID cannot be empty");
          return;
        }
        setErrorMsg(null);
        finalizeProviderModel(normalized);
        return;
      }

      const edit = applyTextInputEdit(manualModel, input, key);
      if (edit.handled) {
        userEditedManualRef.current = true;
        setManualModel(edit.next);
        setErrorMsg(null);
      }
      return;
    }

    // Step 4b: Reasoning Effort selection
    if (step === "reasoning") {
      if (key.leftArrow) {
        setErrorMsg(null);
        setPendingModel(null);
        setStep("model");
        return;
      }
      if (isUp) {
        setReasoningIndex((prev) => Math.max(0, prev - 1));
        return;
      }
      if (isDown) {
        setReasoningIndex((prev) => Math.min(REASONING_EFFORT_OPTIONS.length - 1, prev + 1));
        return;
      }
      if (isSelectKey) {
        const chosen = REASONING_EFFORT_OPTIONS[reasoningIndex];
        if (!chosen) {
          return;
        }
        finalizeReasoningChoice(chosen.id === "skip" ? undefined : chosen.id);
      }
      return;
    }

    // Step 5: Workspace Mode, Theme & Security Preset
    if (step === "environment") {
      if (isUp) {
        setEnvRowIndex((prev) => Math.max(0, prev - 1));
        return;
      }
      if (isDown) {
        setEnvRowIndex((prev) => Math.min(2, prev + 1));
        return;
      }
      if (key.leftArrow || key.rightArrow || input === " ") {
        const dir = key.leftArrow ? -1 : 1;
        if (envRowIndex === 0) {
          setMode((prev) => (prev === "pro" ? "basic" : "pro"));
        } else if (envRowIndex === 1) {
          const order: Array<"auto" | "dark" | "light"> = ["auto", "dark", "light"];
          setTheme((prev) => order[(order.indexOf(prev) + dir + order.length) % order.length]!);
        } else {
          const order = SECURITY_PRESET_OPTIONS.map((o) => o.id);
          setSecurityPreset(
            (prev) => order[(order.indexOf(prev) + dir + order.length) % order.length]!,
          );
        }
        return;
      }
      if (key.return) {
        if (pendingModel) {
          persistAndComplete({
            provider: selectedProvider.id,
            apiKey: isOllamaProvider ? undefined : apiKey.trim() || undefined,
            baseUrl: isCustomProvider
              ? baseUrl.trim()
              : isOllamaProvider
                ? ollamaHost.trim() || DEFAULT_OLLAMA_HOST
                : discoveredBaseUrl && discoveredBaseUrl !== selectedProvider.apiBaseUrl
                  ? discoveredBaseUrl
                  : undefined,
            model: pendingModel,
            ...(modelsSyncedLive && fetchedModels.length > 0
              ? { discoveredModels: fetchedModels }
              : {}),
            ...(pendingThinkingDefault ? { thinkingDefault: pendingThinkingDefault } : {}),
            mode,
            theme,
            securityPreset,
          });
        } else {
          void saveProviderSetup({
            provider: "blank",
            mode,
            theme,
            securityPreset,
          })
            .then(() => {
              setStatusNote(
                `Saved preferences (${mode.toUpperCase()} · ${theme.toUpperCase()} · ${securityPreset}).`,
              );
              setStep("provider");
            })
            .catch((err) => {
              setErrorMsg(err instanceof Error ? err.message : String(err));
            });
        }
      }
    }
  };

  const handleWizardInput = useCallback((input: string, key: WizardInputKey) => {
    inputHandlerRef.current(input, key);
  }, []);

  useInput(handleWizardInput, { isActive });

  const pathRadioRows: ReadonlyArray<RadioOptionRow> = WIZARD_SETUP_PATHS.map((p) => ({
    key: p.id,
    label: p.label,
    description: p.description,
  }));

  const providerRadioRows: ReadonlyArray<RadioOptionRow> = providerMenuItems.map((item) => {
    if (item.kind === "provider") {
      const isCurrentActive = detectedState.activeProviderId === item.provider.id;
      const isConfigured = detectedState.configuredProviderIds.has(item.provider.id);
      return {
        key: item.provider.id,
        label: item.provider.label,
        description: item.provider.description,
        badge: isCurrentActive
          ? "← currently active"
          : isConfigured
            ? "✓ configured"
            : undefined,
      };
    }
    return {
      key: item.kind,
      label: item.label,
      description: item.description || undefined,
    };
  });

  const modelRadioRows: ReadonlyArray<RadioOptionRow> = [
    ...selectableModels.map((modelId) => ({
      key: modelId,
      label: modelId,
      badge: detectedState.activeModel === modelId ? "← currently active" : undefined,
    })),
    {
      key: "__manual__",
      label: "Enter Model ID manually...",
      italic: true,
    },
  ];

  const reasoningRadioRows: ReadonlyArray<RadioOptionRow> = REASONING_EFFORT_OPTIONS.map((opt) => ({
    key: opt.id,
    label: opt.label,
    description: opt.description,
    badge: opt.id === defaultReasoningLevel ? "← currently in use" : undefined,
  }));

  const activePresetOption =
    SECURITY_PRESET_OPTIONS.find((opt) => opt.id === securityPreset) ?? SECURITY_PRESET_OPTIONS[0]!;

  const providerWindowSize = Math.max(16, Math.min(36, (process.stdout.rows || 40) - 9));
  const bannerInnerWidth = 60;
  const bannerTitle = `◉ CoreBlow Setup Wizard  v${VERSION}`;
  const titlePadLeft = Math.max(2, Math.floor((bannerInnerWidth - bannerTitle.length) / 2));
  const titlePadRight = Math.max(1, bannerInnerWidth - titlePadLeft - bannerTitle.length);
  const subLine1 = "  Let's configure your CoreBlow installation.";
  const subLine2 = "  Press Esc to go back or Ctrl+C at any time to exit.";

  return (
    <Box flexDirection="column">
      <Box flexDirection="column">
        <Text color={inkPalette.accent}>{"┌" + "─".repeat(bannerInnerWidth) + "┐"}</Text>
        <Text color={inkPalette.accent}>
          {"│" + " ".repeat(titlePadLeft)}
          <Text bold color={inkPalette.accent}>
            {bannerTitle}
          </Text>
          {" ".repeat(titlePadRight) + "│"}
        </Text>
        <Text color={inkPalette.accent}>{"├" + "─".repeat(bannerInnerWidth) + "┤"}</Text>
        <Text color={inkPalette.accent}>
          {"│"}
          <Text color={inkPalette.text}>
            {subLine1.padEnd(bannerInnerWidth, " ")}
          </Text>
          {"│"}
        </Text>
        <Text color={inkPalette.accent}>
          {"│"}
          <Text color={inkPalette.dim}>
            {subLine2.padEnd(bannerInnerWidth, " ")}
          </Text>
          {"│"}
        </Text>
        <Text color={inkPalette.accent}>{"└" + "─".repeat(bannerInnerWidth) + "┘"}</Text>
      </Box>

      {errorMsg && (
        <Box marginTop={1}>
          <Text bold color={inkPalette.error}>
            ✖ {errorMsg}
          </Text>
        </Box>
      )}

      {statusNote && !errorMsg && (
        <Box marginTop={1}>
          <Text color={inkPalette.success}>✓ {statusNote}</Text>
        </Box>
      )}

      {step === "path" && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={inkPalette.accentSoft}>
            How do you want to power CoreBlow?
          </Text>
          <Text color={inkPalette.dim} dimColor>
            {"  "}↑↓ navigate{"   "}ENTER/SPACE select{"   "}ESC cancel
          </Text>
          <RadioOptionList items={pathRadioRows} selectedIndex={pathIndex} windowSize={6} />
        </Box>
      )}

      {step === "provider" && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={inkPalette.accentSoft}>
            {providerScope === "local_custom"
              ? "Select local or custom provider:"
              : "Select provider:"}
          </Text>
          <Text color={inkPalette.dim} dimColor>
            {"  "}↑↓ navigate{"   "}ENTER/SPACE select{"   "}ESC back
          </Text>
          <RadioOptionList
            items={providerRadioRows}
            selectedIndex={providerIndex}
            windowSize={providerWindowSize}
          />
        </Box>
      )}

      {step === "credentials" && !isCustomProvider && !isOllamaProvider && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={inkPalette.accentSoft}>
            Enter API Key for {selectedProvider.label}
          </Text>
          <Text color={inkPalette.dim} dimColor>
            {"  "}Type or paste key{"   "}Ctrl+U clear{"   "}ENTER continue{"   "}ESC back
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
        </Box>
      )}

      {step === "credentials" && isOllamaProvider && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={inkPalette.accentSoft}>
            Configure {selectedProvider.label}
          </Text>
          <Text color={inkPalette.dim} dimColor>
            {"  "}Ctrl+U clear{"   "}ENTER discover local models{"   "}ESC back
          </Text>
          <Box marginY={1}>
            <WizardTextField
              label="Ollama Host"
              value={ollamaHost}
              focused={true}
              masked={false}
              placeholder={DEFAULT_OLLAMA_HOST}
            />
          </Box>
          <Text color={inkPalette.dim} dimColor>
            Default local server: {DEFAULT_OLLAMA_HOST} (no API key required).
          </Text>
        </Box>
      )}

      {step === "credentials" && isCustomProvider && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={inkPalette.accentSoft}>
            Configure {selectedProvider.label}
          </Text>
          <Text color={inkPalette.dim} dimColor>
            {"  "}Tab/↑↓ switch fields{"   "}Ctrl+U clear{"   "}ENTER continue{"   "}ESC back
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
        </Box>
      )}

      {step === "model" && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={inkPalette.accentSoft}>
            {modelInputMode === "select" && selectableModels.length > 0
              ? isCustomProvider
                ? `Select Model from Endpoint (${selectedProvider.label})`
                : `Select default model for ${selectedProvider.label}:`
              : `Enter Model ID (${selectedProvider.label})`}
          </Text>
          {fetchingModels && (
            <Text color={inkPalette.accentSoft}>
              {"  "}Fetching live models from {selectedProvider.label}...
            </Text>
          )}
          {!fetchingModels && modelsSyncedLive && fetchedModels.length > 0 && (
            <Text color={inkPalette.success}>
              {"  "}✓ Synced {fetchedModels.length} live{" "}
              {fetchedModels.length === 1 ? "model" : "models"} from {selectedProvider.label}
            </Text>
          )}
          {!fetchingModels && fetchModelNote && !modelsSyncedLive && (
            <Text color={inkPalette.dim} dimColor>
              {"  "}Could not auto-list live models ({fetchModelNote})
              {isCustomProvider ? " — enter Model ID manually:" : " — showing default list:"}
            </Text>
          )}
          {modelInputMode === "select" && selectableModels.length > 0 ? (
            <>
              <Text color={inkPalette.dim} dimColor>
                {"  "}↑↓ navigate{"   "}ENTER/SPACE select{"   "}Tab type manually{"   "}ESC back
              </Text>
              <RadioOptionList
                items={modelRadioRows}
                selectedIndex={modelIndex}
                windowSize={12}
              />
            </>
          ) : (
            <Box flexDirection="column">
              <Text color={inkPalette.dim} dimColor>
                {"  "}
                {selectableModels.length > 0
                  ? "Tab choose from list   Ctrl+U clear   ENTER save   ESC back"
                  : "Ctrl+U clear   ENTER save   ESC back"}
              </Text>
              <Box marginY={1}>
                <WizardTextField
                  label="Model ID"
                  value={manualModel}
                  focused={true}
                  masked={false}
                />
              </Box>
              <Text color={inkPalette.dim} dimColor>
                {isCustomProvider
                  ? "Example: ag/gemini-4-hydrogen-medium or gpt-4o-mini (prefixes custom/ automatically)."
                  : `Example: ${curatedModels[0] ?? `${selectedProvider.id}/default`}`}
              </Text>
            </Box>
          )}
        </Box>
      )}

      {step === "reasoning" && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={inkPalette.accentSoft}>
            Select reasoning effort:
          </Text>
          <Text color={inkPalette.dim} dimColor>
            {"  "}↑↓ navigate{"   "}ENTER/SPACE select{"   "}ESC back{"   "}← previous
          </Text>
          <RadioOptionList
            items={reasoningRadioRows}
            selectedIndex={reasoningIndex}
            windowSize={REASONING_EFFORT_OPTIONS.length}
          />
        </Box>
      )}

      {step === "environment" && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={inkPalette.accentSoft}>
            Workspace Mode, Theme &amp; Security Preset:
          </Text>
          <Text color={inkPalette.dim} dimColor>
            {"  "}↑↓ row{"   "}◀▶ / SPACE cycle{"   "}ENTER save{"   "}ESC back
          </Text>
          <Box flexDirection="column" marginTop={1}>
            <Text>
              <Text
                bold={envRowIndex === 0}
                color={envRowIndex === 0 ? inkPalette.success : inkPalette.dim}
              >
                {envRowIndex === 0 ? "→ " : "  "}
              </Text>
              <Text
                bold={envRowIndex === 0}
                color={envRowIndex === 0 ? inkPalette.success : inkPalette.text}
              >
                Workspace Mode [◀ {mode.toUpperCase()} ▶]
              </Text>
              <Text color={inkPalette.dim}>
                {" "}
                — {mode === "pro" ? "Full developer telemetry & shortcuts" : "Minimal, focused UI"}
              </Text>
            </Text>
            <Text>
              <Text
                bold={envRowIndex === 1}
                color={envRowIndex === 1 ? inkPalette.success : inkPalette.dim}
              >
                {envRowIndex === 1 ? "→ " : "  "}
              </Text>
              <Text
                bold={envRowIndex === 1}
                color={envRowIndex === 1 ? inkPalette.success : inkPalette.text}
              >
                Terminal Theme [◀ {theme.toUpperCase()} ▶]
              </Text>
              <Text color={inkPalette.dim}> — Terminal color palette</Text>
            </Text>
            <Text>
              <Text
                bold={envRowIndex === 2}
                color={envRowIndex === 2 ? inkPalette.success : inkPalette.dim}
              >
                {envRowIndex === 2 ? "→ " : "  "}
              </Text>
              <Text
                bold={envRowIndex === 2}
                color={envRowIndex === 2 ? inkPalette.success : inkPalette.text}
              >
                Security Preset [◀ {activePresetOption.label} ▶]
              </Text>
              <Text color={inkPalette.dim}> — {activePresetOption.description}</Text>
            </Text>
          </Box>
        </Box>
      )}

      {step === "saving" && (
        <Box marginTop={1}>
          <Text bold color={inkPalette.success}>
            ✓ Saving configuration and starting CoreBlow...
          </Text>
        </Box>
      )}
    </Box>
  );
};
