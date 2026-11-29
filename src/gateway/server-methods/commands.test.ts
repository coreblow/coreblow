import { describe, expect, it, vi } from "vitest";
import { authorizeGatewayMethod } from "../server-methods.js";
import { commandsHandlers } from "./commands.js";

describe("gateway commands.list", () => {
  it("returns web-scoped slash commands and installed skills metadata", async () => {
    const respond = vi.fn();
    await commandsHandlers["commands.list"]!({
      req: { type: "req", id: "cmd-1", method: "commands.list", params: { surface: "web" } },
      params: { surface: "web" },
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
    });

    expect(respond).toHaveBeenCalledTimes(1);
    const [ok, payload] = respond.mock.calls[0]!;
    expect(ok).toBe(true);
    const result = payload as {
      surface: string;
      commands: Array<{ cmd: string; category: string; argHint: string }>;
      skills: Array<{ cmd: string; desc: string; source: string }>;
      total: number;
    };
    expect(result.surface).toBe("web");
    const cmdNames = result.commands.map((c) => c.cmd);
    expect(cmdNames).toContain("/goal");
    expect(cmdNames).toContain("/model");
    expect(cmdNames).toContain("/kanban");
    expect(cmdNames).toContain("/curator");
    expect(cmdNames).toContain("/skills");
    expect(cmdNames).toContain("/status");
    expect(cmdNames).toContain("/version");
    expect(result.skills.length).toBeGreaterThan(0);
    expect(result.total).toBe(result.commands.length + result.skills.length);
  });

  it("rejects invalid surfaces and authorizes operator.read", async () => {
    const authErr = authorizeGatewayMethod("commands.list", {
      connect: { role: "operator", scopes: ["operator.read"] },
    } as never);
    expect(authErr).toBeNull();

    const respond = vi.fn();
    await commandsHandlers["commands.list"]!({
      req: { type: "req", id: "cmd-2", method: "commands.list", params: { surface: "bad" } },
      params: { surface: "bad" },
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
    });
    expect(respond.mock.calls[0]?.[0]).toBe(false);
  });
});
