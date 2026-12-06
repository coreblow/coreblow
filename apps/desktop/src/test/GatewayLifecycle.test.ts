import { describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_GATEWAY_RESTART_GUIDANCE,
  restartGatewayWithLifecycle,
  type GatewayRestartResult,
} from "../../electron/gateway-lifecycle";

describe("Gateway restart lifecycle", () => {
  it("kills and restarts desktop-managed Gateway process cleanly", async () => {
    const killManagedProcess = vi.fn();
    const clearManagedProcess = vi.fn();
    const ensureGatewayDaemon = vi.fn().mockResolvedValue(true);
    const runCliGatewayRestart = vi.fn();
    const onOnlineChanged = vi.fn();
    const notifyUser = vi.fn();

    const result: GatewayRestartResult = await restartGatewayWithLifecycle({
      isManagedByDesktop: () => true,
      hasManagedProcess: () => true,
      killManagedProcess,
      clearManagedProcess,
      ensureGatewayDaemon,
      probeGatewayHealth: vi.fn().mockResolvedValue(true),
      runCliGatewayRestart,
      onOnlineChanged,
      notifyUser,
      delayMs: async () => {},
    });

    expect(killManagedProcess).toHaveBeenCalledTimes(1);
    expect(clearManagedProcess).toHaveBeenCalledTimes(1);
    expect(ensureGatewayDaemon).toHaveBeenCalledTimes(1);
    expect(runCliGatewayRestart).not.toHaveBeenCalled();
    expect(onOnlineChanged).toHaveBeenCalledWith(true);
    expect(result).toEqual({
      ok: true,
      managedByDesktop: true,
      message: "CoreBlow Gateway restarted.",
    });
    expect(notifyUser).toHaveBeenCalledWith(result);
  });

  it("delegates restart to CoreBlow CLI for externally-managed Gateway when available", async () => {
    const runCliGatewayRestart = vi.fn().mockResolvedValue(true);
    const probeGatewayHealth = vi.fn().mockResolvedValue(true);
    const onOnlineChanged = vi.fn();
    const notifyUser = vi.fn();

    const result = await restartGatewayWithLifecycle({
      isManagedByDesktop: () => false,
      hasManagedProcess: () => false,
      killManagedProcess: vi.fn(),
      clearManagedProcess: vi.fn(),
      ensureGatewayDaemon: vi.fn(),
      probeGatewayHealth,
      runCliGatewayRestart,
      onOnlineChanged,
      notifyUser,
      delayMs: async () => {},
    });

    expect(runCliGatewayRestart).toHaveBeenCalledTimes(1);
    expect(onOnlineChanged).toHaveBeenCalledWith(true);
    expect(result).toEqual({
      ok: true,
      managedByDesktop: false,
      message: "External Gateway restarted via CoreBlow CLI.",
    });
    expect(notifyUser).toHaveBeenCalledWith(result);
  });

  it("notifies user with actionable guidance when externally-managed Gateway cannot be restarted via CLI", async () => {
    const runCliGatewayRestart = vi.fn().mockResolvedValue(false);
    const probeGatewayHealth = vi.fn().mockResolvedValue(true);
    const notifyUser = vi.fn();

    const result = await restartGatewayWithLifecycle({
      isManagedByDesktop: () => false,
      hasManagedProcess: () => false,
      killManagedProcess: vi.fn(),
      clearManagedProcess: vi.fn(),
      ensureGatewayDaemon: vi.fn(),
      probeGatewayHealth,
      runCliGatewayRestart,
      onOnlineChanged: vi.fn(),
      notifyUser,
      delayMs: async () => {},
    });

    expect(runCliGatewayRestart).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: false,
      managedByDesktop: false,
      message: EXTERNAL_GATEWAY_RESTART_GUIDANCE,
    });
    expect(notifyUser).toHaveBeenCalledWith(result);
  });
});
