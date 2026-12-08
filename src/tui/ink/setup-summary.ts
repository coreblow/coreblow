import type { ProviderSetupParams } from "../../cli/setup-state.js";
import { WIZARD_PROVIDERS } from "./first-run-wizard-data.js";

export interface FormatSetupCompletionSummaryOptions {
  color?: boolean;
  platform?: NodeJS.Platform;
}

function resolveProviderDisplayName(providerId: string): string {
  const matched = WIZARD_PROVIDERS.find((p) => p.id === providerId);
  return matched?.label ?? providerId;
}

function formatReasoningLabel(thinkingDefault?: ProviderSetupParams["thinkingDefault"]): string {
  if (!thinkingDefault) {
    return "kept current";
  }
  if (thinkingDefault === "off") {
    return "disabled";
  }
  return thinkingDefault;
}

/**
 * Formats the post-wizard completion summary printed after `coreblow setup` finishes.
 * Uses adaptive ANSI styling that remains legible on both light and dark terminals.
 */
export function formatSetupCompletionSummary(
  setup: ProviderSetupParams,
  opts: FormatSetupCompletionSummaryOptions = {},
): string {
  const useColor = opts.color ?? Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
  const platform = opts.platform ?? process.platform;

  const c = {
    reset: useColor ? "\x1b[0m" : "",
    bold: useColor ? "\x1b[1m" : "",
    dim: useColor ? "\x1b[2m" : "",
    green: useColor ? "\x1b[32m" : "",
    yellow: useColor ? "\x1b[33m" : "",
    cyan: useColor ? "\x1b[36m" : "",
  };

  const lines: string[] = [""];
  const isBlank = setup.provider === "blank";
  const providerLabel = resolveProviderDisplayName(setup.provider);
  const modelDisplay = setup.model?.trim() || "default";
  const workspaceMode = (setup.mode ?? "pro").toUpperCase();
  const terminalTheme = (setup.theme ?? "auto").toUpperCase();
  const securityPreset = (setup.securityPreset ?? "coding-safe").toUpperCase();

  if (isBlank) {
    lines.push("Configuration saved with Blank Slate defaults.");
  } else {
    if (setup.baseUrl) {
      lines.push(`Endpoint: ${setup.baseUrl}`);
    }
    if (Array.isArray(setup.discoveredModels) && setup.discoveredModels.length > 0) {
      lines.push(
        `${c.dim}Synced ${setup.discoveredModels.length} live model(s) from ${providerLabel}${c.reset}`,
      );
    }
    lines.push(`Default model set to: ${c.bold}${modelDisplay}${c.reset} (via ${providerLabel})`);
    lines.push(`Reasoning effort set to: ${formatReasoningLabel(setup.thinkingDefault)}`);
  }

  lines.push(`${c.green}✓ Applied recommended defaults:${c.reset}`);
  lines.push(`${c.dim}    Workspace mode: ${workspaceMode}${c.reset}`);
  lines.push(`${c.dim}    Terminal theme: ${terminalTheme}${c.reset}`);
  lines.push(`${c.dim}    Security preset: ${securityPreset}${c.reset}`);
  lines.push(`${c.dim}    Run \`coreblow setup\` later to customize.${c.reset}`);
  lines.push("");

  if (isBlank) {
    lines.push(`${c.green}${c.bold}✓ CoreBlow is ready.${c.reset} ${c.dim}(Blank Slate)${c.reset}`);
  } else {
    lines.push(`${c.green}${c.bold}✓ CoreBlow is ready.${c.reset} ${c.green}Model: ${modelDisplay}${c.reset}`);
  }
  lines.push("");

  lines.push(`  ${c.cyan}${c.bold}When you want more:${c.reset}`);
  const commands: ReadonlyArray<[string, string]> = [
    ["coreblow model", "switch model or provider (your own key, local models, custom URL)"],
    ["coreblow channels", "chat from Telegram, Discord, Slack, WhatsApp, and more"],
    ["coreblow gateway", "manage the CoreBlow daemon & messaging gateway"],
    ["coreblow desktop", "open the CoreBlow Studio desktop app"],
    ["coreblow doctor", "run system health & configuration diagnostics"],
    ["coreblow setup", "re-run the full wizard any time"],
  ];
  for (const [cmd, desc] of commands) {
    lines.push(`    ${c.yellow}${cmd.padEnd(20, " ")}${c.reset}${desc}`);
  }

  if (platform === "darwin") {
    lines.push("");
    lines.push(`${c.dim}  macOS tip: silence folder permission prompts with one switch —${c.reset}`);
    lines.push(
      `${c.dim}  System Settings -> Privacy & Security -> Full Disk Access -> enable${c.reset}`,
    );
    lines.push(
      `${c.dim}  your terminal (and CoreBlow Studio if you use Desktop), or run:${c.reset}`,
    );
    lines.push(
      `${c.dim}      open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"${c.reset}`,
    );
    lines.push(
      `${c.dim}  The grant is permanent — it survives every CoreBlow update.${c.reset}`,
    );
  }

  lines.push("");
  lines.push(`  Start chatting:  ${c.green}${c.bold}coreblow${c.reset}`);
  lines.push("");

  return lines.join("\n");
}
