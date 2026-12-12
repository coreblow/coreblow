import type { Command } from "commander";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agents/agent-scope.js";
import {
  addSkillTap,
  browseSkillsFromCoreHub,
  formatSkillScanVerdict,
  inspectSkillFromCoreHub,
  installSkillFromCoreHub,
  listSkillTaps,
  readTrackedCoreHubSkillSlugs,
  removeSkillTap,
  searchSkillsFromCoreHub,
  uninstallSkillFromWorkspace,
  updateSkillsFromCoreHub,
} from "../agents/skills-hub.js";
import { restoreBundledSkill } from "../agents/skills/bundled-sync.js";
import {
  approveSkillProposal,
  formatSkillProposalDiff,
  getSkillProposalById,
  listPendingSkillProposals,
  rejectSkillProposal,
} from "../agents/skills/proposal-store.js";
import { loadConfig } from "../config/config.js";
import { t } from "../infra/i18n/index.js";
import { defaultRuntime } from "../runtime.js";
import { formatDocsLink } from "../terminal/links.js";
import { theme } from "../terminal/theme.js";
import { formatSkillInfo, formatSkillsCheck, formatSkillsList } from "./skills-cli.format.js";

export type {
  SkillInfoOptions,
  SkillsCheckOptions,
  SkillsListOptions,
} from "./skills-cli.format.js";
export { formatSkillInfo, formatSkillsCheck, formatSkillsList } from "./skills-cli.format.js";

type SkillStatusReport = Awaited<
  ReturnType<(typeof import("../agents/skills-status.js"))["buildWorkspaceSkillStatus"]>
>;

async function loadSkillsStatusReport(): Promise<SkillStatusReport> {
  const config = loadConfig();
  const workspaceDir = resolveAgentWorkspaceDir(config, resolveDefaultAgentId(config));
  const { buildWorkspaceSkillStatus } = await import("../agents/skills-status.js");
  return buildWorkspaceSkillStatus(workspaceDir, { config });
}

async function runSkillsAction(
  render: (report: SkillStatusReport) => string,
  opts?: { json?: boolean },
): Promise<void> {
  try {
    const report = await loadSkillsStatusReport();
    const output = render(report);
    if (opts?.json) {
      defaultRuntime.writeJson(JSON.parse(output));
    } else {
      defaultRuntime.log(output);
    }
  } catch (err) {
    defaultRuntime.error(String(err));
    defaultRuntime.exit(1);
  }
}

function resolveActiveWorkspaceDir(): string {
  const config = loadConfig();
  return resolveAgentWorkspaceDir(config, resolveDefaultAgentId(config));
}

/**
 * Register the skills CLI commands
 */
