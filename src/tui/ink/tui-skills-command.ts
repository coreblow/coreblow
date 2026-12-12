import fs from "node:fs";
import path from "node:path";
import {
  addSkillTap,
  formatSkillScanVerdict,
  inspectSkillFromCoreHub,
  installSkillFromCoreHub,
  listSkillTaps,
  removeSkillTap,
  searchSkillsFromCoreHub,
  uninstallSkillFromWorkspace,
  updateSkillsFromCoreHub,
  type CoreHubSkillSearchResultWithTap,
  type InspectCoreHubSkillResult,
  type InstallCoreHubSkillResult,
  type SkillRegistryTap,
  type UninstallSkillResult,
  type UpdateCoreHubSkillResult,
} from "../../agents/skills-hub.js";
import { resolveBundledSkillsDir } from "../../agents/skills/bundled-dir.js";
import {
  resolveManagedSkillsDir,
  restoreBundledSkill,
  type RestoreBundledSkillResult,
} from "../../agents/skills/bundled-sync.js";
import {
  approveSkillProposal,
  formatSkillProposalDiff,
  getSkillProposalById,
  listPendingSkillProposals,
  rejectSkillProposal,
  type ApproveSkillProposalResult,
  type RejectSkillProposalResult,
  type SkillProposalRecord,
} from "../../agents/skills/proposal-store.js";
import type { InstalledSkillMetadata } from "../slash-registry.js";
import type { SkillsModalTab } from "./SkillsModal.js";
import { formatSkillsSummary } from "./tui-slash-actions.js";

export interface TuiSkillsCommandDeps {
  searchCoreHub?: (params: {
    query: string;
    limit?: number;
    includeTaps?: boolean;
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
  }) => Promise<CoreHubSkillSearchResultWithTap[]>;
  inspectCoreHub?: (params: {
    workspaceDir: string;
    slug: string;
    version?: string;
  }) => Promise<InspectCoreHubSkillResult>;
  installCoreHub?: (params: {
    workspaceDir: string;
    slug: string;
    version?: string;
    force?: boolean;
  }) => Promise<InstallCoreHubSkillResult>;
  updateCoreHub?: (params: {
    workspaceDir: string;
    slug?: string;
    allowUnsafe?: boolean;
  }) => Promise<UpdateCoreHubSkillResult[]>;
  uninstallSkill?: (params: {
    workspaceDir: string;
    slug: string;
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
  }) => Promise<UninstallSkillResult>;
  restoreBundled?: (
    slug: string,
    opts?: { stateDir?: string; env?: NodeJS.ProcessEnv },
  ) => Promise<RestoreBundledSkillResult>;
  listPending?: (opts?: {
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
  }) => Promise<SkillProposalRecord[]>;
  getProposal?: (
    id: string,
    opts?: { stateDir?: string; env?: NodeJS.ProcessEnv },
  ) => Promise<SkillProposalRecord | null>;
  approveProposal?: (
    id: string,
    opts?: { force?: boolean; stateDir?: string; env?: NodeJS.ProcessEnv },
  ) => Promise<ApproveSkillProposalResult>;
  rejectProposal?: (
    id: string,
    opts?: { stateDir?: string; env?: NodeJS.ProcessEnv },
  ) => Promise<RejectSkillProposalResult>;
  listTaps?: (opts?: { stateDir?: string; env?: NodeJS.ProcessEnv }) => Promise<SkillRegistryTap[]>;
  addTap?: (params: {
    name: string;
    url: string;
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
  }) => Promise<{ ok: true; tap: SkillRegistryTap } | { ok: false; error: string }>;
  removeTap?: (params: {
    name: string;
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
  }) => Promise<{ ok: true; removed: string } | { ok: false; error: string }>;
}

export interface TuiSkillsCommandOutcome {
  text?: string;
  isError?: boolean;
  openModal?: "skills";
  skillsInitialTab?: SkillsModalTab;
  reloadSkills?: boolean;
  sendPrompt?: string;
  displayText?: string;
}

