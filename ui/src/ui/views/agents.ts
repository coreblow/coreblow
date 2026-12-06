import { LitElement, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { t } from "../../i18n/index.ts";
import type { CoreBlowApp } from "../app.ts";
import { renderIcon } from "../icons.ts";

type AgentRow = {
   id: string;
   name: string;
   model: string;
   state: string;
   turnCount: number;
   totalTokens: number;
   identity?: { name?: string };
};

export function buildAgentCanonicalSessionKey(agentId: string): string {
   const normalized = (agentId || "").trim().toLowerCase() || "main";
   return `agent:${normalized}:main`;
}

export function buildAgentsCreatePayload(input: {
   name?: string;
   workspace?: string;
}): { name: string; workspace: string } {
   const name = input.name?.trim() || `Agent ${Date.now()}`;
   const slug =
      name
         .toLowerCase()
         .replace(/[^a-z0-9-]+/g, "-")
         .replace(/^-+|-+$/g, "") || "agent";
   const workspace = input.workspace?.trim() || `~/.coreblow/workspace-${slug}`;
   return { name, workspace };
}

@customElement("coreblow-agents-view")
export class AgentsView extends LitElement {
  @property({ attribute: false }) app!: CoreBlowApp;
  @state() agents: AgentRow[] = [];
  @state() loading = false;
  @state() tools: { name: string; description?: string; category?: string }[] = [];
  @state() showCreateForm = false;
  @state() newName = "";
  @state() newWorkspace = "";
  @state() newModel = "";
  @state() createError: string | null = null;

  createRenderRoot() { return this; }

  connectedCallback() {
      super.connectedCallback();
      this.loadData();
  }

  private async loadData() {
      const client = this.app.gateway.getClient();
      if (!client?.connected) return;
      this.loading = true;
      try {
         const [agentsRes, toolsRes] = await Promise.all([
            client.request<{ agents?: Partial<AgentRow>[] } | Partial<AgentRow>[]>("agents.list", {}),
            client.request<{
               groups?: Array<{
                  id?: string;
                  label?: string;
                  tools?: Array<{ id?: string; label?: string; name?: string; description?: string }>;
               }>;
               tools?: { name: string; description?: string; category?: string }[];
            }>("tools.catalog", {}).catch(() => ({ groups: [], tools: [] })),
         ]);
         const rawAgents = Array.isArray(agentsRes) ? agentsRes : (agentsRes?.agents ?? []);
         this.agents = rawAgents.map((a) => ({
            id: String(a.id ?? ""),
            name: String(a.name ?? a.identity?.name ?? a.id ?? "Agent"),
            model: a.model ?? "",
            state: a.state ?? "idle",
            turnCount: Number.isFinite(Number(a.turnCount)) ? Number(a.turnCount) : 0,
            totalTokens: Number.isFinite(Number(a.totalTokens)) ? Number(a.totalTokens) : 0,
         }));
         if (Array.isArray(toolsRes?.groups) && toolsRes.groups.length > 0) {
            this.tools = toolsRes.groups.flatMap((group) =>
               (group.tools ?? []).map((tool) => ({
                  name: tool.id ?? tool.name ?? tool.label ?? "unknown",
                  description: tool.description,
                  category: group.label ?? group.id ?? "general",
               })),
            );
         } else {
            this.tools = toolsRes?.tools ?? [];
         }
      } catch { this.agents = []; this.tools = []; }
      this.loading = false;
  }

  private async createAgent() {
      const client = this.app.gateway.getClient();
      if (!client?.connected) return;
      this.createError = null;
      try {
         const payload = buildAgentsCreatePayload({
            name: this.newName,
            workspace: this.newWorkspace,
         });
         const created = await client.request<{ agentId?: string }>("agents.create", payload);
         const model = this.newModel.trim();
         if (model && created?.agentId) {
            await client.request("agents.update", { agentId: created.agentId, model });
         }
         this.showCreateForm = false;
         this.newName = "";
         this.newWorkspace = "";
         this.newModel = "";
         await this.loadData();
      } catch (err) {
         this.createError = err instanceof Error ? err.message : String(err);
      }
  }

  private async deleteAgent(id: string) {
      const client = this.app.gateway.getClient();
      if (!client?.connected) return;
      await client.request("agents.delete", { agentId: id }).catch(() => {});
      this.loadData();
  }

  private openAgentChat(agentId: string) {
      const canonicalKey = buildAgentCanonicalSessionKey(agentId);
      if (typeof this.app.chat?.selectSession === "function") {
         this.app.chat.selectSession(canonicalKey);
      } else {
         this.app.chat.sessionKey = canonicalKey;
         this.app.applySettings?.({ ...this.app.settings, sessionKey: canonicalKey });
         const client = this.app.gateway?.getClient?.();
         if (client?.connected) {
            void client.request("chat.history", { sessionKey: canonicalKey }).catch(() => {});
         }
      }
      this.app.setTab("chat" as any);
  }

  private renderAgentCard(a: AgentRow) {
      const stateColor = a.state === "idle" ? "var(--success, #22c55e)" : a.state === "running" ? "var(--warning, #f59e0b)" : "var(--muted)";
      return html`
         <div style="background: var(--bg-elevated); padding: 16px; border-radius: var(--radius-md, 8px); border: 1px solid var(--border); transition: border-color 0.15s;">
            <div style="display: flex; align-items: center; gap: 10px;">
               <div style="width: 32px; height: 32px; border-radius: var(--radius-sm); background: var(--accent-subtle); color: var(--accent); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                  ${renderIcon("bot", "18px")}
               </div>
               <div style="flex: 1;">
                  <div style="font-weight: 700; font-size: 14px;">${a.name || t("agents.agentLabel")}</div>
                  <div style="font-size: 11px; font-family: var(--mono); color: var(--muted);">${a.id.length > 24 ? a.id.slice(0, 24) + "…" : a.id}</div>
               </div>
               <span style="width: 8px; height: 8px; border-radius: 50%; background: ${stateColor};"></span>
            </div>

            <div style="margin-top: 12px; display: grid; grid-template-columns: 1fr 1fr; gap: 8px; font-size: 12px;">
               <div>
                  <div style="color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em;">${t("agents.model")}</div>
                  <div style="font-family: var(--mono); margin-top: 2px;">${a.model || t("chat.defaultModel")}</div>
               </div>
               <div>
                  <div style="color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em;">${t("agents.state")}</div>
                  <div style="margin-top: 2px; color: ${stateColor}; font-weight: 600;">${a.state}</div>
               </div>
               <div>
                  <div style="color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em;">${t("agents.turns")}</div>
                  <div style="margin-top: 2px;">${Number.isFinite(Number(a.turnCount)) ? Number(a.turnCount) : 0}</div>
               </div>
               <div>
                  <div style="color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em;">${t("agents.tokens")}</div>
                  <div style="font-family: var(--mono); margin-top: 2px;">${(() => {
                    const tok = Number.isFinite(Number(a.totalTokens)) ? Math.max(0, Number(a.totalTokens)) : 0;
                    return tok > 1000 ? (tok / 1000).toFixed(1) + "K" : tok;
                  })()}</div>
               </div>
            </div>

            <div style="margin-top: 12px; display: flex; gap: 6px;">
               <button style="flex: 1; background: var(--accent); color: white; border: none; padding: 6px; border-radius: var(--radius-sm); cursor: pointer; font-size: 11px; font-weight: 600; display: flex; align-items: center; justify-content: center; gap: 6px;"
                @click=${() => this.openAgentChat(a.id)}>
                  ${renderIcon("messageSquare", "12px")}
                  <span>${t("tabs.chat")}</span>
               </button>
               <button style="background: none; border: 1px solid var(--border); padding: 6px 10px; border-radius: var(--radius-sm); cursor: pointer; font-size: 11px; color: var(--destructive, #ef4444); display: flex; align-items: center; justify-content: center;"
                @click=${() => this.deleteAgent(a.id)}>
                  ${renderIcon("trash", "13px")}
               </button>
            </div>
         </div>
      `;
  }

  private renderToolsList() {
      if (this.tools.length === 0) return "";
      const grouped = new Map<string, typeof this.tools>();
      for (const t of this.tools) {
         const cat = t.category || "general";
         if (!grouped.has(cat)) grouped.set(cat, []);
         grouped.get(cat)!.push(t);
      }
      return html`
         <div class="card">
            <h2 class="card-title" style="margin: 0; font-size: 14px; display: flex; align-items: center; gap: 8px;">
               ${renderIcon("wrench", "16px", "color: var(--muted);")}
               <span>${t("agents.registeredTools")}</span>
            </h2>
            <div class="card-sub">${t("agents.toolsAvailable", { count: String(this.tools.length) })}</div>
            <div style="margin-top: 12px;">
               ${[...grouped.entries()].map(([cat, items]) => html`
                  <div style="margin-bottom: 12px;">
                     <div style="font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; margin-bottom: 6px;">${cat}</div>
                     <div style="display: flex; flex-wrap: wrap; gap: 6px;">
                        ${items.map(t => html`
                           <span title="${t.description || t.name}" style="font-family: var(--mono); font-size: 11px; padding: 3px 10px; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--accent, #6366f1); cursor: default;">${t.name}</span>
                        `)}
                     </div>
                  </div>
               `)}
            </div>
         </div>
      `;
  }

  render() {
    return html`
      <div style="display: flex; flex-direction: column; gap: 16px;">

         <!-- Header -->
         <div class="card">
            <div style="display: flex; align-items: center; gap: 12px;">
               <div style="flex: 1;">
                  <h1 class="card-title" style="margin: 0; display: flex; align-items: center; gap: 8px;">
                     ${renderIcon("bot", "18px", "color: var(--accent);")}
                     <span>${t("agents.title")}</span>
                  </h1>
                  <div class="card-sub">${t("agents.activeSummary", { count: String(this.agents.length) })}</div>
               </div>
               <button class="btn" style="background: var(--accent); color: white; border: none; padding: 8px 16px; border-radius: var(--radius-sm); cursor: pointer; font-weight: 600; display: flex; align-items: center; gap: 6px;"
                @click=${() => this.showCreateForm = !this.showCreateForm}>
                  ${renderIcon("plus", "13px")}
                  <span>${t("agents.newAgent")}</span>
               </button>
               <button class="btn" style="background: var(--bg-elevated); border: 1px solid var(--border); padding: 8px 12px; border-radius: var(--radius-sm); cursor: pointer; color: var(--foreground); display: flex; align-items: center; gap: 6px;"
                @click=${() => this.loadData()}>
                  ${renderIcon("refresh", "13px")}
                  <span>${t("common.refresh")}</span>
               </button>
            </div>

            ${this.showCreateForm ? html`
               <div style="margin-top: 16px; padding: 16px; background: var(--bg-elevated); border-radius: var(--radius-sm); border: 1px solid var(--border);">
                  <div style="font-weight: 600; font-size: 13px; margin-bottom: 10px;">${t("agents.createAgent")}</div>
                  <div style="display: grid; gap: 8px;">
                     <input aria-label="Agent name"
                            style="background: var(--bg-surface, #1a1a2e); border: 1px solid var(--border); padding: 8px 10px; border-radius: var(--radius-sm); color: var(--foreground); font-size: 12px;"
                            placeholder="Agent name (optional)"
                            .value=${this.newName}
                            @input=${(e: Event) => this.newName = (e.target as HTMLInputElement).value} />
                     <input aria-label="Agent workspace path"
                            style="background: var(--bg-surface, #1a1a2e); border: 1px solid var(--border); padding: 8px 10px; border-radius: var(--radius-sm); color: var(--foreground); font-family: var(--mono); font-size: 12px;"
                            placeholder="Workspace path (optional, e.g. ~/.coreblow/workspace-agent)"
                            .value=${this.newWorkspace}
                            @input=${(e: Event) => this.newWorkspace = (e.target as HTMLInputElement).value} />
                     <input aria-label=${t("agents.modelPlaceholder")}
                            style="background: var(--bg-surface, #1a1a2e); border: 1px solid var(--border); padding: 8px 10px; border-radius: var(--radius-sm); color: var(--foreground); font-family: var(--mono); font-size: 12px;"
                            placeholder=${t("agents.modelPlaceholder")}
                            .value=${this.newModel}
                            @input=${(e: Event) => this.newModel = (e.target as HTMLInputElement).value} />
                     ${this.createError ? html`
                        <div style="font-size: 12px; color: var(--destructive, #ef4444);">${this.createError}</div>
                     ` : ""}
                     <div style="display: flex; gap: 8px; justify-content: flex-end;">
                        <button style="background: none; border: 1px solid var(--border); padding: 6px 14px; border-radius: var(--radius-sm); cursor: pointer; color: var(--muted); font-size: 12px;"
                         @click=${() => { this.showCreateForm = false; this.createError = null; }}>${t("agents.cancel")}</button>
                        <button style="background: var(--accent); color: white; border: none; padding: 6px 14px; border-radius: var(--radius-sm); cursor: pointer; font-weight: 600; font-size: 12px;"
                         @click=${this.createAgent}>${t("agents.create")}</button>
                     </div>
                  </div>
               </div>
            ` : ""}
         </div>

         ${this.loading ? html`<div style="text-align: center; padding: 40px; color: var(--muted);">${t("agents.loading")}</div>` : ""}

         ${!this.loading && this.agents.length === 0 ? html`
            <div class="card" style="text-align: center; padding: 40px;">
               <div style="display: flex; justify-content: center; margin-bottom: 12px; opacity: 0.3; color: var(--accent);">
                  ${renderIcon("bot", "40px")}
               </div>
               <div style="color: var(--muted);">${t("agents.emptyTitle")}</div>
               <div style="font-size: 12px; color: var(--muted); margin-top: 4px;">${t("agents.emptySubtitle")}</div>
            </div>
         ` : ""}

         ${this.agents.length > 0 ? html`
            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px;">
               ${this.agents.map(a => this.renderAgentCard(a))}
            </div>
         ` : ""}

         ${this.renderToolsList()}
      </div>
    `;
  }
}
