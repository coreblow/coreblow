import React from "react";
import { render } from "ink";
import type { LiveModelDiscoveryResult } from "../../agents/live-model-discovery.js";
import { writeConfigFile } from "../../config/config-io.js";
import { loadConfig } from "../../config/config.js";
import { cleanupStaleProviderConfig, normalizeModelId, splitModelRef, type ReasoningEffort } from "./model-picker-utils.js";
import { ModelPickerModal } from "./ModelPickerModal.js";

export type InteractiveModelPickerOutcome =
  | { action: "selected"; modelId: string; effort: ReasoningEffort; saveDefault: boolean }
  | { action: "configure" }
  | { action: "cancelled" };

export async function runInteractiveModelPicker(params: {
  discovery: LiveModelDiscoveryResult;
  currentModel: string;
  currentSource?: string;
  currentEffort?: ReasoningEffort;
}): Promise<InteractiveModelPickerOutcome> {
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

    instance = render(
      <ModelPickerModal
        models={params.discovery.models}
        providerGroups={params.discovery.providers}
        currentModel={params.currentModel}
        currentSource={params.currentSource}
        currentEffort={params.currentEffort ?? "off"}
        onSelect={(modelId, effort, saveDefault) => {
          const isUnconfiguredCurrent =
            !params.currentModel ||
            params.currentModel === "not configured" ||
            params.currentModel === "unconfigured";
          const prevProvider = isUnconfiguredCurrent ? "" : splitModelRef(params.currentModel).provider;
          const nextProvider = splitModelRef(modelId).provider;
          const normalized = normalizeModelId(nextProvider, modelId);

          if (saveDefault) {
            const updatedCfg = cleanupStaleProviderConfig(
              prevProvider,
              nextProvider,
              loadConfig(),
            );
            if (!updatedCfg.agents) {
              updatedCfg.agents = {};
            }
            if (!updatedCfg.agents.defaults) {
              updatedCfg.agents.defaults = {};
            }
            updatedCfg.agents.defaults.model = { primary: normalized };
            void writeConfigFile(updatedCfg);
          }

          done({ action: "selected", modelId: normalized, effort, saveDefault });
        }}
        onConfigureProvider={() => done({ action: "configure" })}
        onClose={() => done({ action: "cancelled" })}
      />,
      { exitOnCtrlC: true },
    );
  });
}
