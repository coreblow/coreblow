import { render } from "ink";
import React from "react";
import type { ProviderSetupParams } from "../../cli/setup-state.js";
import { setLoggerOverride, type LoggerSettings } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import { FirstRunWizard } from "./FirstRunWizard.js";

export type InteractiveSetupWizardOutcome =
  | { action: "completed"; setup: ProviderSetupParams }
  | { action: "cancelled" };

export interface RunInteractiveSetupWizardParams {
  initialProviderId?: string;
}

export async function runInteractiveSetupWizard(
  params: RunInteractiveSetupWizardParams = {},
): Promise<InteractiveSetupWizardOutcome> {
  const previousLoggerOverride = loggingState.overrideSettings as LoggerSettings | null;
  setLoggerOverride({
    ...previousLoggerOverride,
    consoleLevel: "silent",
  });

  return await new Promise<InteractiveSetupWizardOutcome>((resolve) => {
    let settled = false;
    let instance: ReturnType<typeof render>;

    const done = (outcome: InteractiveSetupWizardOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      instance.unmount();
      setLoggerOverride(previousLoggerOverride);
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
      <FirstRunWizard
        initialProviderId={params.initialProviderId}
        onComplete={(setup) => done({ action: "completed", setup })}
        onCancel={() => done({ action: "cancelled" })}
      />,
      {
        exitOnCtrlC: true,
      },
    );
  });
}
