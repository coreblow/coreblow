import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBindMode } from "../config/types.gateway.js";
import { dashboardCommand } from "./dashboard.js";

const mocks = vi.hoisted(() => ({
  readConfigFileSnapshot: vi.fn(),
  resolveGatewayPort: vi.fn(),
  resolveControlUiLinks: vi.fn(),
  copyToClipboard: vi.fn(),
  issueDeviceBootstrapToken: vi.fn(),
  openUrlPrivately: vi.fn(),
}));

vi.mock("../config/config.js", () => ({
  readConfigFileSnapshot: mocks.readConfigFileSnapshot,
  resolveGatewayPort: mocks.resolveGatewayPort,
}));

vi.mock("./onboard-helpers.js", () => ({
  resolveControlUiLinks: mocks.resolveControlUiLinks,
  detectBrowserOpenSupport: vi.fn(async () => ({ ok: true })),
  formatControlUiSshHint: vi.fn(() => "ssh hint"),
}));

vi.mock("../infra/clipboard.js", () => ({
  copyToClipboard: mocks.copyToClipboard,
}));

vi.mock("../infra/device-bootstrap.js", () => ({
  issueDeviceBootstrapToken: mocks.issueDeviceBootstrapToken,
}));

vi.mock("../infra/browser-handoff.js", () => ({
  openUrlPrivately: mocks.openUrlPrivately,
}));

const runtime = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(),
};

function mockSnapshot(params?: {
  token?: string;
  bind?: GatewayBindMode;
  customBindHost?: string;
}) {
  const token = params?.token ?? "abc123";
  mocks.readConfigFileSnapshot.mockResolvedValue({
    path: "/tmp/coreblow.json",
    exists: true,
    raw: "{}",
    parsed: {},
    valid: true,
    config: {
      gateway: {
        auth: { token },
        bind: params?.bind,
        customBindHost: params?.customBindHost,
      },
    },
    issues: [],
    legacyIssues: [],
  });
  mocks.resolveGatewayPort.mockReturnValue(19496);
  mocks.resolveControlUiLinks.mockReturnValue({
    httpUrl: "http://127.0.0.1:19496/",
    wsUrl: "ws://127.0.0.1:19496",
  });
  mocks.copyToClipboard.mockResolvedValue(true);
  mocks.issueDeviceBootstrapToken.mockResolvedValue({
    token: "boot-test-123",
    expiresAtMs: Date.now() + 600_000,
  });
  mocks.openUrlPrivately.mockResolvedValue({
    opened: true,
    handoffFilePath: "/tmp/coreblow-browser-handoff/handoff.html",
  });
}

describe("dashboardCommand bind selection and bootstrap handoff", () => {
  beforeEach(() => {
    mocks.readConfigFileSnapshot.mockClear();
    mocks.resolveGatewayPort.mockClear();
    mocks.resolveControlUiLinks.mockClear();
    mocks.copyToClipboard.mockClear();
    mocks.issueDeviceBootstrapToken.mockClear();
    mocks.openUrlPrivately.mockClear();
    runtime.log.mockClear();
    runtime.error.mockClear();
    runtime.exit.mockClear();
  });

  it.each([
    { label: "maps lan bind to loopback", snapshot: { bind: "lan" as const } },
    { label: "defaults unset bind to loopback", snapshot: undefined },
  ])("$label for dashboard URLs", async ({ snapshot }) => {
    mockSnapshot(snapshot);

    await dashboardCommand(runtime, { noOpen: true });

    expect(mocks.resolveControlUiLinks).toHaveBeenCalledWith({
      port: 19496,
      bind: "loopback",
      customBindHost: undefined,
      basePath: undefined,
    });
    expect(mocks.issueDeviceBootstrapToken).toHaveBeenCalledWith({
      roles: ["operator"],
      scopes: ["operator.admin"],
    });
    expect(mocks.copyToClipboard).toHaveBeenCalledWith(
      "http://127.0.0.1:19496/#bootstrapToken=boot-test-123&gatewayUrl=ws%3A%2F%2F127.0.0.1%3A19496",
    );
  });

  it("preserves custom bind mode", async () => {
    mockSnapshot({ bind: "custom", customBindHost: "10.0.0.5" });

    await dashboardCommand(runtime, { noOpen: true });

    expect(mocks.resolveControlUiLinks).toHaveBeenCalledWith({
      port: 19496,
      bind: "custom",
      customBindHost: "10.0.0.5",
      basePath: undefined,
    });
  });

  it("preserves tailnet bind mode", async () => {
    mockSnapshot({ bind: "tailnet" });

    await dashboardCommand(runtime, { noOpen: true });

    expect(mocks.resolveControlUiLinks).toHaveBeenCalledWith({
      port: 19496,
      bind: "tailnet",
      customBindHost: undefined,
      basePath: undefined,
    });
  });

  it("opens browser via private handoff.html wrapper", async () => {
    mockSnapshot();

    await dashboardCommand(runtime);

    expect(mocks.openUrlPrivately).toHaveBeenCalledWith(
      "http://127.0.0.1:19496/#bootstrapToken=boot-test-123&gatewayUrl=ws%3A%2F%2F127.0.0.1%3A19496",
    );
    expect(runtime.log).toHaveBeenCalledWith(
      "Opened in your browser. Keep that tab to control CoreBlow.",
    );
  });
});
