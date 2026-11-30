import React from "react";
import { render } from "ink";
import { CoreBlowApp } from "./CoreBlowApp.js";
import { resolveTuiBackend, type TuiBackend } from "../tui-backend.js";
import type { TuiOptions } from "../tui-types.js";
import { isProviderConfigured } from "../../cli/setup-state.js";

export async function runInkTui(opts: TuiOptions): Promise<void> {
  const backend: TuiBackend = opts.backend ?? (await resolveTuiBackend(opts));
  backend.start();

  const needsSetup = !isProviderConfigured();

  const app = render(
    <CoreBlowApp backend={backend} opts={opts} needsSetup={needsSetup} />,
    {
      exitOnCtrlC: false,
    },
  );

  try {
    await app.waitUntilExit();
  } finally {
    backend.stop();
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
