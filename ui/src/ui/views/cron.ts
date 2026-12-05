import { LitElement, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { t } from "../../i18n/index.ts";
import type { CoreBlowApp } from "../app.ts";
import { renderIcon } from "../icons.ts";

type GatewayCronSchedule =
  | string
  | { kind: "at"; at?: string }
  | { kind: "every"; everyMs?: number; anchorMs?: number }
  | { kind: "cron"; expr?: string; tz?: string };

type GatewayCronJob = {
  id: string;
  name?: string;
  schedule?: GatewayCronSchedule;
  enabled?: boolean;
  lastRun?: number;
  nextRun?: number;
  runCount?: number;
  status?: "idle" | "running" | "error";
  state?: {
    nextRunAtMs?: number;
    runningAtMs?: number;
    lastRunAtMs?: number;
    lastRunStatus?: "ok" | "error" | "skipped";
    lastStatus?: "ok" | "error" | "skipped";
  };
};

type CronJob = {
   id: string;
   name: string;
   schedule: string;
   enabled: boolean;
   lastRun?: number;
   nextRun?: number;
   runCount: number;
   status: "idle" | "running" | "error";
};

export function formatCronSchedule(schedule?: GatewayCronSchedule): string {
   if (!schedule) return "—";
   if (typeof schedule === "string") return schedule;
   if (schedule.kind === "cron") {
      const expr = schedule.expr || "* * * * *";
      return schedule.tz ? `${expr} (${schedule.tz})` : expr;
   }
   if (schedule.kind === "every") {
      const ms = Number(schedule.everyMs ?? 0);
      if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `every ${ms / 3_600_000}h`;
      if (ms >= 60_000 && ms % 60_000 === 0) return `every ${ms / 60_000}m`;
      if (ms >= 1_000 && ms % 1_000 === 0) return `every ${ms / 1_000}s`;
      return `every ${ms}ms`;
   }
   if (schedule.kind === "at") {
      return schedule.at ? `at ${schedule.at}` : "one-shot";
   }
   return "—";
}

export function normalizeCronJob(raw: GatewayCronJob): CronJob {
   const lastStatus = raw.state?.lastRunStatus ?? raw.state?.lastStatus;
   const status: CronJob["status"] = raw.status
      ? raw.status
      : raw.state?.runningAtMs
        ? "running"
        : lastStatus === "error"
          ? "error"
          : "idle";
   return {
      id: String(raw.id ?? ""),
      name: String(raw.name ?? raw.id ?? "unnamed"),
      schedule: formatCronSchedule(raw.schedule),
      enabled: raw.enabled !== false,
      lastRun: typeof raw.lastRun === "number" ? raw.lastRun : raw.state?.lastRunAtMs,
      nextRun: typeof raw.nextRun === "number" ? raw.nextRun : raw.state?.nextRunAtMs,
      runCount: typeof raw.runCount === "number" ? raw.runCount : 0,
      status,
   };
}

@customElement("coreblow-cron-view")
export class CronView extends LitElement {
  @property({ attribute: false }) app!: CoreBlowApp;
  @state() jobs: CronJob[] = [];
  @state() loading = false;

  createRenderRoot() { return this; }

  connectedCallback() {
      super.connectedCallback();
      this.loadJobs();
  }

  private async loadJobs() {
      const client = this.app.gateway.getClient();
      if (!client?.connected) return;
      this.loading = true;
      try {
         const res = await client
            .request<{ jobs?: GatewayCronJob[] }>("cron.list", { includeDisabled: true })
            .catch(() => null);
         this.jobs = Array.isArray(res?.jobs) ? res.jobs.map(normalizeCronJob) : [];
      } catch { this.jobs = []; }
      this.loading = false;
  }

  private async toggleJob(id: string, enabled: boolean) {
      const client = this.app.gateway.getClient();
      if (!client?.connected) return;
      await client.request("cron.update", { id, patch: { enabled } }).catch(() => {});
      this.loadJobs();
  }

  private async triggerJob(id: string) {
      const client = this.app.gateway.getClient();
      if (!client?.connected) return;
      await client.request("cron.run", { id, mode: "force" }).catch(() => {});
      this.app.addEventLog(`[CRON] Triggered job ${id}`);
      this.loadJobs();
  }

  private formatTime(ts?: number): string {
      if (!ts) return "—";
      const diff = Date.now() - ts;
      if (diff < 60_000) return t("sessions.justNow");
      if (diff < 3_600_000) return t("sessions.minutesAgo", { count: String(Math.round(diff / 60_000)) });
      if (diff < 86_400_000) return t("sessions.hoursAgo", { count: String(Math.round(diff / 3_600_000)) });
      return new Date(ts).toLocaleDateString();
  }

  private statusDot(status: string) {
      const color = status === "running" ? "var(--warning, #f59e0b)" : status === "error" ? "var(--destructive, #ef4444)" : "var(--success, #22c55e)";
      return html`<span style="width: 8px; height: 8px; border-radius: 50%; background: ${color}; ${status === 'running' ? 'animation: toolPulse 1.5s ease-in-out infinite;' : ''}"></span>`;
  }

  render() {
    return html`
      <div style="display: flex; flex-direction: column; gap: 16px;">

         <div class="card">
            <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
               <div style="flex: 1; min-width: 240px;">
                  <h1 class="card-title" style="margin: 0; display: flex; align-items: center; gap: 8px;">
                     ${renderIcon("clock", "16px")}
                     <span>${t("cron.title")}</span>
                     <span style="font-size: 11px; padding: 2px 8px; border-radius: 12px; background: rgba(34,197,94,0.12); color: var(--ok, #22c55e); font-family: var(--mono); font-weight: 600;">24/7 Active Scheduler</span>
                  </h1>
                  <div class="card-sub">${t("cron.scheduledSummary", { count: String(this.jobs.length) })} · CLI command: <code style="font-family: var(--mono); font-size: 11px; color: var(--accent);">coreblow cron</code></div>
               </div>
               <button style="background: var(--bg-elevated); border: 1px solid var(--border); padding: 6px 12px; border-radius: var(--radius-sm); cursor: pointer; color: var(--foreground); font-size: 12px; display: inline-flex; align-items: center; gap: 6px;"
                @click=${() => this.loadJobs()}>${renderIcon("refresh", "12px")} ${t("common.refresh")}</button>
            </div>
         </div>

         ${this.loading ? html`<div style="text-align: center; padding: 40px; color: var(--muted);">${t("cron.loading")}</div>` : ""}

         ${!this.loading && this.jobs.length === 0 ? html`
            <div class="card" style="text-align: center; padding: 40px;">
               <div style="margin-bottom: 8px;">${renderIcon("clock", "36px", "color: var(--muted); opacity: 0.4;")}</div>
               <div style="color: var(--muted);">${t("cron.emptyTitle")}</div>
               <div style="font-size: 12px; color: var(--muted); margin-top: 4px;">${t("cron.emptySubtitle")}</div>
            </div>
         ` : ""}

         ${this.jobs.length > 0 ? html`
            <div class="card" style="padding: 0; overflow: hidden;">
               <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                  <thead>
                     <tr style="background: var(--bg-elevated); border-bottom: 1px solid var(--border);">
                        <th style="padding: 10px 12px; text-align: left; color: var(--muted);">${t("common.status")}</th>
                        <th style="padding: 10px 12px; text-align: left; color: var(--muted);">${t("cron.name")}</th>
                        <th style="padding: 10px 12px; text-align: left; color: var(--muted);">${t("cron.schedule")}</th>
                        <th style="padding: 10px 12px; text-align: center; color: var(--muted);">${t("cron.runs")}</th>
                        <th style="padding: 10px 12px; text-align: right; color: var(--muted);">${t("cron.lastRun")}</th>
                        <th style="padding: 10px 12px; text-align: center; color: var(--muted);">${t("common.actions")}</th>
                     </tr>
                  </thead>
                  <tbody>
                     ${this.jobs.map(job => html`
                        <tr style="border-bottom: 1px solid var(--border); ${!job.enabled ? 'opacity: 0.5;' : ''}">
                           <td style="padding: 10px 12px;">${this.statusDot(job.status)}</td>
                           <td style="padding: 10px 12px; font-weight: 600;">${job.name || job.id}</td>
                           <td style="padding: 10px 12px; font-family: var(--mono); font-size: 12px; color: var(--accent);">${job.schedule}</td>
                           <td style="padding: 10px 12px; text-align: center;">${job.runCount}</td>
                           <td style="padding: 10px 12px; text-align: right; font-size: 12px; color: var(--muted);">${this.formatTime(job.lastRun)}</td>
                           <td style="padding: 10px 12px; text-align: center;">
                              <div style="display: flex; gap: 4px; justify-content: center;">
                                 <button style="background: none; border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 4px 8px; cursor: pointer; font-size: 11px; color: var(--foreground);"
                                  @click=${() => this.triggerJob(job.id)} title=${t("cron.runNow")}>▶️</button>
                                 <button style="background: none; border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 4px 8px; cursor: pointer; font-size: 11px; color: ${job.enabled ? 'var(--warning)' : 'var(--success)'};"
                                  @click=${() => this.toggleJob(job.id, !job.enabled)} title=${job.enabled ? t("common.disabled") : t("common.enabled")}>
                                    ${job.enabled ? "⏸" : "▶"}
                                 </button>
                              </div>
                           </td>
                        </tr>
                     `)}
                  </tbody>
               </table>
            </div>
         ` : ""}
      </div>
    `;
  }
}
