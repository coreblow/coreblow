import { Box, Text, useInput } from "ink";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  browseSkillsFromCoreHub,
  formatSkillScanVerdict,
  inspectSkillFromCoreHub,
  installSkillFromCoreHub,
  searchSkillsFromCoreHub,
  uninstallSkillFromWorkspace,
  updateSkillsFromCoreHub,
  type BrowseCoreHubSkillItem,
  type BrowseCoreHubSkillsResult,
  type InspectCoreHubSkillResult,
  type InstallCoreHubSkillResult,
  type UninstallSkillResult,
  type UpdateCoreHubSkillResult,
} from "../../agents/skills-hub.js";
import {
  restoreBundledSkill,
  type RestoreBundledSkillResult,
} from "../../agents/skills/bundled-sync.js";
import {
  approveSkillProposal,
  listPendingSkillProposals,
  rejectSkillProposal,
  type ApproveSkillProposalResult,
  type RejectSkillProposalResult,
  type SkillProposalRecord,
} from "../../agents/skills/proposal-store.js";
import type { SkillScanSummary } from "../../security/skill-scanner.js";
import { loadInstalledSkillsMetadata, type InstalledSkillMetadata } from "../slash-registry.js";
import { getInkPalette } from "./theme.js";

export type SkillsModalTab = "installed" | "corehub" | "pending";

export interface SkillsModalService {
  browseCoreHub?: (opts: { limit?: number }) => Promise<BrowseCoreHubSkillsResult>;
  searchCoreHub?: (opts: { query: string; limit?: number }) => Promise<BrowseCoreHubSkillItem[]>;
  inspectSkill?: (opts: {
    workspaceDir: string;
    slug: string;
    baseUrl?: string;
  }) => Promise<InspectCoreHubSkillResult>;
  installSkill?: (opts: {
    workspaceDir: string;
    slug: string;
    baseUrl?: string;
    force?: boolean;
  }) => Promise<InstallCoreHubSkillResult>;
  updateSkills?: (opts: {
    workspaceDir: string;
    slug?: string;
  }) => Promise<UpdateCoreHubSkillResult[]>;
  uninstallSkill?: (opts: {
    workspaceDir: string;
    slug: string;
    stateDir?: string;
  }) => Promise<UninstallSkillResult>;
  restoreBundled?: (
    slug: string,
    opts?: { stateDir?: string },
  ) => Promise<RestoreBundledSkillResult>;
  listPending?: (opts?: { stateDir?: string }) => Promise<SkillProposalRecord[]>;
  approvePending?: (
    id: string,
    opts?: { force?: boolean; stateDir?: string },
  ) => Promise<ApproveSkillProposalResult>;
  rejectPending?: (id: string, opts?: { stateDir?: string }) => Promise<RejectSkillProposalResult>;
  reloadInstalledSkills?: (workspaceDir: string) => InstalledSkillMetadata[];
}

export interface SkillsModalProps {
  installedSkills: readonly InstalledSkillMetadata[];
  workspaceDir: string;
  stateDir?: string;
  initialTab?: SkillsModalTab;
  onInstalledSkillsChange: (skills: InstalledSkillMetadata[]) => void;
  onClose: () => void;
  isActive?: boolean;
  service?: SkillsModalService;
}

type PendingConfirmation =
  | { kind: "uninstall"; slug: string }
  | { kind: "warn_install"; slug: string; registryUrl?: string; scanSummary: SkillScanSummary };

const MAX_VISIBLE_ROWS = 10;

function securityBadgeColor(
  summary: SkillScanSummary | undefined,
  palette: ReturnType<typeof getInkPalette>,
): string {
  if (!summary) {
    return palette.dim;
  }
  if (summary.critical > 0) {
    return palette.error;
  }
  if (summary.warn > 0) {
    return palette.accentSoft;
  }
  return palette.success;
}

