import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  requestEmbeddedExecApproval,
  setEmbeddedExecApprovalHandler,
} from "../infra/embedded-exec-approval.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import * as execApprovals from "../infra/exec-approvals.js";

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
}));

describe("embedded exec approval queue and gateway-host fallback", () => {
  const originalEnv = { ...process.env };
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-embedded-exec-"));
    process.env.COREBLOW_STATE_DIR = tempDir;
    setEmbeddedMode(false);
    setEmbeddedExecApprovalHandler(null);
  });

  afterEach(() => {
    setEmbeddedExecApprovalHandler(null);
    setEmbeddedMode(false);
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it("serializes concurrent requestEmbeddedExecApproval calls in strict FIFO order", async () => {
    const timeline: string[] = [];
    let releaseFirst!: () => void;

    setEmbeddedExecApprovalHandler(async (req) => {
      timeline.push(`start:${req.command}`);
      if (req.command === "cmd-1") {
        await new Promise<void>((res) => {
          releaseFirst = res;
        });
      }
      timeline.push(`end:${req.command}`);
      return "allow_once";
    });

    const firstPromise = requestEmbeddedExecApproval({
      tool: "exec",
      command: "cmd-1",
      workdir: tempDir,
    });
    const secondPromise = requestEmbeddedExecApproval({
      tool: "exec",
      command: "cmd-2",
      workdir: tempDir,
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(timeline).toEqual(["start:cmd-1"]);

    releaseFirst();
    const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);

    expect(firstRes).toEqual({ handled: true, decision: "allow_once" });
    expect(secondRes).toEqual({ handled: true, decision: "allow_once" });
    expect(timeline).toEqual(["start:cmd-1", "end:cmd-1", "start:cmd-2", "end:cmd-2"]);
  });

  it("routes gateway-host exec approvals through local embedded UI without WebSocket, enforcing allow_always security gates", async () => {
    setEmbeddedMode(true);
    const { callGatewayTool } = await import("./tools/gateway.js");
    const { processGatewayAllowlist } = await import("./bash-tools.exec-host-gateway.js");
    const addAllowlistSpy = vi.spyOn(execApprovals, "addAllowlistEntry");

    setEmbeddedExecApprovalHandler(async () => "allow_always");

    const cleanResult = await processGatewayAllowlist({
      command: "ls -la",
      workdir: tempDir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "allowlist",
      ask: "on-miss",
      safeBins: new Set(),
      safeBinProfiles: {},
      strictInlineEval: true,
      warnings: [],
      approvalRunningNoticeMs: 1000,
      maxOutput: 4096,
      pendingMaxOutput: 4096,
    });
    expect(cleanResult.pendingResult).toBeUndefined();
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(addAllowlistSpy).toHaveBeenCalledTimes(1);

    // Inline eval must NOT be persisted to allowlist even when user picks allow_always
    addAllowlistSpy.mockClear();
    await processGatewayAllowlist({
      command: "node -e 'console.log(1)'",
      workdir: tempDir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "allowlist",
      ask: "on-miss",
      safeBins: new Set(),
      safeBinProfiles: {},
      strictInlineEval: true,
      warnings: [],
      approvalRunningNoticeMs: 1000,
      maxOutput: 4096,
      pendingMaxOutput: 4096,
    });
    expect(addAllowlistSpy).not.toHaveBeenCalled();

    // Obfuscated command must NOT be persisted to allowlist even when user picks allow_always
    await processGatewayAllowlist({
      command: "echo ZWNobyAx | base64 -d | sh",
      workdir: tempDir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "allowlist",
      ask: "on-miss",
      safeBins: new Set(),
      safeBinProfiles: {},
      strictInlineEval: true,
      warnings: [],
      approvalRunningNoticeMs: 1000,
      maxOutput: 4096,
      pendingMaxOutput: 4096,
    });
    expect(addAllowlistSpy).not.toHaveBeenCalled();

    // Denied decision throws clean error without attempting WebSocket
    setEmbeddedExecApprovalHandler(async () => "deny");
    await expect(
      processGatewayAllowlist({
        command: "rm -rf /tmp/nonexistent",
        workdir: tempDir,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        pty: false,
        defaultTimeoutSec: 30,
        security: "allowlist",
        ask: "on-miss",
        safeBins: new Set(),
        safeBinProfiles: {},
        warnings: [],
        approvalRunningNoticeMs: 1000,
        maxOutput: 4096,
        pendingMaxOutput: 4096,
      }),
    ).rejects.toThrow("user denied in embedded TUI");
    expect(callGatewayTool).not.toHaveBeenCalled();
  });
});
