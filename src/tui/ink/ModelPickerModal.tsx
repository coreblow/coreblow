import { Box, Text, useInput } from "ink";
import React, { useMemo, useState } from "react";
import type { TuiModelChoice } from "../tui-backend.js";
import {
  cycleReasoningEffort,
  normalizeModelId,
  splitModelRef,
  type ReasoningEffort,
} from "./model-picker-utils.js";
import { inkPalette } from "./theme.js";

export interface ModelPickerProviderGroup {
  id: string;
  label: string;
  source?: string;
  models: TuiModelChoice[];
}

export interface ModelPickerModalProps {
  models: TuiModelChoice[];
  providerGroups?: ModelPickerProviderGroup[];
  showCanonicalProviders?: boolean;
  currentModel?: string;
  currentSource?: string;
  currentEffort?: ReasoningEffort;
  onSelect: (modelId: string, effort: ReasoningEffort, saveDefault: boolean) => void;
  onConfigureProvider?: (providerId?: string) => void;
  onClose: () => void;
  isActive?: boolean;
}

const EFFORT_IMPACT_NOTES: Record<ReasoningEffort, string> = {
  off: "Direct responses with minimal latency and lowest token cost.",
  low: "Light thinking pass for quick structured answers.",
  medium: "Balanced reasoning depth for coding and multi-step tool calls.",
  high: "Deep reasoning pass; increases latency and token usage.",
  max: "Maximum reasoning budget for hard debugging and verification.",
};

const CANONICAL_PROVIDER_LIST: ReadonlyArray<{ id: string; label: string }> = [
  { id: "gemini", label: "Gemini" },
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "custom", label: "Custom" },
];

function normalizeGroupProviderId(rawId: string): string {
  const lower = rawId.trim().toLowerCase();
  if (lower === "google" || lower === "gemini") {
    return "gemini";
  }
  if (lower === "custom" || lower.startsWith("custom-")) {
    return "custom";
  }
  return lower || "default";
}

function formatProviderLabel(id: string): string {
  switch (id) {
    case "gemini":
    case "google":
      return "Gemini";
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "custom":
      return "Custom";
    case "ollama":
      return "Ollama";
    case "openrouter":
      return "OpenRouter";
    default:
      return `${id.charAt(0).toUpperCase()}${id.slice(1)}`;
  }
}

function buildProviderGroups(
  models: TuiModelChoice[],
  explicitGroups?: ModelPickerProviderGroup[],
  showCanonicalProviders = false,
): ModelPickerProviderGroup[] {
  const map = new Map<string, ModelPickerProviderGroup>();

  const ensureGroup = (rawId: string, source?: string): ModelPickerProviderGroup => {
    const key = normalizeGroupProviderId(rawId);
    const existing = map.get(key);
    if (existing) {
      return existing;
    }
    const created: ModelPickerProviderGroup = {
      id: key,
      label: formatProviderLabel(key),
      source,
      models: [],
    };
    map.set(key, created);
    return created;
  };

  if (explicitGroups && explicitGroups.length > 0) {
    for (const explicit of explicitGroups) {
      if (explicit.models.length === 0) {
        continue;
      }
      const group = ensureGroup(explicit.id, explicit.source);
      const seenIds = new Set(group.models.map((m) => m.id));
      for (const m of explicit.models) {
        if (!seenIds.has(m.id)) {
          seenIds.add(m.id);
          group.models.push(m);
        }
      }
    }
  } else {
    for (const m of models) {
      const rawProvider = m.provider || splitModelRef(m.id).provider || "default";
      const group = ensureGroup(rawProvider, m.source);
      if (!group.models.some((existing) => existing.id === m.id)) {
        group.models.push(m);
      }
    }
  }

  if (!showCanonicalProviders) {
    return Array.from(map.values()).filter((g) => g.models.length > 0);
  }

  const ordered: ModelPickerProviderGroup[] = CANONICAL_PROVIDER_LIST.map((spec) => {
    const existing = map.get(spec.id);
    if (existing) {
      return { ...existing, label: spec.label };
    }
    return {
      id: spec.id,
      label: spec.label,
      models: [],
    };
  });

  for (const [key, group] of map.entries()) {
    if (!CANONICAL_PROVIDER_LIST.some((spec) => spec.id === key) && group.models.length > 0) {
      ordered.push(group);
    }
  }

  return ordered;
}

