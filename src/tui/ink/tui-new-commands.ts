import { execFile, execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PersonaEngine } from "../../agents/persona-engine.js";
import { loadManagedCuratorSkills } from "../../agents/skills/curator.js";
import { stageSkillProposal } from "../../agents/skills/proposal-store.js";
import {
  isKnownCoreToolId,
  listCoreToolSections,
  PROFILE_OPTIONS,
  resolveCoreToolProfilePolicy,
  type ToolProfileId,
} from "../../agents/tool-catalog.js";
import { clearConfigCache, loadConfig } from "../../config/config.js";
import { resolveIsNixMode, resolveStateDir } from "../../config/paths.js";
import { resolveBoundaryPath } from "../../infra/boundary-path.js";
import {
  defaultVoiceWakeTriggers,
  loadVoiceWakeConfig,
  setVoiceWakeTriggers,
} from "../../infra/voicewake.js";
import { redactSensitiveText } from "../../logging/redact.js";
import {
  getGlobalDialecticUserModel,
  getGlobalMemoryProposalStore,
} from "../../memory/dialectic-user-model.js";
import { listBundledPluginMetadata } from "../../plugins/bundled-plugin-metadata.js";
import { getCheckpointManager, type FileCheckpoint } from "../../security/checkpoint-manager.js";
import { getEmergencyStopController } from "../../security/emergency-stop.js";
import { VERSION } from "../../version.js";
import type { InstalledSkillMetadata } from "../slash-registry.js";
import type { TuiTranscriptMessage } from "./tui-slash-actions.js";

// ─── Shared Contracts ─────────────────────────────────────────────────────

export type StatusbarIndicatorStyle = "ascii" | "emoji" | "unicode";
export type ApprovalsPolicyMode = "manual" | "smart" | "off";
export type BusySubmitMode = "queue" | "steer" | "interrupt";
export type AutoPruneMode = "on" | "off" | "later";
export type VoiceUiMode = "on" | "off" | "tts";

export interface TuiStatusbarConfig {
  enabled: boolean;
  battery: boolean;
  indicator: StatusbarIndicatorStyle;
}

export interface TuiImageAttachment {
  path: string;
  mimeType: string;
  sizeBytes: number;
  source: "file" | "clipboard";
  temporary: boolean;
}

export type TuiCommandAction =
  | { type: "set_title"; title: string }
  | { type: "branch_session"; name?: string; here: boolean }
  | { type: "undo_messages"; removeCount: number; remainingMessages: TuiTranscriptMessage[] }
  | { type: "retry_prompt"; prompt: string; trimmedMessages: TuiTranscriptMessage[] }
  | { type: "discard_messages"; trimmedMessages: TuiTranscriptMessage[] }
  | { type: "set_composer_text"; text: string }
  | { type: "set_persona"; personaId: string; systemPrompt: string }
  | { type: "set_disabled_tools"; disabledTools: string[] }
  | { type: "set_approvals_mode"; mode: ApprovalsPolicyMode }
  | { type: "update_statusbar"; patch: Partial<TuiStatusbarConfig> }
  | { type: "set_timestamps"; enabled: boolean }
  | { type: "set_footer"; enabled: boolean }
  | { type: "set_busy_mode"; mode: BusySubmitMode }
  | { type: "set_autoprune"; mode: AutoPruneMode }
  | { type: "set_voice_mode"; mode: VoiceUiMode }
  | { type: "reload_subsystem"; target: "all" | "mcp" | "skills" | "env" }
  | { type: "attach_image"; attachment: TuiImageAttachment }
  | { type: "spawn_background"; prompt: string }
  | { type: "set_memory_approval"; enabled: boolean };

export interface TuiCommandResult {
  text: string;
  isError?: boolean;
  sendPrompt?: string;
  action?: TuiCommandAction;
}

// ─── Session & Git Commands ───────────────────────────────────────────────

/**
 * `/worktree [new [name]|list|prune [--dry-run]]`
 */
