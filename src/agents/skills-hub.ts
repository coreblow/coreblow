import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { fileExists } from "../infra/archive.js";
import {
  downloadCoreHubSkillArchive,
  fetchCoreHubSkillDetail,
  listCoreHubSkills,
  resolveCoreHubBaseUrl,
  searchCoreHubSkills,
  type CoreHubSkillDetail,
  type CoreHubSkillSearchResult,
} from "../infra/corehub.js";
import { withExtractedArchiveRoot } from "../infra/install-flow.js";
import { installPackageDir } from "../infra/install-package-dir.js";
import { resolveSafeInstallDir } from "../infra/install-safe-path.js";
import { scanDirectoryWithSummary, type SkillScanSummary } from "../security/skill-scanner.js";
import { markBundledSkillDeleted, resolveManagedSkillsDir } from "./skills/bundled-sync.js";

const DOT_DIR = ".corehub";
const SKILL_ORIGIN_RELATIVE_PATH = path.join(DOT_DIR, "origin.json");

export type CoreHubSkillOrigin = {
  version: 1;
  registry: string;
  slug: string;
  installedVersion: string;
  installedAt: number;
};

export type CoreHubSkillsLockfile = {
  version: 1;
  skills: Record<
    string,
    {
      version: string;
      installedAt: number;
    }
  >;
};

export type InstallCoreHubSkillResult =
  | {
      ok: true;
      slug: string;
      version: string;
      targetDir: string;
      detail: CoreHubSkillDetail;
      scanSummary: SkillScanSummary;
    }
  | {
      ok: false;
      error: string;
      blockedBySecurity?: boolean;
      scanSummary?: SkillScanSummary;
    };

export type UpdateCoreHubSkillResult =
  | {
      ok: true;
      slug: string;
      previousVersion: string | null;
      version: string;
      changed: boolean;
      targetDir: string;
      scanSummary: SkillScanSummary;
    }
  | {
      ok: false;
      error: string;
      blockedBySecurity?: boolean;
      scanSummary?: SkillScanSummary;
    };

export type InspectCoreHubSkillResult =
  | {
      ok: true;
      slug: string;
      version: string;
      detail: CoreHubSkillDetail;
      readmeExcerpt: string;
      files: string[];
      scanSummary: SkillScanSummary;
      alreadyInstalled: boolean;
      installedVersion: string | null;
    }
  | { ok: false; error: string };

export type BrowseCoreHubSkillItem = {
  slug: string;
  displayName: string;
  summary?: string;
  version?: string;
  updatedAt?: number;
  tapName?: string;
  registryUrl?: string;
};

export type BrowseCoreHubSkillsResult = {
  ok: boolean;
  items: BrowseCoreHubSkillItem[];
  offline: boolean;
  error?: string;
};

export type UninstallSkillResult =
  | {
      ok: true;
      slug: string;
      removedDir: string;
      wasBundled: boolean;
    }
  | {
      ok: false;
      slug: string;
      error: string;
    };

export type SkillRegistryTap = {
  name: string;
  url: string;
  enabled: boolean;
  addedAt: number;
};

export type CoreHubSkillSearchResultWithTap = CoreHubSkillSearchResult & {
  tapName?: string;
  registryUrl?: string;
};

type Logger = {
  info?: (message: string) => void;
};

const VALID_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
// eslint-disable-next-line no-control-regex -- detects any character outside printable ASCII
const NON_ASCII_PATTERN = /[^\x00-\x7F]/;

function normalizeTrackedSlug(raw: string): string {
  const slug = raw.trim();
  if (!slug || slug.includes("/") || slug.includes("\\") || slug.includes("..")) {
    throw new Error(`Invalid skill slug: ${raw}`);
  }
  return slug;
}

function validateRequestedSlug(raw: string): string {
  const slug = normalizeTrackedSlug(raw);
  if (NON_ASCII_PATTERN.test(slug) || !VALID_SLUG_PATTERN.test(slug)) {
    throw new Error(`Invalid skill slug: ${raw}`);
  }
  return slug;
}

