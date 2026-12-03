import { Box, Text, render } from "ink";
import React, { useState } from "react";
import type { LiveModelDiscoveryResult } from "../../agents/live-model-discovery.js";
import { saveDefaultModelConfig } from "../../cli/setup-state.js";
import { normalizeModelId, splitModelRef, type ReasoningEffort } from "./model-picker-utils.js";
import { ModelPickerModal } from "./ModelPickerModal.js";
import { inkPalette } from "./theme.js";

export type InteractiveModelPickerOutcome =
  | { action: "selected"; modelId: string; effort: ReasoningEffort; saveDefault: boolean }
  | { action: "configure"; providerId?: string }
  | { action: "cancelled" };

export interface RunInteractiveModelPickerParams {
  discovery: LiveModelDiscoveryResult;
  currentModel: string;
  currentSource?: string;
  currentEffort?: ReasoningEffort;
  showCanonicalProviders?: boolean;
}

export const StandaloneModelPicker: React.FC<
  RunInteractiveModelPickerParams & {
    onOutcome: (outcome: InteractiveModelPickerOutcome) => void;
  }
> = ({
  discovery,
  currentModel,
  currentSource,
  currentEffort,
  showCanonicalProviders = true,
  onOutcome,
}) => {
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  return (
    <Box flexDirection="column">
      {saveError && (
        <Box marginBottom={1}>
          <Text color={inkPalette.error}>Failed to save default model: {saveError}</Text>
        </Box>
      )}
      <ModelPickerModal
        models={discovery.models}
        providerGroups={discovery.providers}
        showCanonicalProviders={showCanonicalProviders}
        currentModel={currentModel}
        currentSource={currentSource}
        currentEffort={currentEffort ?? "off"}
        isActive={!isSaving}
        onSelect={(modelId, effort, saveDefault) => {
          if (isSaving) {
            return;
          }
          const nextProvider = splitModelRef(modelId).provider;
          const normalized = normalizeModelId(nextProvider, modelId);

          if (!saveDefault) {
            onOutcome({ action: "selected", modelId: normalized, effort, saveDefault });
            return;
          }

          setIsSaving(true);
          setSaveError(null);
          void saveDefaultModelConfig({ model: normalized })
            .then(() => {
              onOutcome({ action: "selected", modelId: normalized, effort, saveDefault });
            })
            .catch((err) => {
              setIsSaving(false);
              setSaveError(err instanceof Error ? err.message : String(err));
            });
        }}
        onConfigureProvider={(providerId) =>
          onOutcome(providerId ? { action: "configure", providerId } : { action: "configure" })
        }
        onClose={() => {
          if (!isSaving) {
            onOutcome({ action: "cancelled" });
          }
        }}
      />
    </Box>
  );
};

export async function runInteractiveModelPicker(
  params: RunInteractiveModelPickerParams,
): Promise<InteractiveModelPickerOutcome> {
  return await new Promise<InteractiveModelPickerOutcome>((resolve) => {
    let settled = false;
    let instance: ReturnType<typeof render>;

    const done = (outcome: InteractiveModelPickerOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      instance.unmount();
      // Ink calls stdin.unref() during unmount; re-ref when handing off to
      // subsequent prompts (e.g. onboard) or TUI so Node does not exit mid-prompt.
      if (
        outcome.action !== "cancelled" &&
        process.stdin.isTTY &&
        typeof process.stdin.ref === "function"
      ) {
        process.stdin.ref();
      }
      resolve(outcome);
    };

    instance = render(<StandaloneModelPicker {...params} onOutcome={done} />, {
      exitOnCtrlC: true,
    });
  });
}
