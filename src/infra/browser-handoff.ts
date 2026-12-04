import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { openUrl } from "./browser-open.js";
import { resolvePreferredCoreBlowTmpDir } from "./tmp-coreblow-dir.js";

export const HANDOFF_DIR_PREFIX = "coreblow-browser-handoff-";
export const HANDOFF_FILE_NAME = "handoff.html";
export const HANDOFF_CLEANUP_DELAY_MS = 10 * 60 * 1000;

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function buildBrowserHandoffHtml(targetUrl: string): string {
  const escapedAttr = escapeHtmlAttribute(targetUrl);
  const serializedJs = JSON.stringify(targetUrl).replaceAll("<", "\\u003c");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    "  <title>Opening CoreBlow Control UI…</title>",
    `  <meta http-equiv="refresh" content="0; url=${escapedAttr}">`,
    "</head>",
    "<body>",
    `  <p>Redirecting to CoreBlow Control UI… <a href="${escapedAttr}">Continue</a>.</p>`,
    `  <script>window.location.replace(${serializedJs});</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export async function pruneStaleBrowserHandoffDirs(params?: {
  tmpRoot?: string;
  maxAgeMs?: number;
  nowMs?: number;
}): Promise<number> {
  const tmpRoot = params?.tmpRoot ?? resolvePreferredCoreBlowTmpDir();
  const maxAgeMs = params?.maxAgeMs ?? HANDOFF_CLEANUP_DELAY_MS;
  const nowMs = params?.nowMs ?? Date.now();
  let entries: string[];
  try {
    entries = await fs.readdir(tmpRoot);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const name of entries) {
    if (!name.startsWith(HANDOFF_DIR_PREFIX)) {
      continue;
    }
    const dirPath = path.join(tmpRoot, name);
    try {
      const stat = await fs.lstat(dirPath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        continue;
      }
      if (nowMs - stat.mtimeMs >= maxAgeMs) {
        await fs.rm(dirPath, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // Best-effort cleanup of stale handoff directories.
    }
  }
  return removed;
}

export async function createBrowserHandoffFile(
  targetUrl: string,
  params?: {
    tmpRoot?: string;
    scheduleCleanup?: boolean;
  },
): Promise<{ dirPath: string; filePath: string }> {
  const tmpRoot = params?.tmpRoot ?? resolvePreferredCoreBlowTmpDir();
  await fs.mkdir(tmpRoot, { recursive: true, mode: 0o700 });
  const dirPath = await fs.mkdtemp(path.join(tmpRoot, `${HANDOFF_DIR_PREFIX}${randomUUID().slice(0, 8)}-`));
  await fs.chmod(dirPath, 0o700);
  const filePath = path.join(dirPath, HANDOFF_FILE_NAME);
  const html = buildBrowserHandoffHtml(targetUrl);
  await fs.writeFile(filePath, html, { mode: 0o600, flag: "wx" });
  await fs.chmod(filePath, 0o600);

  if (params?.scheduleCleanup !== false) {
    const timer = setTimeout(() => {
      void fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
    }, HANDOFF_CLEANUP_DELAY_MS);
    timer.unref?.();
    void pruneStaleBrowserHandoffDirs({ tmpRoot }).catch(() => undefined);
  }

  return { dirPath, filePath };
}

export async function openUrlPrivately(
  targetUrl: string,
  params?: {
    tmpRoot?: string;
    openUrlImpl?: (urlOrFile: string) => Promise<boolean>;
  },
): Promise<{ opened: boolean; handoffFilePath: string }> {
  const { dirPath, filePath } = await createBrowserHandoffFile(targetUrl, {
    tmpRoot: params?.tmpRoot,
  });
  const opener = params?.openUrlImpl ?? openUrl;
  const opened = await opener(filePath).catch(() => false);
  if (!opened) {
    await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
  }
  return { opened, handoffFilePath: filePath };
}
