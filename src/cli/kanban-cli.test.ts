import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isGatewayMethodClassified } from "../gateway/method-scopes.js";
import { kanbanHandlers } from "../gateway/server-methods/kanban.js";
import { defaultRuntime } from "../runtime.js";
import { registerKanbanCli } from "./kanban-cli.js";

describe("Multi-Agent Kanban live wiring (Gateway RPC + scopes + CLI)", () => {
  const tempDirs: string[] = [];
  const prevStateDir = process.env.COREBLOW_STATE_DIR;

  function makeStateDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-kanban-live-"));
    tempDirs.push(dir);
    process.env.COREBLOW_STATE_DIR = dir;
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevStateDir === undefined) {
      delete process.env.COREBLOW_STATE_DIR;
    } else {
      process.env.COREBLOW_STATE_DIR = prevStateDir;
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function callHandler(
    method: keyof typeof kanbanHandlers,
    params: Record<string, unknown>,
  ): { ok: boolean; payload: Record<string, unknown> | undefined; error: unknown } {
    let ok = false;
    let payload: Record<string, unknown> | undefined;
    let error: unknown;
    void kanbanHandlers[method]({
      req: { type: "req", id: "1", method: String(method), params },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond: (success, res, err) => {
        ok = success;
        payload = res as Record<string, unknown> | undefined;
        error = err;
      },
      context: {} as never,
    });
    return { ok, payload, error };
  }

  it("classifies all kanban.* Gateway RPC methods and handles create/list/claim/update/complete", () => {
    makeStateDir();
    for (const method of [
      "kanban.list",
      "kanban.create",
      "kanban.claim",
      "kanban.update",
      "kanban.complete",
    ] as const) {
      expect(isGatewayMethodClassified(method)).toBe(true);
    }

    const created = callHandler("kanban.create", {
      boardSlug: "ops",
      id: "task-gw-1",
      title: "Verify gateway RPC",
    });
    expect(created.ok).toBe(true);

    const listed = callHandler("kanban.list", { boardSlug: "ops" });
    expect(listed.ok).toBe(true);
    expect(listed.payload?.tasks).toHaveLength(1);

    const claimed = callHandler("kanban.claim", {
      boardSlug: "ops",
      taskId: "task-gw-1",
      workerId: "worker-1",
    });
    expect(claimed.ok).toBe(true);
    expect(claimed.payload?.claimed).toBe(true);
    const claimLock = String(claimed.payload?.claimLock);

    const updated = callHandler("kanban.update", {
      boardSlug: "ops",
      taskId: "task-gw-1",
      status: "review",
      claimLock,
    });
    expect(updated.ok).toBe(true);
    expect((updated.payload?.task as { status?: string })?.status).toBe("review");

    const completed = callHandler("kanban.complete", {
      boardSlug: "ops",
      taskId: "task-gw-1",
      claimLock,
    });
    expect(completed.ok).toBe(true);
    expect(completed.payload?.completed).toBe(true);
    expect((completed.payload?.task as { status?: string })?.status).toBe("done");
  });

  it("executes coreblow kanban add, list, claim, and status --json", async () => {
    makeStateDir();
    const jsonPayloads: unknown[] = [];
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value: unknown) => {
      jsonPayloads.push(value);
    });

    const program = new Command();
    registerKanbanCli(program);

    await program.parseAsync([
      "node",
      "coreblow",
      "kanban",
      "add",
      "CLI task",
      "--id",
      "cli-1",
      "--json",
    ]);
    await program.parseAsync(["node", "coreblow", "kanban", "list", "--json"]);
    await program.parseAsync([
      "node",
      "coreblow",
      "kanban",
      "claim",
      "cli-1",
      "--worker",
      "cli-worker",
      "--json",
    ]);
    await program.parseAsync(["node", "coreblow", "kanban", "status", "--json"]);

    expect(jsonPayloads).toHaveLength(4);
    const listed = jsonPayloads[1] as { tasks: Array<{ id: string }> };
    expect(listed.tasks.map((t) => t.id)).toEqual(["cli-1"]);

    const claimed = jsonPayloads[2] as { claimed: boolean; claimLock: string };
    expect(claimed.claimed).toBe(true);
    expect(claimed.claimLock).toContain("cli-worker:");

    const summary = jsonPayloads[3] as {
      journalMode: string;
      total: number;
      counts: Record<string, number>;
    };
    expect(summary.journalMode).toBe("wal");
    expect(summary.total).toBe(1);
    expect(summary.counts.in_progress).toBe(1);
  });
});
