import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import { resolveSafeInstallDir } from "../../infra/install-safe-path.js";
import {
  isScannable,
  scanSource,
  type SkillScanFinding,
  type SkillScanSummary,
} from "../../security/skill-scanner.js";
import { resolveManagedSkillsDir } from "./bundled-sync.js";

export type SkillProposalSource = "learn" | "curator" | "agent";

export type SkillProposalRecord = {
  version: 1;
  id: string;
  slug: string;
  source: SkillProposalSource;
  description?: string;
  createdAt: number;
  targetDir: string;
  proposedContent: string;
  previousContent: string | null;
  companionFiles?: Record<string, string>;
  scanSummary: SkillScanSummary;
};

export type StageSkillProposalResult =
  | { ok: true; proposal: SkillProposalRecord }
  | { ok: false; error: string };

export type ApproveSkillProposalResult =
  | {
      ok: true;
      id: string;
      slug: string;
      targetDir: string;
      scanSummary: SkillScanSummary;
    }
  | {
      ok: false;
      id: string;
      error: string;
      blockedBySecurity?: boolean;
      scanSummary?: SkillScanSummary;
    };

export type RejectSkillProposalResult =
  | { ok: true; id: string; slug: string }
  | { ok: false; id: string; error: string };

const VALID_PROPOSAL_SLUG = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/;
const VALID_PROPOSAL_ID = /^[a-zA-Z0-9_-]+$/;
const FENCED_CODE_BLOCK_RE =
  /```(?:js|ts|mjs|cjs|javascript|typescript|jsx|tsx)\s*\n([\s\S]*?)```/gi;

export function resolvePendingSkillsDir(opts?: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const baseStateDir = opts?.stateDir ?? resolveStateDir(opts?.env ?? process.env);
  return path.join(path.resolve(baseStateDir), "skills", ".pending");
}

function validateProposalSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!slug || !VALID_PROPOSAL_SLUG.test(slug)) {
    throw new Error(
      `Invalid skill slug "${raw}". Use lowercase letters, digits, "-" or "_" (no path separators).`,
    );
  }
  return slug;
}

function validateProposalId(raw: string): string {
  const id = raw.trim();
  if (!id || !VALID_PROPOSAL_ID.test(id)) {
    throw new Error(`Invalid proposal id: ${raw}`);
  }
  return id;
}

function resolveProposalFilePath(
  id: string,
  opts?: { stateDir?: string; env?: NodeJS.ProcessEnv },
): string {
  const safeId = validateProposalId(id);
  const pendingDir = resolvePendingSkillsDir(opts);
  const filePath = path.resolve(pendingDir, `${safeId}.json`);
  const rel = path.relative(pendingDir, filePath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Proposal id escapes pending directory: ${id}`);
  }
  return filePath;
}

export function scanProposedSkillContent(params: {
  skillMdContent: string;
  companionFiles?: Record<string, string>;
}): SkillScanSummary {
  const findings: SkillScanFinding[] = [];
  let scannedFiles = 0;

  // Scan fenced JS/TS blocks inside SKILL.md
  let blockIndex = 0;
  for (const match of params.skillMdContent.matchAll(FENCED_CODE_BLOCK_RE)) {
    const code = match[1] ?? "";
    if (code.trim().length > 0) {
      blockIndex += 1;
      scannedFiles += 1;
      findings.push(...scanSource(code, `SKILL.md#block-${blockIndex}.ts`));
    }
  }

  // Scan any companion files
  for (const [relPath, content] of Object.entries(params.companionFiles ?? {})) {
    if (isScannable(relPath)) {
      scannedFiles += 1;
      findings.push(...scanSource(content, relPath));
    }
  }

  let critical = 0;
  let warn = 0;
  let info = 0;
  for (const finding of findings) {
    if (finding.severity === "critical") {
      critical += 1;
    } else if (finding.severity === "warn") {
      warn += 1;
    } else {
      info += 1;
    }
  }

  return {
    scannedFiles,
    critical,
    warn,
    info,
    findings,
  };
}

