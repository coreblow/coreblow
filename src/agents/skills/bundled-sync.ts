import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import { resolveSafeInstallDir } from "../../infra/install-safe-path.js";
import { VERSION } from "../../version.js";
import { resolveBundledSkillsDir } from "./bundled-dir.js";

export const BUNDLED_MANIFEST_FILENAME = ".bundled-manifest.json";

export type BundledSkillManifestEntry = {
  sha256: string;
  syncedAt: number;
  deletedByUser?: boolean;
};

export type BundledSkillManifest = {
  version: 1;
  coreblowVersion: string;
  entries: Record<string, BundledSkillManifestEntry>;
};

export type BundledSyncOptions = {
  stateDir?: string;
  bundledDir?: string;
  coreblowVersion?: string;
  env?: NodeJS.ProcessEnv;
  forceCheck?: boolean;
};

export type BundledSyncResult = {
  managedSkillsDir: string;
  manifestPath: string;
  synced: string[];
  updated: string[];
  skippedUserModified: string[];
  skippedUserDeleted: string[];
  unchanged: string[];
  fastPath: boolean;
};

export type RestoreBundledSkillResult =
  | {
      ok: true;
      slug: string;
      targetDir: string;
      sha256: string;
    }
  | {
      ok: false;
      slug: string;
      error: string;
    };

export type BundledSkillSyncState = "pristine" | "modified" | "deleted" | "unmanaged";

export function resolveManagedSkillsDir(opts?: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const baseStateDir = opts?.stateDir ?? resolveStateDir(opts?.env ?? process.env);
  return path.join(path.resolve(baseStateDir), "skills");
}

export function resolveBundledManifestPath(opts?: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  return path.join(resolveManagedSkillsDir(opts), BUNDLED_MANIFEST_FILENAME);
}

function validateBundledSlug(raw: string): string {
  const slug = raw.trim();
  if (!slug || slug.includes("/") || slug.includes("\\") || slug.includes("..")) {
    throw new Error(`Invalid bundled skill slug: ${raw}`);
  }
  return slug;
}

export async function computeSkillDirectoryHash(skillDir: string): Promise<string> {
  const digest = createHash("sha256");
  const queue = [skillDir];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    const entries = await fsp.readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const relPath = path.relative(skillDir, fullPath).split(path.sep).join("/");
      digest.update(relPath);
      digest.update("\n");
      digest.update(await fsp.readFile(fullPath));
      digest.update("\n");
    }
  }
  return digest.digest("hex");
}

function parseManifest(raw: unknown): BundledSkillManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Partial<BundledSkillManifest>;
  if (obj.version !== 1 || typeof obj.coreblowVersion !== "string") {
    return null;
  }
  const entries: Record<string, BundledSkillManifestEntry> = {};
  if (obj.entries && typeof obj.entries === "object" && !Array.isArray(obj.entries)) {
    for (const [slug, val] of Object.entries(obj.entries)) {
      if (
        val &&
        typeof val === "object" &&
        typeof val.sha256 === "string" &&
        typeof val.syncedAt === "number"
      ) {
        entries[slug] = {
          sha256: val.sha256,
          syncedAt: val.syncedAt,
          ...(val.deletedByUser ? { deletedByUser: true } : {}),
        };
      }
    }
  }
  return {
    version: 1,
    coreblowVersion: obj.coreblowVersion,
    entries,
  };
}

export function readBundledManifestSync(opts?: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): BundledSkillManifest | null {
  const manifestPath = resolveBundledManifestPath(opts);
  try {
    const text = fs.readFileSync(manifestPath, "utf8");
    return parseManifest(JSON.parse(text));
  } catch {
    return null;
  }
}

export async function readBundledManifest(opts?: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<BundledSkillManifest | null> {
  const manifestPath = resolveBundledManifestPath(opts);
  try {
    const text = await fsp.readFile(manifestPath, "utf8");
    return parseManifest(JSON.parse(text));
  } catch {
    return null;
  }
}

async function writeBundledManifest(
  manifestPath: string,
  manifest: BundledSkillManifest,
): Promise<void> {
  await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
  const tempPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await fsp.rename(tempPath, manifestPath);
}

async function copySkillDirectory(sourceDir: string, targetDir: string): Promise<void> {
  await fsp.mkdir(targetDir, { recursive: true });
  const entries = await fsp.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copySkillDirectory(srcPath, dstPath);
    } else if (entry.isFile()) {
      await fsp.copyFile(srcPath, dstPath);
    }
  }
}

async function listBundledSlugs(bundledDir: string): Promise<string[]> {
  try {
    const entries = await fsp.readdir(bundledDir, { withFileTypes: true });
    const slugs: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const skillMd = path.join(bundledDir, entry.name, "SKILL.md");
      if (fs.existsSync(skillMd)) {
        slugs.push(entry.name);
      }
    }
    return slugs.toSorted();
  } catch {
    return [];
  }
}

