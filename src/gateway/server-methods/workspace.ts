import fs from "node:fs";
import path from "node:path";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import { openBoundaryFile } from "../../infra/boundary-file-read.js";
import { resolveBoundaryPath } from "../../infra/boundary-path.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const WORKSPACE_LIST_MAX_ENTRIES = 120;
const WORKSPACE_LIST_MAX_DEPTH = 2;
const WORKSPACE_PREVIEW_MAX_BYTES = 64 * 1024;
const SKIPPED_DIRS = new Set([".git", "node_modules", "dist", ".DS_Store", ".cache"]);

export type WorkspaceFileEntry = {
  name: string;
  type: "file" | "dir";
  size?: number;
};

function inferLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".tsx":
      return "typescript";
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".json":
      return "json";
    case ".md":
      return "markdown";
    case ".css":
      return "css";
    case ".html":
      return "html";
    case ".yml":
    case ".yaml":
      return "yaml";
    default:
      return "text";
  }
}

function resolveWorkspaceRoot(): { rootPath: string; rootRealPath: string } {
  const cfg = loadConfig();
  const agentId = resolveDefaultAgentId(cfg);
  const rawWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const rootPath = path.resolve(rawWorkspaceDir);
  let rootRealPath = rootPath;
  try {
    rootRealPath = fs.realpathSync(rootPath);
  } catch {
    // Workspace directory may not exist yet; return lexical path
  }
  return { rootPath, rootRealPath };
}

async function resolveTargetSubdir(
  root: { rootPath: string; rootRealPath: string },
  requestedCwd?: string,
): Promise<string> {
  const raw = requestedCwd?.trim();
  if (!raw || raw === ".") {
    return root.rootRealPath;
  }
  const candidate = path.isAbsolute(raw) ? raw : path.resolve(root.rootPath, raw);
  const resolved = await resolveBoundaryPath({
    absolutePath: candidate,
    rootPath: root.rootPath,
    rootCanonicalPath: root.rootRealPath,
    boundaryLabel: "workspace",
  });
  return resolved.canonicalPath;
}

function scanWorkspaceEntries(
  baseDir: string,
  rootRealPath: string,
  depth: number,
  out: WorkspaceFileEntry[],
): void {
  if (depth > WORKSPACE_LIST_MAX_DEPTH || out.length >= WORKSPACE_LIST_MAX_ENTRIES) {
    return;
  }
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  dirents.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) {
      return a.isDirectory() ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  for (const dirent of dirents) {
    if (out.length >= WORKSPACE_LIST_MAX_ENTRIES) {
      break;
    }
    if (SKIPPED_DIRS.has(dirent.name) || dirent.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(baseDir, dirent.name);
    const relName = path.relative(rootRealPath, fullPath).split(path.sep).join("/");
    if (!relName || relName.startsWith("..")) {
      continue;
    }
    if (dirent.isDirectory()) {
      out.push({ name: relName, type: "dir" });
      if (depth < WORKSPACE_LIST_MAX_DEPTH) {
        scanWorkspaceEntries(fullPath, rootRealPath, depth + 1, out);
      }
    } else if (dirent.isFile()) {
      let size: number | undefined;
      try {
        size = fs.statSync(fullPath).size;
      } catch {
        size = undefined;
      }
      out.push({ name: relName, type: "file", ...(size !== undefined ? { size } : {}) });
    }
  }
}

export const workspaceHandlers: GatewayRequestHandlers = {
  "workspace.files": async ({ params, respond }) => {
    const requestedCwd = typeof params?.cwd === "string" ? params.cwd : undefined;
    const root = resolveWorkspaceRoot();
    if (!fs.existsSync(root.rootRealPath)) {
      respond(true, { root: root.rootPath, files: [] }, undefined);
      return;
    }
    try {
      const scanDir = await resolveTargetSubdir(root, requestedCwd);
      const files: WorkspaceFileEntry[] = [];
      scanWorkspaceEntries(scanDir, root.rootRealPath, 1, files);
      respond(true, { root: root.rootPath, files }, undefined);
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  "workspace.read": async ({ params, respond }) => {
    const relPath = typeof params?.path === "string" ? params.path.trim() : "";
    if (!relPath) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "path is required"));
      return;
    }
    const root = resolveWorkspaceRoot();
    const candidate = path.isAbsolute(relPath) ? relPath : path.resolve(root.rootPath, relPath);

    try {
      const opened = await openBoundaryFile({
        absolutePath: candidate,
        rootPath: root.rootPath,
        rootRealPath: root.rootRealPath,
        boundaryLabel: "workspace",
        allowedType: "file",
        rejectHardlinks: false,
      });
      if (!opened.ok) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            opened.error instanceof Error
              ? opened.error.message
              : `Cannot open workspace file (${opened.reason})`,
          ),
        );
        return;
      }

      try {
        const size = opened.stat.size;
        const readLen = Math.min(size, WORKSPACE_PREVIEW_MAX_BYTES);
        const buf = Buffer.alloc(readLen);
        if (readLen > 0) {
          fs.readSync(opened.fd, buf, 0, readLen, 0);
        }
        const truncated = size > WORKSPACE_PREVIEW_MAX_BYTES;
        const normalizedRel = path
          .relative(opened.rootRealPath, opened.path)
          .split(path.sep)
          .join("/");
        respond(
          true,
          {
            name: normalizedRel || relPath,
            content: buf.toString("utf8"),
            language: inferLanguage(normalizedRel || relPath),
            size,
            truncated,
          },
          undefined,
        );
      } finally {
        fs.closeSync(opened.fd);
      }
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, err instanceof Error ? err.message : String(err)),
      );
    }
  },
};
