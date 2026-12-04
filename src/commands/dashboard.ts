import { readConfigFileSnapshot, resolveGatewayPort } from "../config/config.js";
import type { CoreBlowConfig } from "../config/types.js";
import { readGatewayTokenEnv } from "../gateway/credentials.js";
import { resolveConfiguredSecretInputWithFallback } from "../gateway/resolve-configured-secret-input-string.js";
import { openUrlPrivately } from "../infra/browser-handoff.js";
import { copyToClipboard } from "../infra/clipboard.js";
import { issueDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import {
  detectBrowserOpenSupport,
  formatControlUiSshHint,
  resolveControlUiLinks,
} from "./onboard-helpers.js";

type DashboardOptions = {
  noOpen?: boolean;
};

const CONTROL_UI_HTTP_PROBE_TIMEOUT_MS = 1_200;

export async function probeControlUiHttpReady(
  httpUrl: string,
  timeoutMs = CONTROL_UI_HTTP_PROBE_TIMEOUT_MS,
): Promise<{ ready: boolean; reason?: string }> {
  if (typeof fetch !== "function") {
    return { ready: true };
  }
  const probeUrl = new URL(httpUrl);
  probeUrl.search = "";
  probeUrl.hash = "";
  try {
    let response = await fetch(probeUrl.toString(), {
      method: "HEAD",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 405) {
      response = await fetch(probeUrl.toString(), {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
    if (response.ok) {
      return { ready: true };
    }
    return { ready: false, reason: `HTTP ${response.status}` };
  } catch (err) {
    return {
      ready: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function resolveDashboardToken(
  cfg: CoreBlowConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  token?: string;
  source?: "config" | "env" | "secretRef";
  unresolvedRefReason?: string;
  tokenSecretRefConfigured: boolean;
}> {
  const resolved = await resolveConfiguredSecretInputWithFallback({
    config: cfg,
    env,
    value: cfg.gateway?.auth?.token,
    path: "gateway.auth.token",
    readFallback: () => readGatewayTokenEnv(env),
  });
  return {
    token: resolved.value,
    source:
      resolved.source === "config"
        ? "config"
        : resolved.source === "secretRef"
          ? "secretRef"
          : resolved.source === "fallback"
            ? "env"
            : undefined,
    unresolvedRefReason: resolved.unresolvedRefReason,
    tokenSecretRefConfigured: resolved.secretRefConfigured,
  };
}

export async function dashboardCommand(
  runtime: RuntimeEnv = defaultRuntime,
  options: DashboardOptions = {},
) {
  const snapshot = await readConfigFileSnapshot();
  const cfg = snapshot.valid ? snapshot.config : {};
  const port = resolveGatewayPort(cfg);
  const bind = cfg.gateway?.bind ?? "loopback";
  const basePath = cfg.gateway?.controlUi?.basePath;
  const customBindHost = cfg.gateway?.customBindHost;
  const resolvedToken = await resolveDashboardToken(cfg, process.env);
  const token = resolvedToken.token ?? "";

  // LAN URLs fail secure-context checks in browsers.
  // Coerce only lan->loopback and preserve other bind modes.
  const links = resolveControlUiLinks({
    port,
    bind: bind === "lan" ? "loopback" : bind,
    customBindHost,
    basePath,
  });

  if (!options.noOpen && !process.env.VITEST) {
    const httpProbe = await probeControlUiHttpReady(links.httpUrl);
    if (!httpProbe.ready) {
      runtime.log(
        `Warning: Gateway HTTP endpoint is not ready at ${links.httpUrl} (${httpProbe.reason ?? "unreachable"}). Start it with \`coreblow gateway\` if the page fails to load.`,
      );
    }
  }

  // Avoid auto-issuing handoff credentials when gateway.auth.token relies on an external SecretRef.
  const allowBootstrapHandoff =
    !resolvedToken.tokenSecretRefConfigured && !resolvedToken.unresolvedRefReason;

  let dashboardUrl = links.httpUrl;
  let issuedBootstrapToken: string | undefined;
  if (allowBootstrapHandoff) {
    try {
      const issued = await issueDeviceBootstrapToken({
        roles: ["operator"],
        scopes: ["operator.admin"],
      });
      issuedBootstrapToken = issued.token;
      dashboardUrl = `${links.httpUrl}#bootstrapToken=${encodeURIComponent(issued.token)}&gatewayUrl=${encodeURIComponent(links.wsUrl)}`;
    } catch {
      if (token.length > 0) {
        dashboardUrl = `${links.httpUrl}#token=${encodeURIComponent(token)}`;
      }
    }
  }

  runtime.log(`Dashboard URL: ${dashboardUrl}`);
  if (resolvedToken.tokenSecretRefConfigured && token) {
    runtime.log(
      "Token auto-auth is disabled for SecretRef-managed gateway.auth.token; use your external token source if prompted.",
    );
  }
  if (resolvedToken.unresolvedRefReason) {
    runtime.log(`Token auto-auth unavailable: ${resolvedToken.unresolvedRefReason}`);
    runtime.log(
      "Set COREBLOW_GATEWAY_TOKEN in this shell or resolve your secret provider, then rerun `coreblow dashboard`.",
    );
  }

  const copied = await copyToClipboard(dashboardUrl).catch(() => false);
  runtime.log(copied ? "Copied to clipboard." : "Copy to clipboard unavailable.");

  let opened = false;
  let hint: string | undefined;
  if (!options.noOpen) {
    const browserSupport = await detectBrowserOpenSupport();
    if (browserSupport.ok) {
      const handoff = await openUrlPrivately(dashboardUrl);
      opened = handoff.opened;
    }
    if (!opened) {
      hint = formatControlUiSshHint({
        port,
        basePath,
        token: allowBootstrapHandoff && !issuedBootstrapToken ? token || undefined : undefined,
      });
    }
  } else {
    hint = "Browser launch disabled (--no-open). Use the URL above.";
  }

  if (opened) {
    runtime.log("Opened in your browser. Keep that tab to control CoreBlow.");
  } else if (hint) {
    runtime.log(hint);
  }
}
