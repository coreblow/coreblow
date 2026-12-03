import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { CoreBlowConfig } from "../config/config.js";
import { getSlashCommands, helpText, parseCommand } from "./commands.js";
import { EmbeddedTuiBackend } from "./embedded-backend.js";
import { GatewayChatClient } from "./gateway-chat.js";
import { isGatewayReachable, probeGatewayIdentity } from "./tui-backend.js";
import {
  createBackspaceDeduper,
  isIgnorableTuiStopError,
  resolveCtrlCAction,
  resolveFinalAssistantText,
  resolveGatewayDisconnectState,
  resolveInitialTuiAgentId,
  resolveTuiBackend,
  resolveTuiSessionKey,
  stopTuiSafely,
} from "./tui.js";

describe("resolveFinalAssistantText", () => {
  it("falls back to streamed text when final text is empty", () => {
    expect(resolveFinalAssistantText({ finalText: "", streamedText: "Hello" })).toBe("Hello");
  });

  it("prefers the final text when present", () => {
    expect(
      resolveFinalAssistantText({
        finalText: "All done",
        streamedText: "partial",
      }),
    ).toBe("All done");
  });

  it("falls back to formatted error text when final and streamed text are empty", () => {
    expect(
      resolveFinalAssistantText({
        finalText: "",
        streamedText: "",
        errorMessage: '401 {"error":{"message":"Missing scopes: model.request"}}',
      }),
    ).toContain("HTTP 401");
  });
});

describe("tui slash commands", () => {
  it("treats /elev as an alias for /elevated", () => {
    expect(parseCommand("/elev on")).toEqual({ name: "elevated", args: "on" });
  });

  it("normalizes alias case", () => {
    expect(parseCommand("/ELEV off")).toEqual({
      name: "elevated",
      args: "off",
    });
  });

  it("includes gateway text commands", () => {
    const commands = getSlashCommands({});
    expect(commands.some((command) => command.name === "context")).toBe(true);
    expect(commands.some((command) => command.name === "commands")).toBe(true);
    expect(commands.some((command) => command.name === "rollback")).toBe(true);
    expect(commands.some((command) => command.name === "desktop")).toBe(true);
    expect(commands.some((command) => command.name === "clear")).toBe(true);
  });

  it("includes v2.0.0 commands in helpText", () => {
    const text = helpText({});
    expect(text).toContain("/rollback");
    expect(text).toContain("/desktop");
    expect(text).toContain("/clear");
  });
});

describe("resolveTuiSessionKey", () => {
  it("uses global only as the default when scope is global", () => {
    expect(
      resolveTuiSessionKey({
        raw: "",
        sessionScope: "global",
        currentAgentId: "main",
        sessionMainKey: "agent:main:main",
      }),
    ).toBe("global");
    expect(
      resolveTuiSessionKey({
        raw: "test123",
        sessionScope: "global",
        currentAgentId: "main",
        sessionMainKey: "agent:main:main",
      }),
    ).toBe("agent:main:test123");
  });

  it("keeps explicit agent-prefixed keys unchanged", () => {
    expect(
      resolveTuiSessionKey({
        raw: "agent:ops:incident",
        sessionScope: "global",
        currentAgentId: "main",
        sessionMainKey: "agent:main:main",
      }),
    ).toBe("agent:ops:incident");
  });

  it("lowercases session keys with uppercase characters", () => {
    // Uppercase in agent-prefixed form
    expect(
      resolveTuiSessionKey({
        raw: "agent:main:Test1",
        sessionScope: "global",
        currentAgentId: "main",
        sessionMainKey: "agent:main:main",
      }),
    ).toBe("agent:main:test1");
    // Uppercase in bare form (prefixed by currentAgentId)
    expect(
      resolveTuiSessionKey({
        raw: "Test1",
        sessionScope: "global",
        currentAgentId: "main",
        sessionMainKey: "agent:main:main",
      }),
    ).toBe("agent:main:test1");
  });
});

