import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreBlowSchema } from "../../src/config/zod-schema.js";
import type { CoreBlowApp } from "../src/ui/app.ts";
import { AgentsView, buildAgentCanonicalSessionKey, buildAgentsCreatePayload } from "../src/ui/views/agents.ts";
import { ChannelsView, resolveChannelCredentialField } from "../src/ui/views/channels.ts";
import { ChatView, normalizeApprovalDecision } from "../src/ui/views/chat.ts";
import { CommandPalette } from "../src/ui/views/command-palette.ts";
import { ConfigView } from "../src/ui/views/config.ts";
import { CoreHubView, coreBlowGatewayHttpBaseUrl } from "../src/ui/views/corehub.ts";
import { CronView, formatCronSchedule, normalizeCronJob } from "../src/ui/views/cron.ts";
import { McpView, OFFLINE_MCP_SERVERS } from "../src/ui/views/mcp.ts";
import { ModelsView } from "../src/ui/views/models.ts";
import { SessionsView } from "../src/ui/views/sessions.ts";

const UI_ROOT = path.resolve(import.meta.dirname, "../src/ui");

const DISALLOWED_DEAD_RPC_METHODS = [
  "skills.list",
  "cron.patch",
  "cron.trigger",
  "tools.list",
  "tools.approve",
  "agent.search",
  "sys.config",
  "session.list",
] as const;

function readAllTsFiles(dir: string): Array<{ file: string; content: string }> {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: Array<{ file: string; content: string }> = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...readAllTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push({ file: fullPath, content: fs.readFileSync(fullPath, "utf8") });
    }
  }
  return files;
}

