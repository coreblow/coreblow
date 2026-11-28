import type { Command } from "commander";
import type { KanbanTaskStatus } from "../agents/kanban/kanban-db.js";
import { defaultRuntime } from "../runtime.js";
import { formatDocsLink } from "../terminal/links.js";
import { theme } from "../terminal/theme.js";

const VALID_STATUSES = new Set<KanbanTaskStatus>([
  "todo",
  "in_progress",
  "review",
  "done",
  "blocked",
]);

function assertValidStatus(raw: string): KanbanTaskStatus {
  const trimmed = raw.trim() as KanbanTaskStatus;
  if (!VALID_STATUSES.has(trimmed)) {
    throw new Error(
      `Invalid status "${raw}". Expected one of: todo, in_progress, review, done, blocked.`,
    );
  }
  return trimmed;
}

export function registerKanbanCli(program: Command): void {
  const kanban = program
    .command("kanban")
    .description("Manage multi-agent SQLite WAL Kanban boards and tasks")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/kanban", "docs.coreblow.com/cli/kanban")}\n`,
    );

  kanban
    .command("list")
    .description("List tasks on a Kanban board")
    .option("--board <slug>", "Board slug", "default")
    .option("--status <status>", "Filter by status (todo|in_progress|review|done|blocked)")
    .option("--json", "Output as JSON", false)
    .action(async (opts: { board?: string; status?: string; json?: boolean }) => {
      try {
        const status = opts.status ? assertValidStatus(opts.status) : undefined;
        const { KanbanBoardStore } = await import("../agents/kanban/kanban-db.js");
        const store = new KanbanBoardStore({ boardSlug: opts.board });
        try {
          const tasks = store.listTasks(status);
          if (opts.json) {
            defaultRuntime.log(
              JSON.stringify({ boardSlug: store.boardSlug, dbPath: store.dbPath, tasks }, null, 2),
            );
            return;
          }
          if (tasks.length === 0) {
            defaultRuntime.log(`No tasks on board "${store.boardSlug}".`);
            return;
          }
          for (const t of tasks) {
            const owner = t.assignee ? ` @${t.assignee}` : "";
            defaultRuntime.log(`[${t.status}] ${t.id} — ${t.title}${owner}`);
          }
        } finally {
          store.close();
        }
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  kanban
    .command("add")
    .description("Create a task on a Kanban board")
    .argument("<title>", "Task title")
    .option("--board <slug>", "Board slug", "default")
    .option("-d, --description <text>", "Task description", "")
    .option("--id <id>", "Explicit task ID")
    .option("--json", "Output as JSON", false)
    .action(
      async (
        title: string,
        opts: { board?: string; description?: string; id?: string; json?: boolean },
      ) => {
        try {
          const { KanbanBoardStore } = await import("../agents/kanban/kanban-db.js");
          const store = new KanbanBoardStore({ boardSlug: opts.board });
          try {
            const task = store.createTask({
              id: opts.id,
              title,
              description: opts.description,
            });
            if (opts.json) {
              defaultRuntime.log(JSON.stringify({ task }, null, 2));
              return;
            }
            defaultRuntime.log(
              `Created ${task.id} (${task.status}) on board "${task.boardSlug}": ${task.title}`,
            );
          } finally {
            store.close();
          }
        } catch (err) {
          defaultRuntime.error(String(err));
          defaultRuntime.exit(1);
        }
      },
    );

  kanban
    .command("claim")
    .description("Atomically claim a todo task using SQLite WAL BEGIN IMMEDIATE CAS")
    .argument("<taskId>", "Task ID to claim")
    .requiredOption("--worker <id>", "Worker identifier claiming the task")
    .option("--board <slug>", "Board slug", "default")
    .option("--json", "Output as JSON", false)
    .action(async (taskId: string, opts: { board?: string; worker: string; json?: boolean }) => {
      try {
        const { KanbanBoardStore } = await import("../agents/kanban/kanban-db.js");
        const store = new KanbanBoardStore({ boardSlug: opts.board });
        try {
          const result = store.claimTask({ taskId, workerId: opts.worker });
          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
            return;
          }
          if (!result.claimed) {
            defaultRuntime.log(`Failed to claim task ${taskId} (already claimed or missing).`);
            return;
          }
          defaultRuntime.log(
            `Claimed ${taskId} by ${opts.worker} (claimLock=${result.claimLock ?? "none"}).`,
          );
        } finally {
          store.close();
        }
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  kanban
    .command("status")
    .description("Show board summary or inspect/update a task status")
    .argument("[taskId]", "Optional task ID")
    .option("--board <slug>", "Board slug", "default")
    .option("--set <status>", "Update status (todo|in_progress|review|done|blocked)")
    .option("--claim-lock <token>", "Claim lock token when completing or updating a claimed task")
    .option("--json", "Output as JSON", false)
    .action(
      async (
        taskId: string | undefined,
        opts: { board?: string; set?: string; claimLock?: string; json?: boolean },
      ) => {
        try {
          const nextStatus = opts.set ? assertValidStatus(opts.set) : undefined;
          const { KanbanBoardStore } = await import("../agents/kanban/kanban-db.js");
          const store = new KanbanBoardStore({ boardSlug: opts.board });
          try {
            if (taskId && nextStatus) {
              const updated =
                nextStatus === "done" && opts.claimLock
                  ? (() => {
                      const ok = store.completeTask({ taskId, claimLock: opts.claimLock });
                      return ok ? store.getTask(taskId) : null;
                    })()
                  : store.updateTask({
                      taskId,
                      status: nextStatus,
                      claimLock: opts.claimLock,
                    });
              if (opts.json) {
                defaultRuntime.log(
                  JSON.stringify({ updated: Boolean(updated), task: updated }, null, 2),
                );
                return;
              }
              defaultRuntime.log(
                updated
                  ? `Updated ${updated.id} -> ${updated.status}`
                  : `Could not update task ${taskId} (missing or claimLock mismatch).`,
              );
              return;
            }
            if (taskId) {
              const task = store.getTask(taskId);
              if (opts.json) {
                defaultRuntime.log(JSON.stringify({ task }, null, 2));
                return;
              }
              defaultRuntime.log(
                task ? `[${task.status}] ${task.id} — ${task.title}` : `Task ${taskId} not found.`,
              );
              return;
            }
            const tasks = store.listTasks();
            const counts: Record<KanbanTaskStatus, number> = {
              todo: 0,
              in_progress: 0,
              review: 0,
              done: 0,
              blocked: 0,
            };
            for (const task of tasks) {
              counts[task.status] += 1;
            }
            const summary = {
              boardSlug: store.boardSlug,
              journalMode: store.getJournalMode(),
              total: tasks.length,
              counts,
            };
            if (opts.json) {
              defaultRuntime.log(JSON.stringify(summary, null, 2));
              return;
            }
            defaultRuntime.log(
              `Board "${summary.boardSlug}" (${summary.journalMode}): total=${summary.total} todo=${counts.todo} in_progress=${counts.in_progress} review=${counts.review} done=${counts.done} blocked=${counts.blocked}`,
            );
          } finally {
            store.close();
          }
        } catch (err) {
          defaultRuntime.error(String(err));
          defaultRuntime.exit(1);
        }
      },
    );

  kanban.action(async () => {
    kanban.outputHelp();
  });
}
