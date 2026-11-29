import { describe, expect, it } from "vitest";
import { render } from "lit";
import { loadSlashCommandsState } from "../src/ui/controllers/commands.ts";
import { loadModelCatalogState } from "../src/ui/controllers/models.ts";
import { ChatView } from "../src/ui/views/chat.ts";
import type { CoreBlowApp } from "../src/ui/app.ts";

function createMockApp(): CoreBlowApp {
  return {
    connected: true,
    settings: {
      gatewayUrl: "ws://127.0.0.1:18789",
      token: "",
      theme: "core",
      themeMode: "dark",
      locale: "en",
    },
    chat: {
      messages: [],
      sessionKey: "test-session-123",
      chatStream: null,
      chatRunId: null,
      chatSending: false,
      toolStreamOrder: [],
      toolStream: new Map(),
      recentSessions: [],
      isBusy: false,
      send: () => {},
      abort: () => {},
      newSession: () => {},
      selectSession: () => {},
      deleteSession: () => {},
    },
    chatModelCatalog: [
      { id: "ollama/gemma4:12b", name: "gemma4:12b", provider: "ollama" },
    ],
    chatDefaultModel: "ollama/gemma4:12b",
    chatModelsLoading: false,
    chatModelOverrides: {},
    chatSlashCommands: [],
    chatSlashSkills: [],
    approvalQueue: [],
    gateway: {
      getClient: () => null,
    },
    applySettings: () => {},
    requestUpdate: () => {},
  } as unknown as CoreBlowApp;
}

