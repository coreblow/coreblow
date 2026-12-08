import React from "react";
import { render } from "ink";
import { CoreBlowApp } from "./CoreBlowApp.js";
import { resolveTuiBackend, type TuiBackend } from "../tui-backend.js";
import type { TuiOptions } from "../tui-types.js";
import { isProviderConfigured } from "../../cli/setup-state.js";
import { setLoggerOverride, type LoggerSettings } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";

export async function runInkTui(opts: TuiOptions): Promise<void> {
  // Silence subsystem console output while Ink owns the interactive TTY so raw
  // diagnostic lines (e.g. [agent/embedded]) never corrupt the terminal frame.
  // File logging continues unaffected.
  const previousLoggerOverride = loggingState.overrideSettings as LoggerSettings | null;
  setLoggerOverride({
    ...previousLoggerOverride,
    consoleLevel: "silent",
  });

  if (process.stdout.isTTY && !process.env.VITEST) {
    process.stdout.write("\x1b[2J\x1b[H");
  }

  let backend: TuiBackend | undefined;
  try {
    backend = opts.backend ?? (await resolveTuiBackend(opts));
    backend.start();

    const needsSetup = !isProviderConfigured();

    const app = render(
      <CoreBlowApp backend={backend} opts={opts} needsSetup={needsSetup} />,
      {
        exitOnCtrlC: false,
      },
    );

    await app.waitUntilExit();
  } finally {
    backend?.stop();
    setLoggerOverride(previousLoggerOverride);
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore TTY teardown errors on already-closed streams
      }
    }
    try {
      process.stdin.pause();
    } catch {
      // Ignore stdin pause errors during exit
    }
  }
  if (!process.env.VITEST) {
    process.exit(0);
  }
}
