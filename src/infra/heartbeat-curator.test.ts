import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveManagedCuratorSkills, type CuratorManagedSkill } from "../agents/skills/curator.js";
import { registerSkillsCli } from "../cli/skills-cli.js";
import type { CoreBlowConfig } from "../config/types.js";
import { defaultRuntime } from "../runtime.js";
import { maybeRunIdleSkillCurator } from "./heartbeat-runner.js";

describe("Skill Curator live wiring (heartbeat + CLI)", () => {
  const tempDirs: string[] = [];
  const prevStateDir = process.env.COREBLOW_STATE_DIR;

  function makeStateDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-curator-live-"));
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

  it("stays disabled by default in maybeRunIdleSkillCurator and runs cleanly when opt-in enabled on idle", async () => {
    const stateDir = makeStateDir();
    const env = { ...process.env, COREBLOW_STATE_DIR: stateDir };
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const dayMs = 86_400_000;
    const skills: CuratorManagedSkill[] = [
      {
        id: "evo-idle-1",
        name: "evo-idle-1",
        managedBy: "evoloop",
        state: "active",
        lastUsedAtMs: now - 20 * dayMs,
        useCount: 1,
      },
      {
        id: "evo-pinned-1",
        name: "evo-pinned-1",
        managedBy: "evoloop",
        state: "active",
        pinned: true,
        lastUsedAtMs: now - 40 * dayMs,
        useCount: 0,
      },
    ];
    saveManagedCuratorSkills(skills, env);

    const disabledCfg = {} as CoreBlowConfig;
    expect(
      await maybeRunIdleSkillCurator({
        cfg: disabledCfg,
        lastAgentActivityAtMs: now - 3 * 3600_000,
        nowMs: now,
        env,
      }),
    ).toBeNull();

    const enabledCfg = {
      skills: {
        curator: {
          enabled: true,
          minIdleHours: 2,
          staleAfterDays: 14,
          archiveAfterDays: 30,
        },
      },
    } as CoreBlowConfig;

    const result = await maybeRunIdleSkillCurator({
      cfg: enabledCfg,
      lastAgentActivityAtMs: now - 3 * 3600_000,
      nowMs: now,
      env,
    });
    expect(result).toMatchObject({
      ran: true,
      transitionedToStale: ["evo-idle-1"],
      transitionedToArchived: [],
    });
  });

  it("exposes `coreblow skills curate --dry-run --json` cleanly via skills CLI", async () => {
    const stateDir = makeStateDir();
    const env = { ...process.env, COREBLOW_STATE_DIR: stateDir };
    const oldMs = Date.now() - 45 * 86_400_000;
    saveManagedCuratorSkills(
      [
        {
          id: "evo-old",
          name: "evo-old",
          managedBy: "evoloop",
          state: "stale",
          lastUsedAtMs: oldMs,
          useCount: 2,
        },
      ],
      env,
    );

    const jsonPayloads: unknown[] = [];
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value: unknown) => {
      jsonPayloads.push(value);
    });

    const program = new Command();
    registerSkillsCli(program);
    await program.parseAsync(["node", "coreblow", "skills", "curate", "--dry-run", "--json"]);

    expect(jsonPayloads).toHaveLength(1);
    const parsed = jsonPayloads[0] as {
      ran: boolean;
      dryRun: boolean;
      managedSkillsCount: number;
    };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.managedSkillsCount).toBe(1);
  });
});
