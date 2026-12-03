import { execFileSync } from "node:child_process";
import net from "node:net";
import os from "node:os";
import process from "node:process";
import { loadConfig, type CoreBlowConfig } from "../config/config.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { DEFAULT_GATEWAY_PORT, resolveGatewayPort } from "../config/paths.js";
import {
  ansiBg,
  ansiFg,
  COREBLOW_BRAND_SWATCHES,
  COREBLOW_SPIRAL_PALETTE,
  detectAnsiColorMode,
  renderSpiralAnsiLines,
  SPIRAL_DIMENSIONS,
  type AnsiColorMode,
  type SpiralSize,
} from "../tui/ink/coreblow-spiral.js";
import { VERSION } from "../version.js";

export interface CoreBlowFetchInfo {
  os: string;
  host: string;
  version: string;
  runtime: string;
  model: string;
  agents: string;
  providers: string;
  memory: string;
  status: string;
  gatewayOnline: boolean;
}

const ENV_PROVIDER_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["ANTHROPIC_API_KEY", "Anthropic"],
  ["OPENAI_API_KEY", "OpenAI"],
  ["GEMINI_API_KEY", "Gemini"],
  ["GOOGLE_API_KEY", "Google"],
  ["GROQ_API_KEY", "Groq"],
  ["OPENROUTER_API_KEY", "OpenRouter"],
  ["MISTRAL_API_KEY", "Mistral"],
  ["XAI_API_KEY", "xAI"],
  ["DEEPSEEK_API_KEY", "DeepSeek"],
  ["DASHSCOPE_API_KEY", "Qwen"],
  ["OLLAMA_HOST", "Ollama"],
];

function formatOsSummary(): string {
  const arch = process.arch;
  if (process.platform === "darwin") {
    try {
      const prodVer = execFileSync("sw_vers", ["-productVersion"], {
        encoding: "utf8",
        timeout: 400,
      }).trim();
      if (prodVer) {
        return `macOS ${prodVer} (${arch})`;
      }
    } catch {}
    return `macOS (${arch})`;
  }
  return `${os.type()} ${os.release()} (${arch})`;
}

function formatHostSummary(): string {
  if (process.platform === "darwin") {
    try {
      const model = execFileSync("sysctl", ["-n", "hw.model"], {
        encoding: "utf8",
        timeout: 400,
      }).trim();
      if (model) {
        return model;
      }
    } catch {}
  }
  return os.hostname() || "local";
}

function collectConfiguredProviders(
  cfg: CoreBlowConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const names = new Set<string>();
  const cfgProviders = cfg.models?.providers;
  if (cfgProviders && typeof cfgProviders === "object") {
    for (const id of Object.keys(cfgProviders)) {
      if (id.trim()) {
        names.add(id.trim());
      }
    }
  }
  for (const [envKey, label] of ENV_PROVIDER_KEYS) {
    if (env[envKey]?.trim()) {
      names.add(label);
    }
  }
  if (names.size === 0) {
    return "none configured";
  }
  const list = Array.from(names);
  return list.length > 4 ? `${list.slice(0, 4).join(", ")} (+${list.length - 4})` : list.join(", ");
}

async function probeGatewayPort(port: number, timeoutMs = 150): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(ok);
      }
    };
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function isValidTcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Resolves the Gateway TCP port for `coreblow --fetch`, honoring
 * `COREBLOW_GATEWAY_PORT` (1-65535) ahead of `cfg.gateway.port` and 19496.
 */
export function resolveFetchGatewayPort(
  cfg?: CoreBlowConfig,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const resolved = resolveGatewayPort(cfg, env);
  if (isValidTcpPort(resolved)) {
    return resolved;
  }
  const cfgPort = cfg?.gateway?.port;
  return typeof cfgPort === "number" && isValidTcpPort(cfgPort) ? cfgPort : DEFAULT_GATEWAY_PORT;
}