/**
 * Syncs CoreBlow's bundled skills into `<stateDir>/skills/` tracked by `.bundled-manifest.json`.
 *
 * Safety invariants:
 * - Never overwrites user-modified bundled skills (verified by SHA-256 content hash).
 * - Never resurrects bundled skills deleted by the user (`deletedByUser: true`).
 * - Fast-path no-op when already synced for the current CoreBlow version.
 */
export async function syncBundledSkills(opts?: BundledSyncOptions): Promise<BundledSyncResult> {
  const managedSkillsDir = resolveManagedSkillsDir({
    stateDir: opts?.stateDir,
    env: opts?.env,
  });
  const manifestPath = path.join(managedSkillsDir, BUNDLED_MANIFEST_FILENAME);
  const currentVersion = opts?.coreblowVersion ?? VERSION;
  const bundledDir = opts?.bundledDir ?? resolveBundledSkillsDir();

  const synced: string[] = [];
  const updated: string[] = [];
  const skippedUserModified: string[] = [];
  const skippedUserDeleted: string[] = [];
  const unchanged: string[] = [];

  if (!bundledDir || !fs.existsSync(bundledDir)) {
    return {
      managedSkillsDir,
      manifestPath,
      synced,
      updated,
      skippedUserModified,
      skippedUserDeleted,
      unchanged,
      fastPath: true,
    };
  }

  const existingManifest = await readBundledManifest({
    stateDir: opts?.stateDir,
    env: opts?.env,
  });

  if (
    existingManifest &&
    existingManifest.coreblowVersion === currentVersion &&
    !opts?.forceCheck
  ) {
    let manifestDirty = false;
    for (const [slug, entry] of Object.entries(existingManifest.entries)) {
      if (entry.deletedByUser) {
        skippedUserDeleted.push(slug);
        continue;
      }
      const targetDir = path.join(managedSkillsDir, slug);
      if (!fs.existsSync(targetDir)) {
        entry.deletedByUser = true;
        manifestDirty = true;
        skippedUserDeleted.push(slug);
      } else {
        unchanged.push(slug);
      }
    }
    if (manifestDirty) {
      await writeBundledManifest(manifestPath, existingManifest);
    }
    return {
      managedSkillsDir,
      manifestPath,
      synced,
      updated,
      skippedUserModified,
      skippedUserDeleted,
      unchanged,
      fastPath: true,
    };
  }

  await fsp.mkdir(managedSkillsDir, { recursive: true });
  const bundledSlugs = await listBundledSlugs(bundledDir);
  const nextEntries: Record<string, BundledSkillManifestEntry> = existingManifest
    ? { ...existingManifest.entries }
    : {};
  const now = Date.now();

  for (const slug of bundledSlugs) {
    const sourceDir = path.join(bundledDir, slug);
    const safeTarget = resolveSafeInstallDir({
      baseDir: managedSkillsDir,
      id: slug,
      invalidNameMessage: "invalid bundled skill path",
    });
    if (!safeTarget.ok) {
      continue;
    }
    const targetDir = safeTarget.path;
    const prevEntry = nextEntries[slug];
    const targetExists = fs.existsSync(targetDir);

    // Respect prior user deletion
    if (prevEntry?.deletedByUser && !targetExists) {
      skippedUserDeleted.push(slug);
      continue;
    }

    // Previously synced, now removed by user on disk -> record deletion and skip
    if (prevEntry && !prevEntry.deletedByUser && !targetExists) {
      nextEntries[slug] = {
        ...prevEntry,
        deletedByUser: true,
      };
      skippedUserDeleted.push(slug);
      continue;
    }

    const sourceHash = await computeSkillDirectoryHash(sourceDir);

    if (!targetExists) {
      // Fresh copy of a new bundled skill
      await copySkillDirectory(sourceDir, targetDir);
      nextEntries[slug] = {
        sha256: sourceHash,
        syncedAt: now,
      };
      synced.push(slug);
      continue;
    }

    // Target exists on disk
    const diskHash = await computeSkillDirectoryHash(targetDir);
    if (!prevEntry) {
      // User already had a custom skill with this slug before manifest existed
      if (diskHash === sourceHash) {
        nextEntries[slug] = { sha256: sourceHash, syncedAt: now };
        unchanged.push(slug);
      } else {
        skippedUserModified.push(slug);
      }
      continue;
    }

    if (diskHash !== prevEntry.sha256) {
      // User modified this bundled skill -> never clobber
      skippedUserModified.push(slug);
      continue;
    }

    if (sourceHash === prevEntry.sha256) {
      unchanged.push(slug);
      continue;
    }

    // Unmodified on disk and bundled version changed -> update cleanly
    await fsp.rm(targetDir, { recursive: true, force: true });
    await copySkillDirectory(sourceDir, targetDir);
    nextEntries[slug] = {
      sha256: sourceHash,
      syncedAt: now,
    };
    updated.push(slug);
  }

  await writeBundledManifest(manifestPath, {
    version: 1,
    coreblowVersion: currentVersion,
    entries: nextEntries,
  });

  return {
    managedSkillsDir,
    manifestPath,
    synced,
    updated,
    skippedUserModified,
    skippedUserDeleted,
    unchanged,
    fastPath: false,
  };
}