function resolveProposalTargetDir(params: {
  slug: string;
  workspaceDir?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const baseSkillsDir = params.workspaceDir
    ? path.join(path.resolve(params.workspaceDir), "skills")
    : resolveManagedSkillsDir({ stateDir: params.stateDir, env: params.env });
  const safeTarget = resolveSafeInstallDir({
    baseDir: baseSkillsDir,
    id: params.slug,
    invalidNameMessage: "invalid skill proposal target path",
  });
  if (!safeTarget.ok) {
    throw new Error(safeTarget.error);
  }
  return safeTarget.path;
}

export async function stageSkillProposal(params: {
  slug: string;
  content: string;
  source: SkillProposalSource;
  description?: string;
  workspaceDir?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  companionFiles?: Record<string, string>;
}): Promise<StageSkillProposalResult> {
  try {
    const slug = validateProposalSlug(params.slug);
    const trimmedContent = params.content.trim();
    if (!trimmedContent) {
      return { ok: false, error: "Proposed SKILL.md content cannot be empty." };
    }

    const targetDir = resolveProposalTargetDir({
      slug,
      workspaceDir: params.workspaceDir,
      stateDir: params.stateDir,
      env: params.env,
    });

    let previousContent: string | null = null;
    const existingSkillMd = path.join(targetDir, "SKILL.md");
    try {
      previousContent = await fsp.readFile(existingSkillMd, "utf8");
    } catch {
      previousContent = null;
    }

    const scanSummary = scanProposedSkillContent({
      skillMdContent: trimmedContent,
      companionFiles: params.companionFiles,
    });

    const id = `${slug}-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    const proposal: SkillProposalRecord = {
      version: 1,
      id,
      slug,
      source: params.source,
      ...(params.description ? { description: params.description.trim() } : {}),
      createdAt: Date.now(),
      targetDir,
      proposedContent: `${trimmedContent}\n`,
      previousContent,
      ...(params.companionFiles && Object.keys(params.companionFiles).length > 0
        ? { companionFiles: params.companionFiles }
        : {}),
      scanSummary,
    };

    const pendingDir = resolvePendingSkillsDir({
      stateDir: params.stateDir,
      env: params.env,
    });
    await fsp.mkdir(pendingDir, { recursive: true, mode: 0o700 });
    const filePath = resolveProposalFilePath(id, {
      stateDir: params.stateDir,
      env: params.env,
    });
    const tempPath = `${filePath}.${process.pid}.tmp`;
    await fsp.writeFile(tempPath, `${JSON.stringify(proposal, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fsp.rename(tempPath, filePath);

    return { ok: true, proposal };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listPendingSkillProposals(opts?: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SkillProposalRecord[]> {
  const pendingDir = resolvePendingSkillsDir(opts);
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(pendingDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const proposals: SkillProposalRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    try {
      const parsed = JSON.parse(
        await fsp.readFile(path.join(pendingDir, entry.name), "utf8"),
      ) as Partial<SkillProposalRecord>;
      if (
        parsed.version === 1 &&
        typeof parsed.id === "string" &&
        typeof parsed.slug === "string" &&
        typeof parsed.proposedContent === "string" &&
        typeof parsed.targetDir === "string"
      ) {
        proposals.push(parsed as SkillProposalRecord);
      }
    } catch {
      // ignore corrupted pending file
    }
  }
  return proposals.toSorted((a, b) => b.createdAt - a.createdAt);
}

export async function getSkillProposalById(
  idOrPrefix: string,
  opts?: { stateDir?: string; env?: NodeJS.ProcessEnv },
): Promise<SkillProposalRecord | null> {
  const needle = idOrPrefix.trim();
  if (!needle) {
    return null;
  }
  const all = await listPendingSkillProposals(opts);
  const exact = all.find((p) => p.id === needle || p.slug === needle);
  if (exact) {
    return exact;
  }
  const prefixed = all.filter((p) => p.id.startsWith(needle));
  return prefixed.length === 1 ? prefixed[0] : null;
}

export function formatSkillProposalDiff(proposal: SkillProposalRecord): string {
  const oldLines = proposal.previousContent ? proposal.previousContent.split(/\r?\n/) : [];
  const newLines = proposal.proposedContent.split(/\r?\n/);

  const lines: string[] = [
    `Proposal: ${proposal.id} (slug: ${proposal.slug}, source: ${proposal.source})`,
    `Target:   ${proposal.targetDir}`,
    `Security: critical=${proposal.scanSummary.critical}, warn=${proposal.scanSummary.warn}, info=${proposal.scanSummary.info}`,
    `--- ${proposal.previousContent ? `${proposal.slug}/SKILL.md (existing)` : "/dev/null"}`,
    `+++ ${proposal.slug}/SKILL.md (proposed)`,
  ];

  const maxLen = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const prev = oldLines[i];
    const next = newLines[i];
    if (prev === next) {
      if (prev !== undefined) {
        lines.push(`  ${prev}`);
      }
      continue;
    }
    if (prev !== undefined) {
      lines.push(`- ${prev}`);
    }
    if (next !== undefined) {
      lines.push(`+ ${next}`);
    }
  }
  return lines.join("\n");
}

export async function approveSkillProposal(
  idOrSlug: string,
  opts?: {
    force?: boolean;
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<ApproveSkillProposalResult> {
  const proposal = await getSkillProposalById(idOrSlug, opts);
  if (!proposal) {
    return {
      ok: false,
      id: idOrSlug,
      error: `Pending skill proposal "${idOrSlug}" not found.`,
    };
  }

  // Re-run AST scan on approval to ensure tampered pending files cannot bypass security
  const scanSummary = scanProposedSkillContent({
    skillMdContent: proposal.proposedContent,
    companionFiles: proposal.companionFiles,
  });

  if (scanSummary.critical > 0 && !opts?.force) {
    const details = scanSummary.findings
      .filter((f) => f.severity === "critical")
      .slice(0, 3)
      .map((f) => `${f.ruleId}: ${f.message}`)
      .join("; ");
    return {
      ok: false,
      id: proposal.id,
      blockedBySecurity: true,
      scanSummary,
      error: `Security scan blocked approval of "${proposal.slug}": ${scanSummary.critical} critical finding(s)${details ? ` — ${details}` : ""}. Pass --force to override after manual review.`,
    };
  }

  await fsp.mkdir(proposal.targetDir, { recursive: true });
  const skillMdPath = path.join(proposal.targetDir, "SKILL.md");
  const tempSkillPath = `${skillMdPath}.${process.pid}.tmp`;
  await fsp.writeFile(tempSkillPath, proposal.proposedContent, "utf8");
  await fsp.rename(tempSkillPath, skillMdPath);

  for (const [relPath, content] of Object.entries(proposal.companionFiles ?? {})) {
    const normalized = path.normalize(relPath);
    if (normalized.startsWith("..") || path.isAbsolute(normalized)) {
      continue;
    }
    const destPath = path.resolve(proposal.targetDir, normalized);
    const relCheck = path.relative(proposal.targetDir, destPath);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      continue;
    }
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    await fsp.writeFile(destPath, content, "utf8");
  }

  const filePath = resolveProposalFilePath(proposal.id, opts);
  await fsp.rm(filePath, { force: true }).catch(() => undefined);

  return {
    ok: true,
    id: proposal.id,
    slug: proposal.slug,
    targetDir: proposal.targetDir,
    scanSummary,
  };
}

export async function rejectSkillProposal(
  idOrSlug: string,
  opts?: { stateDir?: string; env?: NodeJS.ProcessEnv },
): Promise<RejectSkillProposalResult> {
  const proposal = await getSkillProposalById(idOrSlug, opts);
  if (!proposal) {
    return {
      ok: false,
      id: idOrSlug,
      error: `Pending skill proposal "${idOrSlug}" not found.`,
    };
  }
  const filePath = resolveProposalFilePath(proposal.id, opts);
  await fsp.rm(filePath, { force: true });
  return {
    ok: true,
    id: proposal.id,
    slug: proposal.slug,
  };
}