export async function collectCoreBlowFetchInfo(params?: {
  cfg?: CoreBlowConfig;
  env?: NodeJS.ProcessEnv;
  probeGateway?: boolean;
}): Promise<CoreBlowFetchInfo> {
  const env = params?.env ?? process.env;
  let cfg = params?.cfg;
  if (!cfg) {
    try {
      cfg = loadConfig();
    } catch {
      cfg = {};
    }
  }

  const configuredPrimary =
    resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)?.trim() ?? "";
  const agentCount =
    Array.isArray(cfg.agents?.list) && cfg.agents.list.length > 0 ? cfg.agents.list.length : 1;
  const memorySlot = cfg.plugins?.slots?.memory;
  const memoryLabel =
    memorySlot === "none" ? "disabled" : `SQLite (${memorySlot ?? "memory-core"})`;
  const gatewayPort = resolveFetchGatewayPort(cfg, env);
  const gatewayOnline =
    params?.probeGateway === false ? false : await probeGatewayPort(gatewayPort);

  return {
    os: formatOsSummary(),
    host: formatHostSummary(),
    version: `v${VERSION}`,
    runtime: "CoreFlow AI Gateway",
    model: configuredPrimary || "not configured",
    agents: `${agentCount} (configured)`,
    providers: collectConfiguredProviders(cfg, env),
    memory: memoryLabel,
    status: gatewayOnline ? `Gateway Online (:${gatewayPort})` : "Local (Gateway offline)",
    gatewayOnline,
  };
}

function formatSwatches(mode: AnsiColorMode): string {
  if (mode === "none") {
    return COREBLOW_BRAND_SWATCHES.map((s) => s.mono.repeat(3)).join(" ");
  }
  return COREBLOW_BRAND_SWATCHES.map((s) => `${ansiBg(s, mode)}   \x1b[0m`).join("");
}

function selectFetchSpiralSize(columns: number, requested?: SpiralSize): SpiralSize {
  if (requested) {
    return requested;
  }
  return columns >= 84 ? "md" : "sm";
}

export function formatCoreBlowFetch(
  info: CoreBlowFetchInfo,
  opts?: {
    colorMode?: AnsiColorMode;
    columns?: number;
    size?: SpiralSize;
  },
): string {
  const mode = opts?.colorMode ?? detectAnsiColorMode();
  const columns = opts?.columns ?? process.stdout.columns ?? 100;
  const spiralSize = selectFetchSpiralSize(columns, opts?.size);
  const spiralLines = renderSpiralAnsiLines({ colorMode: mode, size: spiralSize });

  const orange = ansiFg(COREBLOW_SPIRAL_PALETTE.C, mode);
  const ivory = ansiFg(COREBLOW_SPIRAL_PALETTE.F, mode);
  const muted = ansiFg(COREBLOW_SPIRAL_PALETTE.H, mode);
  const green = mode === "none" ? "" : mode === "256" ? "\x1b[38;5;46m" : "\x1b[38;2;34;197;94m";
  const bold = mode === "none" ? "" : "\x1b[1m";
  const reset = mode === "none" ? "" : "\x1b[0m";

  const field = (label: string, value: string) =>
    `${bold}${orange}${label.padEnd(10)}${reset}${muted}:${reset} ${ivory}${value}${reset}`;

  const statusDot = info.gatewayOnline ? `${green}●${reset}` : `${muted}○${reset}`;
  const infoLines = [
    `${bold}${orange}coreblow${reset}${muted}@${reset}${bold}${ivory}runtime${reset}`,
    `${muted}${"─".repeat(38)}${reset}`,
    field("OS", info.os),
    field("HOST", info.host),
    field("COREBLOW", info.version),
    field("RUNTIME", info.runtime),
    field("MODEL", info.model),
    field("AGENTS", info.agents),
    field("PROVIDERS", info.providers),
    field("MEMORY", info.memory),
    `${bold}${orange}${"STATUS".padEnd(10)}${reset}${muted}:${reset} ${statusDot} ${ivory}${info.status}${reset}`,
    "",
    formatSwatches(mode),
  ];

  if (columns < 72) {
    return ["", ...spiralLines, "", ...infoLines, ""].join("\n");
  }

  const divider = `${orange}│${reset}`;
  const totalRows = Math.max(spiralLines.length, infoLines.length);
  const blankLogo = "\u2800".repeat(SPIRAL_DIMENSIONS[spiralSize].width);
  const combined: string[] = [""];

  for (let i = 0; i < totalRows; i += 1) {
    const left = spiralLines[i] ?? blankLogo;
    const right = infoLines[i] ?? "";
    combined.push(`  ${left}  ${divider}  ${right}`);
  }
  combined.push("");

  return combined.join("\n");
}

export async function runFetchCommand(opts?: { json?: boolean }): Promise<void> {
  const info = await collectCoreBlowFetchInfo();
  if (opts?.json) {
    process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${formatCoreBlowFetch(info)}\n`);
}