describe("resolveInitialTuiAgentId", () => {
  const cfg: CoreBlowConfig = {
    agents: {
      list: [
        { id: "main", workspace: "/tmp/coreblow" },
        { id: "ops", workspace: "/tmp/coreblow/projects/ops" },
      ],
    },
  };

  it("infers agent from cwd when session is not agent-prefixed", () => {
    expect(
      resolveInitialTuiAgentId({
        cfg,
        fallbackAgentId: "main",
        initialSessionInput: "",
        cwd: "/tmp/coreblow/projects/ops/src",
      }),
    ).toBe("ops");
  });

  it("keeps explicit agent prefix from --session", () => {
    expect(
      resolveInitialTuiAgentId({
        cfg,
        fallbackAgentId: "main",
        initialSessionInput: "agent:main:incident",
        cwd: "/tmp/coreblow/projects/ops/src",
      }),
    ).toBe("main");
  });

  it("falls back when cwd has no matching workspace", () => {
    expect(
      resolveInitialTuiAgentId({
        cfg,
        fallbackAgentId: "main",
        initialSessionInput: "",
        cwd: "/var/tmp/unrelated",
      }),
    ).toBe("main");
  });
});

describe("resolveGatewayDisconnectState", () => {
  it("returns pairing recovery guidance when disconnect reason requires pairing", () => {
    const state = resolveGatewayDisconnectState("gateway closed (1008): pairing required");
    expect(state.connectionStatus).toContain("pairing required");
    expect(state.activityStatus).toBe("pairing required: run coreblow devices list");
    expect(state.pairingHint).toContain("coreblow devices list");
  });

  it("falls back to idle for generic disconnect reasons", () => {
    const state = resolveGatewayDisconnectState("network timeout");
    expect(state.connectionStatus).toBe("gateway disconnected: network timeout");
    expect(state.activityStatus).toBe("idle");
    expect(state.pairingHint).toBeUndefined();
  });
});

describe("createBackspaceDeduper", () => {
  function createTimedDedupe(start = 1000) {
    let now = start;
    const dedupe = createBackspaceDeduper({
      dedupeWindowMs: 8,
      now: () => now,
    });
    return {
      dedupe,
      advance: (deltaMs: number) => {
        now += deltaMs;
      },
    };
  }

  it("suppresses duplicate backspace events within the dedupe window", () => {
    const { dedupe, advance } = createTimedDedupe();

    expect(dedupe("\x7f")).toBe("\x7f");
    advance(1);
    expect(dedupe("\x08")).toBe("");
  });

  it("preserves backspace events outside the dedupe window", () => {
    const { dedupe, advance } = createTimedDedupe();

    expect(dedupe("\x7f")).toBe("\x7f");
    advance(10);
    expect(dedupe("\x7f")).toBe("\x7f");
  });

  it("never suppresses non-backspace keys", () => {
    const dedupe = createBackspaceDeduper();
    expect(dedupe("a")).toBe("a");
    expect(dedupe("\x1b[A")).toBe("\x1b[A");
  });
});

describe("resolveCtrlCAction", () => {
  it("clears input and arms exit on first ctrl+c when editor has text", () => {
    expect(resolveCtrlCAction({ hasInput: true, now: 2000, lastCtrlCAt: 0 })).toEqual({
      action: "clear",
      nextLastCtrlCAt: 2000,
    });
  });

  it("exits on second ctrl+c within the exit window", () => {
    expect(resolveCtrlCAction({ hasInput: false, now: 2800, lastCtrlCAt: 2000 })).toEqual({
      action: "exit",
      nextLastCtrlCAt: 2000,
    });
  });

  it("shows warning when exit window has elapsed", () => {
    expect(resolveCtrlCAction({ hasInput: false, now: 3501, lastCtrlCAt: 2000 })).toEqual({
      action: "warn",
      nextLastCtrlCAt: 3501,
    });
  });
});

describe("TUI shutdown safety", () => {
  it("treats setRawMode EBADF errors as ignorable", () => {
    expect(isIgnorableTuiStopError(new Error("setRawMode EBADF"))).toBe(true);
    expect(
      isIgnorableTuiStopError({
        code: "EBADF",
        syscall: "setRawMode",
      }),
    ).toBe(true);
  });

  it("does not ignore unrelated stop errors", () => {
    expect(isIgnorableTuiStopError(new Error("something else failed"))).toBe(false);
    expect(isIgnorableTuiStopError({ code: "EIO", syscall: "write" })).toBe(false);
  });

  it("swallows only ignorable stop errors", () => {
    expect(() => {
      stopTuiSafely(() => {
        throw new Error("setRawMode EBADF");
      });
    }).not.toThrow();
  });

  it("rethrows non-ignorable stop errors", () => {
    expect(() => {
      stopTuiSafely(() => {
        throw new Error("boom");
      });
    }).toThrow("boom");
  });
});