export function handleWorktreeCommand(params: {
  args: readonly string[];
  cwd?: string;
  execFileSyncFn?: typeof execFileSync;
}): TuiCommandResult {
  const cwd = path.resolve(params.cwd ?? process.cwd());
  const runExec = params.execFileSyncFn ?? execFileSync;
  const tokens = params.args.map((a) => a.trim()).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "list";

  try {
    if (sub === "list") {
      const out = runExec("git", ["worktree", "list"], {
        cwd,
        encoding: "utf8",
        timeout: 8000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const text = String(out ?? "").trim();
      return {
        text: text ? `── Git Worktrees ──\n${text}` : "No git worktrees found.",
      };
    }

    if (sub === "new" || sub === "add") {
      const rawName = tokens[1] || `wt-${Date.now().toString(36)}`;
      if (!/^[a-zA-Z0-9._/-]+$/.test(rawName) || rawName.includes("..")) {
        return {
          isError: true,
          text: `Invalid worktree name "${rawName}". Use letters, numbers, ".", "_", "-", or "/".`,
        };
      }
      const folderName = rawName.replaceAll("/", "-");
      const worktreeDir = path.join(path.dirname(cwd), `${path.basename(cwd)}-${folderName}`);
      const out = runExec("git", ["worktree", "add", "-b", rawName, worktreeDir], {
        cwd,
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const detail = String(out ?? "").trim();
      return {
        text: `Created git worktree "${rawName}" at ${worktreeDir}${detail ? `\n${detail}` : ""}`,
      };
    }

    if (sub === "prune") {
      const dryRun = tokens.slice(1).some((t) => t === "--dry-run" || t === "-n");
      const gitArgs = dryRun
        ? ["worktree", "prune", "--dry-run", "-v"]
        : ["worktree", "prune", "-v"];
      const out = runExec("git", gitArgs, {
        cwd,
        encoding: "utf8",
        timeout: 8000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const detail = String(out ?? "").trim();
      return {
        text: detail
          ? `── Git Worktree Prune${dryRun ? " (dry-run)" : ""} ──\n${detail}`
          : `Git worktree prune${dryRun ? " (dry-run)" : ""} completed: no stale worktrees.`,
      };
    }

    return {
      isError: true,
      text: "Usage: /worktree [list | new [name] | prune [--dry-run]]",
    };
  } catch (err) {
    return {
      isError: true,
      text: `Worktree command failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

interface BackupSnapshotManifest {
  id: string;
  label: string;
  createdAt: string;
  files: string[];
}

const SNAPSHOT_CANDIDATE_FILES = [
  "coreblow.json",
  "estop.json",
  path.join("settings", "voicewake.json"),
  path.join("skills", "curator-state.json"),
  path.join("skills", "curator-skills.json"),
];

function listSnapshotManifests(snapshotsRoot: string): BackupSnapshotManifest[] {
  if (!fs.existsSync(snapshotsRoot)) {
    return [];
  }
  const entries = fs.readdirSync(snapshotsRoot, { withFileTypes: true });
  const manifests: BackupSnapshotManifest[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(snapshotsRoot, entry.name, "manifest.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as BackupSnapshotManifest;
      if (parsed && typeof parsed.id === "string") {
        manifests.push(parsed);
      }
    } catch {
      // Skip corrupt manifests
    }
  }
  return manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * `/backup [snapshot [list|create [label]|restore <id>|prune [N]] | export [profile] [-o out.tar.gz] | import <archive.tar.gz>]`
 */
export async function handleBackupCommand(params: {
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  execFileSyncFn?: typeof execFileSync;
}): Promise<TuiCommandResult> {
  const env = params.env ?? process.env;
  const cwd = path.resolve(params.cwd ?? process.cwd());
  const stateDir = resolveStateDir(env);
  const snapshotsRoot = path.join(stateDir, "backups", "snapshots");
  const runExec = params.execFileSyncFn ?? execFileSync;
  const tokens = params.args.map((a) => a.trim()).filter(Boolean);
  const top = tokens[0]?.toLowerCase() ?? "snapshot";

  if (top === "snapshot") {
    const sub = tokens[1]?.toLowerCase() ?? "list";

    if (sub === "list") {
      const manifests = listSnapshotManifests(snapshotsRoot);
      if (manifests.length === 0) {
        return {
          text: "── CoreBlow Snapshots (0) ──\n  No snapshots yet. Create one with `/backup snapshot create [label]`.",
        };
      }
      const lines = manifests.map(
        (m) =>
          `  • ${m.id} (${m.createdAt.slice(0, 19).replace("T", " ")}) — ${m.label} [${m.files.length} file(s)]`,
      );
      return { text: `── CoreBlow Snapshots (${manifests.length}) ──\n${lines.join("\n")}` };
    }

    if (sub === "create") {
      const label = tokens.slice(2).join(" ").trim() || "manual";
      const id = `snap_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      const snapDir = path.join(snapshotsRoot, id);
      fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
      const copiedFiles: string[] = [];
      for (const rel of SNAPSHOT_CANDIDATE_FILES) {
        const src = path.join(stateDir, rel);
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
          const dest = path.join(snapDir, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
          fs.copyFileSync(src, dest);
          copiedFiles.push(rel);
        }
      }
      const manifest: BackupSnapshotManifest = {
        id,
        label,
        createdAt: new Date().toISOString(),
        files: copiedFiles,
      };
      fs.writeFileSync(
        path.join(snapDir, "manifest.json"),
        JSON.stringify(manifest, null, 2),
        "utf8",
      );
      return {
        text: `Created snapshot ${id} ("${label}") with ${copiedFiles.length} state file(s).`,
      };
    }

    if (sub === "restore") {
      const id = tokens[2]?.trim();
      if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
        return { isError: true, text: "Usage: /backup snapshot restore <snapshot-id>" };
      }
      const snapDir = path.join(snapshotsRoot, id);
      const manifestPath = path.join(snapDir, "manifest.json");
      if (!fs.existsSync(manifestPath)) {
        return { isError: true, text: `Snapshot "${id}" not found.` };
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as BackupSnapshotManifest;
      let restoredCount = 0;
      for (const rel of manifest.files) {
        const src = path.join(snapDir, rel);
        if (!fs.existsSync(src)) continue;
        const resolved = await resolveBoundaryPath({
          absolutePath: path.resolve(stateDir, rel),
          rootPath: stateDir,
          boundaryLabel: "state directory",
        });
        fs.mkdirSync(path.dirname(resolved.canonicalPath), { recursive: true, mode: 0o700 });
        fs.copyFileSync(src, resolved.canonicalPath);
        restoredCount += 1;
      }
      return {
        text: `Restored snapshot ${manifest.id} ("${manifest.label}") — ${restoredCount} file(s) restored.`,
      };
    }

    if (sub === "prune") {
      const keepRaw = tokens[2];
      const keep = keepRaw && /^\d+$/.test(keepRaw) ? Math.max(0, Number.parseInt(keepRaw, 10)) : 5;
      const manifests = listSnapshotManifests(snapshotsRoot);
      const toRemove = manifests.slice(keep);
      for (const old of toRemove) {
        fs.rmSync(path.join(snapshotsRoot, old.id), { recursive: true, force: true });
      }
      return {
        text: `Pruned ${toRemove.length} snapshot(s); retained ${Math.min(keep, manifests.length)}.`,
      };
    }

    return {
      isError: true,
      text: "Usage: /backup snapshot [list | create [label] | restore <id> | prune [N]]",
    };
  }

  if (top === "export") {
    let profile = env.COREBLOW_PROFILE?.trim() || "default";
    let outRaw: string | undefined;
    for (let i = 1; i < tokens.length; i += 1) {
      if ((tokens[i] === "-o" || tokens[i] === "--output") && tokens[i + 1]) {
        outRaw = tokens[i + 1];
        i += 1;
      } else if (!tokens[i]?.startsWith("-")) {
        profile = tokens[i] ?? profile;
      }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const candidate = outRaw || `coreblow-backup-${profile}-${stamp}.tar.gz`;
    let outPath: string;
    try {
      const resolved = await resolveBoundaryPath({
        absolutePath: path.resolve(cwd, candidate),
        rootPath: cwd,
        boundaryLabel: "working directory",
      });
      outPath = resolved.canonicalPath;
    } catch (err) {
      return {
        isError: true,
        text: `Backup export refused: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!fs.existsSync(stateDir)) {
      return { isError: true, text: `State directory does not exist: ${stateDir}` };
    }
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      runExec("tar", ["-czf", outPath, "-C", stateDir, "."], {
        encoding: "utf8",
        timeout: 30_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let canonicalCwd = cwd;
      try {
        canonicalCwd = fs.realpathSync(cwd);
      } catch {
        // Fall back to resolved cwd when realpath is unavailable
      }
      const displayPath = path.relative(canonicalCwd, outPath) || path.basename(outPath);
      return {
        text: `Exported profile "${profile}" backup archive to ${displayPath}.`,
      };
    } catch (err) {
      return {
        isError: true,
        text: `Backup export failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (top === "import") {
    const rawArchive = tokens[1];
    if (!rawArchive) {
      return { isError: true, text: "Usage: /backup import <archive.tar.gz>" };
    }
    const archivePath = path.resolve(cwd, rawArchive);
    if (!fs.existsSync(archivePath)) {
      return { isError: true, text: `Backup archive not found: ${rawArchive}` };
    }
    try {
      const listingRaw = runExec("tar", ["-tzf", archivePath], {
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const entries = String(listingRaw ?? "")
        .split(/\r?\n/)
        .map((l: string) => l.trim())
        .filter(Boolean);
      const unsafe = entries.find((e: string) => e.startsWith("/") || e.split("/").includes(".."));
      if (unsafe) {
        return {
          isError: true,
          text: `Backup import refused: unsafe archive entry "${unsafe}".`,
        };
      }
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      runExec("tar", ["-xzf", archivePath, "-C", stateDir], {
        encoding: "utf8",
        timeout: 30_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        text: `Imported ${entries.length} entry(s) from ${path.basename(archivePath)} into ${stateDir}.`,
      };
    } catch (err) {
      return {
        isError: true,
        text: `Backup import failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    isError: true,
    text: "Usage: /backup [snapshot [list|create [label]|restore <id>|prune [N]] | export [profile] [-o out.tar.gz] | import <archive.tar.gz>]",
  };
}

/**
 * `/pause [reason|off|status]` — wired to `EmergencyStopController`.
 */
export function handlePauseCommand(params: {
  args: readonly string[];
  estopPath?: string;
}): TuiCommandResult {
  const controller = getEmergencyStopController(params.estopPath);
  const raw = params.args.join(" ").trim();
  const lower = raw.toLowerCase();

  if (lower === "off" || lower === "resume" || lower === "clear") {
    controller.resume();
    return { text: "Emergency Stop cleared: autonomous agent execution resumed." };
  }

  if (lower === "status") {
    const st = controller.getState();
    return {
      text: st.paused
        ? `Emergency Stop is ACTIVE (${st.reason ?? "operator request"}). Run \`/pause off\` to resume.`
        : "Emergency Stop is OFF: autonomous agent execution is active.",
    };
  }

  const state = controller.pause(raw || undefined);
  return {
    text: `Emergency Stop active: agent execution paused (${state.reason ?? "operator request"}). Run \`/pause off\` to resume.`,
  };
}

/**
 * `/title [name]`
 */
export function handleTitleCommand(params: {
  args: readonly string[];
  currentTitle?: string;
  sessionKey: string;
}): TuiCommandResult {
  const nextTitle = params.args.join(" ").trim();
  if (!nextTitle) {
    return {
      text: `Session title: "${params.currentTitle || params.sessionKey}". Use \`/title <name>\` to rename.`,
    };
  }
  return {
    text: `Renamed session title to "${nextTitle}".`,
    action: { type: "set_title", title: nextTitle },
  };
}

/**
 * `/branch` / `/fork [--here] [name]`
 */
export function handleBranchCommand(params: { args: readonly string[] }): TuiCommandResult {
  const tokens = params.args.map((a) => a.trim()).filter(Boolean);
  let here = false;
  const nameParts: string[] = [];
  for (const tok of tokens) {
    if (tok === "--here") {
      here = true;
    } else {
      nameParts.push(tok);
    }
  }
  const name = nameParts.join(" ").trim() || undefined;
  return {
    text: `Branching session${name ? ` as "${name}"` : ""}${here ? " from current turn (--here)" : ""}.`,
    action: { type: "branch_session", name, here },
  };
}

function hashFileSha256(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    return crypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

/**
 * `/rollback [number|checkpointId] [--all]`
 * Lists checkpoints when called bare; preserves user hand-edits by checking content hash unless `--all` is passed.
 */
export function handleRollbackCommand(params: {
  args: readonly string[];
  sessionId?: string;
  checkpointDir?: string;
  expectedPostEditHashes?: Readonly<Record<string, string>>;
}): TuiCommandResult {
  const mgr = getCheckpointManager(params.checkpointDir);
  const checkpoints = mgr.listCheckpoints(params.sessionId);
  const tokens = params.args.map((a) => a.trim()).filter(Boolean);
  const forceAll = tokens.some((t) => t === "--all" || t === "--force");
  const positional = tokens.filter((t) => t !== "--all" && t !== "--force");

  if (checkpoints.length === 0) {
    return { text: "No file edit checkpoints recorded for this session." };
  }

  if (positional.length === 0) {
    const lines = checkpoints.slice(0, 20).map((cp, idx) => {
      const ts = new Date(cp.createdAt).toISOString().slice(11, 19);
      const currentHash = hashFileSha256(cp.filePath);
      const expected = params.expectedPostEditHashes?.[cp.id];
      const handEdited = Boolean(expected && currentHash && currentHash !== expected);
      return `  ${idx + 1}. ${cp.id} · ${path.basename(cp.filePath)} (${cp.toolName} @ ${ts})${handEdited ? " [hand-edited]" : ""}`;
    });
    return {
      text: [
        `── File Checkpoints (${checkpoints.length}) ──`,
        ...lines,
        `  • Run \`/rollback <number>\` to restore one, or \`/rollback <number> --all\` to force overwrite hand-edits.`,
      ].join("\n"),
    };
  }

  const targetArg = positional[0] ?? "";
  let targetCp: FileCheckpoint | undefined;
  if (/^\d+$/.test(targetArg)) {
    const idx = Number.parseInt(targetArg, 10) - 1;
    targetCp = checkpoints[idx];
  } else {
    targetCp = checkpoints.find((cp) => cp.id === targetArg);
  }

  if (!targetCp) {
    return {
      isError: true,
      text: `Checkpoint "${targetArg}" not found. Run \`/rollback\` to list available checkpoints.`,
    };
  }

  // Hand-edit protection: if expected hash after tool mutation differs from current file hash, refuse unless --all
  if (!forceAll) {
    const expectedHash = params.expectedPostEditHashes?.[targetCp.id];
    const currentHash = hashFileSha256(targetCp.filePath);
    if (expectedHash && currentHash && currentHash !== expectedHash) {
      return {
        isError: true,
        text: `Refused to rollback '${path.basename(targetCp.filePath)}' (${targetCp.id}): file was hand-edited after the tool snapshot. Pass \`--all\` to overwrite hand-edits.`,
      };
    }
  }

  const res = mgr.rollbackCheckpoint(targetCp.id, params.sessionId);
  return {
    isError: !res.success,
    text: res.message,
  };
}

/**
 * `/history [N|all]`
 */
export function handleHistoryCommand(params: {
  messages: readonly TuiTranscriptMessage[];
  args: readonly string[];
}): TuiCommandResult {
  if (params.messages.length === 0) {
    return { text: "── Transcript History (0) ──\n  No messages in this session yet." };
  }
  const arg = params.args[0]?.trim().toLowerCase();
  const limit =
    arg === "all"
      ? params.messages.length
      : arg && /^\d+$/.test(arg)
        ? Math.max(1, Number.parseInt(arg, 10))
        : 20;
  const startIdx = Math.max(0, params.messages.length - limit);
  const slice = params.messages.slice(startIdx);
  const lines = slice.map((m, i) => {
    const num = startIdx + i + 1;
    const oneLine = m.text.replace(/\s+/g, " ").trim();
    const snippet = oneLine.length > 140 ? `${oneLine.slice(0, 140)}…` : oneLine;
    return `  ${num}. [${m.role.toUpperCase()}] ${snippet}`;
  });
  return {
    text: `── Transcript History (showing ${slice.length} of ${params.messages.length}) ──\n${lines.join("\n")}`,
  };
}

/**
 * `/undo [N]` — removes the last N conversation turns from transcript history.
 */
export function handleUndoCommand(params: {
  messages: readonly TuiTranscriptMessage[];
  args: readonly string[];
}): TuiCommandResult {
  const raw = params.args[0]?.trim();
  const turnsToUndo = raw && /^\d+$/.test(raw) ? Math.max(1, Number.parseInt(raw, 10)) : 1;
  if (raw && !/^\d+$/.test(raw)) {
    return { isError: true, text: "Usage: /undo [number-of-turns]" };
  }

  let userTurnsFound = 0;
  let cutIndex = params.messages.length;
  for (let i = params.messages.length - 1; i >= 0; i -= 1) {
    if (params.messages[i]?.role === "user") {
      userTurnsFound += 1;
      cutIndex = i;
      if (userTurnsFound >= turnsToUndo) {
        break;
      }
    }
  }

  if (userTurnsFound === 0) {
    return { isError: true, text: "Nothing to undo: no user turns in this session." };
  }

  const remaining = params.messages.slice(0, cutIndex);
  const removed = params.messages.length - remaining.length;
  return {
    text: `Undid ${userTurnsFound} turn(s) (${removed} transcript message(s) removed).`,
    action: {
      type: "undo_messages",
      removeCount: removed,
      remainingMessages: remaining,
    },
  };
}

/**
 * `/retry` — re-runs the last user prompt cleanly.
 */
export function handleRetryCommand(params: {
  messages: readonly TuiTranscriptMessage[];
}): TuiCommandResult {
  let lastUserIdx = -1;
  for (let i = params.messages.length - 1; i >= 0; i -= 1) {
    if (params.messages[i]?.role === "user" && params.messages[i]?.text.trim()) {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) {
    return { isError: true, text: "No previous user prompt available to retry." };
  }
  const prompt = params.messages[lastUserIdx]!.text;
  const trimmedMessages = params.messages.slice(0, lastUserIdx);
  return {
    text: `Retrying last prompt: "${prompt.slice(0, 80)}${prompt.length > 80 ? "…" : ""}"`,
    sendPrompt: prompt,
    action: {
      type: "retry_prompt",
      prompt,
      trimmedMessages,
    },
  };
}

/**
 * `/discard` — drops trailing unanswered/errored turn fragments after a restart or interruption.
 */
export function handleDiscardCommand(params: {
  messages: readonly TuiTranscriptMessage[];
}): TuiCommandResult {
  if (params.messages.length === 0) {
    return { text: "Transcript is empty; nothing to discard." };
  }
  let lastAssistantIdx = -1;
  for (let i = params.messages.length - 1; i >= 0; i -= 1) {
    if (params.messages[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx === params.messages.length - 1) {
    return { text: "Last turn completed cleanly; no trailing fragments to discard." };
  }
  const trimmedMessages =
    lastAssistantIdx >= 0 ? params.messages.slice(0, lastAssistantIdx + 1) : [];
  const dropped = params.messages.length - trimmedMessages.length;
  return {
    text: `Discarded ${dropped} trailing uncompleted entry(s).`,
    action: { type: "discard_messages", trimmedMessages },
  };
}

/**
 * `/prompt` (`/compose`) — opens `$VISUAL` or `$EDITOR` on a temporary markdown buffer with safe cleanup.
 */
export function handlePromptComposeCommand(params: {
  initialText?: string;
  env?: NodeJS.ProcessEnv;
  spawnSyncFn?: typeof spawnSync;
}): TuiCommandResult {
  const env = params.env ?? process.env;
  const editorRaw = (env.VISUAL || env.EDITOR || "vi").trim();
  const editorParts = editorRaw.split(/\s+/).filter(Boolean);
  const editorBin = editorParts[0] || "vi";
  const editorArgs = editorParts.slice(1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-compose-"));
  const tmpFile = path.join(tmpDir, "prompt.md");
  const header =
    "# CoreBlow: Compose your prompt below. Lines starting with '# CoreBlow:' are ignored.\n";
  const initialContent = `${header}${params.initialText ?? ""}`;

  try {
    fs.writeFileSync(tmpFile, initialContent, { encoding: "utf8", mode: 0o600 });
    const runner = params.spawnSyncFn ?? spawnSync;
    const res = runner(editorBin, [...editorArgs, tmpFile], {
      stdio: "inherit",
    });
    if (res.error) {
      return {
        isError: true,
        text: `Failed to launch editor "${editorBin}": ${res.error.message}`,
      };
    }
    if (typeof res.status === "number" && res.status !== 0) {
      return {
        isError: true,
        text: `Editor "${editorBin}" exited with status ${res.status}; draft unchanged.`,
      };
    }
    const raw = fs.readFileSync(tmpFile, "utf8");
    const composed = raw
      .split(/\r?\n/)
      .filter((line) => !line.startsWith("# CoreBlow:"))
      .join("\n")
      .trim();
    if (!composed) {
      return { text: "Composer closed with empty prompt; nothing updated." };
    }
    return {
      text: `Loaded composed prompt (${composed.length} chars) into composer.`,
      action: { type: "set_composer_text", text: composed },
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * `/handoff <platform>` — builds a structured cross-channel handoff bridge summary.
 */
export function handleHandoffCommand(params: {
  args: readonly string[];
  sessionKey: string;
  activeModel?: string;
  messages: readonly TuiTranscriptMessage[];
}): TuiCommandResult {
  const platform = params.args[0]?.trim().toLowerCase();
  if (!platform) {
    return {
      isError: true,
      text: "Usage: /handoff <platform> (e.g. telegram, slack, discord, whatsapp, web, desktop)",
    };
  }
  const recentTurns = params.messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-4)
    .map((m) => `  - ${m.role.toUpperCase()}: ${m.text.replace(/\s+/g, " ").trim().slice(0, 120)}`);

  return {
    text: [
      `── CoreBlow Session Handoff → ${platform.toUpperCase()} ──`,
      `  • Session: ${params.sessionKey}`,
      `  • Model: ${params.activeModel || "default"}`,
      `  • Resume Command: /resume ${params.sessionKey}`,
      `  • Recent Context (${recentTurns.length} message(s)):`,
      ...(recentTurns.length > 0 ? recentTurns : ["  - (empty transcript)"]),
    ].join("\n"),
  };
}

/**
 * `/review [instructions]` — builds a structured independent code/PR/docs review prompt.
 */
export function handleReviewCommand(params: {
  args: readonly string[];
  cwd?: string;
  execFileSyncFn?: typeof execFileSync;
}): TuiCommandResult {
  const instructions = params.args.join(" ").trim();
  const runExec = params.execFileSyncFn ?? execFileSync;
  let diffStat = "";
  try {
    const out = runExec("git", ["diff", "--stat"], {
      cwd: params.cwd ?? process.cwd(),
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    diffStat = String(out ?? "").trim();
  } catch {
    diffStat = "";
  }

  const prompt = [
    "Perform an independent, thorough technical review of the current workspace changes (or specified target).",
    "Evaluate:",
    "1. Correctness, edge cases, and subtle bugs",
    "2. Security, input validation, and boundary safety",
    "3. Type safety, error handling, and resource cleanup",
    "4. Test coverage and maintainability",
    ...(diffStat ? ["", "Current git diff --stat:", diffStat] : []),
    ...(instructions ? ["", `Additional review instructions: ${instructions}`] : []),
    "",
    "Group findings by severity (Critical, High, Medium, Low) with exact file paths and concrete fixes.",
  ].join("\n");

  return {
    text: `Launching structured review${instructions ? ` (${instructions})` : ""}...`,
    sendPrompt: prompt,
  };
}

// ─── Background & Automation Commands ─────────────────────────────────────

/**
 * `/bg <prompt>`
 */
export function handleBgCommand(params: { args: readonly string[] }): TuiCommandResult {
  const prompt = params.args.join(" ").trim();
  if (!prompt) {
    return { isError: true, text: "Usage: /bg <prompt>" };
  }
  return {
    text: `Queued background session task: "${prompt.slice(0, 90)}${prompt.length > 90 ? "…" : ""}"`,
    action: { type: "spawn_background", prompt },
  };
}

/**
 * Builds a Mixture-of-Agents fan-out and synthesis prompt.
 */
export function buildMoaPrompt(prompt: string, models?: readonly string[]): string {
  const panel =
    models && models.length > 0
      ? models.join(", ")
      : "Architect, Implementer, and Skeptical Reviewer";
  return [
    `[CoreBlow Mixture-of-Agents Synthesis]`,
    `Panel perspectives: ${panel}`,
    ``,
    `Task: ${prompt}`,
    ``,
    `Instructions:`,
    `1. Produce independent candidate analyses from each perspective (${panel}).`,
    `2. Cross-critique trade-offs, blind spots, and failure modes across candidates.`,
    `3. Synthesize one unified, high-confidence final answer combining the strongest elements.`,
  ].join("\n");
}

/**
 * `/moa [--models m1,m2] <prompt>`
 */
export function handleMoaCommand(params: { args: readonly string[] }): TuiCommandResult {
  const tokens = params.args.map((t) => t.trim()).filter(Boolean);
  let models: string[] = [];
  const promptParts: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (tok === "--models" && tokens[i + 1]) {
      models = (tokens[i + 1] ?? "")
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
      i += 1;
    } else if (tok.startsWith("--models=")) {
      models = tok
        .slice("--models=".length)
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
    } else {
      promptParts.push(tok);
    }
  }

  const prompt = promptParts.join(" ").trim();
  if (!prompt) {
    return { isError: true, text: "Usage: /moa [--models m1,m2] <prompt>" };
  }
  return {
    text: `Running Mixture-of-Agents synthesis${models.length > 0 ? ` (${models.join(", ")})` : ""}...`,
    sendPrompt: buildMoaPrompt(prompt, models),
  };
}

/**
 * `/journey` (`/learning`, `/memory-graph`) — reads local Cory memory and learning artifacts into a timeline view.
 */
export function handleJourneyCommand(params?: {
  env?: NodeJS.ProcessEnv;
  baseDir?: string;
}): TuiCommandResult {
  const env = params?.env ?? process.env;
  const stateDir = params?.baseDir ?? resolveStateDir(env);
  const timeline: Array<{ ts: number; kind: string; summary: string }> = [];

  try {
    const dialectic = getGlobalDialecticUserModel(stateDir);
    for (const trait of dialectic.getActiveTraits()) {
      timeline.push({
        ts: trait.updatedAt,
        kind: `trait:${trait.dimension}`,
        summary: `${trait.key} = ${trait.value} (conf ${Math.round(trait.confidence * 100)}%)`,
      });
    }
  } catch {
    // Ignore if unavailable
  }

  try {
    const proposals = getGlobalMemoryProposalStore(stateDir).listAllProposals();
    for (const prop of proposals.slice(0, 15)) {
      timeline.push({
        ts: prop.createdAt,
        kind: `proposal:${prop.status}`,
        summary: `[${prop.targetLayer}] ${prop.content.slice(0, 90)}`,
      });
    }
  } catch {
    // Ignore if unavailable
  }

  try {
    const curated = loadManagedCuratorSkills(env);
    for (const sk of curated) {
      timeline.push({
        ts: sk.lastUsedAtMs,
        kind: `skill:${sk.state}`,
        summary: `${sk.name} (${sk.id}, uses=${sk.useCount}${sk.pinned ? ", pinned" : ""})`,
      });
    }
  } catch {
    // Ignore if unavailable
  }

  // Also scan optional JSONL learning logs under <stateDir>/learning
  const learningDir = path.join(stateDir, "learning");
  if (fs.existsSync(learningDir)) {
    for (const file of fs
      .readdirSync(learningDir)
      .filter((f) => f.endsWith(".jsonl"))
      .slice(0, 5)) {
      try {
        const lines = fs
          .readFileSync(path.join(learningDir, file), "utf8")
          .split(/\r?\n/)
          .filter(Boolean);
        for (const line of lines.slice(-10)) {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const ts = typeof parsed.timestamp === "number" ? parsed.timestamp : Date.now();
          const label =
            typeof parsed.summary === "string"
              ? parsed.summary
              : typeof parsed.topic === "string"
                ? parsed.topic
                : file;
          timeline.push({ ts, kind: "learning", summary: label.slice(0, 100) });
        }
      } catch {
        // Skip unreadable log lines
      }
    }
  }

  if (timeline.length === 0) {
    return {
      text: "── CoreBlow Learning & Memory Journey ──\n  No Cory traits, proposals, or learning milestones recorded yet.",
    };
  }

  timeline.sort((a, b) => b.ts - a.ts);
  const rows = timeline.slice(0, 20).map((item) => {
    const date = new Date(item.ts).toISOString().slice(0, 16).replace("T", " ");
    return `  • ${date} [${item.kind}] ${item.summary}`;
  });
  return {
    text: `── CoreBlow Learning & Memory Journey (${timeline.length} event(s)) ──\n${rows.join("\n")}`,
  };
}

/**
 * `/refine [focus]` — structured memory & skill distillation prompt helper.
 */
export function handleRefineCommand(params: {
  args: readonly string[];
  messages: readonly TuiTranscriptMessage[];
}): TuiCommandResult {
  const focus = params.args.join(" ").trim();
  const sampleCount = params.messages.length;
  const prompt = [
    "Distill durable learnings from this session into CoreBlow memory and reusable skills.",
    ...(focus ? [`Focus area: ${focus}`] : []),
    `Transcript entries inspected: ${sampleCount}.`,
    "Output:",
    "1. Key user preferences or constraints to remember",
    "2. Recurring technical pitfalls and verified resolutions",
    "3. Candidate reusable skill definitions (name, trigger, concise workflow)",
  ].join("\n");
  return {
    text: `Distilling session learnings${focus ? ` (focus: ${focus})` : ""}...`,
    sendPrompt: prompt,
  };
}

/**
 * `/learn [--stage <slug>] <source>` — structured source-to-memory/skill learning helper.
 */
export async function handleLearnCommand(params: {
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<TuiCommandResult> {
  const args = [...params.args];
  let stageSlug: string | null = null;
  if (args[0] === "--stage") {
    stageSlug = args[1]?.trim() || null;
    if (!stageSlug || args.length < 3) {
      return {
        isError: true,
        text: "Usage: /learn --stage <slug> <file-path | url | topic>",
      };
    }
    args.splice(0, 2);
  }

  const source = args.join(" ").trim();
  if (!source) {
    return { isError: true, text: "Usage: /learn [--stage <slug>] <file-path | url | topic>" };
  }

  const cwd = path.resolve(params.cwd ?? process.cwd());
  let excerpt = "";
  const candidate = path.resolve(cwd, source);
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    try {
      const resolved = await resolveBoundaryPath({
        absolutePath: candidate,
        rootPath: cwd,
        boundaryLabel: "working directory",
      });
      const raw = fs.readFileSync(resolved.canonicalPath, "utf8");
      excerpt = raw.slice(0, 2000);
    } catch {
      excerpt = "";
    }
  }

  if (stageSlug) {
    const skillMd = [
      "---",
      `name: ${stageSlug}`,
      `description: Learned workflow distilled from ${source}`,
      "---",
      "",
      `# ${stageSlug}`,
      "",
      `Source: ${source}`,
      "",
      excerpt ? excerpt : `Apply the conventions and workflow distilled from ${source}.`,
    ].join("\n");
    const staged = await stageSkillProposal({
      slug: stageSlug,
      content: skillMd,
      source: "learn",
      description: `Learned from ${source}`,
      workspaceDir: cwd,
      env: params.env,
    });
    if (!staged.ok) {
      return { isError: true, text: `Failed to stage skill "${stageSlug}": ${staged.error}` };
    }
    return {
      text: `Staged skill "${staged.proposal.slug}" (id: ${staged.proposal.id}) for review.\nRun /skills pending, /skills diff ${staged.proposal.id}, or /skills approve ${staged.proposal.id}.`,
    };
  }

  const prompt = [
    `Study the following source and distill actionable knowledge for future CoreBlow sessions: ${source}`,
    ...(excerpt ? ["", "Local excerpt:", "```", excerpt, "```"] : []),
    "",
    "Summarize core concepts, conventions, gotchas, and propose any durable memory entries or reusable skill steps (stage new skills for review via `/learn --stage <slug> <source>` and `/skills pending`).",
  ].join("\n");

  return {
    text: `Ingesting learning source: ${source}`,
    sendPrompt: prompt,
  };
}

interface AutomationSuggestion {
  id: string;
  title: string;
  schedule: string;
  prompt: string;
}

const SUGGESTION_CATALOG: readonly AutomationSuggestion[] = [
  {
    id: "daily-standup",
    title: "Daily git & task briefing",
    schedule: "0 9 * * 1-5",
    prompt: "Summarize yesterday's git commits, open Kanban tasks, and top priorities for today.",
  },
  {
    id: "test-watch",
    title: "Test suite health check",
    schedule: "0 */6 * * *",
    prompt: "Run targeted project tests and report any regressions with root-cause hints.",
  },
  {
    id: "security-audit",
    title: "Weekly dependency & secret scan",
    schedule: "0 10 * * 1",
    prompt: "Audit workspace dependencies and scan for exposed credentials or unsafe patterns.",
  },
  {
    id: "memory-curation",
    title: "Weekly Cory memory & skill curation",
    schedule: "0 18 * * 5",
    prompt: "Review pending Cory memory proposals and run skill curator maintenance.",
  },
  {
    id: "docs-drift",
    title: "Documentation drift check",
    schedule: "0 14 * * 3",
    prompt: "Compare recent code changes against docs/ and list outdated sections.",
  },
];

interface SuggestionsStateFile {
  dismissed: string[];
  accepted: string[];
}

function loadSuggestionsState(statePath: string): SuggestionsStateFile {
  if (!fs.existsSync(statePath)) {
    return { dismissed: [], accepted: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<SuggestionsStateFile>;
    return {
      dismissed: Array.isArray(parsed.dismissed) ? parsed.dismissed : [],
      accepted: Array.isArray(parsed.accepted) ? parsed.accepted : [],
    };
  } catch {
    return { dismissed: [], accepted: [] };
  }
}

function saveSuggestionsState(statePath: string, state: SuggestionsStateFile): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
}

/**
 * `/suggestions` (`/suggest`) `[accept N|dismiss N|catalog]`
 */
export function handleSuggestionsCommand(params: {
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
}): TuiCommandResult {
  const env = params.env ?? process.env;
  const statePath = path.join(resolveStateDir(env), "tui", "suggestions-state.json");
  const state = loadSuggestionsState(statePath);
  const tokens = params.args.map((t) => t.trim()).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "list";

  if (sub === "catalog") {
    const lines = SUGGESTION_CATALOG.map((s, idx) => {
      const badge = state.accepted.includes(s.id)
        ? " [accepted]"
        : state.dismissed.includes(s.id)
          ? " [dismissed]"
          : "";
      return `  ${idx + 1}. ${s.title} (${s.schedule})${badge} — ${s.prompt}`;
    });
    return {
      text: `── CoreBlow Automation Catalog (${SUGGESTION_CATALOG.length}) ──\n${lines.join("\n")}`,
    };
  }

  const visible = SUGGESTION_CATALOG.filter((s) => !state.dismissed.includes(s.id));

  if (sub === "accept" || sub === "dismiss") {
    const rawIdx = tokens[1];
    if (!rawIdx || !/^\d+$/.test(rawIdx)) {
      return { isError: true, text: `Usage: /suggestions ${sub} <number>` };
    }
    const idx = Number.parseInt(rawIdx, 10) - 1;
    const item = visible[idx] ?? SUGGESTION_CATALOG[idx];
    if (!item) {
      return { isError: true, text: `Suggestion #${rawIdx} not found.` };
    }
    if (sub === "dismiss") {
      if (!state.dismissed.includes(item.id)) {
        state.dismissed.push(item.id);
        saveSuggestionsState(statePath, state);
      }
      return { text: `Dismissed suggestion "${item.title}".` };
    }
    if (!state.accepted.includes(item.id)) {
      state.accepted.push(item.id);
      saveSuggestionsState(statePath, state);
    }
    return {
      text: `Accepted suggestion "${item.title}" (${item.schedule}).`,
      sendPrompt: `Set up a CoreBlow cron automation named "${item.title}" with schedule "${item.schedule}" that runs: ${item.prompt}`,
    };
  }

  if (visible.length === 0) {
    return {
      text: "── Suggested Automations (0 active) ──\n  All suggestions dismissed. Run `/suggestions catalog` to browse all.",
    };
  }
  const lines = visible.map((s, i) => `  ${i + 1}. ${s.title} (${s.schedule}) — ${s.prompt}`);
  return {
    text: [
      `── Suggested Automations (${visible.length}) ──`,
      ...lines,
      `  • Use \`/suggestions accept <N>\`, \`/suggestions dismiss <N>\`, or \`/suggestions catalog\`.`,
    ].join("\n"),
  };
}

interface BlueprintTemplate {
  name: string;
  description: string;
  params: readonly string[];
  template: string;
}

const BLUEPRINT_TEMPLATES: readonly BlueprintTemplate[] = [
  {
    name: "daily-brief",
    description: "Daily engineering status digest",
    params: ["branch", "team"],
    template:
      "Prepare a daily engineering brief for {{team}} focusing on branch {{branch}}: recent commits, open blockers, and next actions.",
  },
  {
    name: "pr-review",
    description: "Structured pull request review workflow",
    params: ["target", "focus"],
    template:
      "Review changes against {{target}} with special emphasis on {{focus}}. Report bugs, security risks, and missing tests.",
  },
  {
    name: "release-check",
    description: "Pre-release verification checklist",
    params: ["version", "channel"],
    template:
      "Run pre-release checks for v{{version}} ({{channel}}): changelog completeness, build health, typechecks, and test status.",
  },
  {
    name: "bug-triage",
    description: "Root-cause reproduction & fix plan",
    params: ["symptom", "area"],
    template:
      "Investigate bug in {{area}} causing: {{symptom}}. Isolate reproduction steps, root cause, and minimal safe fix.",
  },
];

/**
 * `/blueprint` (`/bp`) `[name] [key=value ...]`
 */
export function handleBlueprintCommand(params: { args: readonly string[] }): TuiCommandResult {
  const tokens = params.args.map((t) => t.trim()).filter(Boolean);
  const name = tokens[0]?.toLowerCase();

  if (!name || name === "list") {
    const lines = BLUEPRINT_TEMPLATES.map(
      (bp) => `  • ${bp.name} (${bp.params.map((p) => `${p}=...`).join(", ")}) — ${bp.description}`,
    );
    return {
      text: [
        `── CoreBlow Blueprints (${BLUEPRINT_TEMPLATES.length}) ──`,
        ...lines,
        `  • Usage: /blueprint <name> [key=value ...]`,
      ].join("\n"),
    };
  }

  const bp = BLUEPRINT_TEMPLATES.find((b) => b.name === name);
  if (!bp) {
    return {
      isError: true,
      text: `Blueprint "${name}" not found. Available: ${BLUEPRINT_TEMPLATES.map((b) => b.name).join(", ")}.`,
    };
  }

  const vars: Record<string, string> = {};
  for (const tok of tokens.slice(1)) {
    const eq = tok.indexOf("=");
    if (eq > 0) {
      const k = tok.slice(0, eq).trim();
      const v = tok.slice(eq + 1).trim();
      if (k) vars[k] = v;
    }
  }

  const rendered = bp.template.replace(/\{\{(\w+)\}\}/g, (_full, key: string) => {
    return vars[key] ?? `<${key}>`;
  });

  return {
    text: `Applied blueprint "${bp.name}": ${rendered}`,
    sendPrompt: rendered,
  };
}

// ─── Info, Config & Tools Commands ────────────────────────────────────────

/**
 * `/profile`
 */
export function handleProfileCommand(params?: { env?: NodeJS.ProcessEnv }): TuiCommandResult {
  const env = params?.env ?? process.env;
  const profileName = env.COREBLOW_PROFILE?.trim() || "default";
  const stateDir = resolveStateDir(env);
  const configPath = path.join(stateDir, "coreblow.json");
  const nix = resolveIsNixMode(env);
  return {
    text: [
      `── CoreBlow Active Profile ──`,
      `  • Profile: ${profileName}`,
      `  • State Directory: ${stateDir}`,
      `  • Config Path: ${configPath} (${fs.existsSync(configPath) ? "present" : "defaults"})`,
      `  • Nix Mode: ${nix ? "yes" : "no"}`,
    ].join("\n"),
  };
}

/**
 * `/insights [days]` — aggregates local session/audit JSONL stats over the last N days.
 */
export function handleInsightsCommand(params: {
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
}): TuiCommandResult {
  const env = params.env ?? process.env;
  const rawDays = params.args[0]?.trim();
  const days =
    rawDays && /^\d+$/.test(rawDays) ? Math.max(1, Math.min(365, Number.parseInt(rawDays, 10))) : 7;
  const cutoffMs = Date.now() - days * 86_400_000;
  const stateDir = resolveStateDir(env);
  const scanDirs = [path.join(stateDir, "sessions"), path.join(stateDir, "logs")];

  let filesScanned = 0;
  let totalEntries = 0;
  let userMsgs = 0;
  let assistantMsgs = 0;
  let toolCalls = 0;
  let errorEvents = 0;
  const perDay = new Map<string, number>();

  for (const dir of scanDirs) {
    if (!fs.existsSync(dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs) continue;
        filesScanned += 1;
        const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          try {
            const rec = JSON.parse(line) as Record<string, unknown>;
            const rawTs = rec.timestamp ?? rec.createdAt ?? rec.ts ?? stat.mtimeMs;
            const ts =
              typeof rawTs === "number"
                ? rawTs
                : typeof rawTs === "string"
                  ? Date.parse(rawTs)
                  : stat.mtimeMs;
            if (!Number.isFinite(ts) || ts < cutoffMs) continue;
            totalEntries += 1;
            const dayKey = new Date(ts).toISOString().slice(0, 10);
            perDay.set(dayKey, (perDay.get(dayKey) ?? 0) + 1);

            const role = typeof rec.role === "string" ? rec.role.toLowerCase() : "";
            const level = typeof rec.level === "string" ? rec.level.toLowerCase() : "";
            if (role === "user") userMsgs += 1;
            else if (role === "assistant") assistantMsgs += 1;
            else if (role === "tool" || rec.type === "tool_call") toolCalls += 1;
            if (role === "error" || level === "error") errorEvents += 1;
          } catch {
            // Skip malformed JSONL line
          }
        }
      } catch {
        // Skip unreadable file
      }
    }
  }

  const topDays = [...perDay.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([d, c]) => `${d} (${c})`);

  return {
    text: [
      `── CoreBlow Activity Insights (last ${days} day(s)) ──`,
      `  • JSONL logs/sessions scanned: ${filesScanned}`,
      `  • Events recorded: ${totalEntries} (user=${userMsgs}, assistant=${assistantMsgs}, tools=${toolCalls}, errors=${errorEvents})`,
      `  • Most active days: ${topDays.length > 0 ? topDays.join(", ") : "none recorded"}`,
    ].join("\n"),
  };
}

/**
 * `/debug [local]` — privacy-safe redacted diagnostics (zero raw log text or secret values).
 */
export function handleDebugCommand(params?: {
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  errorCount?: number;
}): TuiCommandResult {
  const env = params?.env ?? process.env;
  const stateDir = resolveStateDir(env);
  const cfg = loadConfig();
  const topLevelKeys = Object.keys(cfg).sort();
  const bundledCount = listBundledPluginMetadata().length;

  let sessionFileCount = 0;
  const sessionsDir = path.join(stateDir, "sessions");
  if (fs.existsSync(sessionsDir)) {
    try {
      sessionFileCount = fs.readdirSync(sessionsDir).length;
    } catch {
      sessionFileCount = 0;
    }
  }

  const report = [
    `── CoreBlow Privacy-Safe Debug Summary ──`,
    `  • CoreBlow Version: v${VERSION}`,
    `  • Runtime: Node ${process.version} (${process.platform}/${process.arch})`,
    `  • Profile: ${env.COREBLOW_PROFILE?.trim() || "default"}`,
    `  • Config Top-Level Keys (${topLevelKeys.length}): ${topLevelKeys.join(", ") || "defaults"}`,
    `  • Bundled Plugins: ${bundledCount} · Local Session Files: ${sessionFileCount}`,
    `  • Session Error Count: ${params?.errorCount ?? 0} (raw logs omitted for privacy)`,
  ].join("\n");

  return {
    text: redactSensitiveText(report, { mode: "tools" }),
  };
}

/**
 * `/update` — checks installed CoreBlow version vs latest release cleanly.
 */
export async function handleUpdateCommand(params?: {
  fetchLatestVersion?: () => Promise<string | null>;
}): Promise<TuiCommandResult> {
  const current = VERSION;
  let latest: string | null = null;
  if (params?.fetchLatestVersion) {
    try {
      latest = await params.fetchLatestVersion();
    } catch {
      latest = null;
    }
  } else {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      if (typeof timeout.unref === "function") timeout.unref();
      try {
        const res = await fetch("https://registry.npmjs.org/coreblow/latest", {
          signal: controller.signal,
          headers: { Accept: "application/json" },
        });
        if (res.ok) {
          const data = (await res.json()) as { version?: unknown };
          if (typeof data.version === "string" && data.version.trim()) {
            latest = data.version.trim();
          }
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      latest = null;
    }
  }

  if (!latest) {
    return {
      text: [
        `── CoreBlow Update Check ──`,
        `  • Installed: v${current}`,
        `  • Latest: unavailable (offline or registry unreachable)`,
        `  • Run \`coreblow update\` in your shell to check or upgrade manually.`,
      ].join("\n"),
    };
  }

  const upToDate = latest === current;
  return {
    text: [
      `── CoreBlow Update Check ──`,
      `  • Installed: v${current}`,
      `  • Latest: v${latest}`,
      upToDate
        ? `  • Status: You are running the latest version.`
        : `  • Status: Update available! Run \`coreblow update\` in your shell to upgrade.`,
    ].join("\n"),
  };
}

const sharedPersonaEngine = new PersonaEngine();

/**
 * `/personality [name]` — wired directly to `PersonaEngine`.
 */
export function handlePersonalityCommand(params: {
  args: readonly string[];
  sessionKey: string;
  engine?: PersonaEngine;
}): TuiCommandResult {
  const engine = params.engine ?? sharedPersonaEngine;
  const target = params.args[0]?.trim().toLowerCase();

  if (!target || target === "list") {
    const active = engine.getActive(params.sessionKey)?.id ?? "default";
    const lines = engine
      .list()
      .map(
        (p) =>
          `  • ${p.id} — ${p.name}${p.tone ? ` (${p.tone})` : ""}${p.id === active ? " [active]" : ""}`,
      );
    return {
      text: [
        `── CoreBlow Personas (active: ${active}) ──`,
        ...lines,
        `  • Switch with \`/personality <id>\`.`,
      ].join("\n"),
    };
  }

  if (target === "reset" || target === "off") {
    engine.deactivate(params.sessionKey);
    const def = engine.get("default")!;
    return {
      text: `Reset persona to "${def.name}" (default).`,
      action: { type: "set_persona", personaId: def.id, systemPrompt: def.systemPrompt },
    };
  }

  const persona = engine.get(target);
  if (!persona || !engine.activate(params.sessionKey, target)) {
    const known = engine
      .list()
      .map((p) => p.id)
      .join(", ");
    return {
      isError: true,
      text: `Unknown persona "${target}". Available personas: ${known}.`,
    };
  }

  return {
    text: `Activated persona "${persona.name}" (${persona.id}${persona.tone ? `, tone=${persona.tone}` : ""}).`,
    action: {
      type: "set_persona",
      personaId: persona.id,
      systemPrompt: persona.systemPrompt,
    },
  };
}

/**
 * `/toolsets [profile]` — wired directly to `src/agents/tool-catalog.ts`.
 */
export function handleToolsetsCommand(params: { args: readonly string[] }): TuiCommandResult {
  const query = params.args[0]?.trim().toLowerCase();
  const sections = listCoreToolSections();

  if (query && PROFILE_OPTIONS.some((p) => p.id === query)) {
    const policy = resolveCoreToolProfilePolicy(query as ToolProfileId);
    const allowed = policy?.allow;
    return {
      text: [
        `── Toolset Profile: ${query} ──`,
        allowed
          ? `  • Allowed tools (${allowed.length}): ${allowed.join(", ")}`
          : `  • Unrestricted full profile (${sections.reduce((acc, s) => acc + s.tools.length, 0)} catalog tools).`,
      ].join("\n"),
    };
  }

  const totalTools = sections.reduce((acc, s) => acc + s.tools.length, 0);
  const profileLine = PROFILE_OPTIONS.map((p) => p.id).join(", ");
  const sectionLines = sections.map(
    (s) =>
      `  • ${s.label} (group:${s.id}, ${s.tools.length}): ${s.tools
        .slice(0, 6)
        .map((t) => t.id)
        .join(", ")}${s.tools.length > 6 ? ", …" : ""}`,
  );
  return {
    text: [
      `── CoreBlow Toolsets (${sections.length} groups, ${totalTools} tools) ──`,
      `  • Profiles: ${profileLine} (inspect with \`/toolsets <profile>\`)`,
      ...sectionLines,
    ].join("\n"),
  };
}

/**
 * `/tools [list|enable|disable] [name...]` — manages per-session disabled tools set.
 */
export function handleToolsCommand(params: {
  args: readonly string[];
  disabledTools: ReadonlySet<string>;
}): TuiCommandResult {
  const tokens = params.args.map((t) => t.trim()).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "list";
  const nextDisabled = new Set(params.disabledTools);

  if (sub === "disable" || sub === "enable") {
    const names = tokens.slice(1);
    if (names.length === 0) {
      return { isError: true, text: `Usage: /tools ${sub} <tool-name...>` };
    }
    const unknown: string[] = [];
    const changed: string[] = [];
    for (const name of names) {
      if (!isKnownCoreToolId(name)) {
        unknown.push(name);
        continue;
      }
      if (sub === "disable") {
        nextDisabled.add(name);
      } else {
        nextDisabled.delete(name);
      }
      changed.push(name);
    }
    if (changed.length === 0) {
      return {
        isError: true,
        text: `Unknown tool(s): ${unknown.join(", ")}. Run \`/tools list\` to inspect catalog tools.`,
      };
    }
    return {
      text: `${sub === "disable" ? "Disabled" : "Enabled"} tool(s) for this session: ${changed.join(", ")}${unknown.length > 0 ? ` (ignored unknown: ${unknown.join(", ")})` : ""}.`,
      action: { type: "set_disabled_tools", disabledTools: [...nextDisabled].sort() },
    };
  }

  const sections = listCoreToolSections();
  const totalTools = sections.reduce((acc, s) => acc + s.tools.length, 0);
  const disabledList = [...nextDisabled].sort();
  return {
    text: [
      `── Session Tools (${totalTools - disabledList.length}/${totalTools} enabled) ──`,
      `  • Disabled (${disabledList.length}): ${disabledList.length > 0 ? disabledList.join(", ") : "none"}`,
      `  • Use \`/tools disable <name>\`, \`/tools enable <name>\`, or \`/toolsets\` for full groups.`,
    ].join("\n"),
  };
}

/**
 * `/approvals [manual|smart|off]`
 */
export function handleApprovalsCommand(params: {
  args: readonly string[];
  currentMode: ApprovalsPolicyMode;
}): TuiCommandResult {
  const mode = params.args[0]?.trim().toLowerCase();
  if (!mode || mode === "status") {
    return {
      text: `Exec approvals policy: [${params.currentMode}]. Usage: /approvals <manual|smart|off>`,
    };
  }
  if (mode !== "manual" && mode !== "smart" && mode !== "off") {
    return {
      isError: true,
      text: `Invalid approvals mode "${mode}". Choose: manual, smart, or off.`,
    };
  }
  return {
    text: `Exec approvals policy set to [${mode}].`,
    action: { type: "set_approvals_mode", mode },
  };
}

/**
 * `/statusbar [on|off|battery [on|off|status]|indicator [ascii|emoji|unicode]]`
 */
export function handleStatusbarCommand(params: {
  args: readonly string[];
  current: TuiStatusbarConfig;
}): TuiCommandResult {
  const tokens = params.args.map((t) => t.trim().toLowerCase()).filter(Boolean);
  const sub = tokens[0] ?? "status";

  if (sub === "status") {
    return {
      text: `Statusbar: ${params.current.enabled ? "ON" : "OFF"} · battery=${params.current.battery ? "ON" : "OFF"} · indicator=${params.current.indicator}`,
    };
  }
  if (sub === "on" || sub === "off") {
    const enabled = sub === "on";
    return {
      text: `Statusbar ${enabled ? "enabled" : "hidden"}.`,
      action: { type: "update_statusbar", patch: { enabled } },
    };
  }
  if (sub === "battery") {
    const val = tokens[1] ?? "status";
    if (val === "status") {
      return { text: `Statusbar battery indicator: ${params.current.battery ? "ON" : "OFF"}.` };
    }
    if (val !== "on" && val !== "off") {
      return { isError: true, text: "Usage: /statusbar battery [on|off|status]" };
    }
    return {
      text: `Statusbar battery indicator set to ${val.toUpperCase()}.`,
      action: { type: "update_statusbar", patch: { battery: val === "on" } },
    };
  }
  if (sub === "indicator") {
    const style = tokens[1];
    if (style !== "ascii" && style !== "emoji" && style !== "unicode") {
      return { isError: true, text: "Usage: /statusbar indicator <ascii|emoji|unicode>" };
    }
    return {
      text: `Statusbar indicator style set to [${style}].`,
      action: { type: "update_statusbar", patch: { indicator: style } },
    };
  }
  return {
    isError: true,
    text: "Usage: /statusbar [on|off|battery [on|off|status]|indicator [ascii|emoji|unicode]]",
  };
}

/**
 * `/timestamps [on|off|status]`
 */
export function handleTimestampsCommand(params: {
  args: readonly string[];
  current: boolean;
}): TuiCommandResult {
  const mode = params.args[0]?.trim().toLowerCase() ?? "status";
  if (mode === "status") {
    return { text: `Message timestamps: ${params.current ? "ON" : "OFF"}.` };
  }
  if (mode !== "on" && mode !== "off") {
    return { isError: true, text: "Usage: /timestamps [on|off|status]" };
  }
  const enabled = mode === "on";
  return {
    text: `Message timestamps set to ${enabled ? "ON" : "OFF"}.`,
    action: { type: "set_timestamps", enabled },
  };
}

/**
 * `/footer [on|off|status]`
 */
export function handleFooterCommand(params: {
  args: readonly string[];
  current: boolean;
}): TuiCommandResult {
  const mode = params.args[0]?.trim().toLowerCase() ?? "status";
  if (mode === "status") {
    return { text: `Footer usage summary: ${params.current ? "ON" : "OFF"}.` };
  }
  if (mode !== "on" && mode !== "off") {
    return { isError: true, text: "Usage: /footer [on|off|status]" };
  }
  const enabled = mode === "on";
  return {
    text: `Footer usage summary set to ${enabled ? "ON" : "OFF"}.`,
    action: { type: "set_footer", enabled },
  };
}

/**
 * `/busy [queue|steer|interrupt|status]`
 */
export function handleBusyCommand(params: {
  args: readonly string[];
  current: BusySubmitMode;
}): TuiCommandResult {
  const mode = params.args[0]?.trim().toLowerCase() ?? "status";
  if (mode === "status") {
    return { text: `Busy submission behavior: [${params.current}].` };
  }
  if (mode !== "queue" && mode !== "steer" && mode !== "interrupt") {
    return { isError: true, text: "Usage: /busy [queue|steer|interrupt|status]" };
  }
  return {
    text: `Busy submission behavior set to [${mode}].`,
    action: { type: "set_busy_mode", mode },
  };
}

/**
 * `/autoprune [on|off|later|status]`
 */
export function handleAutopruneCommand(params: {
  args: readonly string[];
  current: AutoPruneMode;
}): TuiCommandResult {
  const mode = params.args[0]?.trim().toLowerCase() ?? "status";
  if (mode === "status") {
    return { text: `Auto-prune policy: [${params.current}].` };
  }
  if (mode !== "on" && mode !== "off" && mode !== "later") {
    return { isError: true, text: "Usage: /autoprune [on|off|later|status]" };
  }
  return {
    text: `Auto-prune policy set to [${mode}].`,
    action: { type: "set_autoprune", mode },
  };
}

/**
 * `/wake [on|off|status|triggers <words...>]` — wired to `src/infra/voicewake.ts`.
 */
export async function handleWakeCommand(params: {
  args: readonly string[];
  baseDir?: string;
}): Promise<TuiCommandResult> {
  const tokens = params.args.map((t) => t.trim()).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "status";
  const baseDir = params.baseDir ?? resolveStateDir();
  const flagPath = path.join(baseDir, "settings", "voicewake-enabled.json");

  const readEnabled = (): boolean => {
    try {
      if (!fs.existsSync(flagPath)) return false;
      const parsed = JSON.parse(fs.readFileSync(flagPath, "utf8")) as { enabled?: boolean };
      return Boolean(parsed.enabled);
    } catch {
      return false;
    }
  };

  const writeEnabled = (enabled: boolean): void => {
    fs.mkdirSync(path.dirname(flagPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      flagPath,
      JSON.stringify({ enabled, updatedAtMs: Date.now() }, null, 2),
      "utf8",
    );
  };

  if (sub === "on" || sub === "off") {
    const enabled = sub === "on";
    writeEnabled(enabled);
    const cfg = await loadVoiceWakeConfig(baseDir);
    if (enabled && cfg.updatedAtMs === 0) {
      await setVoiceWakeTriggers(defaultVoiceWakeTriggers(), baseDir);
    }
    return {
      text: `Voice wake ${enabled ? "ENABLED" : "DISABLED"} (triggers: ${cfg.triggers.join(", ")}).`,
    };
  }

  if (sub === "triggers") {
    const nextTriggers = tokens.slice(1);
    if (nextTriggers.length === 0) {
      return { isError: true, text: "Usage: /wake triggers <word1> [word2...]" };
    }
    const updated = await setVoiceWakeTriggers(nextTriggers, baseDir);
    return {
      text: `Updated voice wake triggers: ${updated.triggers.join(", ")}.`,
    };
  }

  if (sub === "status") {
    const cfg = await loadVoiceWakeConfig(baseDir);
    const enabled = readEnabled();
    return {
      text: `Voice wake: ${enabled ? "ON" : "OFF"} · triggers: ${cfg.triggers.join(", ")}`,
    };
  }

  return { isError: true, text: "Usage: /wake [on|off|status|triggers <words...>]" };
}

/**
 * `/voice [on|off|tts|status]`
 */
export function handleVoiceCommand(params: {
  args: readonly string[];
  current: VoiceUiMode;
}): TuiCommandResult {
  const mode = params.args[0]?.trim().toLowerCase() ?? "status";
  if (mode === "status") {
    return { text: `Voice mode: [${params.current}].` };
  }
  if (mode !== "on" && mode !== "off" && mode !== "tts") {
    return { isError: true, text: "Usage: /voice [on|off|tts|status]" };
  }
  return {
    text: `Voice mode set to [${mode}].`,
    action: { type: "set_voice_mode", mode },
  };
}

const execFileAsync = promisify(execFile);

const DEFAULT_BROWSER_CLI_TIMEOUT_MS = 8_000;

export type BrowserCliRunner = (params: {
  command: string;
  args: string[];
  timeoutMs: number;
  cwd: string;
}) => Promise<{ stdout: string; stderr: string }>;

function isCoreBlowCliEntrypoint(candidate: string): boolean {
  const base = path.basename(candidate).toLowerCase();
  if (
    base === "coreblow.mjs" ||
    base === "coreblow.js" ||
    base === "coreblow" ||
    base === "entry.js" ||
    base === "entry.mjs"
  ) {
    return fs.existsSync(candidate);
  }
  return false;
}

export function resolveCoreBlowBrowserCliInvocation(browserArgs: readonly string[]): {
  command: string;
  args: string[];
} {
  const argvEntry = process.argv[1]?.trim();
  if (argvEntry && isCoreBlowCliEntrypoint(argvEntry)) {
    return {
      command: process.execPath,
      args: [argvEntry, "browser", ...browserArgs],
    };
  }

  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(moduleDir, "../../..");
    for (const rel of ["coreblow.mjs", "dist/entry.js", "dist/index.js"]) {
      const candidate = path.join(repoRoot, rel);
      if (fs.existsSync(candidate)) {
        return {
          command: process.execPath,
          args: [candidate, "browser", ...browserArgs],
        };
      }
    }
  } catch {
    // Fall back to PATH-resolved `coreblow` binary
  }

  return {
    command: "coreblow",
    args: ["browser", ...browserArgs],
  };
}

async function defaultBrowserCliRunner(params: {
  command: string;
  args: string[];
  timeoutMs: number;
  cwd: string;
}): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(params.command, params.args, {
    cwd: params.cwd,
    timeout: params.timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout ?? ""),
    stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr ?? ""),
  };
}

function extractCliErrorDetail(err: unknown): string {
  if (err && typeof err === "object") {
    const record = err as {
      killed?: boolean;
      signal?: string;
      code?: string | number;
      stderr?: string | Buffer;
      stdout?: string | Buffer;
      message?: string;
    };
    if (record.killed || record.signal === "SIGTERM" || record.code === "ETIMEDOUT") {
      return "Command timed out waiting for the CoreBlow browser service.";
    }
    const stderr =
      typeof record.stderr === "string"
        ? record.stderr.trim()
        : Buffer.isBuffer(record.stderr)
          ? record.stderr.toString("utf8").trim()
          : "";
    if (stderr) {
      return stderr;
    }
    const stdout =
      typeof record.stdout === "string"
        ? record.stdout.trim()
        : Buffer.isBuffer(record.stdout)
          ? record.stdout.toString("utf8").trim()
          : "";
    if (stdout) {
      return stdout;
    }
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message.trim();
    }
  }
  return String(err);
}

/**
 * `/browser [connect|disconnect|status|tabs]`
 * Executes live CoreBlow browser CLI actions via safe `execFile` argument arrays
 * without importing excluded `extensions/browser/**` modules directly.
 */
export async function handleBrowserCommand(params: {
  args: readonly string[];
  cwd?: string;
  timeoutMs?: number;
  runBrowserCli?: BrowserCliRunner;
}): Promise<TuiCommandResult> {
  const tokens = params.args.map((a) => a.trim()).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "status";
  if (sub !== "connect" && sub !== "disconnect" && sub !== "status" && sub !== "tabs") {
    return { isError: true, text: "Usage: /browser [connect|disconnect|status|tabs]" };
  }

  const cfg = loadConfig();
  const browserCfg = cfg.browser;
  const enabled = browserCfg?.enabled !== false;
  const profile = tokens[1]?.trim() || browserCfg?.defaultProfile || "default";
  const cwd = path.resolve(params.cwd ?? process.cwd());
  const timeoutMs = params.timeoutMs ?? DEFAULT_BROWSER_CLI_TIMEOUT_MS;
  const runner = params.runBrowserCli ?? defaultBrowserCliRunner;

  const cliSubcommand =
    sub === "connect"
      ? "start"
      : sub === "disconnect"
        ? "stop"
        : sub === "tabs"
          ? "tabs"
          : "status";
  const invocation = resolveCoreBlowBrowserCliInvocation([
    "--browser-profile",
    profile,
    cliSubcommand,
  ]);

  try {
    const { stdout, stderr } = await runner({
      command: invocation.command,
      args: invocation.args,
      timeoutMs,
      cwd,
    });
    const output = (stdout || stderr || "").trim();

    if (sub === "status") {
      const lines = [
        `── CoreBlow Browser Control ──`,
        `  • Enabled: ${enabled ? "yes" : "no"} · Default Profile: ${profile}`,
        ...(output ? [``, output] : [`  • Live Status: browser CLI returned no output.`]),
      ];
      return { text: lines.join("\n") };
    }

    if (output) {
      return { text: output };
    }

    const fallbackSummary =
      sub === "connect"
        ? `Browser profile "${profile}" started and connected.`
        : sub === "disconnect"
          ? `Browser profile "${profile}" stopped.`
          : `No open browser tabs reported for profile "${profile}".`;
    return { text: fallbackSummary };
  } catch (err) {
    const detail = extractCliErrorDetail(err);
    const hint = `Ensure the CoreBlow Gateway and Chrome/Playwright browser runtime are available, or run \`coreblow browser --browser-profile ${profile} ${cliSubcommand}\` directly.`;
    if (sub === "status") {
      return {
        isError: true,
        text: [
          `── CoreBlow Browser Control ──`,
          `  • Enabled: ${enabled ? "yes" : "no"} · Default Profile: ${profile}`,
          `  • Live Status Error: ${detail}`,
          `  • ${hint}`,
        ].join("\n"),
      };
    }
    return {
      isError: true,
      text: `Browser ${sub} failed (profile: ${profile}): ${detail}\n${hint}`,
    };
  }
}

/**
 * `/reload [mcp|skills|env]`
 */
export function handleReloadCommand(params: { args: readonly string[] }): TuiCommandResult {
  const raw = params.args[0]?.trim().toLowerCase() ?? "all";
  if (raw !== "all" && raw !== "mcp" && raw !== "skills" && raw !== "env") {
    return { isError: true, text: "Usage: /reload [mcp|skills|env]" };
  }
  clearConfigCache();
  return {
    text: `Reloaded CoreBlow ${raw === "all" ? "configuration, MCP, skills, and environment" : raw} state.`,
    action: { type: "reload_subsystem", target: raw },
  };
}

const BUNDLE_MATCHERS: ReadonlyArray<{ id: string; label: string; keywords: readonly string[] }> = [
  {
    id: "engineering",
    label: "Engineering & Code",
    keywords: ["git", "github", "code", "pr", "test", "debug", "refactor", "review"],
  },
  {
    id: "devops",
    label: "DevOps & Infra",
    keywords: ["docker", "k8s", "deploy", "ci", "cloud", "ssh", "ops", "shell", "tmux"],
  },
  {
    id: "research",
    label: "Research & Knowledge",
    keywords: ["search", "web", "doc", "wiki", "paper", "pdf", "memory", "summary"],
  },
  {
    id: "productivity",
    label: "Productivity & Channels",
    keywords: ["slack", "discord", "mail", "calendar", "note", "kanban", "cron", "notion"],
  },
];

/**
 * `/bundles [name]` — groups installed skills into curated domain bundles.
 */
export function handleBundlesCommand(params: {
  skills: readonly InstalledSkillMetadata[];
  args: readonly string[];
}): TuiCommandResult {
  const filter = params.args[0]?.trim().toLowerCase();
  const grouped = new Map<string, { label: string; skills: InstalledSkillMetadata[] }>();
  for (const def of BUNDLE_MATCHERS) {
    grouped.set(def.id, { label: def.label, skills: [] });
  }
  grouped.set("general", { label: "General & Workspace", skills: [] });

  for (const skill of params.skills) {
    const haystack = `${skill.name} ${skill.desc}`.toLowerCase();
    const matched = BUNDLE_MATCHERS.find((b) => b.keywords.some((kw) => haystack.includes(kw)));
    const bucket = grouped.get(matched?.id ?? "general");
    bucket?.skills.push(skill);
  }

  if (filter && grouped.has(filter)) {
    const bucket = grouped.get(filter)!;
    const lines =
      bucket.skills.length > 0
        ? bucket.skills.map((s) => `  • ${s.cmd} [${s.source}] — ${s.desc}`)
        : ["  (no installed skills in this bundle)"];
    return {
      text: `── Skill Bundle: ${bucket.label} (${bucket.skills.length}) ──\n${lines.join("\n")}`,
    };
  }

  const lines = [...grouped.entries()].map(([id, b]) => {
    const sample = b.skills
      .slice(0, 5)
      .map((s) => s.cmd)
      .join(", ");
    return `  • ${id} (${b.label}, ${b.skills.length}): ${sample || "none"}${b.skills.length > 5 ? ", …" : ""}`;
  });
  return {
    text: `── CoreBlow Skill Bundles (${params.skills.length} skills) ──\n${lines.join("\n")}`,
  };
}

/**
 * `/init [notes]` — scans workspace files and generates or updates `AGENTS.md`.
 */
export async function handleInitCommand(params: {
  args: readonly string[];
  cwd?: string;
}): Promise<TuiCommandResult> {
  const cwd = path.resolve(params.cwd ?? process.cwd());
  const notes = params.args.join(" ").trim();
  const target = await resolveBoundaryPath({
    absolutePath: path.join(cwd, "AGENTS.md"),
    rootPath: cwd,
    boundaryLabel: "working directory",
  });

  const detectedStack: string[] = [];
  const scriptsList: string[] = [];
  let projectName = path.basename(cwd);

  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    detectedStack.push("Node.js / TypeScript");
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        name?: string;
        scripts?: Record<string, string>;
      };
      if (pkg.name) projectName = pkg.name;
      if (pkg.scripts) {
        for (const key of ["dev", "build", "test", "lint", "check"]) {
          if (pkg.scripts[key]) {
            scriptsList.push(`\`${key}\`: \`${pkg.scripts[key]}\``);
          }
        }
      }
    } catch {
      // Ignore invalid package.json
    }
  }
  if (fs.existsSync(path.join(cwd, "Cargo.toml"))) detectedStack.push("Rust (Cargo)");
  if (fs.existsSync(path.join(cwd, "pyproject.toml"))) detectedStack.push("Python");
  if (fs.existsSync(path.join(cwd, "go.mod"))) detectedStack.push("Go");

  const topDirs = fs
    .readdirSync(cwd, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        !d.name.startsWith(".") &&
        d.name !== "node_modules" &&
        d.name !== "dist",
    )
    .map((d) => d.name)
    .sort()
    .slice(0, 12);

  const existed = fs.existsSync(target.canonicalPath);
  if (existed && notes) {
    const existing = fs.readFileSync(target.canonicalPath, "utf8").trimEnd();
    const updated = `${existing}\n\n## Additional Project Notes\n\n- ${notes}\n`;
    fs.writeFileSync(target.canonicalPath, updated, "utf8");
    return { text: `Updated existing AGENTS.md with new project notes.` };
  }

  const content = [
    `# ${projectName} — Agent Guidelines`,
    ``,
    `Generated by CoreBlow \`/init\`.`,
    ``,
    `## Stack & Structure`,
    `- Detected stack: ${detectedStack.join(", ") || "General workspace"}`,
    `- Top-level directories: ${topDirs.length > 0 ? topDirs.map((d) => `\`${d}/\``).join(", ") : "(root files only)"}`,
    ``,
    `## Common Commands`,
    ...(scriptsList.length > 0
      ? scriptsList.map((s) => `- ${s}`)
      : ["- Add build, lint, and test commands here."]),
    ...(notes ? ["", "## Project Notes", "", `- ${notes}`] : []),
    ``,
  ].join("\n");

  fs.writeFileSync(target.canonicalPath, content, "utf8");
  return {
    text: `${existed ? "Regenerated" : "Generated"} AGENTS.md for "${projectName}" (${detectedStack.join(", ") || "workspace"}).`,
  };
}

/**
 * `/memory [pending|approve|reject|approval] [id|on|off]`
 */
export function handleMemoryCommand(params: {
  args: readonly string[];
  baseDir?: string;
  approvalEnabled?: boolean;
}): TuiCommandResult {
  const tokens = params.args.map((t) => t.trim()).filter(Boolean);
  const sub = tokens[0]?.toLowerCase() ?? "status";
  const dialectic = getGlobalDialecticUserModel(params.baseDir);
  const proposals = getGlobalMemoryProposalStore(params.baseDir);

  if (sub === "pending") {
    const pending = proposals.listPendingProposals();
    if (pending.length === 0) {
      return { text: "── Pending Cory Memory Proposals (0) ──\n  No pending proposals." };
    }
    const lines = pending.map((p) => `  • ${p.id} [${p.targetLayer}] — ${p.content}`);
    return {
      text: `── Pending Cory Memory Proposals (${pending.length}) ──\n${lines.join("\n")}`,
    };
  }

  if (sub === "approve" || sub === "reject") {
    const id = tokens[1]?.trim();
    if (!id) {
      return { isError: true, text: `Usage: /memory ${sub} <proposal-id>` };
    }
    const resolved = proposals.resolveProposal(id, sub === "approve" ? "approve" : "dismiss");
    if (!resolved) {
      return { isError: true, text: `Memory proposal "${id}" not found.` };
    }
    return {
      text: `${sub === "approve" ? "Approved" : "Rejected"} memory proposal ${resolved.id}: "${resolved.content.slice(0, 80)}".`,
    };
  }

  if (sub === "approval") {
    const val = tokens[1]?.toLowerCase() ?? "status";
    if (val === "status") {
      return {
        text: `Memory proposal manual approval gate: ${params.approvalEnabled !== false ? "ON" : "OFF"}.`,
      };
    }
    if (val !== "on" && val !== "off") {
      return { isError: true, text: "Usage: /memory approval [on|off|status]" };
    }
    const enabled = val === "on";
    return {
      text: `Memory proposal approval gate set to ${enabled ? "ON" : "OFF"}.`,
      action: { type: "set_memory_approval", enabled },
    };
  }

  const traits = dialectic.getActiveTraits();
  const pending = proposals.listPendingProposals();
  return {
    text: [
      `── Cory Memory Summary ──`,
      `  • Active traits: ${traits.length} · Pending proposals: ${pending.length}`,
      `  • Manual approval gate: ${params.approvalEnabled !== false ? "ON" : "OFF"}`,
      `  • Subcommands: pending | approve <id> | reject <id> | approval [on|off]`,
    ].join("\n"),
  };
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function detectImageMimeFromHeader(header: Buffer): string | null {
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47
  ) {
    return "image/png";
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return "image/jpeg";
  }
  if (header.length >= 6 && header.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return "image/gif";
  }
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString("ascii") === "RIFF" &&
    header.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (header.length >= 2 && header[0] === 0x42 && header[1] === 0x4d) {
    return "image/bmp";
  }
  return null;
}

/**
 * `/image <path>` — validates a local image file and returns an attachment descriptor.
 */
export function handleImageCommand(params: {
  args: readonly string[];
  cwd?: string;
}): TuiCommandResult {
  const rawPath = params.args.join(" ").trim();
  if (!rawPath) {
    return { isError: true, text: "Usage: /image <path>" };
  }
  const cwd = path.resolve(params.cwd ?? process.cwd());
  const resolved = path.resolve(cwd, rawPath);
  if (!fs.existsSync(resolved)) {
    return { isError: true, text: `Image file not found: ${rawPath}` };
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    return { isError: true, text: `Target is not a file: ${rawPath}` };
  }
  if (stat.size === 0 || stat.size > MAX_IMAGE_BYTES) {
    return {
      isError: true,
      text: `Image size (${stat.size} bytes) must be between 1 byte and 20 MB.`,
    };
  }

  const fd = fs.openSync(resolved, "r");
  const header = Buffer.alloc(16);
  try {
    fs.readSync(fd, header, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }

  const ext = path.extname(resolved).toLowerCase();
  const headerMime = detectImageMimeFromHeader(header);
  const extMime = IMAGE_MIME_BY_EXT[ext] ?? null;
  const mimeType = headerMime ?? extMime;
  if (!mimeType || (!headerMime && !extMime)) {
    return {
      isError: true,
      text: `Unsupported or invalid image file "${path.basename(resolved)}". Supported: PNG, JPEG, GIF, WebP, BMP.`,
    };
  }

  const attachment: TuiImageAttachment = {
    path: resolved,
    mimeType,
    sizeBytes: stat.size,
    source: "file",
    temporary: false,
  };
  return {
    text: `Attached image: ${path.basename(resolved)} (${mimeType}, ${Math.ceil(stat.size / 1024)} KB).`,
    action: { type: "attach_image", attachment },
  };
}

/**
 * `/paste` — reads a clipboard image via platform tools (`pngpaste`/`osascript`/`wl-paste`/`xclip`)
 * into a temporary PNG attachment descriptor.
 */
export function handlePasteCommand(params?: {
  platform?: NodeJS.Platform;
  tempDir?: string;
  execFileSyncFn?: typeof execFileSync;
}): TuiCommandResult {
  const platform = params?.platform ?? process.platform;
  const runExec = params?.execFileSyncFn ?? execFileSync;
  const outDir = params?.tempDir ?? os.tmpdir();
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(
    outDir,
    `coreblow-paste-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`,
  );

  const cleanup = () => {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // Ignore cleanup errors
    }
  };

  try {
    if (platform === "darwin") {
      let ok = false;
      try {
        runExec("pngpaste", [outPath], { timeout: 4000, stdio: ["ignore", "pipe", "pipe"] });
        ok = fs.existsSync(outPath) && fs.statSync(outPath).size > 0;
      } catch {
        ok = false;
      }
      if (!ok) {
        const script = [
          "on run argv",
          "set outPath to POSIX file (item 1 of argv)",
          "set imgData to the clipboard as «class PNGf»",
          "set fRef to open for access outPath with write permission",
          "set eof fRef to 0",
          "write imgData to fRef",
          "close access fRef",
          "end run",
        ].join("\n");
        runExec("osascript", ["-e", script, "--", outPath], {
          timeout: 5000,
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
    } else if (platform === "linux") {
      let buf: Buffer | null = null;
      const linuxAttempts: Array<{ cmd: string; args: string[] }> = [
        { cmd: "wl-paste", args: ["--type", "image/png"] },
        { cmd: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] },
      ];
      for (const attempt of linuxAttempts) {
        try {
          const out = runExec(attempt.cmd, attempt.args, {
            timeout: 4000,
            maxBuffer: MAX_IMAGE_BYTES,
            stdio: ["ignore", "pipe", "pipe"],
          });
          const data = Buffer.isBuffer(out) ? out : Buffer.from(out);
          if (data.length > 0) {
            buf = data;
            break;
          }
        } catch {
          // Try next clipboard tool
        }
      }
      if (!buf) {
        cleanup();
        return {
          isError: true,
          text: "No PNG image found in clipboard (tried wl-paste and xclip). Use `/image <path>` instead.",
        };
      }
      fs.writeFileSync(outPath, buf, { mode: 0o600 });
    } else {
      cleanup();
      return {
        isError: true,
        text: `Clipboard image paste is not supported on ${platform}. Use \`/image <path>\` instead.`,
      };
    }

    if (!fs.existsSync(outPath)) {
      return {
        isError: true,
        text: "Clipboard did not contain a readable PNG image.",
      };
    }
    const stat = fs.statSync(outPath);
    if (stat.size === 0 || stat.size > MAX_IMAGE_BYTES) {
      cleanup();
      return {
        isError: true,
        text: "Clipboard image was empty or exceeded the 20 MB limit.",
      };
    }

    const attachment: TuiImageAttachment = {
      path: outPath,
      mimeType: "image/png",
      sizeBytes: stat.size,
      source: "clipboard",
      temporary: true,
    };
    return {
      text: `Pasted clipboard image (${Math.ceil(stat.size / 1024)} KB) to ${path.basename(outPath)}.`,
      action: { type: "attach_image", attachment },
    };
  } catch (err) {
    cleanup();
    return {
      isError: true,
      text: `Clipboard image paste unavailable (${err instanceof Error ? err.message : String(err)}). Use \`/image <path>\` instead.`,
    };
  }
}