function extractFlagValue(tokens: string[], flag: string): string | undefined {
  const idx = tokens.indexOf(flag);
  if (idx === -1) {
    return undefined;
  }
  const value = tokens[idx + 1];
  if (!value || value.startsWith("--")) {
    tokens.splice(idx, 1);
    return undefined;
  }
  tokens.splice(idx, 2);
  return value;
}

function consumeBoolFlag(tokens: string[], flag: string): boolean {
  const idx = tokens.indexOf(flag);
  if (idx === -1) {
    return false;
  }
  tokens.splice(idx, 1);
  return true;
}

function readInstalledSkillMd(params: {
  slug: string;
  workspaceDir: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  const normalized = params.slug.replace(/^\/+/, "").trim();
  const managedDir = resolveManagedSkillsDir({
    stateDir: params.stateDir,
    env: params.env,
  });
  const bundledDir = resolveBundledSkillsDir({ cwd: params.workspaceDir });
  const candidates = [
    path.join(params.workspaceDir, "skills", normalized, "SKILL.md"),
    path.join(params.workspaceDir, ".agents", "skills", normalized, "SKILL.md"),
    path.join(managedDir, normalized, "SKILL.md"),
    ...(bundledDir ? [path.join(bundledDir, normalized, "SKILL.md")] : []),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, "utf8");
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Full in-TUI `/skills` command router supporting interactive modal browse,
 * hybrid local+CoreHub search, quarantine inspect, AST-gated install/update,
 * uninstall, bundled reset/restore, pending write-gate approvals, and registry taps.
 */
export async function executeTuiSkillsCommand(params: {
  args: readonly string[];
  installedSkills: readonly InstalledSkillMetadata[];
  workspaceDir: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  deps?: TuiSkillsCommandDeps;
}): Promise<TuiSkillsCommandOutcome> {
  const rawTokens = params.args.map((a) => a.trim()).filter(Boolean);
  if (rawTokens.length === 0) {
    return { openModal: "skills", skillsInitialTab: "installed" };
  }

  const sub = rawTokens[0].toLowerCase();
  const rest = rawTokens.slice(1);
  const deps = params.deps;

  if (sub === "browse") {
    return { openModal: "skills", skillsInitialTab: "corehub" };
  }

  if (sub === "list" || sub === "info" || sub === "check") {
    return { text: formatSkillsSummary(params.installedSkills, rawTokens.join(" ")) };
  }

  if (sub === "search") {
    const query = rest.join(" ").trim();
    if (!query) {
      return { isError: true, text: "Usage: /skills search <query>" };
    }
    const needle = query.toLowerCase();
    const localMatches = params.installedSkills.filter(
      (s) =>
        s.name.toLowerCase().includes(needle) ||
        s.cmd.toLowerCase().includes(needle) ||
        s.desc.toLowerCase().includes(needle),
    );

    let remoteMatches: CoreHubSkillSearchResultWithTap[] = [];
    let remoteError: string | null = null;
    try {
      remoteMatches = deps?.searchCoreHub
        ? await deps.searchCoreHub({
            query,
            limit: 12,
            includeTaps: true,
            stateDir: params.stateDir,
            env: params.env,
          })
        : await searchSkillsFromCoreHub({
            query,
            limit: 12,
            includeTaps: true,
            stateDir: params.stateDir,
            env: params.env,
          });
    } catch (err) {
      remoteError = err instanceof Error ? err.message : String(err);
    }

    const installedSlugs = new Set(params.installedSkills.map((s) => s.name.toLowerCase()));
    const availableRemote = remoteMatches.filter(
      (item) => !installedSlugs.has(item.slug.toLowerCase()),
    );

    const lines: string[] = [`── Skills Search: "${query}" ──`];
    if (localMatches.length > 0) {
      lines.push(`Installed (${localMatches.length}):`);
      for (const s of localMatches) {
        lines.push(`  • ${s.cmd} [${s.source}] — ${s.desc}`);
      }
    } else {
      lines.push("Installed: (none)");
    }

    if (availableRemote.length > 0) {
      lines.push("");
      lines.push(`Available on CoreHub (${availableRemote.length}):`);
      for (const item of availableRemote) {
        const ver = item.version ? `@${item.version}` : "";
        const tap = item.tapName && item.tapName !== "corehub" ? ` [${item.tapName}]` : "";
        lines.push(
          `  • ${item.slug}${ver}${tap} — ${item.summary || item.displayName}  (install: /skills install ${item.slug})`,
        );
      }
    } else if (remoteError) {
      lines.push("");
      lines.push(`CoreHub search unavailable: ${remoteError}`);
    } else {
      lines.push("");
      lines.push("Available on CoreHub: (no additional matches)");
    }

    return { text: lines.join("\n") };
  }

  if (sub === "inspect") {
    const tokens = [...rest];
    const version = extractFlagValue(tokens, "--version");
    const slug = tokens[0]?.replace(/^\/+/, "").trim();
    if (!slug) {
      return { isError: true, text: "Usage: /skills inspect <slug> [--version <ver>]" };
    }
    const res = deps?.inspectCoreHub
      ? await deps.inspectCoreHub({ workspaceDir: params.workspaceDir, slug, version })
      : await inspectSkillFromCoreHub({ workspaceDir: params.workspaceDir, slug, version });
    if (!res.ok) {
      return { isError: true, text: `Inspect failed for "${slug}": ${res.error}` };
    }
    const lines: string[] = [
      `── Skill Inspect: ${res.detail.skill?.displayName || res.slug} (${res.slug}@${res.version}) ──`,
      `  • Status:   ${res.alreadyInstalled ? `installed (${res.installedVersion ?? "local"})` : "not installed"}`,
      `  • Security: ${formatSkillScanVerdict(res.scanSummary)}`,
      `  • Files:    ${res.files.length > 0 ? res.files.slice(0, 8).join(", ") : "(none)"}`,
    ];
    if (res.scanSummary.findings.length > 0) {
      lines.push("  • Findings:");
      for (const f of res.scanSummary.findings.slice(0, 5)) {
        lines.push(
          `      [${f.severity.toUpperCase()}] ${f.ruleId} (${path.basename(f.file)}:${f.line}): ${f.message}`,
        );
      }
    }
    if (res.readmeExcerpt) {
      lines.push("");
      lines.push("SKILL.md Preview:");
      lines.push(res.readmeExcerpt.slice(0, 900));
    }
    lines.push("");
    lines.push(
      res.scanSummary.critical > 0
        ? `Blocked by default due to critical findings. Review carefully before using /skills install ${res.slug} --force.`
        : `Install with: /skills install ${res.slug}`,
    );
    return { text: lines.join("\n") };
  }

  if (sub === "install") {
    const tokens = [...rest];
    const version = extractFlagValue(tokens, "--version");
    const force = consumeBoolFlag(tokens, "--force");
    const slug = tokens[0]?.replace(/^\/+/, "").trim();
    if (!slug) {
      return { isError: true, text: "Usage: /skills install <slug> [--version <ver>] [--force]" };
    }
    const res = deps?.installCoreHub
      ? await deps.installCoreHub({ workspaceDir: params.workspaceDir, slug, version, force })
      : await installSkillFromCoreHub({ workspaceDir: params.workspaceDir, slug, version, force });
    if (!res.ok) {
      return { isError: true, text: res.error };
    }
    const warnLine =
      res.scanSummary.warn > 0
        ? `\n  ⚠ Security warnings (${res.scanSummary.warn}): ${res.scanSummary.findings
            .filter((f) => f.severity === "warn")
            .slice(0, 3)
            .map((f) => `${f.ruleId}: ${f.message}`)
            .join("; ")}`
        : "";
    return {
      reloadSkills: true,
      text: `Installed "${res.slug}"@${res.version} (${formatSkillScanVerdict(res.scanSummary)}). Ready immediately via /${res.slug} or /skill ${res.slug}.${warnLine}`,
    };
  }

  if (sub === "update") {
    const tokens = [...rest];
    const allowUnsafe = consumeBoolFlag(tokens, "--force");
    const allFlag = consumeBoolFlag(tokens, "--all");
    const slug = allFlag ? undefined : tokens[0]?.replace(/^\/+/, "").trim() || undefined;
    const results = deps?.updateCoreHub
      ? await deps.updateCoreHub({ workspaceDir: params.workspaceDir, slug, allowUnsafe })
      : await updateSkillsFromCoreHub({ workspaceDir: params.workspaceDir, slug, allowUnsafe });
    if (results.length === 0) {
      return { text: "No tracked CoreHub skills installed to update." };
    }
    const lines: string[] = ["── Skills Update ──"];
    let anyError = false;
    for (const entry of results) {
      if (!entry.ok) {
        anyError = true;
        lines.push(`  ✗ ${entry.error}`);
      } else if (entry.changed) {
        lines.push(
          `  ✓ ${entry.slug}: ${entry.previousVersion ?? "unknown"} → ${entry.version} (${formatSkillScanVerdict(entry.scanSummary)})`,
        );
      } else {
        lines.push(`  • ${entry.slug}: up to date (${entry.version})`);
      }
    }
    return {
      reloadSkills: true,
      isError: anyError && results.every((r) => !r.ok),
      text: lines.join("\n"),
    };
  }

  if (sub === "uninstall" || sub === "remove") {
    const slug = rest[0]?.replace(/^\/+/, "").trim();
    if (!slug) {
      return { isError: true, text: "Usage: /skills uninstall <slug>" };
    }
    const res = deps?.uninstallSkill
      ? await deps.uninstallSkill({
          workspaceDir: params.workspaceDir,
          slug,
          stateDir: params.stateDir,
          env: params.env,
        })
      : await uninstallSkillFromWorkspace({
          workspaceDir: params.workspaceDir,
          slug,
          stateDir: params.stateDir,
          env: params.env,
        });
    if (!res.ok) {
      return { isError: true, text: res.error };
    }
    const restoreHint = res.wasBundled
      ? ` Restore anytime with /skills reset ${res.slug} --restore.`
      : "";
    return {
      reloadSkills: true,
      text: `Uninstalled skill "${res.slug}".${restoreHint}`,
    };
  }

  if (sub === "reset") {
    const tokens = [...rest];
    const restoreFlag = consumeBoolFlag(tokens, "--restore");
    const slug = tokens[0]?.replace(/^\/+/, "").trim();
    if (!slug || !restoreFlag) {
      return { isError: true, text: "Usage: /skills reset <slug> --restore" };
    }
    const res = deps?.restoreBundled
      ? await deps.restoreBundled(slug, { stateDir: params.stateDir, env: params.env })
      : await restoreBundledSkill(slug, { stateDir: params.stateDir, env: params.env });
    if (!res.ok) {
      return { isError: true, text: res.error };
    }
    return {
      reloadSkills: true,
      text: `Restored bundled skill "${res.slug}" to pristine state (${res.targetDir}).`,
    };
  }

  if (sub === "pending") {
    const proposals = deps?.listPending
      ? await deps.listPending({ stateDir: params.stateDir, env: params.env })
      : await listPendingSkillProposals({ stateDir: params.stateDir, env: params.env });
    if (proposals.length === 0) {
      return {
        text: "No pending skill proposals. Stage agent-authored skills with `/learn --stage <slug> <source>`.",
      };
    }
    const lines = [`── Pending Skill Proposals (${proposals.length}) ──`];
    for (const p of proposals) {
      lines.push(
        `  • ${p.id}  slug=${p.slug}  source=${p.source}  [${formatSkillScanVerdict(p.scanSummary)}]`,
      );
    }
    lines.push("Use `/skills diff <id>`, `/skills approve <id>`, or `/skills reject <id>`.");
    return { text: lines.join("\n") };
  }

  if (sub === "diff") {
    const id = rest[0]?.trim();
    if (!id) {
      return { isError: true, text: "Usage: /skills diff <proposal-id|slug>" };
    }
    const proposal = deps?.getProposal
      ? await deps.getProposal(id, { stateDir: params.stateDir, env: params.env })
      : await getSkillProposalById(id, { stateDir: params.stateDir, env: params.env });
    if (!proposal) {
      return { isError: true, text: `Pending skill proposal "${id}" not found.` };
    }
    return { text: formatSkillProposalDiff(proposal) };
  }

  if (sub === "approve") {
    const tokens = [...rest];
    const force = consumeBoolFlag(tokens, "--force");
    const id = tokens[0]?.trim();
    if (!id) {
      return { isError: true, text: "Usage: /skills approve <proposal-id|slug> [--force]" };
    }
    const res = deps?.approveProposal
      ? await deps.approveProposal(id, { force, stateDir: params.stateDir, env: params.env })
      : await approveSkillProposal(id, { force, stateDir: params.stateDir, env: params.env });
    if (!res.ok) {
      return { isError: true, text: res.error };
    }
    return {
      reloadSkills: true,
      text: `Approved skill proposal "${res.slug}" (${formatSkillScanVerdict(res.scanSummary)}). Ready immediately via /${res.slug}.`,
    };
  }

  if (sub === "reject") {
    const id = rest[0]?.trim();
    if (!id) {
      return { isError: true, text: "Usage: /skills reject <proposal-id|slug>" };
    }
    const res = deps?.rejectProposal
      ? await deps.rejectProposal(id, { stateDir: params.stateDir, env: params.env })
      : await rejectSkillProposal(id, { stateDir: params.stateDir, env: params.env });
    if (!res.ok) {
      return { isError: true, text: res.error };
    }
    return { text: `Rejected pending skill proposal "${res.slug}" (${res.id}).` };
  }

  if (sub === "tap" || sub === "taps") {
    const tapSub = rest[0]?.toLowerCase() ?? "list";
    if (tapSub === "list") {
      const taps = deps?.listTaps
        ? await deps.listTaps({ stateDir: params.stateDir, env: params.env })
        : await listSkillTaps({ stateDir: params.stateDir, env: params.env });
      const lines = [
        "── Skill Registry Taps ──",
        "  • corehub (built-in) — https://coreblow.com/corehub",
      ];
      for (const tap of taps) {
        lines.push(`  • ${tap.name} (${tap.enabled ? "enabled" : "disabled"}) — ${tap.url}`);
      }
      if (taps.length === 0) {
        lines.push("  Add a custom tap with: /skills tap add <name> <url>");
      }
      return { text: lines.join("\n") };
    }
    if (tapSub === "add") {
      const name = rest[1]?.trim();
      const url = rest[2]?.trim();
      if (!name || !url) {
        return { isError: true, text: "Usage: /skills tap add <name> <url>" };
      }
      const res = deps?.addTap
        ? await deps.addTap({ name, url, stateDir: params.stateDir, env: params.env })
        : await addSkillTap({ name, url, stateDir: params.stateDir, env: params.env });
      if (!res.ok) {
        return { isError: true, text: res.error };
      }
      return { text: `Added skill registry tap "${res.tap.name}" → ${res.tap.url}` };
    }
    if (tapSub === "remove" || tapSub === "rm") {
      const name = rest[1]?.trim();
      if (!name) {
        return { isError: true, text: "Usage: /skills tap remove <name>" };
      }
      const res = deps?.removeTap
        ? await deps.removeTap({ name, stateDir: params.stateDir, env: params.env })
        : await removeSkillTap({ name, stateDir: params.stateDir, env: params.env });
      if (!res.ok) {
        return { isError: true, text: res.error };
      }
      return { text: `Removed skill registry tap "${res.removed}".` };
    }
    return { isError: true, text: "Usage: /skills tap [list | add <name> <url> | remove <name>]" };
  }

  // Bare filter fallback: `/skills <filter>`
  return { text: formatSkillsSummary(params.installedSkills, rawTokens.join(" ")) };
}

/**
 * Local in-TUI `/skill` (singular) handler working identically in Embedded and Gateway modes.
 * - Bare `/skill` opens the interactive Skills Hub modal.
 * - `/skill <slug> [prompt]` invokes an installed skill immediately with its SKILL.md context.
 * - If `<slug>` is not installed, hints `/skills inspect <slug>` or `/skills install <slug>`.
 */
export async function executeTuiSkillInvokeCommand(params: {
  args: readonly string[];
  installedSkills: readonly InstalledSkillMetadata[];
  workspaceDir: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  deps?: TuiSkillsCommandDeps;
}): Promise<TuiSkillsCommandOutcome> {
  const rawTokens = params.args.map((a) => a.trim()).filter(Boolean);
  if (rawTokens.length === 0) {
    return { openModal: "skills", skillsInitialTab: "installed" };
  }

  const requestedSlug = rawTokens[0].replace(/^\/+/, "").toLowerCase();
  const userTask = rawTokens.slice(1).join(" ").trim();
  const matched = params.installedSkills.find(
    (s) =>
      s.name.toLowerCase() === requestedSlug ||
      s.cmd.replace(/^\/+/, "").toLowerCase() === requestedSlug,
  );

  if (matched) {
    const skillMd = readInstalledSkillMd({
      slug: matched.name,
      workspaceDir: params.workspaceDir,
      stateDir: params.stateDir,
      env: params.env,
    });
    const promptLines = [
      `Execute the installed CoreBlow skill "${matched.name}" (${matched.cmd}).`,
      ...(skillMd
        ? ["", "Skill instructions (SKILL.md):", "```markdown", skillMd.slice(0, 6000), "```"]
        : []),
      "",
      userTask
        ? `User request: ${userTask}`
        : `Follow the "${matched.name}" skill instructions for the current workspace.`,
    ];
    return {
      sendPrompt: promptLines.join("\n"),
      displayText: `/skill ${matched.name}${userTask ? ` ${userTask}` : ""}`,
    };
  }

  // Not installed locally — check CoreHub and provide safe next-step hints (never auto-executes unreviewed remote code)
  let remoteHint = "";
  try {
    const hits = params.deps?.searchCoreHub
      ? await params.deps.searchCoreHub({
          query: requestedSlug,
          limit: 3,
          includeTaps: true,
          stateDir: params.stateDir,
          env: params.env,
        })
      : await searchSkillsFromCoreHub({
          query: requestedSlug,
          limit: 3,
          includeTaps: true,
          stateDir: params.stateDir,
          env: params.env,
        });
    const exact = hits.find((h) => h.slug.toLowerCase() === requestedSlug);
    if (exact) {
      remoteHint = `\nFound on CoreHub: ${exact.displayName} (${exact.slug}${exact.version ? `@${exact.version}` : ""}).\nRun \`/skills inspect ${exact.slug}\` or \`/skills install ${exact.slug}\` first.`;
    } else if (hits.length > 0) {
      remoteHint = `\nSimilar on CoreHub: ${hits.map((h) => h.slug).join(", ")}.\nRun \`/skills search ${requestedSlug}\` to browse.`;
    }
  } catch {
    // Offline fallback
  }

  return {
    isError: true,
    text: `Skill "${requestedSlug}" is not installed.${remoteHint || `\nRun \`/skills search ${requestedSlug}\` or \`/skills install ${requestedSlug}\`.`}`,
  };
}