describe("Web Control UI Gateway RPC contract alignment", () => {
  it("never invokes unregistered or legacy Gateway RPC method names", () => {
    const uiFiles = [
      ...readAllTsFiles(path.join(UI_ROOT, "views")),
      ...readAllTsFiles(path.join(UI_ROOT, "controllers")),
    ];
    expect(uiFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const { file, content } of uiFiles) {
      const rel = path.relative(UI_ROOT, file);
      for (const method of DISALLOWED_DEAD_RPC_METHODS) {
        if (content.includes(`"${method}"`) || content.includes(`'${method}'`)) {
          violations.push(`${rel} invokes unregistered RPC "${method}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("wires canonical Gateway RPC names in views and controllers", () => {
    const read = (rel: string) => fs.readFileSync(path.join(UI_ROOT, rel), "utf8");
    expect(read("views/skills.ts")).toContain('"skills.status"');
    expect(read("views/cron.ts")).toContain('"cron.update"');
    expect(read("views/cron.ts")).toContain('"cron.run"');
    expect(read("views/agents.ts")).toContain('"tools.catalog"');
    expect(read("views/debug.ts")).toContain('"tools.catalog"');
    expect(read("views/chat.ts")).toContain('"exec.approval.resolve"');
    expect(read("controllers/agents.ts")).toContain('"agents.list"');
    expect(read("controllers/config.ts")).toContain('"config.get"');
    expect(read("controllers/sessions.ts")).toContain('"sessions.list"');
  });

  it("maps modal approval decisions to valid Gateway exec.approval.resolve values", async () => {
    expect(normalizeApprovalDecision("approve")).toBe("allow-once");
    expect(normalizeApprovalDecision("allow")).toBe("allow-once");
    expect(normalizeApprovalDecision("allow-once")).toBe("allow-once");
    expect(normalizeApprovalDecision("allow-always")).toBe("allow-always");
    expect(normalizeApprovalDecision("deny")).toBe("deny");

    const request = vi.fn().mockResolvedValue({ ok: true });
    const chatView = new ChatView();
    chatView.app = {
      approvalQueue: [{ id: "appr-1", toolCallId: "tc-1", sessionKey: "main", name: "bash", riskLevel: "high", expiresAtMs: Date.now() + 30000, requestedAt: Date.now() }],
      gateway: { getClient: () => ({ connected: true, request }) },
    } as unknown as CoreBlowApp;

    (chatView as any).handleApprovalDecision("appr-1", "approve");
    expect(request).toHaveBeenCalledWith("exec.approval.resolve", {
      id: "appr-1",
      decision: "allow-once",
    });
  });

  it("builds schema-compliant agents.create payloads and applies optional model via agents.update", async () => {
    const payload = buildAgentsCreatePayload({ name: "Code Reviewer", workspace: "" });
    expect(payload).toEqual({
      name: "Code Reviewer",
      workspace: "~/.coreblow/workspace-code-reviewer",
    });
    expect(Object.keys(payload).sort()).toEqual(["name", "workspace"]);

    const request = vi.fn(async (method: string) => {
      if (method === "agents.create") {
        return { ok: true, agentId: "code-reviewer", name: "Code Reviewer", workspace: "~/.coreblow/workspace-code-reviewer" };
      }
      if (method === "agents.list") {
        return { agents: [{ id: "code-reviewer", name: "Code Reviewer" }] };
      }
      if (method === "tools.catalog") {
        return { groups: [] };
      }
      return {};
    });

    const view = new AgentsView();
    view.app = {
      gateway: { getClient: () => ({ connected: true, request }) },
    } as unknown as CoreBlowApp;
    view.newName = "Code Reviewer";
    view.newModel = "gpt-5.4";

    await (view as any).createAgent();
    expect(request).toHaveBeenNthCalledWith(1, "agents.create", {
      name: "Code Reviewer",
      workspace: "~/.coreblow/workspace-code-reviewer",
    });
    expect(request).toHaveBeenNthCalledWith(2, "agents.update", {
      agentId: "code-reviewer",
      model: "gpt-5.4",
    });
    expect(view.agents[0]?.name).toBe("Code Reviewer");
    expect(view.agents[0]?.state).toBe("idle");
  });

  it("reads canonical key (or fallback id/sessionId) from sessions.create in SessionsView and CommandPalette", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.create") {
        return { ok: true, key: "agent:main:dashboard:new-1", sessionId: "uuid-new-1" };
      }
      return { sessions: [] };
    });
    const applySettings = vi.fn();
    const setTab = vi.fn();
    const app = {
      settings: { gatewayUrl: "ws://127.0.0.1:19496", token: "", theme: "core", themeMode: "dark", locale: "en", sessionKey: "main" },
      chat: { sessionKey: "main" },
      gateway: { getClient: () => ({ connected: true, request }) },
      applySettings,
      setTab,
      addEventLog: vi.fn(),
    } as unknown as CoreBlowApp;

    const sessionsView = new SessionsView();
    sessionsView.app = app;
    await (sessionsView as any).createNewSession();
    expect(app.chat.sessionKey).toBe("agent:main:dashboard:new-1");
    expect(applySettings).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:main:dashboard:new-1" }));
    expect(setTab).toHaveBeenCalledWith("chat");

    app.chat.sessionKey = "main";
    const palette = new CommandPalette();
    palette.app = app;
    (palette as any).executeItem({ id: "new-session", labelKey: "common.new", category: "action", action: "act:new-session" });
    await vi.waitFor(() => {
      expect(app.chat.sessionKey).toBe("agent:main:dashboard:new-1");
    });
  });

  it("formats Gateway CronSchedule objects, reads job.state, and requests includeDisabled in CronView", async () => {
    expect(formatCronSchedule({ kind: "cron", expr: "0 9 * * *", tz: "Asia/Jakarta" })).toBe("0 9 * * * (Asia/Jakarta)");
    expect(formatCronSchedule({ kind: "every", everyMs: 300_000 })).toBe("every 5m");
    expect(formatCronSchedule({ kind: "at", at: "2026-12-06T00:00:00Z" })).toBe("at 2026-12-06T00:00:00Z");

    const normalized = normalizeCronJob({
      id: "job-1",
      name: "Nightly Digest",
      schedule: { kind: "cron", expr: "0 2 * * *" },
      enabled: false,
      state: { lastRunAtMs: 1733356800000, lastRunStatus: "error" },
    });
    expect(normalized).toEqual({
      id: "job-1",
      name: "Nightly Digest",
      schedule: "0 2 * * *",
      enabled: false,
      lastRun: 1733356800000,
      nextRun: undefined,
      runCount: 0,
      status: "error",
    });

    const request = vi.fn().mockResolvedValue({
      jobs: [{ id: "job-1", name: "Digest", schedule: { kind: "every", everyMs: 60_000 }, enabled: false, state: { runningAtMs: 123 } }],
    });
    const cronView = new CronView();
    cronView.app = {
      gateway: { getClient: () => ({ connected: true, request }) },
      addEventLog: vi.fn(),
    } as unknown as CoreBlowApp;
    await (cronView as any).loadJobs();
    expect(request).toHaveBeenCalledWith("cron.list", { includeDisabled: true });
    expect(cronView.jobs[0]?.schedule).toBe("every 1m");
    expect(cronView.jobs[0]?.status).toBe("running");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("validates ModelsView patches against CoreBlowSchema and refreshes baseHash across consecutive mutations", async () => {
    let hashCounter = 1;
    let liveConfig: Record<string, any> = {
      agents: {
        defaults: {
          model: { primary: "google/gemini-2.5-pro", fallbacks: ["anthropic/claude-3-7-sonnet"] },
        },
      },
      models: {
        mode: "merge",
        providers: {
          custom: {
            baseUrl: "https://api.custom.example/v1",
            apiKey: "sk-custom-old",
            models: [],
          },
        },
      },
      env: { vars: { OPENAI_API_KEY: "sk-openai-existing" } },
      plugins: { entries: { openai: { enabled: true } } },
    };

    const patches: Array<{ raw: Record<string, any>; baseHash: string | null }> = [];
    const request = vi.fn(async (method: string, params: any) => {
      if (method === "models.list") {
        return { models: [] };
      }
      if (method === "config.get") {
        return {
          config: structuredClone(liveConfig),
          baseHash: `hash-${hashCounter}`,
        };
      }
      if (method === "config.patch") {
        const parsed = JSON.parse(params.raw) as Record<string, any>;
        patches.push({ raw: parsed, baseHash: params.baseHash });
        expect(params.baseHash).toBe(`hash-${hashCounter}`);
        expect(CoreBlowSchema.safeParse(parsed).success).toBe(true);
        hashCounter += 1;
        // Shallow-merge patch sections into mock liveConfig
        for (const [k, v] of Object.entries(parsed)) {
          liveConfig[k] = { ...(liveConfig[k] ?? {}), ...v };
        }
        return { ok: true };
      }
      return {};
    });

    const view = new ModelsView();
    view.app = {
      connected: true,
      gateway: { getClient: () => ({ connected: true, request }) },
    } as unknown as CoreBlowApp;

    await view.loadModelsAndConfig();
    expect(view.primaryModel).toBe("google/gemini-2.5-pro");
    expect(view.fallbackModel).toBe("anthropic/claude-3-7-sonnet");
    expect(view.routingMode).toBe("merge");
    expect(view.baseHash).toBe("hash-1");

    // 1. Primary model change preserves existing fallbacks & advances baseHash
    await view.setPrimaryModel("openai/gpt-4o");
    expect(patches[0]).toEqual({
      raw: { agents: { defaults: { model: { primary: "openai/gpt-4o", fallbacks: ["anthropic/claude-3-7-sonnet"] } } } },
      baseHash: "hash-1",
    });
    expect(view.baseHash).toBe("hash-2");

    // 2. Fallback model change patches agents.defaults.model (never models.default) & uses hash-2
    await view.setFallbackModel("deepseek/deepseek-chat");
    expect(patches[1]).toEqual({
      raw: { agents: { defaults: { model: { primary: "openai/gpt-4o", fallbacks: ["deepseek/deepseek-chat"] } } } },
      baseHash: "hash-2",
    });
    expect(view.baseHash).toBe("hash-3");

    // 3. Merge mode uses schema-valid "replace" | "merge" & hash-3
    await view.setRoutingMode("replace");
    expect(patches[2]).toEqual({
      raw: { models: { mode: "replace" } },
      baseHash: "hash-3",
    });
    expect(view.baseHash).toBe("hash-4");

    // 4. saveApiKey never sends illegal enabled: true (env-backed & models.providers custom)
    view.editedKeys.set("openai", "sk-openai-new-9999");
    const openaiSlot = view.providers.find((p) => p.id === "openai")!;
    await view.saveApiKey(openaiSlot);
    expect(JSON.stringify(patches[3].raw)).not.toContain('"enabled"');
    expect(patches[3].baseHash).toBe("hash-4");
    expect(view.baseHash).toBe("hash-5");

    // 4b. saveApiKey on configured models.providers entry preserves baseUrl + models without enabled
    const customSlot = {
      id: "custom",
      name: "Custom",
      icon: "network",
      description: "Custom provider",
      configured: true,
      enabled: true,
    } as any;
    view.editedKeys.set("custom", "sk-custom-new-8888");
    await view.saveApiKey(customSlot);
    expect(patches[4]).toEqual({
      raw: {
        models: {
          providers: {
            custom: {
              baseUrl: "https://api.custom.example/v1",
              apiKey: "sk-custom-new-8888",
              models: [],
            },
          },
        },
      },
      baseHash: "hash-5",
    });
    expect(view.baseHash).toBe("hash-6");

    // 5. toggleProviderEnabled patches plugins.entries.<id>.enabled and rolls back on error
    const failingClient = {
      connected: true,
      request: vi.fn(async (method: string) => {
        if (method === "config.patch") throw new Error("validation rejected");
        return {};
      }),
    };
    view.app = {
      connected: true,
      gateway: { getClient: () => failingClient },
    } as unknown as CoreBlowApp;
    const prevEnabled = openaiSlot.enabled;
    await view.toggleProviderEnabled(openaiSlot);
    expect(openaiSlot.enabled).toBe(prevEnabled);
    expect(view.statusMessage?.success).toBe(false);
  });

  it("aligns ChannelsView session.dmScope and channel-specific credential fields with CoreBlowSchema", async () => {
    let hashCounter = 1;
    const patches: Array<{ raw: Record<string, any>; baseHash: string | undefined }> = [];
    const liveConfig: Record<string, any> = {
      session: { dmScope: "per-channel-peer" },
      channels: {
        telegram: { enabled: true, botToken: "tg-old" },
        discord: { enabled: true, token: "dc-old" },
        slack: { enabled: true, botToken: "sl-old" },
        signal: { enabled: true, account: "+15550001111" },
      },
    };

    const request = vi.fn(async (method: string, params: any) => {
      if (method === "channels.status") {
        return {
          channelOrder: ["telegram", "discord", "slack", "signal"],
          channels: {
            telegram: { configured: true, connected: true },
            discord: { configured: true, connected: true },
            slack: { configured: true, connected: true },
            signal: { configured: true, connected: true },
          },
        };
      }
      if (method === "config.get") {
        return { config: structuredClone(liveConfig), baseHash: `ch-hash-${hashCounter}` };
      }
      if (method === "config.patch") {
        const parsed = JSON.parse(params.raw) as Record<string, any>;
        patches.push({ raw: parsed, baseHash: params.baseHash });
        expect(params.baseHash).toBe(`ch-hash-${hashCounter}`);
        expect(CoreBlowSchema.safeParse(parsed).success).toBe(true);
        hashCounter += 1;
        return { ok: true };
      }
      return {};
    });

    expect(resolveChannelCredentialField("telegram")).toBe("botToken");
    expect(resolveChannelCredentialField("slack")).toBe("botToken");
    expect(resolveChannelCredentialField("discord")).toBe("token");
    expect(resolveChannelCredentialField("signal")).toBe("account");

    const view = new ChannelsView();
    view.app = {
      connected: true,
      gateway: { getClient: () => ({ connected: true, request }) },
    } as unknown as CoreBlowApp;

    await view.loadChannels(false);
    expect(view.channels.find((c) => c.id === "discord")?.botToken).toBe("dc-old");
    expect(view.channels.find((c) => c.id === "signal")?.botToken).toBe("+15550001111");

    const tg = view.channels.find((c) => c.id === "telegram")!;
    await (view as any).updateDmScope(tg, "per-peer");
    expect(patches[0]).toEqual({ raw: { session: { dmScope: "per-peer" } }, baseHash: "ch-hash-1" });
    expect(view.baseHash).toBe("ch-hash-2");

    const dc = view.channels.find((c) => c.id === "discord")!;
    view.editedTokens.set("discord", "dc-new-token");
    await (view as any).saveBotToken(dc);
    expect(patches[1]).toEqual({ raw: { channels: { discord: { token: "dc-new-token" } } }, baseHash: "ch-hash-2" });
    expect(view.baseHash).toBe("ch-hash-3");

    const sig = view.channels.find((c) => c.id === "signal")!;
    view.editedTokens.set("signal", "+15559998888");
    await (view as any).saveBotToken(sig);
    expect(patches[2]).toEqual({ raw: { channels: { signal: { account: "+15559998888" } } }, baseHash: "ch-hash-3" });
    expect(view.baseHash).toBe("ch-hash-4");

    view.editedTokens.set("slack", "xoxb-new");
    await (view as any).saveBotToken(view.channels.find((c) => c.id === "slack")!);
    expect(patches[3]).toEqual({ raw: { channels: { slack: { botToken: "xoxb-new" } } }, baseHash: "ch-hash-4" });
  });

  it("builds full Gateway URL with Bearer token in CoreHubView triggerStorefrontRollback and loadCatalog", async () => {
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("confirm", vi.fn(() => true));
    vi.stubGlobal("alert", vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        fetchCalls.push({ url, init });
        if (url.includes("/api/corehub/rollback")) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true, apps: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const view = new CoreHubView();
    view.app = {
      settings: {
        gatewayUrl: "ws://127.0.0.1:19496",
        token: "secret-gw-token",
        coreHubRegistryUrl: "https://coreblow.com/corehub",
        coreHubActor: "admin",
        coreHubToken: "",
      },
    } as unknown as CoreBlowApp;

    await (view as any).triggerStorefrontRollback("sample-plugin");

    const baseHttp = coreBlowGatewayHttpBaseUrl("ws://127.0.0.1:19496");
    const rollbackCall = fetchCalls.find((c) => c.url.endsWith("/api/corehub/rollback"));
    expect(rollbackCall?.url).toBe(`${baseHttp}/api/corehub/rollback`);
    expect(rollbackCall?.init?.method).toBe("POST");
    expect((rollbackCall?.init?.headers as Record<string, string>)?.authorization).toBe(
      "Bearer secret-gw-token",
    );

    const storefrontCall = fetchCalls.find((c) => c.url.includes("/api/corehub/storefront"));
    expect(storefrontCall?.url).toBe(`${baseHttp}/api/corehub/storefront`);
    expect((storefrontCall?.init?.headers as Record<string, string>)?.authorization).toBe(
      "Bearer secret-gw-token",
    );
  });

  it("keeps live McpView empty when zero servers configured, refreshes baseHash, and rolls back on failure", async () => {
    let hashCounter = 1;
    let shouldFailPatch = false;
    let configuredServers: Record<string, any> = {};

    const request = vi.fn(async (method: string, params: any) => {
      if (method === "config.get") {
        return {
          config: { mcp: { servers: structuredClone(configuredServers) } },
          baseHash: `mcp-hash-${hashCounter}`,
        };
      }
      if (method === "tools.catalog") {
        return { groups: [] };
      }
      if (method === "config.patch") {
        if (shouldFailPatch) {
          throw new Error("stale hash or schema rejection");
        }
        expect(params.baseHash).toBe(`mcp-hash-${hashCounter}`);
        const parsed = JSON.parse(params.raw) as { mcp: { servers: Record<string, any> } };
        expect(CoreBlowSchema.safeParse(parsed).success).toBe(true);
        for (const [name, cfg] of Object.entries(parsed.mcp.servers)) {
          if (cfg === null) {
            delete configuredServers[name];
          } else {
            configuredServers[name] = { ...(configuredServers[name] ?? {}), ...cfg };
          }
        }
        hashCounter += 1;
        return { ok: true };
      }
      return {};
    });

    const view = new McpView();
    view.app = {
      connected: true,
      gateway: { getClient: () => ({ connected: true, request }) },
    } as unknown as CoreBlowApp;

    await view.loadMcpRegistry();
    expect(view.servers).toEqual([]);
    expect(view.servers).not.toEqual(OFFLINE_MCP_SERVERS);

    view.newServerName = "local-tools";
    view.newServerTransport = "stdio";
    view.newServerCommand = "npx";
    await view.addServer();
    expect(view.servers.map((s) => s.name)).toEqual(["local-tools"]);
    expect(view.baseHash).toBe("mcp-hash-2");

    // Toggle succeeds and advances baseHash
    await view.toggleServerEnabled(view.servers[0]!);
    expect(view.servers[0]?.enabled).toBe(false);
    expect(view.baseHash).toBe("mcp-hash-3");

    // Force failure -> toggle & delete must rollback and surface error statusMessage
    shouldFailPatch = true;
    await view.toggleServerEnabled(view.servers[0]!);
    expect(view.servers[0]?.enabled).toBe(false);
    expect(view.statusMessage?.success).toBe(false);

    await view.deleteServer("local-tools");
    expect(view.servers.map((s) => s.name)).toEqual(["local-tools"]);
    expect(view.statusMessage?.success).toBe(false);
  });

  it("routes AgentsView Chat button to canonical agent:<id>:main sessionKey", async () => {
    expect(buildAgentCanonicalSessionKey("Reviewer")).toBe("agent:reviewer:main");

    const applySettings = vi.fn();
    const setTab = vi.fn();
    const request = vi.fn(async () => ({ messages: [] }));
    const app = {
      settings: { gatewayUrl: "ws://127.0.0.1:19496", token: "", sessionKey: "agent:main:main" },
      chat: { sessionKey: "agent:main:main" },
      gateway: { getClient: () => ({ connected: true, request }) },
      applySettings,
      setTab,
    } as unknown as CoreBlowApp;

    const view = new AgentsView();
    view.app = app;
    (view as any).openAgentChat("code-reviewer");

    expect(app.chat.sessionKey).toBe("agent:code-reviewer:main");
    expect(applySettings).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: "agent:code-reviewer:main" }),
    );
    expect(request).toHaveBeenCalledWith("chat.history", {
      sessionKey: "agent:code-reviewer:main",
    });
    expect(setTab).toHaveBeenCalledWith("chat");
  });

  it("validates ConfigView defaults against CoreBlowSchema and checks versionless ui/index.html title", () => {
    const view = new ConfigView();
    expect(view.configPath).toBe("~/.coreblow/coreblow.json");

    const defaults = view.buildInitialDefaults();
    const parsed = CoreBlowSchema.safeParse(defaults);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);

    const htmlContent = fs.readFileSync(path.resolve(UI_ROOT, "../../index.html"), "utf8");
    expect(htmlContent).toContain("<title>CoreBlow Control</title>");
    expect(htmlContent).not.toContain("v2.3.1");
  });
});
