import { KanbanBoardStore, type KanbanTaskStatus } from "../../agents/kanban/kanban-db.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const VALID_KANBAN_STATUSES = new Set<KanbanTaskStatus>([
  "todo",
  "in_progress",
  "review",
  "done",
  "blocked",
]);

function withBoard<T>(boardSlug: unknown, fn: (store: KanbanBoardStore) => T): T {
  const slug = typeof boardSlug === "string" && boardSlug.trim() ? boardSlug.trim() : undefined;
  const store = new KanbanBoardStore({ boardSlug: slug });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export const kanbanHandlers: GatewayRequestHandlers = {
  "kanban.list": ({ params, respond }) => {
    const rawStatus = typeof params?.status === "string" ? params.status.trim() : undefined;
    if (rawStatus && !VALID_KANBAN_STATUSES.has(rawStatus as KanbanTaskStatus)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid status: ${rawStatus}`),
      );
      return;
    }
    try {
      const result = withBoard(params?.boardSlug, (store) => ({
        boardSlug: store.boardSlug,
        tasks: store.listTasks(rawStatus as KanbanTaskStatus | undefined),
      }));
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
    }
  },
  "kanban.create": ({ params, respond }) => {
    const title = typeof params?.title === "string" ? params.title.trim() : "";
    if (!title) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "title required"));
      return;
    }
    const id = typeof params?.id === "string" ? params.id.trim() : undefined;
    const description = typeof params?.description === "string" ? params.description : undefined;
    const coreflowContract =
      params?.coreflowContract && typeof params.coreflowContract === "object"
        ? (params.coreflowContract as Record<string, unknown>)
        : undefined;
    try {
      const task = withBoard(params?.boardSlug, (store) =>
        store.createTask({ id, title, description, coreflowContract }),
      );
      respond(true, { task }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
    }
  },
  "kanban.claim": ({ params, respond }) => {
    const taskId = typeof params?.taskId === "string" ? params.taskId.trim() : "";
    const workerId = typeof params?.workerId === "string" ? params.workerId.trim() : "";
    if (!taskId || !workerId) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "taskId and workerId required"),
      );
      return;
    }
    try {
      const claimed = withBoard(params?.boardSlug, (store) =>
        store.claimTask({ taskId, workerId }),
      );
      respond(true, claimed, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
    }
  },
  "kanban.update": ({ params, respond }) => {
    const taskId = typeof params?.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "taskId required"));
      return;
    }
    const statusRaw = typeof params?.status === "string" ? params.status.trim() : undefined;
    if (statusRaw && !VALID_KANBAN_STATUSES.has(statusRaw as KanbanTaskStatus)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid status: ${statusRaw}`),
      );
      return;
    }
    const title = typeof params?.title === "string" ? params.title : undefined;
    const description = typeof params?.description === "string" ? params.description : undefined;
    const assignee =
      params?.assignee === null || typeof params?.assignee === "string"
        ? (params.assignee as string | null)
        : undefined;
    const claimLock = typeof params?.claimLock === "string" ? params.claimLock.trim() : undefined;
    try {
      const task = withBoard(params?.boardSlug, (store) =>
        store.updateTask({
          taskId,
          status: statusRaw as KanbanTaskStatus | undefined,
          title,
          description,
          assignee,
          claimLock,
        }),
      );
      respond(true, { task }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
    }
  },
  "kanban.complete": ({ params, respond }) => {
    const taskId = typeof params?.taskId === "string" ? params.taskId.trim() : "";
    const claimLock = typeof params?.claimLock === "string" ? params.claimLock.trim() : "";
    if (!taskId || !claimLock) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "taskId and claimLock required"),
      );
      return;
    }
    try {
      const result = withBoard(params?.boardSlug, (store) => {
        const completed = store.completeTask({ taskId, claimLock });
        const task = store.getTask(taskId);
        return { completed, task };
      });
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
    }
  },
};