export function registerSkillsCli(program: Command) {
  const skills = program
    .command("skills")
    .description("List and inspect available skills")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/skills", "docs.coreblow.com/cli/skills")}\n`,
    );

  skills
    .command("browse")
    .description("Browse skills published on CoreHub and configured taps")
    .option("--limit <n>", "Max results", (value) => Number.parseInt(value, 10))
    .option("--json", "Output as JSON", false)
    .action(async (opts: { limit?: number; json?: boolean }) => {
      try {
        const result = await browseSkillsFromCoreHub({
          limit: opts.limit,
          includeTaps: true,
        });
        if (opts.json) {
          defaultRuntime.writeJson(result);
          return;
        }
        if (result.offline) {
          defaultRuntime.error(`CoreHub catalog unavailable: ${result.error ?? "offline"}`);
          defaultRuntime.exit(1);
          return;
        }
        if (result.items.length === 0) {
          defaultRuntime.log("No CoreHub skills found.");
          return;
        }
        for (const item of result.items) {
          const version = item.version ? ` v${item.version}` : "";
          const tap = item.tapName && item.tapName !== "corehub" ? ` [${item.tapName}]` : "";
          const summary = item.summary ? `  ${item.summary}` : "";
          defaultRuntime.log(`${item.slug}${version}${tap}  ${item.displayName}${summary}`);
        }
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  skills
    .command("search")
    .description("Search CoreHub skills")
    .argument("[query...]", "Optional search query")
    .option("--limit <n>", "Max results", (value) => Number.parseInt(value, 10))
    .option("--json", "Output as JSON", false)
    .action(async (queryParts: string[], opts: { limit?: number; json?: boolean }) => {
      try {
        const results = await searchSkillsFromCoreHub({
          query: queryParts.join(" ").trim() || undefined,
          limit: opts.limit,
          includeTaps: true,
        });
        if (opts.json) {
          defaultRuntime.writeJson({ results });
          return;
        }
        if (results.length === 0) {
          defaultRuntime.log("No CoreHub skills found.");
          return;
        }
        for (const entry of results) {
          const version = entry.version ? ` v${entry.version}` : "";
          const tap = entry.tapName && entry.tapName !== "corehub" ? ` [${entry.tapName}]` : "";
          const summary = entry.summary ? `  ${entry.summary}` : "";
          defaultRuntime.log(`${entry.slug}${version}${tap}  ${entry.displayName}${summary}`);
        }
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  skills
    .command("inspect")
    .description("Inspect a CoreHub skill and run AST security scan before installing")
    .argument("<slug>", "CoreHub skill slug")
    .option("--version <version>", "Inspect a specific version")
    .option("--json", "Output as JSON", false)
    .action(async (slug: string, opts: { version?: string; json?: boolean }) => {
      try {
        const workspaceDir = resolveActiveWorkspaceDir();
        const result = await inspectSkillFromCoreHub({
          workspaceDir,
          slug,
          version: opts.version,
        });
        if (!result.ok) {
          defaultRuntime.error(result.error);
          defaultRuntime.exit(1);
          return;
        }
        if (opts.json) {
          defaultRuntime.writeJson(result);
          return;
        }
        defaultRuntime.log(
          [
            `${result.detail.skill?.displayName || result.slug} (${result.slug}@${result.version})`,
            `Status:   ${result.alreadyInstalled ? `installed (${result.installedVersion ?? "local"})` : "not installed"}`,
            `Security: ${formatSkillScanVerdict(result.scanSummary)}`,
            `Files:    ${result.files.length > 0 ? result.files.join(", ") : "(none)"}`,
            ...(result.readmeExcerpt ? ["", result.readmeExcerpt] : []),
          ].join("\n"),
        );
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  skills
    .command("install")
    .description("Install a skill from CoreHub into the active workspace")
    .argument("<slug>", "CoreHub skill slug")
    .option("--version <version>", "Install a specific version")
    .option("--force", "Overwrite existing skill and override critical security blocks", false)
    .action(async (slug: string, opts: { version?: string; force?: boolean }) => {
      try {
        const workspaceDir = resolveActiveWorkspaceDir();
        const result = await installSkillFromCoreHub({
          workspaceDir,
          slug,
          version: opts.version,
          force: Boolean(opts.force),
          logger: {
            info: (message) => defaultRuntime.log(message),
          },
        });
        if (!result.ok) {
          defaultRuntime.error(result.error);
          defaultRuntime.exit(1);
          return;
        }
        defaultRuntime.log(
          `${t("skills.installed", { name: `${result.slug}@${result.version}` })} [${formatSkillScanVerdict(result.scanSummary)}] -> ${result.targetDir}`,
        );
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  skills
    .command("uninstall")
    .description("Uninstall a workspace or managed skill")
    .argument("<slug>", "Skill slug to remove")
    .action(async (slug: string) => {
      try {
        const workspaceDir = resolveActiveWorkspaceDir();
        const result = await uninstallSkillFromWorkspace({ workspaceDir, slug });
        if (!result.ok) {
          defaultRuntime.error(result.error);
          defaultRuntime.exit(1);
          return;
        }
        defaultRuntime.log(
          `Uninstalled ${result.slug} (${result.removedDir}).${result.wasBundled ? ` Restore anytime with: coreblow skills reset ${result.slug} --restore` : ""}`,
        );
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  skills
    .command("reset")
    .description("Restore a modified or deleted bundled skill to its pristine version")
    .argument("<slug>", "Bundled skill slug")
    .option("--restore", "Confirm restoring pristine bundled files", false)
    .action(async (slug: string, opts: { restore?: boolean }) => {
      try {
        if (!opts.restore) {
          defaultRuntime.error(
            `Pass --restore to confirm: coreblow skills reset ${slug} --restore`,
          );
          defaultRuntime.exit(1);
          return;
        }
        const result = await restoreBundledSkill(slug);
        if (!result.ok) {
          defaultRuntime.error(result.error);
          defaultRuntime.exit(1);
          return;
        }
        defaultRuntime.log(`Restored bundled skill ${result.slug} -> ${result.targetDir}`);
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  skills
    .command("pending")
    .description("List agent-authored skill proposals waiting for review")
    .option("--json", "Output as JSON", false)
    .action(async (opts: { json?: boolean }) => {
      const proposals = await listPendingSkillProposals();
      if (opts.json) {
        defaultRuntime.writeJson({ proposals });
        return;
      }
      if (proposals.length === 0) {
        defaultRuntime.log("No pending skill proposals.");
        return;
      }
      for (const p of proposals) {
        defaultRuntime.log(
          `${p.id}  slug=${p.slug}  source=${p.source}  [${formatSkillScanVerdict(p.scanSummary)}]`,
        );
      }
    });

  skills
    .command("diff")
    .description("Preview the diff for a pending skill proposal")
    .argument("<id>", "Proposal ID or slug")
    .action(async (id: string) => {
      const proposal = await getSkillProposalById(id);
      if (!proposal) {
        defaultRuntime.error(`Pending skill proposal "${id}" not found.`);
        defaultRuntime.exit(1);
        return;
      }
      defaultRuntime.log(formatSkillProposalDiff(proposal));
    });

  skills
    .command("approve")
    .description("Approve and install a pending skill proposal")
    .argument("<id>", "Proposal ID or slug")
    .option("--force", "Override critical AST security findings after manual review", false)
    .action(async (id: string, opts: { force?: boolean }) => {
      const result = await approveSkillProposal(id, { force: Boolean(opts.force) });
      if (!result.ok) {
        defaultRuntime.error(result.error);
        defaultRuntime.exit(1);
        return;
      }
      defaultRuntime.log(
        `Approved skill ${result.slug} [${formatSkillScanVerdict(result.scanSummary)}] -> ${result.targetDir}`,
      );
    });

  skills
    .command("reject")
    .description("Reject and delete a pending skill proposal")
    .argument("<id>", "Proposal ID or slug")
    .action(async (id: string) => {
      const result = await rejectSkillProposal(id);
      if (!result.ok) {
        defaultRuntime.error(result.error);
        defaultRuntime.exit(1);
        return;
      }
      defaultRuntime.log(`Rejected pending skill proposal ${result.slug} (${result.id}).`);
    });

  const tapCmd = skills
    .command("tap")
    .description("Manage custom CoreHub-compatible skill registry taps");

  tapCmd
    .command("list")
    .description("List configured skill registry taps")
    .option("--json", "Output as JSON", false)
    .action(async (opts: { json?: boolean }) => {
      const taps = await listSkillTaps();
      if (opts.json) {
        defaultRuntime.writeJson({ taps });
        return;
      }
      defaultRuntime.log("corehub (built-in)  https://coreblow.com/corehub");
      for (const tap of taps) {
        defaultRuntime.log(`${tap.name} (${tap.enabled ? "enabled" : "disabled"})  ${tap.url}`);
      }
    });

  tapCmd
    .command("add")
    .description("Add a custom skill registry tap")
    .argument("<name>", "Short tap name")
    .argument("<url>", "Base URL of CoreHub-compatible registry")
    .action(async (name: string, url: string) => {
      const res = await addSkillTap({ name, url });
      if (!res.ok) {
        defaultRuntime.error(res.error);
        defaultRuntime.exit(1);
        return;
      }
      defaultRuntime.log(`Added tap ${res.tap.name} -> ${res.tap.url}`);
    });

  tapCmd
    .command("remove")
    .description("Remove a custom skill registry tap")
    .argument("<name>", "Tap name to remove")
    .action(async (name: string) => {
      const res = await removeSkillTap({ name });
      if (!res.ok) {
        defaultRuntime.error(res.error);
        defaultRuntime.exit(1);
        return;
      }
      defaultRuntime.log(`Removed tap ${res.removed}`);
    });

  skills
    .command("update")
    .description("Update CoreHub-installed skills in the active workspace")
    .argument("[slug]", "Single skill slug")
    .option("--all", "Update all tracked CoreHub skills", false)
    .action(async (slug: string | undefined, opts: { all?: boolean }) => {
      try {
        if (!slug && !opts.all) {
          defaultRuntime.error("Provide a skill slug or use --all.");
          defaultRuntime.exit(1);
          return;
        }
        if (slug && opts.all) {
          defaultRuntime.error("Use either a skill slug or --all.");
          defaultRuntime.exit(1);
          return;
        }
        const workspaceDir = resolveActiveWorkspaceDir();
        const tracked = await readTrackedCoreHubSkillSlugs(workspaceDir);
        if (opts.all && tracked.length === 0) {
          defaultRuntime.log("No tracked CoreHub skills to update.");
          return;
        }
        const results = await updateSkillsFromCoreHub({
          workspaceDir,
          slug,
          logger: {
            info: (message) => defaultRuntime.log(message),
          },
        });
        for (const result of results) {
          if (!result.ok) {
            defaultRuntime.error(result.error);
            continue;
          }
          if (result.changed) {
            defaultRuntime.log(
              `Updated ${result.slug}: ${result.previousVersion ?? "unknown"} -> ${result.version}`,
            );
            continue;
          }
          defaultRuntime.log(`${result.slug} already at ${result.version}`);
        }
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  skills
    .command("list")
    .description("List all available skills")
    .option("--json", "Output as JSON", false)
    .option("--eligible", "Show only eligible (ready to use) skills", false)
    .option("-v, --verbose", "Show more details including missing requirements", false)
    .action(async (opts) => {
      await runSkillsAction((report) => formatSkillsList(report, opts), opts);
    });

  skills
    .command("info")
    .description("Show detailed information about a skill")
    .argument("<name>", "Skill name")
    .option("--json", "Output as JSON", false)
    .action(async (name, opts) => {
      await runSkillsAction((report) => formatSkillInfo(report, name, opts), opts);
    });

  skills
    .command("check")
    .description("Check which skills are ready vs missing requirements")
    .option("--json", "Output as JSON", false)
    .action(async (opts) => {
      await runSkillsAction((report) => formatSkillsCheck(report, opts), opts);
    });

  skills
    .command("curate")
    .description("Run or preview inactivity-based lifecycle curation for agent-generated skills")
    .option("--dry-run", "Preview transitions without persisting changes", false)
    .option("--force", "Bypass opt-in/interval/idle guards for on-demand inspection", false)
    .option("--json", "Output as JSON", false)
    .action(async (opts: { dryRun?: boolean; force?: boolean; json?: boolean }) => {
      try {
        const [{ loadConfig }, { runConfiguredSkillCurator }] = await Promise.all([
          import("../config/config.js"),
          import("../agents/skills/curator.js"),
        ]);
        const cfg = loadConfig();
        const result = await runConfiguredSkillCurator({
          cfg,
          dryRun: opts.dryRun === true,
          force: opts.force === true,
        });
        if (opts.json) {
          defaultRuntime.writeJson(result);
          return;
        }
        if (!result.ran) {
          defaultRuntime.log(
            `Skill curator skipped (${result.skippedReason ?? "unknown"}; enabled=${String(result.enabled)}, dryRun=${String(result.dryRun)}, managedSkills=${result.managedSkillsCount}).`,
          );
          return;
        }
        defaultRuntime.log(
          [
            `Skill curator ${result.dryRun ? "preview" : "complete"} (${result.managedSkillsCount} managed skills inspected).`,
            `Transitioned to stale: ${result.transitionedToStale.length ? result.transitionedToStale.join(", ") : "none"}`,
            `Transitioned to archived: ${result.transitionedToArchived.length ? result.transitionedToArchived.join(", ") : "none"}`,
          ].join("\n"),
        );
      } catch (err) {
        defaultRuntime.error(String(err));
        defaultRuntime.exit(1);
      }
    });

  // Default action (no subcommand) - show list
  skills.action(async () => {
    await runSkillsAction((report) => formatSkillsList(report, {}));
  });
}
