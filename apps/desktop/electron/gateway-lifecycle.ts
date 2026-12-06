export interface GatewayRestartResult {
  ok: boolean;
  managedByDesktop: boolean;
  message: string;
}

export interface GatewayRestartDeps {
  isManagedByDesktop: () => boolean;
  hasManagedProcess: () => boolean;
  killManagedProcess: () => void;
  clearManagedProcess: () => void;
  ensureGatewayDaemon: () => Promise<boolean>;
  probeGatewayHealth: () => Promise<boolean>;
  runCliGatewayRestart: () => Promise<boolean>;
  onOnlineChanged?: (online: boolean) => void;
  notifyUser?: (result: GatewayRestartResult) => void;
  delayMs?: (ms: number) => Promise<void>;
}

export const EXTERNAL_GATEWAY_RESTART_GUIDANCE =
  "Gateway is managed externally — run `coreblow gateway restart` or stop the external daemon first.";

/**
 * Restarts the CoreBlow Gateway cleanly, handling both desktop-managed child
 * processes and externally started CLI/service daemons with structured feedback.
 */
export async function restartGatewayWithLifecycle(
  deps: GatewayRestartDeps,
): Promise<GatewayRestartResult> {
  const wait = deps.delayMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  if (deps.isManagedByDesktop() && deps.hasManagedProcess()) {
    try {
      deps.killManagedProcess();
    } catch {
      // Ignore stop errors before restart
    }
    deps.clearManagedProcess();
    await wait(400);

    const ok = await deps.ensureGatewayDaemon();
    deps.onOnlineChanged?.(ok);
    const result: GatewayRestartResult = {
      ok,
      managedByDesktop: true,
      message: ok ? "CoreBlow Gateway restarted." : "Failed to restart CoreBlow Gateway.",
    };
    deps.notifyUser?.(result);
    return result;
  }

  const wasOnline = await deps.probeGatewayHealth();
  if (!wasOnline) {
    const ok = await deps.ensureGatewayDaemon();
    deps.onOnlineChanged?.(ok);
    const result: GatewayRestartResult = {
      ok,
      managedByDesktop: ok,
      message: ok ? "CoreBlow Gateway started." : "Failed to start CoreBlow Gateway.",
    };
    deps.notifyUser?.(result);
    return result;
  }

  // External daemon is already running: delegate to CoreBlow CLI `gateway restart`
  const cliRestarted = await deps.runCliGatewayRestart().catch(() => false);
  if (cliRestarted) {
    const online = await deps.probeGatewayHealth();
    deps.onOnlineChanged?.(online);
    if (online) {
      const result: GatewayRestartResult = {
        ok: true,
        managedByDesktop: false,
        message: "External Gateway restarted via CoreBlow CLI.",
      };
      deps.notifyUser?.(result);
      return result;
    }
  }

  deps.onOnlineChanged?.(await deps.probeGatewayHealth());
  const result: GatewayRestartResult = {
    ok: false,
    managedByDesktop: false,
    message: EXTERNAL_GATEWAY_RESTART_GUIDANCE,
  };
  deps.notifyUser?.(result);
  return result;
}