async function resolveRequestedUpdateSlug(params: {
  workspaceDir: string;
  requestedSlug: string;
  lock: CoreHubSkillsLockfile;
}): Promise<string> {
  const trackedSlug = normalizeTrackedSlug(params.requestedSlug);
  const trackedTargetDir = resolveSkillInstallDir(params.workspaceDir, trackedSlug);
  const trackedOrigin = await readCoreHubSkillOrigin(trackedTargetDir);
  if (trackedOrigin || params.lock.skills[trackedSlug]) {
    return trackedSlug;
  }
  return validateRequestedSlug(params.requestedSlug);
}

type CoreHubInstallParams = {
  workspaceDir: string;
  slug: string;
  version?: string;
  baseUrl?: string;
  force?: boolean;
  allowUnsafe?: boolean;
  logger?: Logger;
};

type TrackedUpdateTarget =
  | {
      ok: true;
      slug: string;
      baseUrl?: string;
      previousVersion: string | null;
    }
  | {
      ok: false;
      slug: string;
      error: string;
    };

function resolveSkillInstallDir(workspaceDir: string, slug: string): string {
  const skillsDir = path.join(path.resolve(workspaceDir), "skills");
  const target = resolveSafeInstallDir({
    baseDir: skillsDir,
    id: slug,
    invalidNameMessage: "invalid skill target path",
  });
  if (!target.ok) {
    throw new Error(target.error);
  }
  return target.path;
}

async function ensureSkillRoot(rootDir: string): Promise<void> {
  for (const candidate of ["SKILL.md", "skill.md", "skills.md", "SKILL.MD"]) {
    if (await fileExists(path.join(rootDir, candidate))) {
      return;
    }
  }
  throw new Error("downloaded archive is missing SKILL.md");
}

export async function readCoreHubSkillsLockfile(
  workspaceDir: string,
): Promise<CoreHubSkillsLockfile> {
  const candidates = [path.join(workspaceDir, DOT_DIR, "lock.json")];
  for (const candidate of candidates) {
    try {
      const raw = JSON.parse(
        await fs.readFile(candidate, "utf8"),
      ) as Partial<CoreHubSkillsLockfile>;
      if (raw.version === 1 && raw.skills && typeof raw.skills === "object") {
        return {
          version: 1,
          skills: raw.skills,
        };
      }
    } catch {
      // ignore
    }
  }
  return { version: 1, skills: {} };
}

export async function writeCoreHubSkillsLockfile(
  workspaceDir: string,
  lockfile: CoreHubSkillsLockfile,
): Promise<void> {
  const targetPath = path.join(workspaceDir, DOT_DIR, "lock.json");
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, `${JSON.stringify(lockfile, null, 2)}\n`, "utf8");
}

export async function readCoreHubSkillOrigin(skillDir: string): Promise<CoreHubSkillOrigin | null> {
  const candidates = [path.join(skillDir, DOT_DIR, "origin.json")];
  for (const candidate of candidates) {
    try {
      const raw = JSON.parse(await fs.readFile(candidate, "utf8")) as Partial<CoreHubSkillOrigin>;
      if (
        raw.version === 1 &&
        typeof raw.registry === "string" &&
        typeof raw.slug === "string" &&
        typeof raw.installedVersion === "string" &&
        typeof raw.installedAt === "number"
      ) {
        return raw as CoreHubSkillOrigin;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export async function writeCoreHubSkillOrigin(
  skillDir: string,
  origin: CoreHubSkillOrigin,
): Promise<void> {
  const targetPath = path.join(skillDir, SKILL_ORIGIN_RELATIVE_PATH);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, `${JSON.stringify(origin, null, 2)}\n`, "utf8");
}

const EMPTY_SCAN_SUMMARY: SkillScanSummary = {
  scannedFiles: 0,
  critical: 0,
  warn: 0,
  info: 0,
  findings: [],
};

export function formatSkillScanVerdict(summary?: SkillScanSummary): string {
  if (!summary) {
    return "unscanned";
  }
  if (summary.critical > 0) {
    return `CRITICAL (${summary.critical} critical, ${summary.warn} warn)`;
  }
  if (summary.warn > 0) {
    return `WARN (${summary.warn} warning${summary.warn === 1 ? "" : "s"})`;
  }
  return `CLEAN (${summary.scannedFiles} file${summary.scannedFiles === 1 ? "" : "s"} scanned)`;
}

async function scanExtractedSkillDir(rootDir: string): Promise<SkillScanSummary> {
  try {
    await fs.stat(rootDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { ...EMPTY_SCAN_SUMMARY, findings: [] };
    }
    throw err;
  }
  return await scanDirectoryWithSummary(rootDir);
}

async function listSkillFilesRelative(rootDir: string, limit = 60): Promise<string[]> {
  try {
    await fs.stat(rootDir);
  } catch {
    return [];
  }
  const files: string[] = [];
  const queue: string[] = [rootDir];
  while (queue.length > 0 && files.length < limit) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    const entries = await fs.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
      } else if (entry.isFile()) {
        files.push(path.relative(rootDir, fullPath).split(path.sep).join("/"));
        if (files.length >= limit) {
          break;
        }
      }
    }
  }
  return files;
}