/**
 * Restores a modified or deleted bundled skill to its pristine bundled contents
 * and updates `.bundled-manifest.json`.
 */
export async function restoreBundledSkill(
  rawSlug: string,
  opts?: Omit<BundledSyncOptions, "forceCheck">,
): Promise<RestoreBundledSkillResult> {
  let slug: string;
  try {
    slug = validateBundledSlug(rawSlug);
  } catch (err) {
    return {
      ok: false,
      slug: rawSlug,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const bundledDir = opts?.bundledDir ?? resolveBundledSkillsDir();
  if (!bundledDir) {
    return {
      ok: false,
      slug,
      error: "Bundled skills directory could not be resolved.",
    };
  }

  const sourceDir = path.join(bundledDir, slug);
  if (!fs.existsSync(path.join(sourceDir, "SKILL.md"))) {
    return {
      ok: false,
      slug,
      error: `Bundled skill "${slug}" does not exist.`,
    };
  }

  const managedSkillsDir = resolveManagedSkillsDir({
    stateDir: opts?.stateDir,
    env: opts?.env,
  });
  const safeTarget = resolveSafeInstallDir({
    baseDir: managedSkillsDir,
    id: slug,
    invalidNameMessage: "invalid bundled skill target path",
  });
  if (!safeTarget.ok) {
    return { ok: false, slug, error: safeTarget.error };
  }

  const targetDir = safeTarget.path;
  await fsp.mkdir(managedSkillsDir, { recursive: true });
  await fsp.rm(targetDir, { recursive: true, force: true });
  await copySkillDirectory(sourceDir, targetDir);
  const sha256 = await computeSkillDirectoryHash(targetDir);

  const manifestPath = path.join(managedSkillsDir, BUNDLED_MANIFEST_FILENAME);
  const currentVersion = opts?.coreblowVersion ?? VERSION;
  const manifest: BundledSkillManifest = (await readBundledManifest({
    stateDir: opts?.stateDir,
    env: opts?.env,
  })) ?? {
    version: 1,
    coreblowVersion: currentVersion,
    entries: {},
  };
  manifest.entries[slug] = {
    sha256,
    syncedAt: Date.now(),
  };
  await writeBundledManifest(manifestPath, manifest);

  return {
    ok: true,
    slug,
    targetDir,
    sha256,
  };
}

/**
 * Records a bundled skill as intentionally deleted by the user so future startups
 * will not re-copy it until `/skills reset <slug> --restore` is invoked.
 */
export async function markBundledSkillDeleted(
  rawSlug: string,
  opts?: { stateDir?: string; coreblowVersion?: string; env?: NodeJS.ProcessEnv },
): Promise<boolean> {
  const slug = validateBundledSlug(rawSlug);
  const managedSkillsDir = resolveManagedSkillsDir({
    stateDir: opts?.stateDir,
    env: opts?.env,
  });
  const manifestPath = path.join(managedSkillsDir, BUNDLED_MANIFEST_FILENAME);
  const manifest = await readBundledManifest({
    stateDir: opts?.stateDir,
    env: opts?.env,
  });
  if (!manifest) {
    return false;
  }
  const existing = manifest.entries[slug];
  if (!existing) {
    return false;
  }
  manifest.entries[slug] = {
    ...existing,
    deletedByUser: true,
  };
  await writeBundledManifest(manifestPath, manifest);
  return true;
}

/**
 * Computes the sync status of a bundled skill in `<stateDir>/skills/`.
 */
export async function getBundledSkillSyncState(
  rawSlug: string,
  opts?: { stateDir?: string; env?: NodeJS.ProcessEnv },
): Promise<BundledSkillSyncState> {
  const slug = validateBundledSlug(rawSlug);
  const manifest = await readBundledManifest(opts);
  const entry = manifest?.entries[slug];
  if (!entry) {
    return "unmanaged";
  }
  const targetDir = path.join(resolveManagedSkillsDir(opts), slug);
  if (entry.deletedByUser || !fs.existsSync(targetDir)) {
    return "deleted";
  }
  const diskHash = await computeSkillDirectoryHash(targetDir);
  return diskHash === entry.sha256 ? "pristine" : "modified";
}