describe("ChatView workspace ergonomics", () => {
  it("initializes with workspace drawer closed and zero placeholder files", () => {
    const view = new ChatView();
    view.app = createMockApp();
    expect(view.showWorkspaceDrawer).toBe(false);
    expect(view.activeWorkspaceTab).toBe("files");
    expect(view.workspaceFiles).toEqual([]);
  });

  it("toggles workspace drawer and loads real workspace.files and workspace.read via Gateway", async () => {
    const view = new ChatView();
    const requestCalls: Array<{ method: string; params: unknown }> = [];
    const app = createMockApp();
    (app.gateway as { getClient: () => unknown }).getClient = () => ({
      connected: true,
      request: async (method: string, params: unknown) => {
        requestCalls.push({ method, params });
        if (method === "workspace.files") {
          return {
            root: "/tmp/demo-ws",
            files: [{ name: "src/index.ts", type: "file", size: 42 }],
          };
        }
        if (method === "workspace.read") {
          return {
            name: "src/index.ts",
            content: "export const demo = true;",
            language: "typescript",
          };
        }
        return {};
      },
    });
    view.app = app;

    view.toggleWorkspaceDrawer();
    await Promise.resolve();
    await Promise.resolve();
    expect(view.showWorkspaceDrawer).toBe(true);
    expect(view.workspaceFiles).toEqual([{ name: "src/index.ts", type: "file", size: 42 }]);

    await view.selectFileForPreview({ name: "src/index.ts", type: "file" });
    expect(view.activeWorkspaceTab).toBe("preview");
    expect(view.selectedArtifact).toEqual({
      name: "src/index.ts",
      content: "export const demo = true;",
      language: "typescript",
      truncated: undefined,
    });
    expect(requestCalls.map((c) => c.method)).toEqual(["workspace.files", "workspace.read"]);

    view.toggleWorkspaceDrawer();
    expect(view.showWorkspaceDrawer).toBe(false);
  });

  it("uses dynamic defaultModel instead of hardcoded claude-sonnet-4-20250514 and filters slash commands", () => {
    const view = new ChatView();
    view.app = createMockApp();

    const modelSelectTpl = (view as any).renderModelSelect();
    const modelContainer = document.createElement("div");
    render(modelSelectTpl, modelContainer);
    expect(modelContainer.textContent).toContain("gemma4:12b");
    expect(modelContainer.textContent).not.toContain("claude-sonnet-4-20250514");

    view.inputText = "/go";
    const matches = (view as any).getMatchingSlashCommands() as Array<{ command: string }>;
    expect(matches.map((m) => m.command)).toEqual(["/goal"]);
  });

  it("syncs Web Chat slash commands and skills dynamically from Gateway commands.list", async () => {
    const mockClient = {
      connected: true,
      request: async (method: string) => {
        if (method === "commands.list") {
          return {
            commands: [
              {
                cmd: "/goal",
                aliases: [],
                argHint: "[objective|status|draft|clear]",
                category: "coreflow",
                desc: "Set or inspect persistent CoreFlow /goal contract",
                immediate: false,
              },
              {
                cmd: "/kanban",
                aliases: [],
                argHint: "[status|board]",
                category: "coreflow",
                desc: "Inspect active CoreFlow Kanban board tasks",
                immediate: false,
              },
            ],
            skills: [
              {
                name: "github",
                cmd: "/github",
                desc: "GitHub CLI workflow helper",
                source: "bundled",
              },
            ],
          };
        }
        return {};
      },
    };

    const synced = await loadSlashCommandsState(mockClient as any);
    expect(synced.commands.map((c) => c.command)).toEqual(["/goal", "/kanban"]);
    expect(synced.skills.map((s) => s.command)).toEqual(["/github"]);
    expect(synced.skills[0]?.isSkill).toBe(true);

    const view = new ChatView();
    const app = createMockApp();
    app.chatSlashCommands = synced.commands;
    app.chatSlashSkills = synced.skills;
    view.app = app;
    view.inputText = "/";
    const allMatches = (view as any).getMatchingSlashCommands() as Array<{
      command: string;
      isSkill?: boolean;
    }>;
    expect(allMatches.map((m) => m.command)).toEqual(["/goal", "/kanban", "/github"]);
    expect(allMatches[2]?.isSkill).toBe(true);
  });

  it("renders context ring with token utilization against 78% compaction threshold", () => {
    const view = new ChatView();
    const mockApp = createMockApp();
    mockApp.chat.messages = [
      { id: "1", role: "user", content: "Hello from CoreBlow", ts: 1000 },
      { id: "2", role: "assistant", content: "Hello! Ready to assist.", ts: 1001 },
    ];
    view.app = mockApp;

    const template = view.renderContextRing();
    expect(template).toBeDefined();
    // Verify template structure string contains context-ring class and 78% threshold
    const str = JSON.stringify(template);
    expect(str).toContain("context-ring");
    expect(str).toContain("78%");
  });

  it("extracts structured thinking blocks from message content", () => {
    const view = new ChatView();
    view.app = createMockApp();

    const result = (view as any).extractThinking(
      "<think>Evaluating system status and sqlite WAL.</think>System is operational.",
    );

    expect(result.thinking).toBe("Evaluating system status and sqlite WAL.");
    expect(result.cleanContent).toBe("System is operational.");
  });

  it("renders assistant message as borderless prose without avatar box or icon tile", () => {
    const view = new ChatView();
    view.app = createMockApp();

    const template = (view as any).renderMessage({
      id: "asst-1",
      role: "assistant",
      content: "CoreBlow microkernel provides zero-copy memory safety.",
      ts: 2000,
    });
    expect(template).toBeDefined();

    const container = document.createElement("div");
    render(template, container);

    expect(container.textContent).toContain("CoreBlow microkernel provides zero-copy memory safety.");
    // Zero avatar box
    expect(container.querySelector(".chat-avatar")).toBeNull();
    // Verify borderless prose
    const msgEl = container.querySelector(".chat-message--assistant") as HTMLElement;
    expect(msgEl).not.toBeNull();
    expect(msgEl.style.background).toBe("transparent");
    expect(msgEl.style.borderStyle).toBe("none");
    // Bubble inside is also borderless
    const bubble = container.querySelector(".chat-bubble") as HTMLElement;
    expect(bubble.getAttribute("style")).toContain("background: transparent");
    expect(bubble.getAttribute("style")).toContain("border: none");
    // Copy button is present
    expect(container.querySelector(".bubble-copy-btn")).not.toBeNull();
  });

  it("renders assistant error as clean borderless inline text in soft red", () => {
    const view = new ChatView();
    view.app = createMockApp();

    const template = (view as any).renderMessage({
      id: "asst-err",
      role: "assistant",
      content: "",
      error: "Gateway connection timeout",
      ts: 2001,
    });
    expect(template).toBeDefined();

    const container = document.createElement("div");
    render(template, container);

    expect(container.textContent).toContain("Error: Gateway connection timeout");
    expect(container.querySelector(".chat-avatar")).toBeNull();

    const errorEl = container.querySelector(".message-error") as HTMLElement;
    expect(errorEl).not.toBeNull();
    expect(errorEl.style.color).toContain("danger");
  });

  it('shows "Select model..." in dropdown when defaultModel is empty/null and maps null from gateway', async () => {
    const view = new ChatView();
    const app = createMockApp();
    app.chatDefaultModel = "";
    view.app = app;

    const modelSelectTpl = (view as any).renderModelSelect();
    const modelContainer = document.createElement("div");
    render(modelSelectTpl, modelContainer);
    const firstOption = modelContainer.querySelector("select.chat-model-select option");
    expect(firstOption?.textContent).toBe("Select model...");
    expect(modelContainer.textContent).not.toContain("Default (");

    const catalogState = await loadModelCatalogState({
      request: async () => ({
        models: [{ id: "ollama/gemma4:12b", name: "gemma4:12b", provider: "ollama" }],
        defaultModel: null,
      }),
    } as never);
    expect(catalogState.defaultModel).toBe("");
    expect(catalogState.models).toHaveLength(1);
  });
});