async function readSkillReadmeExcerpt(rootDir: string, maxChars = 1600): Promise<string> {
  for (const candidate of ["SKILL.md", "skill.md", "skills.md", "SKILL.MD"]) {
    const candidatePath = path.join(rootDir, candidate);
    try {
      const text = await fs.readFile(candidatePath, "utf8");
      const trimmed = text.trim();
      if (trimmed.length <= maxChars) {
        return trimmed;
      }
      return `${trimmed.slice(0, maxChars).trimEnd()}\n…`;
    } catch {
      // try next candidate
    }
  }
  return "";
}

export function resolveSkillTapsPath(opts?: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const baseStateDir = opts?.stateDir ?? resolveStateDir(opts?.env ?? process.env);
  return path.join(path.resolve(baseStateDir), "skills", "taps.json");
}

export async function listSkillTaps(opts?: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SkillRegistryTap[]> {
  const filePath = resolveSkillTapsPath(opts);
  try {
    const raw = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw
      .filter(
        (entry): entry is SkillRegistryTap =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as SkillRegistryTap).name === "string" &&
          typeof (entry as SkillRegistryTap).url === "string",
      )
      .map((entry) => ({
        name: entry.name.trim(),
        url: entry.url.trim(),
        enabled: entry.enabled !== false,
        addedAt: typeof entry.addedAt === "number" ? entry.addedAt : 0,
      }))
      .filter((entry) => entry.name.length > 0 && entry.url.length > 0);
  } catch {
    return [];
  }
}

async function writeSkillTaps(
  taps: SkillRegistryTap[],
  opts?: { stateDir?: string; env?: NodeJS.ProcessEnv },
): Promise<void> {
  const filePath = resolveSkillTapsPath(opts);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(taps, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, filePath);
}

export async function addSkillTap(params: {
  name: string;
  url: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ ok: true; tap: SkillRegistryTap } | { ok: false; error: string }> {
  const name = params.name.trim().toLowerCase();
  if (!name || !/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
    return {
      ok: false,
      error: `Invalid tap name "${params.name}". Use lowercase letters, digits, "-" or "_".`,
    };
  }
  if (name === "corehub" || name === "official") {
    return {
      ok: false,
      error: `Tap name "${name}" is reserved for the built-in CoreHub registry.`,
    };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(params.url.trim());
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      return { ok: false, error: `Tap URL must use http:// or https://: ${params.url}` };
    }
  } catch {
    return { ok: false, error: `Invalid tap URL: ${params.url}` };
  }
  const normalizedUrl = parsedUrl.toString().replace(/\/+$/, "");
  const existing = await listSkillTaps({ stateDir: params.stateDir, env: params.env });
  const nextTap: SkillRegistryTap = {
    name,
    url: normalizedUrl,
    enabled: true,
    addedAt: Date.now(),
  };
  const filtered = existing.filter((entry) => entry.name !== name);
  filtered.push(nextTap);
  await writeSkillTaps(filtered, { stateDir: params.stateDir, env: params.env });
  return { ok: true, tap: nextTap };
}