describe("probeGatewayIdentity & isGatewayReachable", () => {
  async function withMockServer(
    handler: http.RequestListener,
    fn: (port: number) => Promise<void>,
  ) {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await fn(port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("accepts HTTP probes bearing X-CoreBlow-Service: gateway header", async () => {
    await withMockServer(
      (_req, res) => {
        res.statusCode = 200;
        res.setHeader("X-CoreBlow-Service", "gateway");
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, status: "live" }));
      },
      async (port) => {
        const probe = await probeGatewayIdentity(`ws://127.0.0.1:${port}`, 800);
        expect(probe).toEqual({ reachable: true, foreignHttpResponder: false });
        await expect(isGatewayReachable(`ws://127.0.0.1:${port}`, 800)).resolves.toBe(true);
      },
    );
  });

  it("rejects non-CoreBlow HTTP 200 responders lacking X-CoreBlow-Service header", async () => {
    await withMockServer(
      (_req, res) => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ status: "live" }));
      },
      async (port) => {
        const probe = await probeGatewayIdentity(`ws://127.0.0.1:${port}`, 800);
        expect(probe).toEqual({ reachable: false, foreignHttpResponder: true });
        await expect(isGatewayReachable(`ws://127.0.0.1:${port}`, 800)).resolves.toBe(false);
      },
    );
  });

  it("rejects HTTP 200 {ok:true,status:'live'} responders without X-CoreBlow-Service: gateway", async () => {
    await withMockServer(
      (_req, res) => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, status: "live" }));
      },
      async (port) => {
        const probe = await probeGatewayIdentity(`ws://127.0.0.1:${port}`, 800);
        expect(probe).toEqual({ reachable: false, foreignHttpResponder: true });
        await expect(isGatewayReachable(`ws://127.0.0.1:${port}`, 800)).resolves.toBe(false);
      },
    );
  });
});

describe("resolveTuiBackend", () => {
  it("returns EmbeddedTuiBackend when local is true", async () => {
    const backend = await resolveTuiBackend({ local: true });
    expect(backend).toBeInstanceOf(EmbeddedTuiBackend);
    expect(backend.connection.url).toBe("local embedded");
  });

  it("returns explicit backend when passed in options", async () => {
    const mockBackend = { connection: { url: "custom" } } as never;
    const backend = await resolveTuiBackend({ backend: mockBackend });
    expect(backend).toBe(mockBackend);
  });

  it("keeps GatewayChatClient without silent fallback when explicit --url is provided", async () => {
    const backend = await resolveTuiBackend({
      url: "ws://127.0.0.1:59999",
      token: "explicit-token",
    });
    expect(backend).toBeInstanceOf(GatewayChatClient);
  });

  it("falls back to EmbeddedTuiBackend with startupNotice when default port is held by a foreign server", async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html");
      res.end("<html>other service</html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const prevPort = process.env.COREBLOW_GATEWAY_PORT;
    const prevToken = process.env.COREBLOW_GATEWAY_TOKEN;
    process.env.COREBLOW_GATEWAY_PORT = String(port);
    process.env.COREBLOW_GATEWAY_TOKEN = "test-token";
    try {
      const backend = await resolveTuiBackend({});
      expect(backend).toBeInstanceOf(EmbeddedTuiBackend);
      expect(backend.startupNotice).toContain("non-CoreBlow service");
    } finally {
      if (prevPort === undefined) delete process.env.COREBLOW_GATEWAY_PORT;
      else process.env.COREBLOW_GATEWAY_PORT = prevPort;
      if (prevToken === undefined) delete process.env.COREBLOW_GATEWAY_TOKEN;
      else process.env.COREBLOW_GATEWAY_TOKEN = prevToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
