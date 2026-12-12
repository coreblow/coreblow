import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadInstalledSkillsMetadata } from "../../tui/slash-registry.js";
import {
  getBundledSkillSyncState,
  markBundledSkillDeleted,
  readBundledManifest,
  restoreBundledSkill,
  syncBundledSkills,
} from "./bundled-sync.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeSkill(rootDir: string, slug: string, body: string): Promise<void> {
  const dir = path.join(rootDir, slug);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${slug}\ndescription: ${body}\n---\n\n# ${slug}\n${body}\n`,
    "utf8",
  );
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe("bundled-sync", () => {
  it("syncs bundled skills on first run and uses fast-path on same version", async () => {
    const stateDir = await makeTempDir("coreblow-sync-state-");
    const bundledDir = await makeTempDir("coreblow-sync-bundled-");
    await writeSkill(bundledDir, "alpha", "Alpha v1");
    await writeSkill(bundledDir, "beta", "Beta v1");

    const first = await syncBundledSkills({
      stateDir,
      bundledDir,
      coreblowVersion: "2.6.1-beta.3",
    });

    expect(first.fastPath).toBe(false);
    expect(first.synced).toEqual(["alpha", "beta"]);
    expect(fs.existsSync(path.join(stateDir, "skills", "alpha", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "skills", ".bundled-manifest.json"))).toBe(true);

    const second = await syncBundledSkills({
      stateDir,
      bundledDir,
      coreblowVersion: "2.6.1-beta.3",
    });
    expect(second.fastPath).toBe(true);
    expect(second.unchanged).toEqual(["alpha", "beta"]);
  });

  it("preserves user edits and deletions across upgrades and restores on reset", async () => {
    const stateDir = await makeTempDir("coreblow-sync-state-");
    const bundledDir = await makeTempDir("coreblow-sync-bundled-");
    const workspaceDir = await makeTempDir("coreblow-sync-ws-");
    await writeSkill(bundledDir, "alpha", "Alpha v1");
    await writeSkill(bundledDir, "beta", "Beta v1");
    await writeSkill(bundledDir, "gamma", "Gamma v1");

    await syncBundledSkills({ stateDir, bundledDir, coreblowVersion: "2.6.0" });

    // User modifies alpha
    const alphaPath = path.join(stateDir, "skills", "alpha", "SKILL.md");
    await fsp.writeFile(alphaPath, "---\nname: alpha\ndescription: Custom edit\n---\n", "utf8");
    // User deletes beta
    await fsp.rm(path.join(stateDir, "skills", "beta"), { recursive: true, force: true });

    // Bundled version upgrades all three
    await writeSkill(bundledDir, "alpha", "Alpha v2");
    await writeSkill(bundledDir, "beta", "Beta v2");
    await writeSkill(bundledDir, "gamma", "Gamma v2");

    const upgrade = await syncBundledSkills({
      stateDir,
      bundledDir,
      coreblowVersion: "2.6.1",
    });

    expect(upgrade.skippedUserModified).toEqual(["alpha"]);
    expect(upgrade.skippedUserDeleted).toEqual(["beta"]);
    expect(upgrade.updated).toEqual(["gamma"]);

    // Verify alpha kept custom edit, beta stayed deleted, gamma updated to v2
    expect(await fsp.readFile(alphaPath, "utf8")).toContain("Custom edit");
    expect(fs.existsSync(path.join(stateDir, "skills", "beta"))).toBe(false);
    expect(
      await fsp.readFile(path.join(stateDir, "skills", "gamma", "SKILL.md"), "utf8"),
    ).toContain("Gamma v2");

    expect(await getBundledSkillSyncState("alpha", { stateDir })).toBe("modified");
    expect(await getBundledSkillSyncState("beta", { stateDir })).toBe("deleted");
    expect(await getBundledSkillSyncState("gamma", { stateDir })).toBe("pristine");

    // Workspace override has highest precedence & deleted beta is hidden
    await writeSkill(path.join(workspaceDir, "skills"), "gamma", "Workspace override");
    const loaded = loadInstalledSkillsMetadata({
      workspaceDir,
      bundledSkillsDir: bundledDir,
      stateDir,
    });
    expect(loaded.map((s) => s.name)).toEqual(["alpha", "gamma"]);
    expect(loaded.find((s) => s.name === "gamma")?.desc).toContain("Workspace override");
    expect(loaded.find((s) => s.name === "gamma")?.source).toBe("workspace");

    // Restore alpha & beta to pristine bundled v2
    const restoredAlpha = await restoreBundledSkill("alpha", {
      stateDir,
      bundledDir,
      coreblowVersion: "2.6.1",
    });
    expect(restoredAlpha.ok).toBe(true);
    expect(await fsp.readFile(alphaPath, "utf8")).toContain("Alpha v2");

    const restoredBeta = await restoreBundledSkill("beta", {
      stateDir,
      bundledDir,
      coreblowVersion: "2.6.1",
    });
    expect(restoredBeta.ok).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "skills", "beta", "SKILL.md"))).toBe(true);

    // Explicitly mark deleted
    expect(await markBundledSkillDeleted("beta", { stateDir })).toBe(true);
    const manifest = await readBundledManifest({ stateDir });
    expect(manifest?.entries.beta?.deletedByUser).toBe(true);
  });
});