export const ModelPickerModal: React.FC<ModelPickerModalProps> = ({
  models,
  providerGroups: explicitGroups,
  showCanonicalProviders = false,
  currentModel = "not configured",
  currentSource,
  currentEffort = "off",
  onSelect,
  onConfigureProvider,
  onClose,
  isActive = true,
}) => {
  const [filter, setFilter] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [effort, setEffort] = useState<ReasoningEffort>(currentEffort);

  const normalizedModels = useMemo(() => {
    const seen = new Set<string>();
    const out: TuiModelChoice[] = [];
    for (const m of models) {
      const normalizedId = normalizeModelId(m.provider, m.id);
      if (!seen.has(normalizedId)) {
        seen.add(normalizedId);
        out.push({ ...m, id: normalizedId });
      }
    }
    return out;
  }, [models]);

  const groups = useMemo(
    () => buildProviderGroups(normalizedModels, explicitGroups, showCanonicalProviders),
    [normalizedModels, explicitGroups, showCanonicalProviders],
  );

  // Adaptive 1-step / 2-step flow: show provider step only when >1 provider is ready,
  // user hasn't picked one yet, and no type-to-filter query is active.
  const isProviderStep = groups.length > 1 && selectedProviderId === null && filter.trim() === "";

  const activeProviderModels = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (q) {
      return normalizedModels.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q) ||
          normalizeGroupProviderId(m.provider).includes(q),
      );
    }
    if (selectedProviderId) {
      return groups.find((g) => g.id === selectedProviderId)?.models ?? normalizedModels;
    }
    return groups[0]?.models ?? normalizedModels;
  }, [filter, normalizedModels, selectedProviderId, groups]);

  const providerRowCount = groups.length + (onConfigureProvider ? 1 : 0) + 1; // +Configure +Cancel
  const modelRowCount = activeProviderModels.length + (onConfigureProvider ? 1 : 0);
  const maxIndex = Math.max(0, (isProviderStep ? providerRowCount : modelRowCount) - 1);
  const safeIndex = Math.min(Math.max(0, selectedIndex), maxIndex);

  const trimmedCurrentModel = currentModel.trim();
  const isUnconfigured =
    !trimmedCurrentModel ||
    trimmedCurrentModel === "not configured" ||
    trimmedCurrentModel === "unconfigured";
  const displayCurrentModel = isUnconfigured ? "not configured" : trimmedCurrentModel;
  const resolvedSource = isUnconfigured
    ? currentSource
    : (currentSource ??
      normalizedModels.find((m) => m.id === trimmedCurrentModel)?.source ??
      splitModelRef(trimmedCurrentModel).provider);

  const activateModelRow = (idx: number, saveDefault: boolean) => {
    if (onConfigureProvider && idx === activeProviderModels.length) {
      onConfigureProvider(selectedProviderId ?? undefined);
      return;
    }
    const chosen = activeProviderModels[idx];
    if (chosen) {
      onSelect(chosen.id, effort, saveDefault);
    }
  };

  const activateProviderRow = (idx: number) => {
    if (idx < groups.length) {
      const group = groups[idx];
      if (group) {
        if (group.models.length === 0 && onConfigureProvider) {
          onConfigureProvider(group.id);
          return;
        }
        setSelectedProviderId(group.id);
        setSelectedIndex(0);
      }
      return;
    }
    if (onConfigureProvider && idx === groups.length) {
      onConfigureProvider();
      return;
    }
    onClose();
  };

  useInput(
    (input, key) => {
      if (key.escape) {
        if (!isProviderStep && filter.length > 0) {
          setFilter("");
          setSelectedIndex(0);
          return;
        }
        if (!isProviderStep && selectedProviderId !== null && groups.length > 1) {
          setSelectedProviderId(null);
          setSelectedIndex(0);
          return;
        }
        onClose();
        return;
      }

      if (key.upArrow) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
        return;
      }

      if (key.downArrow) {
        setSelectedIndex((prev) => Math.min(maxIndex, prev + 1));
        return;
      }

      if (key.leftArrow) {
        setEffort((prev) => cycleReasoningEffort(prev, "left"));
        return;
      }

      if (key.rightArrow) {
        setEffort((prev) => cycleReasoningEffort(prev, "right"));
        return;
      }

      if (key.return) {
        if (isProviderStep) {
          activateProviderRow(safeIndex);
        } else {
          activateModelRow(safeIndex, true);
        }
        return;
      }

      if (!isProviderStep && input === "s" && filter.length === 0) {
        activateModelRow(safeIndex, false);
        return;
      }

      // Number keys 1-9 jump/select directly when not filtering
      if (filter.length === 0 && /^[1-9]$/.test(input)) {
        const idx = Number(input) - 1;
        if (isProviderStep && idx <= maxIndex) {
          activateProviderRow(idx);
          return;
        }
        if (!isProviderStep && idx < activeProviderModels.length) {
          activateModelRow(idx, true);
          return;
        }
      }

      if (!isProviderStep) {
        if (key.backspace || key.delete) {
          setFilter((prev) => prev.slice(0, -1));
          setSelectedIndex(0);
          return;
        }
        if (input && !key.ctrl && !key.meta) {
          setFilter((prev) => prev + input);
          setSelectedIndex(0);
        }
      }
    },
    { isActive },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={inkPalette.accent}
      paddingX={1}
      paddingY={0}
      width={76}
    >
      {/* Header */}
      <Box justifyContent="space-between">
        <Text bold color={inkPalette.accent}>
          Model Selector
        </Text>
        <Text>
          <Text color={inkPalette.dim}>Current: </Text>
          <Text color={inkPalette.text}>{displayCurrentModel}</Text>
          {resolvedSource ? <Text color={inkPalette.dim}>{` · ${resolvedSource}`}</Text> : null}
        </Text>
      </Box>

      {/* Filter bar (model step) or Provider summary */}
      {!isProviderStep ? (
        <Box marginTop={0}>
          <Text color={inkPalette.dim}>Filter: </Text>
          <Text color={inkPalette.text}>{filter || "type to filter or press 1-9..."}</Text>
        </Box>
      ) : (
        <Box marginTop={0}>
          <Text color={inkPalette.dim}>Select an active provider (press 1-9 or Enter):</Text>
        </Box>
      )}

      {/* List */}
      <Box flexDirection="column" marginY={1}>
        {isProviderStep ? (
          <>
            {groups.map((group, idx) => {
              const isSelected = idx === safeIndex;
              const numLabel = showCanonicalProviders || idx >= 9 ? "" : `${idx + 1}. `;
              return (
                <Box key={group.id} justifyContent="space-between">
                  <Box>
                    <Text color={isSelected ? inkPalette.accent : inkPalette.dim}>
                      {isSelected ? "❯ " : "  "}
                      {numLabel}
                    </Text>
                    <Text bold={isSelected} color={isSelected ? inkPalette.text : inkPalette.dim}>
                      {group.label}
                    </Text>
                  </Box>
                  {group.models.length > 0 ? (
                    <Text color={inkPalette.accentSoft}>
                      {group.models.length} {group.models.length === 1 ? "model" : "models"}
                    </Text>
                  ) : (
                    <Text color={inkPalette.dim} dimColor>
                      setup needed
                    </Text>
                  )}
                </Box>
              );
            })}
            {onConfigureProvider && (
              <Box justifyContent="space-between" marginTop={groups.length > 0 ? 1 : 0}>
                <Text
                  bold={safeIndex === groups.length}
                  color={safeIndex === groups.length ? inkPalette.accent : inkPalette.dim}
                >
                  {safeIndex === groups.length ? "❯ " : "  "}Configure another provider...
                </Text>
              </Box>
            )}
            <Box>
              <Text
                bold={safeIndex === maxIndex}
                color={safeIndex === maxIndex ? inkPalette.text : inkPalette.dim}
              >
                {safeIndex === maxIndex ? "❯ " : "  "}Cancel
              </Text>
            </Box>
          </>
        ) : (
          <>
            {activeProviderModels.slice(0, 9).map((m, idx) => {
              const isSelected = idx === safeIndex;
              const isCurrent = normalizeModelId(m.provider, m.id) === currentModel;
              const numLabel = idx < 9 ? `${idx + 1}. ` : "   ";
              return (
                <Box key={m.id} justifyContent="space-between">
                  <Box>
                    <Text color={isSelected ? inkPalette.accent : inkPalette.dim}>
                      {isSelected ? "❯ " : "  "}
                      {numLabel}
                    </Text>
                    <Text bold={isSelected} color={isSelected ? inkPalette.text : inkPalette.dim}>
                      {m.id}
                    </Text>
                    {isCurrent && <Text color={inkPalette.success}> ✓</Text>}
                  </Box>
                  <Text color={inkPalette.dim}>{m.source ?? splitModelRef(m.id).provider}</Text>
                </Box>
              );
            })}
            {activeProviderModels.length === 0 && (
              <Text color={inkPalette.dim}>
                {filter
                  ? `No ready models match "${filter}".`
                  : "No active models detected. Configure a provider below or run `coreblow onboard`."}
              </Text>
            )}
            {onConfigureProvider && (
              <Box marginTop={1}>
                <Text
                  bold={safeIndex === activeProviderModels.length}
                  color={
                    safeIndex === activeProviderModels.length ? inkPalette.accent : inkPalette.dim
                  }
                >
                  {safeIndex === activeProviderModels.length ? "❯ " : "  "}Configure another
                  provider...
                </Text>
              </Box>
            )}
          </>
        )}
      </Box>

      {/* Inline Reasoning Effort Selector */}
      <Box flexDirection="column" borderStyle="single" borderTop borderColor={inkPalette.border}>
        <Box justifyContent="space-between">
          <Text color={inkPalette.dim}>
            Reasoning Effort:{" "}
            <Text bold color={inkPalette.accentSoft}>
              ◀ {effort} ▶
            </Text>
          </Text>
          <Text color={inkPalette.dim}>Left/Right</Text>
        </Box>
        <Text color={inkPalette.dim}>{EFFORT_IMPACT_NOTES[effort]}</Text>
      </Box>

      {/* Footer */}
      <Box marginTop={0}>
        <Text color={inkPalette.dim}>
          s to use this session only · Enter to save · Esc to cancel
        </Text>
      </Box>
    </Box>
  );
};