export async function removeSkillTap(params: {
  name: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ ok: true; removed: string } | { ok: false; error: string }> {
  const name = params.name.trim().toLowerCase();
  const existing = await listSkillTaps({ stateDir: params.stateDir, env: params.env });
  const remaining = existing.filter((entry) => entry.name !== name);
  if (remaining.length === existing.length) {
    return { ok: false, error: `Tap "${params.name}" not found.` };
  }
  await writeSkillTaps(remaining, { stateDir: params.stateDir, env: params.env });
  return { ok: true, removed: name };
}

export async function searchSkillsFromCoreHub(params: {
  query?: string;
  limit?: number;
  baseUrl?: string;
  includeTaps?: boolean;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<CoreHubSkillSearchResultWithTap[]> {
  const query = params.query?.trim() || "*";
  if (params.baseUrl || !params.includeTaps) {
    return await searchCoreHubSkills({
      query,
      limit: params.limit,
      baseUrl: params.baseUrl,
    });
  }

  const taps = (await listSkillTaps({ stateDir: params.stateDir, env: params.env })).filter(
    (tap) => tap.enabled,
  );
  const sources: Array<{ tapName: string; baseUrl?: string }> = [
    { tapName: "corehub", baseUrl: undefined },
    ...taps.map((tap) => ({ tapName: tap.name, baseUrl: tap.url })),
  ];

  const settled = await Promise.allSettled(
    sources.map(async (source) => {
      const items = await searchCoreHubSkills({
        query,
        limit: params.limit,
        baseUrl: source.baseUrl,
      });
      const registryUrl = resolveCoreHubBaseUrl(source.baseUrl);
      return items.map((item) => ({
        ...item,
        tapName: source.tapName,
        registryUrl,
      }));
    }),
  );

  const bySlug = new Map<string, CoreHubSkillSearchResultWithTap>();
  let anySucceeded = false;
  let firstError: unknown;
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      anySucceeded = true;
      for (const item of outcome.value) {
        if (!bySlug.has(item.slug)) {
          bySlug.set(item.slug, item);
        }
      }
    } else if (firstError === undefined) {
      firstError = outcome.reason;
    }
  }
  if (!anySucceeded && firstError !== undefined) {
    throw firstError;
  }

  const merged = [...bySlug.values()].toSorted((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return params.limit && params.limit > 0 ? merged.slice(0, params.limit) : merged;
}

export async function browseSkillsFromCoreHub(params?: {
  limit?: number;
  baseUrl?: string;
  includeTaps?: boolean;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<BrowseCoreHubSkillsResult> {
  const limit = params?.limit ?? 30;
  try {
    const response = await listCoreHubSkills({
      baseUrl: params?.baseUrl,
      limit,
    });
    const registryUrl = resolveCoreHubBaseUrl(params?.baseUrl);
    const items: BrowseCoreHubSkillItem[] = (response.items ?? []).map((item) => ({
      slug: item.slug,
      displayName: item.displayName || item.slug,
      summary: item.summary,
      version: item.latestVersion?.version,
      updatedAt: item.updatedAt,
      tapName: "corehub",
      registryUrl,
    }));

    if (params?.includeTaps && !params?.baseUrl) {
      const taps = (await listSkillTaps({ stateDir: params.stateDir, env: params.env })).filter(
        (tap) => tap.enabled,
      );
      const seen = new Set(items.map((item) => item.slug));
      for (const tap of taps) {
        try {
          const tapList = await listCoreHubSkills({ baseUrl: tap.url, limit });
          for (const entry of tapList.items ?? []) {
            if (!seen.has(entry.slug)) {
              seen.add(entry.slug);
              items.push({
                slug: entry.slug,
                displayName: entry.displayName || entry.slug,
                summary: entry.summary,
                version: entry.latestVersion?.version,
                updatedAt: entry.updatedAt,
                tapName: tap.name,
                registryUrl: tap.url,
              });
            }
          }
        } catch {
          // Non-fatal: keep official catalog if an optional custom tap is offline
        }
      }
    }

    return { ok: true, items: items.slice(0, limit), offline: false };
  } catch (err) {
    // Fallback to wildcard search endpoint if /api/v1/skills listing is unavailable
    try {
      const searchItems = await searchSkillsFromCoreHub({
        query: "*",
        limit,
        baseUrl: params?.baseUrl,
        includeTaps: params?.includeTaps,
        stateDir: params?.stateDir,
        env: params?.env,
      });
      return {
        ok: true,
        items: searchItems.map((item) => ({
          slug: item.slug,
          displayName: item.displayName || item.slug,
          summary: item.summary,
          version: item.version,
          updatedAt: item.updatedAt,
          tapName: item.tapName ?? "corehub",
          registryUrl: item.registryUrl ?? resolveCoreHubBaseUrl(params?.baseUrl),
        })),
        offline: false,
      };
    } catch {
      return {
        ok: false,
        items: [],
        offline: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export async function inspectSkillFromCoreHub(params: {
  workspaceDir: string;
  slug: string;
  version?: string;
  baseUrl?: string;
}): Promise<InspectCoreHubSkillResult> {
  try {
    const slug = validateRequestedSlug(params.slug);
    const { detail, version } = await resolveInstallVersion({
      slug,
      version: params.version,
      baseUrl: params.baseUrl,
    });
    const targetDir = resolveSkillInstallDir(params.workspaceDir, slug);
    const origin = await readCoreHubSkillOrigin(targetDir);
    const alreadyInstalled = Boolean(origin) || (await fileExists(targetDir));

    const archive = await downloadCoreHubSkillArchive({
      slug,
      version,
      baseUrl: params.baseUrl,
    });
    try {
      const inspected = await withExtractedArchiveRoot({
        archivePath: archive.archivePath,
        tempDirPrefix: "coreblow-skill-inspect-",
        timeoutMs: 120_000,
        rootMarkers: ["SKILL.md"],
        onExtracted: async (rootDir) => {
          await ensureSkillRoot(rootDir);
          const [scanSummary, files, readmeExcerpt] = await Promise.all([
            scanExtractedSkillDir(rootDir),
            listSkillFilesRelative(rootDir),
            readSkillReadmeExcerpt(rootDir),
          ]);
          return { ok: true as const, scanSummary, files, readmeExcerpt };
        },
      });
      if (!inspected.ok) {
        return inspected;
      }
      return {
        ok: true,
        slug,
        version,
        detail,
        readmeExcerpt: inspected.readmeExcerpt,
        files: inspected.files,
        scanSummary: inspected.scanSummary,
        alreadyInstalled,
        installedVersion: origin?.installedVersion ?? null,
      };
    } finally {
      await fs.rm(archive.archivePath, { force: true }).catch(() => undefined);
      await fs
        .rm(path.dirname(archive.archivePath), { recursive: true, force: true })
        .catch(() => undefined);
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function uninstallSkillFromWorkspace(params: {
  workspaceDir: string;
  slug: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<UninstallSkillResult> {
  let slug: string;
  try {
    slug = normalizeTrackedSlug(params.slug);
  } catch (err) {
    return {
      ok: false,
      slug: params.slug,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const workspaceSkillDir = resolveSkillInstallDir(params.workspaceDir, slug);
  const managedSkillsDir = resolveManagedSkillsDir({
    stateDir: params.stateDir,
    env: params.env,
  });
  const safeManaged = resolveSafeInstallDir({
    baseDir: managedSkillsDir,
    id: slug,
    invalidNameMessage: "invalid managed skill target path",
  });
  const managedSkillDir = safeManaged.ok ? safeManaged.path : null;

  let removedDir: string | null = null;
  if (await fileExists(workspaceSkillDir)) {
    await fs.rm(workspaceSkillDir, { recursive: true, force: true });
    removedDir = workspaceSkillDir;
  } else if (managedSkillDir && (await fileExists(managedSkillDir))) {
    await fs.rm(managedSkillDir, { recursive: true, force: true });
    removedDir = managedSkillDir;
  }

  const lock = await readCoreHubSkillsLockfile(params.workspaceDir);
  const hadLockEntry = Boolean(lock.skills[slug]);
  if (hadLockEntry) {
    delete lock.skills[slug];
    await writeCoreHubSkillsLockfile(params.workspaceDir, lock);
  }

  const wasBundled = await markBundledSkillDeleted(slug, {
    stateDir: params.stateDir,
    env: params.env,
  });

  if (!removedDir && !hadLockEntry && !wasBundled) {
    return {
      ok: false,
      slug,
      error: `Skill "${slug}" is not installed in workspace or managed skills directory.`,
    };
  }

  return {
    ok: true,
    slug,
    removedDir: removedDir ?? workspaceSkillDir,
    wasBundled,
  };
}

async function resolveInstallVersion(params: {
  slug: string;
  version?: string;
  baseUrl?: string;
}): Promise<{ detail: CoreHubSkillDetail; version: string }> {
  const detail = await fetchCoreHubSkillDetail({
    slug: params.slug,
    baseUrl: params.baseUrl,
  });
  if (!detail.skill) {
    throw new Error(`Skill "${params.slug}" not found on CoreHub.`);
  }
  const resolvedVersion = params.version ?? detail.latestVersion?.version;
  if (!resolvedVersion) {
    throw new Error(`Skill "${params.slug}" has no installable version.`);
  }
  return {
    detail,
    version: resolvedVersion,
  };
}

async function installExtractedSkill(params: {
  workspaceDir: string;
  slug: string;
  extractedRoot: string;
  mode: "install" | "update";
  logger?: Logger;
}): Promise<{ ok: true; targetDir: string } | { ok: false; error: string }> {
  await ensureSkillRoot(params.extractedRoot);
  const targetDir = resolveSkillInstallDir(params.workspaceDir, params.slug);
  const install = await installPackageDir({
    sourceDir: params.extractedRoot,
    targetDir,
    mode: params.mode,
    timeoutMs: 120_000,
    logger: params.logger,
    copyErrorPrefix: "failed to install skill",
    hasDeps: false,
    depsLogMessage: "",
  });
  if (!install.ok) {
    return install;
  }
  return { ok: true, targetDir };
}

async function performCoreHubSkillInstall(
  params: CoreHubInstallParams,
): Promise<InstallCoreHubSkillResult> {
  try {
    const { detail, version } = await resolveInstallVersion({
      slug: params.slug,
      version: params.version,
      baseUrl: params.baseUrl,
    });
    const targetDir = resolveSkillInstallDir(params.workspaceDir, params.slug);
    if (!params.force && (await fileExists(targetDir))) {
      return {
        ok: false,
        error: `Skill already exists at ${targetDir}. Re-run with force/update.`,
      };
    }

    params.logger?.info?.(`Downloading ${params.slug}@${version} from CoreHub…`);
    const archive = await downloadCoreHubSkillArchive({
      slug: params.slug,
      version,
      baseUrl: params.baseUrl,
    });
    try {
      let scanSummary: SkillScanSummary = { ...EMPTY_SCAN_SUMMARY, findings: [] };
      const install = await withExtractedArchiveRoot({
        archivePath: archive.archivePath,
        tempDirPrefix: "coreblow-skill-corehub-",
        timeoutMs: 120_000,
        rootMarkers: ["SKILL.md"],
        onExtracted: async (rootDir) => {
          await ensureSkillRoot(rootDir);
          scanSummary = await scanExtractedSkillDir(rootDir);
          const allowUnsafe = params.allowUnsafe ?? false;
          if (scanSummary.critical > 0 && !allowUnsafe) {
            const topFindings = scanSummary.findings
              .filter((f) => f.severity === "critical")
              .slice(0, 3)
              .map((f) => `${f.ruleId} (${path.basename(f.file)}:${f.line}): ${f.message}`)
              .join("; ");
            return {
              ok: false as const,
              blockedBySecurity: true,
              scanSummary,
              error: `Security scan blocked installation of "${params.slug}": ${scanSummary.critical} critical finding(s)${topFindings ? ` — ${topFindings}` : ""}. Inspect the skill first or pass --force to override.`,
            };
          }
          if (scanSummary.warn > 0) {
            params.logger?.info?.(
              `Security scan warning for ${params.slug}: ${scanSummary.warn} warning(s) detected.`,
            );
          }
          return await installExtractedSkill({
            workspaceDir: params.workspaceDir,
            slug: params.slug,
            extractedRoot: rootDir,
            mode: params.force ? "update" : "install",
            logger: params.logger,
          });
        },
      });
      if (!install.ok) {
        return {
          ...install,
          scanSummary,
        };
      }

      const installedAt = Date.now();
      await writeCoreHubSkillOrigin(install.targetDir, {
        version: 1,
        registry: resolveCoreHubBaseUrl(params.baseUrl),
        slug: params.slug,
        installedVersion: version,
        installedAt,
      });
      const lock = await readCoreHubSkillsLockfile(params.workspaceDir);
      lock.skills[params.slug] = {
        version,
        installedAt,
      };
      await writeCoreHubSkillsLockfile(params.workspaceDir, lock);

      return {
        ok: true,
        slug: params.slug,
        version,
        targetDir: install.targetDir,
        detail,
        scanSummary,
      };
    } finally {
      await fs.rm(archive.archivePath, { force: true }).catch(() => undefined);
      await fs
        .rm(path.dirname(archive.archivePath), { recursive: true, force: true })
        .catch(() => undefined);
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function installRequestedSkillFromCoreHub(
  params: CoreHubInstallParams,
): Promise<InstallCoreHubSkillResult> {
  try {
    return await performCoreHubSkillInstall({
      ...params,
      slug: validateRequestedSlug(params.slug),
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function installTrackedSkillFromCoreHub(
  params: CoreHubInstallParams,
): Promise<InstallCoreHubSkillResult> {
  try {
    return await performCoreHubSkillInstall({
      ...params,
      slug: normalizeTrackedSlug(params.slug),
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function resolveTrackedUpdateTarget(params: {
  workspaceDir: string;
  slug: string;
  lock: CoreHubSkillsLockfile;
  baseUrl?: string;
}): Promise<TrackedUpdateTarget> {
  const targetDir = resolveSkillInstallDir(params.workspaceDir, params.slug);
  const origin = (await readCoreHubSkillOrigin(targetDir)) ?? null;
  if (!origin && !params.lock.skills[params.slug]) {
    return {
      ok: false,
      slug: params.slug,
      error: `Skill "${params.slug}" is not tracked as a CoreHub install.`,
    };
  }
  return {
    ok: true,
    slug: params.slug,
    baseUrl: origin?.registry ?? params.baseUrl,
    previousVersion: origin?.installedVersion ?? params.lock.skills[params.slug]?.version ?? null,
  };
}

export async function installSkillFromCoreHub(params: {
  workspaceDir: string;
  slug: string;
  version?: string;
  baseUrl?: string;
  force?: boolean;
  allowUnsafe?: boolean;
  logger?: Logger;
}): Promise<InstallCoreHubSkillResult> {
  return await installRequestedSkillFromCoreHub({
    ...params,
    allowUnsafe: params.allowUnsafe ?? params.force,
  });
}

export async function updateSkillsFromCoreHub(params: {
  workspaceDir: string;
  slug?: string;
  baseUrl?: string;
  allowUnsafe?: boolean;
  logger?: Logger;
}): Promise<UpdateCoreHubSkillResult[]> {
  const lock = await readCoreHubSkillsLockfile(params.workspaceDir);
  const slugs = params.slug
    ? [
        await resolveRequestedUpdateSlug({
          workspaceDir: params.workspaceDir,
          requestedSlug: params.slug,
          lock,
        }),
      ]
    : Object.keys(lock.skills).map((slug) => normalizeTrackedSlug(slug));
  const results: UpdateCoreHubSkillResult[] = [];
  for (const slug of slugs) {
    const tracked = await resolveTrackedUpdateTarget({
      workspaceDir: params.workspaceDir,
      slug,
      lock,
      baseUrl: params.baseUrl,
    });
    if (!tracked.ok) {
      results.push({
        ok: false,
        error: tracked.error,
      });
      continue;
    }
    const install = await installTrackedSkillFromCoreHub({
      workspaceDir: params.workspaceDir,
      slug: tracked.slug,
      baseUrl: tracked.baseUrl,
      force: true,
      allowUnsafe: params.allowUnsafe ?? false,
      logger: params.logger,
    });
    if (!install.ok) {
      results.push(install);
      continue;
    }
    results.push({
      ok: true,
      slug: tracked.slug,
      previousVersion: tracked.previousVersion,
      version: install.version,
      changed: tracked.previousVersion !== install.version,
      targetDir: install.targetDir,
      scanSummary: install.scanSummary,
    });
  }
  return results;
}

export async function readTrackedCoreHubSkillSlugs(workspaceDir: string): Promise<string[]> {
  const lock = await readCoreHubSkillsLockfile(workspaceDir);
  return Object.keys(lock.skills).toSorted();
}

export async function computeSkillFingerprint(skillDir: string): Promise<string> {
  const digest = createHash("sha256");
  const queue = [skillDir];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    const entries = await fs.readdir(current, { withFileTypes: true });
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
      digest.update(await fs.readFile(fullPath));
      digest.update("\n");
    }
  }
  return digest.digest("hex");
}