export const SkillsModal: React.FC<SkillsModalProps> = ({
  installedSkills,
  workspaceDir,
  stateDir,
  initialTab = "installed",
  onInstalledSkillsChange,
  onClose,
  isActive = true,
  service,
}) => {
  const palette = getInkPalette();
  const [activeTab, setActiveTab] = useState<SkillsModalTab>(initialTab);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [searchMode, setSearchMode] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [catalogItems, setCatalogItems] = useState<BrowseCoreHubSkillItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogOffline, setCatalogOffline] = useState(false);
  const [pendingProposals, setPendingProposals] = useState<SkillProposalRecord[]>([]);
  const [inspected, setInspected] = useState<Extract<
    InspectCoreHubSkillResult,
    { ok: true }
  > | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [statusIsError, setStatusIsError] = useState(false);
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(null);

  const reloadLocalSkills = useCallback(() => {
    const refreshed = service?.reloadInstalledSkills
      ? service.reloadInstalledSkills(workspaceDir)
      : loadInstalledSkillsMetadata({ workspaceDir, stateDir });
    onInstalledSkillsChange(refreshed);
    return refreshed;
  }, [onInstalledSkillsChange, service, stateDir, workspaceDir]);

  const loadPending = useCallback(async () => {
    const items = service?.listPending
      ? await service.listPending({ stateDir })
      : await listPendingSkillProposals({ stateDir });
    setPendingProposals(items);
  }, [service, stateDir]);

  const loadCoreHubCatalog = useCallback(
    async (queryText?: string) => {
      setCatalogLoading(true);
      setCatalogOffline(false);
      try {
        const trimmed = queryText?.trim() ?? "";
        if (trimmed) {
          const hits = service?.searchCoreHub
            ? await service.searchCoreHub({ query: trimmed, limit: 25 })
            : await searchSkillsFromCoreHub({
                query: trimmed,
                limit: 25,
                includeTaps: true,
                stateDir,
              });
          setCatalogItems(
            hits.map((h) => ({
              slug: h.slug,
              displayName: h.displayName || h.slug,
              summary: h.summary,
              version: h.version,
              updatedAt: h.updatedAt,
              tapName: h.tapName ?? "corehub",
              registryUrl: h.registryUrl,
            })),
          );
          setSelectedIndex(0);
        } else {
          const res = service?.browseCoreHub
            ? await service.browseCoreHub({ limit: 25 })
            : await browseSkillsFromCoreHub({ limit: 25, includeTaps: true, stateDir });
          setCatalogItems(res.items);
          setCatalogOffline(res.offline);
          if (res.offline && res.error) {
            setStatusIsError(false);
            setStatusNotice(`CoreHub offline (${res.error}). Showing local skills.`);
          }
          setSelectedIndex(0);
        }
      } catch (err) {
        setCatalogOffline(true);
        setStatusIsError(true);
        setStatusNotice(
          `CoreHub lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        setCatalogLoading(false);
      }
    },
    [service, stateDir],
  );

  useEffect(() => {
    void loadPending();
  }, [loadPending]);

  useEffect(() => {
    if (
      activeTab === "corehub" &&
      catalogItems.length === 0 &&
      !catalogLoading &&
      !catalogOffline
    ) {
      void loadCoreHubCatalog();
    }
  }, [activeTab, catalogItems.length, catalogLoading, catalogOffline, loadCoreHubCatalog]);

  const installedFiltered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || activeTab !== "installed") {
      return installedSkills;
    }
    return installedSkills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q),
    );
  }, [activeTab, installedSkills, searchQuery]);

  const currentCount =
    activeTab === "installed"
      ? installedFiltered.length
      : activeTab === "corehub"
        ? catalogItems.length
        : pendingProposals.length;

  const safeIndex = Math.min(Math.max(0, selectedIndex), Math.max(0, currentCount - 1));
  const windowStart = Math.max(
    0,
    Math.min(
      safeIndex - Math.floor(MAX_VISIBLE_ROWS / 2),
      Math.max(0, currentCount - MAX_VISIBLE_ROWS),
    ),
  );

  const runInstall = useCallback(
    async (slug: string, registryUrl?: string, confirmedWarn = false) => {
      setBusyAction(`Installing ${slug}...`);
      setStatusNotice(null);
      try {
        if (!confirmedWarn) {
          const inspectRes = service?.inspectSkill
            ? await service.inspectSkill({ workspaceDir, slug, baseUrl: registryUrl })
            : await inspectSkillFromCoreHub({ workspaceDir, slug, baseUrl: registryUrl });
          if (inspectRes.ok) {
            setInspected(inspectRes);
            if (inspectRes.scanSummary.critical > 0) {
              setStatusIsError(true);
              setStatusNotice(
                `Blocked "${slug}": ${inspectRes.scanSummary.critical} critical security finding(s). Use /skills install ${slug} --force after manual review.`,
              );
              return;
            }
            if (inspectRes.scanSummary.warn > 0) {
              setConfirmation({
                kind: "warn_install",
                slug,
                registryUrl,
                scanSummary: inspectRes.scanSummary,
              });
              setStatusIsError(false);
              setStatusNotice(
                `Warning: "${slug}" has ${inspectRes.scanSummary.warn} security warning(s). Press y to install or n to cancel.`,
              );
              return;
            }
          }
        }

        const res = service?.installSkill
          ? await service.installSkill({ workspaceDir, slug, baseUrl: registryUrl })
          : await installSkillFromCoreHub({ workspaceDir, slug, baseUrl: registryUrl });
        if (!res.ok) {
          setStatusIsError(true);
          setStatusNotice(res.error);
          return;
        }
        reloadLocalSkills();
        setStatusIsError(false);
        setStatusNotice(
          `Installed "${res.slug}"@${res.version} (${formatSkillScanVerdict(res.scanSummary)}). Ready immediately via /${res.slug}.`,
        );
      } catch (err) {
        setStatusIsError(true);
        setStatusNotice(`Install failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [reloadLocalSkills, service, workspaceDir],
  );

  const runInspect = useCallback(
    async (slug: string, registryUrl?: string) => {
      setBusyAction(`Inspecting ${slug}...`);
      setStatusNotice(null);
      try {
        const res = service?.inspectSkill
          ? await service.inspectSkill({ workspaceDir, slug, baseUrl: registryUrl })
          : await inspectSkillFromCoreHub({ workspaceDir, slug, baseUrl: registryUrl });
        if (!res.ok) {
          setStatusIsError(true);
          setStatusNotice(res.error);
          return;
        }
        setInspected(res);
        setStatusIsError(false);
        setStatusNotice(
          `Inspected "${res.slug}"@${res.version} — ${formatSkillScanVerdict(res.scanSummary)}`,
        );
      } catch (err) {
        setStatusIsError(true);
        setStatusNotice(`Inspect failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [service, workspaceDir],
  );

  useInput(
    (input, key) => {
      if (busyAction) {
        if (key.escape) {
          onClose();
        }
        return;
      }

      // Confirmation prompt takes precedence
      if (confirmation) {
        if (input === "y" || input === "Y") {
          const current = confirmation;
          setConfirmation(null);
          if (current.kind === "warn_install") {
            void runInstall(current.slug, current.registryUrl, true);
          } else if (current.kind === "uninstall") {
            setBusyAction(`Uninstalling ${current.slug}...`);
            void (
              service?.uninstallSkill
                ? service.uninstallSkill({ workspaceDir, slug: current.slug, stateDir })
                : uninstallSkillFromWorkspace({ workspaceDir, slug: current.slug, stateDir })
            )
              .then((res) => {
                if (!res.ok) {
                  setStatusIsError(true);
                  setStatusNotice(res.error);
                } else {
                  reloadLocalSkills();
                  setStatusIsError(false);
                  setStatusNotice(
                    `Uninstalled "${res.slug}".${res.wasBundled ? ` Restore anytime with /skills reset ${res.slug} --restore.` : ""}`,
                  );
                }
              })
              .finally(() => setBusyAction(null));
          }
          return;
        }
        if (input === "n" || input === "N" || key.escape) {
          setConfirmation(null);
          setStatusIsError(false);
          setStatusNotice("Action cancelled.");
          return;
        }
        return;
      }

      // Search input mode
      if (searchMode) {
        if (key.escape) {
          setSearchMode(false);
          return;
        }
        if (key.return) {
          setSearchMode(false);
          if (activeTab === "corehub") {
            void loadCoreHubCatalog(searchQuery);
          }
          return;
        }
        if (key.backspace || key.delete) {
          setSearchQuery((prev) => prev.slice(0, -1));
          setSelectedIndex(0);
          return;
        }
        if (input && !key.ctrl && !key.meta && input.length === 1 && input >= " ") {
          setSearchQuery((prev) => prev + input);
          setSelectedIndex(0);
        }
        return;
      }

      if (key.escape) {
        onClose();
        return;
      }

      const tabs: SkillsModalTab[] = ["installed", "corehub", "pending"];
      if (key.tab || key.rightArrow) {
        const next = tabs[(tabs.indexOf(activeTab) + 1) % tabs.length];
        setActiveTab(next);
        setSelectedIndex(0);
        setInspected(null);
        return;
      }
      if (key.leftArrow) {
        const prev = tabs[(tabs.indexOf(activeTab) - 1 + tabs.length) % tabs.length];
        setActiveTab(prev);
        setSelectedIndex(0);
        setInspected(null);
        return;
      }
      if (input === "1") {
        setActiveTab("installed");
        setSelectedIndex(0);
        return;
      }
      if (input === "2") {
        setActiveTab("corehub");
        setSelectedIndex(0);
        return;
      }
      if (input === "3") {
        setActiveTab("pending");
        setSelectedIndex(0);
        return;
      }
      if (input === "/") {
        setSearchMode(true);
        return;
      }

      if (key.upArrow || input === "k") {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
        return;
      }
      if (key.downArrow || input === "j") {
        setSelectedIndex((prev) => Math.min(Math.max(0, currentCount - 1), prev + 1));
        return;
      }

      // Tab-specific actions
      if (activeTab === "installed" && installedFiltered.length > 0) {
        const selected = installedFiltered[safeIndex];
        if (!selected) {
          return;
        }
        if (input === "d") {
          setConfirmation({ kind: "uninstall", slug: selected.name });
          setStatusIsError(false);
          setStatusNotice(`Uninstall "${selected.name}"? Press y to confirm or n to cancel.`);
          return;
        }
        if (input === "r") {
          setBusyAction(`Restoring ${selected.name}...`);
          void (
            service?.restoreBundled
              ? service.restoreBundled(selected.name, { stateDir })
              : restoreBundledSkill(selected.name, { stateDir })
          )
            .then((res) => {
              if (!res.ok) {
                setStatusIsError(true);
                setStatusNotice(res.error);
              } else {
                reloadLocalSkills();
                setStatusIsError(false);
                setStatusNotice(`Restored bundled skill "${res.slug}".`);
              }
            })
            .finally(() => setBusyAction(null));
          return;
        }
        if (input === "u" || input === "U") {
          const targetSlug = input === "u" ? selected.name : undefined;
          setBusyAction(targetSlug ? `Updating ${targetSlug}...` : "Updating CoreHub skills...");
          void (
            service?.updateSkills
              ? service.updateSkills({ workspaceDir, slug: targetSlug })
              : updateSkillsFromCoreHub({ workspaceDir, slug: targetSlug })
          )
            .then((results) => {
              const updated = results.filter((r) => r.ok && r.changed).length;
              const failed = results.filter((r) => !r.ok);
              reloadLocalSkills();
              if (failed.length > 0 && updated === 0) {
                setStatusIsError(true);
                setStatusNotice(failed[0]?.error ?? "Update failed.");
              } else {
                setStatusIsError(false);
                setStatusNotice(
                  results.length === 0
                    ? "No tracked CoreHub skills to update."
                    : `Checked ${results.length} skill(s): ${updated} updated.`,
                );
              }
            })
            .finally(() => setBusyAction(null));
          return;
        }
      }

      if (activeTab === "corehub" && catalogItems.length > 0) {
        const selected = catalogItems[safeIndex];
        if (!selected) {
          return;
        }
        if (key.return) {
          void runInstall(selected.slug, selected.registryUrl, false);
          return;
        }
        if (input === "i") {
          void runInspect(selected.slug, selected.registryUrl);
          return;
        }
      }

      if (activeTab === "pending" && pendingProposals.length > 0) {
        const selected = pendingProposals[safeIndex];
        if (!selected) {
          return;
        }
        if (input === "a") {
          setBusyAction(`Approving ${selected.slug}...`);
          void (
            service?.approvePending
              ? service.approvePending(selected.id, { stateDir })
              : approveSkillProposal(selected.id, { stateDir })
          )
            .then(async (res) => {
              if (!res.ok) {
                setStatusIsError(true);
                setStatusNotice(res.error);
              } else {
                reloadLocalSkills();
                await loadPending();
                setStatusIsError(false);
                setStatusNotice(`Approved "${res.slug}". Ready immediately via /${res.slug}.`);
              }
            })
            .finally(() => setBusyAction(null));
          return;
        }
        if (input === "x") {
          setBusyAction(`Rejecting ${selected.slug}...`);
          void (
            service?.rejectPending
              ? service.rejectPending(selected.id, { stateDir })
              : rejectSkillProposal(selected.id, { stateDir })
          )
            .then(async (res) => {
              if (!res.ok) {
                setStatusIsError(true);
                setStatusNotice(res.error);
              } else {
                await loadPending();
                setStatusIsError(false);
                setStatusNotice(`Rejected proposal "${res.slug}".`);
              }
            })
            .finally(() => setBusyAction(null));
          return;
        }
      }
    },
    { isActive },
  );

  const selectedInstalled = activeTab === "installed" ? installedFiltered[safeIndex] : undefined;
  const selectedCatalog = activeTab === "corehub" ? catalogItems[safeIndex] : undefined;
  const selectedPending = activeTab === "pending" ? pendingProposals[safeIndex] : undefined;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.accent}
      paddingX={2}
      paddingY={1}
      width={84}
    >
      <Box justifyContent="space-between">
        <Text bold color={palette.accent}>
          CoreBlow Skills Hub
        </Text>
        <Box>
          <Text
            bold={activeTab === "installed"}
            color={activeTab === "installed" ? palette.accent : palette.dim}
          >
            [1] Installed ({installedSkills.length})
          </Text>
          <Text color={palette.dim}> · </Text>
          <Text
            bold={activeTab === "corehub"}
            color={activeTab === "corehub" ? palette.accent : palette.dim}
          >
            [2] CoreHub ({catalogItems.length})
          </Text>
          <Text color={palette.dim}> · </Text>
          <Text
            bold={activeTab === "pending"}
            color={activeTab === "pending" ? palette.accentSoft : palette.dim}
          >
            [3] Pending ({pendingProposals.length})
          </Text>
        </Box>
      </Box>

      {(searchMode || searchQuery) && (
        <Box marginTop={1}>
          <Text color={palette.accent}>Search: </Text>
          <Text color={palette.text}>{searchQuery || "(type to filter)"}</Text>
          {searchMode && <Text color={palette.dim}> [Enter apply · Esc done]</Text>}
        </Box>
      )}

      <Box marginTop={1} flexDirection="column">
        {activeTab === "installed" &&
          (installedFiltered.length === 0 ? (
            <Text color={palette.dim}>No matching installed skills.</Text>
          ) : (
            installedFiltered
              .slice(windowStart, windowStart + MAX_VISIBLE_ROWS)
              .map((skill, idx) => {
                const absIdx = windowStart + idx;
                const isSelected = absIdx === safeIndex;
                return (
                  <Box key={skill.name}>
                    <Text bold={isSelected} color={isSelected ? palette.accent : palette.text}>
                      {isSelected ? "❯ " : "  "}
                      {skill.cmd.padEnd(20)}
                    </Text>
                    <Text color={palette.dim}>[{skill.source}] </Text>
                    <Text color={isSelected ? palette.text : palette.dim}>
                      {skill.desc.slice(0, 44)}
                    </Text>
                  </Box>
                );
              })
          ))}

        {activeTab === "corehub" &&
          (catalogLoading ? (
            <Text color={palette.dim}>Loading CoreHub catalog...</Text>
          ) : catalogItems.length === 0 ? (
            <Text color={palette.dim}>
              {catalogOffline
                ? "CoreHub catalog is offline. Press / to search or switch to [1] Installed."
                : "No skills found on CoreHub. Press / to search."}
            </Text>
          ) : (
            catalogItems.slice(windowStart, windowStart + MAX_VISIBLE_ROWS).map((item, idx) => {
              const absIdx = windowStart + idx;
              const isSelected = absIdx === safeIndex;
              const isAlreadyInstalled = installedSkills.some((s) => s.name === item.slug);
              return (
                <Box key={`${item.tapName ?? "corehub"}:${item.slug}`}>
                  <Text bold={isSelected} color={isSelected ? palette.accent : palette.text}>
                    {isSelected ? "❯ " : "  "}
                    {item.slug.padEnd(20)}
                  </Text>
                  <Text color={isAlreadyInstalled ? palette.success : palette.dim}>
                    {isAlreadyInstalled ? "[installed] " : `[${item.tapName ?? "corehub"}] `}
                  </Text>
                  <Text color={isSelected ? palette.text : palette.dim}>
                    {(item.summary ?? item.displayName).slice(0, 40)}
                  </Text>
                </Box>
              );
            })
          ))}

        {activeTab === "pending" &&
          (pendingProposals.length === 0 ? (
            <Text color={palette.dim}>
              No pending agent-authored skills. Stage drafts via /learn --stage &lt;slug&gt;
              &lt;source&gt;.
            </Text>
          ) : (
            pendingProposals
              .slice(windowStart, windowStart + MAX_VISIBLE_ROWS)
              .map((proposal, idx) => {
                const absIdx = windowStart + idx;
                const isSelected = absIdx === safeIndex;
                return (
                  <Box key={proposal.id}>
                    <Text bold={isSelected} color={isSelected ? palette.accent : palette.text}>
                      {isSelected ? "❯ " : "  "}
                      {proposal.slug.padEnd(18)}
                    </Text>
                    <Text color={securityBadgeColor(proposal.scanSummary, palette)}>
                      [{formatSkillScanVerdict(proposal.scanSummary)}]{" "}
                    </Text>
                    <Text color={palette.dim}>({proposal.source})</Text>
                  </Box>
                );
              })
          ))}
      </Box>

      {/* Detail Pane */}
      <Box
        marginTop={1}
        flexDirection="column"
        borderStyle="single"
        borderColor={palette.border}
        paddingX={1}
      >
        {activeTab === "installed" && selectedInstalled && (
          <>
            <Text bold color={palette.text}>
              {selectedInstalled.cmd} ({selectedInstalled.source})
            </Text>
            <Text color={palette.dim}>{selectedInstalled.desc}</Text>
          </>
        )}
        {activeTab === "corehub" && selectedCatalog && (
          <>
            <Text bold color={palette.text}>
              {selectedCatalog.displayName} ({selectedCatalog.slug}
              {selectedCatalog.version ? `@${selectedCatalog.version}` : ""})
            </Text>
            <Text color={palette.dim}>
              {selectedCatalog.summary ?? "Press i to inspect SKILL.md and run AST security scan."}
            </Text>
            {inspected && inspected.slug === selectedCatalog.slug && (
              <Text color={securityBadgeColor(inspected.scanSummary, palette)}>
                Security: {formatSkillScanVerdict(inspected.scanSummary)} · {inspected.files.length}{" "}
                file(s)
              </Text>
            )}
          </>
        )}
        {activeTab === "pending" && selectedPending && (
          <>
            <Text bold color={palette.text}>
              {selectedPending.slug} · id: {selectedPending.id}
            </Text>
            <Text color={securityBadgeColor(selectedPending.scanSummary, palette)}>
              Security: {formatSkillScanVerdict(selectedPending.scanSummary)}
            </Text>
            <Text color={palette.dim}>Target: {selectedPending.targetDir}</Text>
          </>
        )}
        {!selectedInstalled && !selectedCatalog && !selectedPending && (
          <Text color={palette.dim}>Select a skill to view details.</Text>
        )}
      </Box>

      {(busyAction || statusNotice) && (
        <Box marginTop={1}>
          <Text
            color={busyAction ? palette.accent : statusIsError ? palette.error : palette.success}
          >
            {busyAction ?? statusNotice}
          </Text>
        </Box>
      )}

      <Box marginTop={1}>
        <Text color={palette.dim}>
          {activeTab === "installed"
            ? "Tab switch · ↑↓ select · / filter · u/U update · d uninstall · r restore bundled · Esc close"
            : activeTab === "corehub"
              ? "Tab switch · ↑↓ select · / search · Enter install · i inspect · Esc close"
              : "Tab switch · ↑↓ select · a approve · x reject · Esc close"}
        </Text>
      </Box>
    </Box>
  );
};
