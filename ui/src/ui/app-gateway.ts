import { CoreBlowApp } from "./app.ts";
import { GatewayBrowserClient, type GatewayEventFrame } from "./gateway.ts";
import type { ChatEventPayload, AgentEventPayload } from "./app-chat.ts";
import { loadSlashCommandsState } from "./controllers/commands.ts";
import { loadModelCatalogState } from "./controllers/models.ts";
import type { ToolApprovalEntry } from "./views/tool-approval-modal.ts";

export class GatewayController {
  private client: GatewayBrowserClient | null = null;

  constructor(
    private app: CoreBlowApp,
    private pendingBootstrapToken?: string,
  ) {}

  start() {
     const bootstrapToken = this.pendingBootstrapToken;
     this.pendingBootstrapToken = undefined;
     this.client = new GatewayBrowserClient({
        url: this.app.settings.gatewayUrl,
        token: this.app.settings.token,
        ...(bootstrapToken ? { bootstrapToken } : {}),
        onHello: (hello) => {
           this.app.connected = true;
           this.app.gatewayAuthError = null;
           this.app.gatewayVersion = hello?.server?.version?.trim() || null;
           this.app.addEventLog("Connected to Gateway Server");
           this.requestInitialData();
           this.loadModelCatalog();
           this.loadSlashCommandsCatalog();
        },
        onEvent: (evt) => {
           this.handleGatewayEvent(evt);
        },
        onClose: (info) => {
           this.app.connected = false;
           if (info.authRequired) {
             const reason = info.reason || "unauthorized: gateway token missing";
             this.app.gatewayAuthError = { code: info.code, reason };
             this.app.addEventLog(`Gateway auth required (${info.code}): ${reason}`);
           } else {
             this.app.gatewayAuthError = null;
             this.app.addEventLog(`Disconnected (${info.code})`);
           }
        }
     });

     this.client.start();
  }

  stop() {
     this.client?.stop();
     this.client = null;
     this.app.connected = false;
  }

  reconnect(bootstrapToken?: string) {
     if (bootstrapToken) {
       this.pendingBootstrapToken = bootstrapToken;
     }
     this.app.gatewayAuthError = null;
     this.stop();
     this.start();
  }

  getClient() {
     return this.client;
  }

  // ─── Event Dispatch (CoreBlow pattern) ──────────────────────

  private handleGatewayEvent(evt: GatewayEventFrame) {
     // Log all events
     this.app.addEventLog(`[${evt.event}] ${JSON.stringify(evt.payload ?? {}).slice(0, 120)}`);

     if (evt.event === "chat") {
        this.app.chat.handleChatEvent(evt.payload as ChatEventPayload);
        return;
     }

     if (evt.event === "agent") {
        this.app.chat.handleAgentEvent(evt.payload as AgentEventPayload);
        return;
     }

     if (evt.event === "session.patch" || evt.event === "sessions.changed") {
        // Refresh session data
        this.requestInitialData();
        return;
     }

     if (evt.event === "exec.approval.requested") {
        this.handleApprovalRequest(evt.payload as Record<string, unknown>);
        return;
     }

     if (evt.event === "shutdown") {
        this.app.addEventLog("Gateway shutting down...");
        this.app.connected = false;
        return;
     }
  }

  private async requestInitialData() {
     if (!this.client) return;
     try {
       const health = await this.client.request<{sessions?: {count?: number}}>("health");
       this.app.sessionsCount = health?.sessions?.count || 0;

       const presence = await this.client.request<unknown[] | {entries?: unknown[]}>("system-presence");
       this.app.presenceCount = Array.isArray(presence)
         ? presence.length
         : presence?.entries?.length || 0;
      } catch (err: unknown) {
       const msg = err instanceof Error ? err.message : String(err);
       this.app.addEventLog(`Data fetch error: ${msg}`);
     }
  }

  private async loadModelCatalog() {
     if (!this.client) return;
     this.app.chatModelsLoading = true;
     const state = await loadModelCatalogState(this.client);
     this.app.chatModelCatalog = state.models;
     this.app.chatDefaultModel = state.defaultModel;
     this.app.chatModelsLoading = false;
  }

  private async loadSlashCommandsCatalog() {
     if (!this.client) return;
     const state = await loadSlashCommandsState(this.client);
     this.app.chatSlashCommands = state.commands;
     this.app.chatSlashSkills = state.skills;
  }

  private handleApprovalRequest(payload: Record<string, unknown>) {
     const entry: ToolApprovalEntry = {
        id: String(payload.id ?? `ap_${Date.now()}`),
        toolCallId: String(payload.toolCallId ?? ''),
        sessionKey: String(payload.sessionKey ?? ''),
        name: String(payload.name ?? 'unknown'),
        args: payload.args,
        riskLevel: (payload.riskLevel as 'low' | 'medium' | 'high') ?? 'medium',
        expiresAtMs: typeof payload.expiresAtMs === 'number' ? payload.expiresAtMs : Date.now() + 30_000,
        requestedAt: Date.now(),
     };
     this.app.approvalQueue = [...this.app.approvalQueue, entry];
     const delay = Math.max(0, entry.expiresAtMs - Date.now() + 500);
     window.setTimeout(() => {
        this.app.approvalQueue = this.app.approvalQueue.filter(e => e.id !== entry.id);
     }, delay);
  }
}
