import { describe, expect, it, vi, beforeEach } from "vitest";

const runTuiMock = vi.hoisted(() => vi.fn(async () => {}));
const runInteractiveCliChatMock = vi.hoisted(() => vi.fn(async () => {}));
const runChatGoHandoffMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock("../../tui/tui.js", () => ({
  runTui: runTuiMock,
}));

vi.mock("../interactive-chat.js", () => ({
  runInteractiveCliChat: runInteractiveCliChatMock,
}));

vi.mock("../chat-go-handoff.js", () => ({
  runChatGoHandoff: runChatGoHandoffMock,
}));

const { runChatCommand } = await import("./chat-cmd.js");

describe("runChatCommand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("routes default coreblow chat to runTui with model, session, and optional port", async () => {
    await runChatCommand({
      model: "ollama/gemma4:12b",
      session: "agent:main:work",
      port: "19799",
    });

    expect(runTuiMock).toHaveBeenCalledTimes(1);
    expect(runTuiMock).toHaveBeenCalledWith({
      url: "ws://127.0.0.1:19799",
      session: "agent:main:work",
      model: "ollama/gemma4:12b",
    });
  });

  it("routes --simple to runInteractiveCliChat and --go to runChatGoHandoff", async () => {
    await runChatCommand({ simple: true });
    expect(runInteractiveCliChatMock).toHaveBeenCalledTimes(1);

    await runChatCommand({ go: true, session: "main", port: "18789" });
    expect(runChatGoHandoffMock).toHaveBeenCalledWith(undefined, {
      gatewayUrl: "http://127.0.0.1:18789",
      sessionKey: "main",
    });
  });
});
