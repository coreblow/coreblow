import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface TrustedRendererOptions {
  devServerUrl?: string;
  allowedDistDirs: string[];
}

export interface IpcEventLike {
  senderFrame?: { url?: string } | null;
  sender?: { getURL?: () => string } | null;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function normalizePathSafe(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    if (fs.existsSync(resolved)) {
      return fs.realpathSync(resolved);
    }
  } catch {
    // Fall back to lexical resolution when path does not exist yet
  }
  return resolved;
}

function isPathInsideDir(candidatePath: string, allowedDir: string): boolean {
  const rel = path.relative(allowedDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Verifies that a navigation target or IPC sender frame URL belongs strictly to
 * the packaged CoreBlow Studio renderer (`dist/index.html`) or an explicit
 * loopback Vite dev server.
 */
export function isTrustedRendererUrl(rawUrl: string, options: TrustedRendererOptions): boolean {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  // Allow explicit loopback Vite dev server origin during local development
  if (options.devServerUrl) {
    try {
      const devParsed = new URL(options.devServerUrl);
      if (
        (devParsed.protocol === "http:" || devParsed.protocol === "https:") &&
        LOOPBACK_HOSTS.has(devParsed.hostname.toLowerCase()) &&
        parsed.origin === devParsed.origin
      ) {
        return true;
      }
    } catch {
      // Ignore malformed devServerUrl
    }
  }

  // Allow packaged file:// renderer strictly inside one of the app's dist directories
  if (parsed.protocol === "file:") {
    let filePath: string;
    try {
      filePath = fileURLToPath(parsed);
    } catch {
      return false;
    }
    const normalizedFile = normalizePathSafe(filePath);
    if (path.basename(normalizedFile) !== "index.html") {
      return false;
    }
    for (const rawDir of options.allowedDistDirs) {
      if (!rawDir) continue;
      const normalizedDir = normalizePathSafe(rawDir);
      if (isPathInsideDir(normalizedFile, normalizedDir)) {
        return true;
      }
    }
    return false;
  }

  return false;
}

export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function assertTrustedIpcSender(
  event: IpcEventLike,
  options: TrustedRendererOptions,
): void {
  const senderUrl = event.senderFrame?.url || event.sender?.getURL?.() || "";
  if (!isTrustedRendererUrl(senderUrl, options)) {
    throw new Error("Blocked IPC call from untrusted renderer origin");
  }
}
