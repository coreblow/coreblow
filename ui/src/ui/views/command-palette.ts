import { LitElement, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { t } from "../../i18n/index.ts";
import type { CoreBlowApp } from "../app.ts";
import { renderIcon, type IconName } from "../icons.ts";

type PaletteItem = {
   id: string;
   labelKey: string;
   icon: IconName;
   category: "navigation" | "action" | "rpc";
   action: string;
   descriptionKey?: string;
};

const PALETTE_ITEMS: PaletteItem[] = [
   { id: "nav-overview", labelKey: "tabs.overview", icon: "barChart", category: "navigation", action: "nav:overview" },
   { id: "nav-chat", labelKey: "tabs.chat", icon: "messageSquare", category: "navigation", action: "nav:chat" },
   { id: "nav-sessions", labelKey: "tabs.sessions", icon: "fileText", category: "navigation", action: "nav:sessions" },
   { id: "nav-agents", labelKey: "tabs.aiAgents", icon: "bot", category: "navigation", action: "nav:aiAgents" },
   { id: "nav-config", labelKey: "config.title", icon: "settings", category: "navigation", action: "nav:config" },
   { id: "nav-debug", labelKey: "debug.title", icon: "search", category: "navigation", action: "nav:debug" },
   { id: "nav-usage", labelKey: "usage.title", icon: "activity", category: "navigation", action: "nav:usage" },
   { id: "nav-skills", labelKey: "skills.title", icon: "zap", category: "navigation", action: "nav:skills" },
   { id: "nav-logs", labelKey: "logs.title", icon: "scrollText", category: "navigation", action: "nav:logs" },
   { id: "nav-cron", labelKey: "cron.title", icon: "clock", category: "navigation", action: "nav:cron" },
   { id: "act-reconnect", labelKey: "overview.status.reconnect", icon: "refresh", category: "action", action: "act:reconnect", descriptionKey: "overview.status.reconnectWs" },
   { id: "act-new-session", labelKey: "chat.newSession", icon: "plus", category: "action", action: "act:new-session", descriptionKey: "chat.createSession" },
   { id: "rpc-health", labelKey: "debug.rpcHealth", icon: "heart", category: "rpc", action: "rpc:health", descriptionKey: "overview.health.checkHealth" },
   { id: "rpc-sessions", labelKey: "debug.rpcSessions", icon: "fileText", category: "rpc", action: "rpc:sessions.list", descriptionKey: "sessions.list" },
   { id: "rpc-models", labelKey: "debug.rpcModels", icon: "bot", category: "rpc", action: "rpc:models.list", descriptionKey: "usage.listModels" },
];

@customElement("coreblow-command-palette")
export class CommandPalette extends LitElement {
  @property({ attribute: false }) app!: CoreBlowApp;
  @state() open = false;
  @state() query = "";
  @state() selectedIndex = 0;

  createRenderRoot() { return this; }

  connectedCallback() {
      super.connectedCallback();
      document.addEventListener("keydown", this._handleKeydown);
  }

  disconnectedCallback() {
      super.disconnectedCallback();
      document.removeEventListener("keydown", this._handleKeydown);
  }

  private _handleKeydown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
         e.preventDefault();
         this.toggle();
         return;
      }
      if (!this.open) return;
      if (e.key === "Escape") { this.close(); return; }
      if (e.key === "ArrowDown") { e.preventDefault(); this.selectedIndex = Math.min(this.selectedIndex + 1, this.filtered.length - 1); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); this.selectedIndex = Math.max(this.selectedIndex - 1, 0); return; }
      if (e.key === "Enter") { e.preventDefault(); this.executeItem(this.filtered[this.selectedIndex]); return; }
  };

  toggle() { this.open = !this.open; if (this.open) { this.query = ""; this.selectedIndex = 0; } }
  close() { this.open = false; }

  private get filtered(): PaletteItem[] {
      if (!this.query) return PALETTE_ITEMS;
      const q = this.query.toLowerCase();
      return PALETTE_ITEMS.filter(item =>
         this.labelFor(item).toLowerCase().includes(q) || this.descriptionFor(item).toLowerCase().includes(q)
      );
  }

  private labelFor(item: PaletteItem): string {
      return t(item.labelKey);
  }

  private descriptionFor(item: PaletteItem): string {
      return item.descriptionKey ? t(item.descriptionKey) : "";
  }

  private executeItem(item?: PaletteItem) {
      if (!item) return;
      this.close();

      if (item.action.startsWith("nav:")) {
         const tab = item.action.replace("nav:", "");
         this.app.setTab(tab as any);
      } else if (item.action === "act:reconnect") {
         this.app.gateway.reconnect();
      } else if (item.action === "act:new-session") {
         const client = this.app.gateway.getClient();
         if (client?.connected) {
            client
              .request<{ key?: string; sessionId?: string; id?: string }>("sessions.create", {})
              .then((res) => {
                const nextKey = res?.key ?? res?.id ?? res?.sessionId;
                if (nextKey) {
                  this.app.chat.sessionKey = nextKey;
                  this.app.applySettings({ ...this.app.settings, sessionKey: nextKey });
                  this.app.setTab("chat" as any);
                }
              })
              .catch(() => {});
         }
      } else if (item.action.startsWith("rpc:")) {
         const method = item.action.replace("rpc:", "");
         this.app.setTab("debug" as any);
         // Dispatch to debug view
         this.app.addEventLog(`[CMD] Executed ${method}`);
      }
  }

  private categoryLabel(cat: string): string {
      if (cat === "navigation") return t("nav.navigate");
      if (cat === "action") return t("common.actions");
      if (cat === "rpc") return t("debug.rpc");
      return cat;
  }

  render() {
    if (!this.open) return html``;
    const items = this.filtered;
    const grouped = new Map<string, PaletteItem[]>();
    for (const item of items) {
       if (!grouped.has(item.category)) grouped.set(item.category, []);
       grouped.get(item.category)!.push(item);
    }
    let globalIndex = 0;

    return html`
      <div role="dialog" aria-modal="true" aria-label="Command Palette" class="approval-overlay" @click=${(e: Event) => { if (e.target === e.currentTarget) this.close(); }}
           style="z-index: 10000; align-items: flex-start; padding-top: 15vh;">
         <div style="background: var(--bg-surface, #1e1e2e); border: 1px solid var(--border); border-radius: var(--radius-lg, 12px); width: 90%; max-width: 540px; box-shadow: 0 20px 60px rgba(0,0,0,0.5); animation: modalSlideIn 0.15s ease; overflow: hidden;">

            <!-- Search Input -->
            <div style="padding: 12px 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 8px;">
               <span style="color: var(--muted); font-size: 14px; display: inline-flex; align-items: center;">${renderIcon("search", "15px")}</span>
               <input autofocus aria-label=${t("overview.palette.placeholder")}
                      style="flex: 1; background: transparent; border: none; color: var(--foreground); font-size: 14px; font-family: var(--font-sans);"
                      placeholder=${t("overview.palette.placeholder")}
                      .value=${this.query}
                      @input=${(e: Event) => { this.query = (e.target as HTMLInputElement).value; this.selectedIndex = 0; }} />
               <kbd style="font-size: 10px; padding: 2px 6px; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 4px; color: var(--muted);">ESC</kbd>
            </div>

            <!-- Results -->
            <div style="max-height: 400px; overflow-y: auto; padding: 8px 0;">
               ${items.length === 0 ? html`
                  <div style="padding: 24px; text-align: center; color: var(--muted); font-size: 13px;">${t("overview.palette.noResults")}</div>
               ` : ""}
               ${[...grouped.entries()].map(([cat, catItems]) => {
                  return html`
                     <div style="padding: 6px 16px 4px; font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.08em; font-weight: 700;">${this.categoryLabel(cat)}</div>
                     ${catItems.map(item => {
                        const idx = globalIndex++;
                        const isSelected = idx === this.selectedIndex;
                        return html`
                           <button type="button"
                                style="width: 100%; font: inherit; text-align: left; border: none; padding: 8px 16px; display: flex; align-items: center; gap: 10px; cursor: pointer; background: ${isSelected ? 'var(--bg-elevated)' : 'transparent'}; color: inherit; transition: background 0.1s;"
                                @click=${() => this.executeItem(item)}
                                @mouseenter=${() => this.selectedIndex = idx}>
                              <span style="font-size: 14px; min-width: 24px; display: flex; align-items: center; justify-content: center; color: var(--muted);">${renderIcon(item.icon, "16px")}</span>
                              <div style="flex: 1;">
                                 <div style="font-size: 13px; font-weight: ${isSelected ? '600' : '400'};">${this.labelFor(item)}</div>
                                 ${this.descriptionFor(item) ? html`<div style="font-size: 11px; color: var(--muted);">${this.descriptionFor(item)}</div>` : ""}
                              </div>
                              ${isSelected ? html`<span style="font-size: 11px; color: var(--muted);">↵</span>` : ""}
                           </button>
                        `;
                     })}
                  `;
               })}
            </div>

            <!-- Footer -->
            <div style="padding: 8px 16px; border-top: 1px solid var(--border); display: flex; gap: 12px; font-size: 10px; color: var(--muted);">
               <span>${t("overview.palette.navigateHint")}</span>
               <span>${t("overview.palette.selectHint")}</span>
               <span>${t("overview.palette.closeHint")}</span>
               <span style="margin-left: auto;">${t("overview.palette.toggleHint")}</span>
            </div>
         </div>
      </div>
    `;
  }
}
