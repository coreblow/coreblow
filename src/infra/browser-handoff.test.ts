import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HANDOFF_DIR_PREFIX,
  buildBrowserHandoffHtml,
  createBrowserHandoffFile,
  openUrlPrivately,
  pruneStaleBrowserHandoffDirs,
} from "./browser-handoff.js";

describe("browser-handoff", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coreblow-handoff-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("writes private 0700 dir and 0600 handoff.html with redirect markup", async () => {
    const targetUrl = "http://127.0.0.1:19496/#bootstrapToken=boot-123&gatewayUrl=ws%3A%2F%2F127.0.0.1%3A19496";
    const { dirPath, filePath } = await createBrowserHandoffFile(targetUrl, {
      tmpRoot,
      scheduleCleanup: false,
    });

    const dirStat = await fs.stat(dirPath);
    const fileStat = await fs.stat(filePath);
    if (process.platform !== "win32") {
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const html = await fs.readFile(filePath, "utf8");
    expect(html).toContain('<meta http-equiv="refresh"');
    expect(html).toContain("window.location.replace(");
    expect(html).toContain("bootstrapToken=boot-123");
    expect(html).toBe(buildBrowserHandoffHtml(targetUrl));
  });

  it("opens via private handoff file instead of passing credential URL directly", async () => {
    const targetUrl = "http://127.0.0.1:19496/#bootstrapToken=secret-tok";
    const openUrlImpl = vi.fn(async (_urlOrFile: string) => true);

    const res = await openUrlPrivately(targetUrl, {
      tmpRoot,
      openUrlImpl,
    });

    expect(res.opened).toBe(true);
    expect(openUrlImpl).toHaveBeenCalledTimes(1);
    const openedArg = openUrlImpl.mock.calls[0]?.[0];
    expect(openedArg).toBe(res.handoffFilePath);
    expect(openedArg).not.toContain("secret-tok");
  });

  it("prunes stale handoff directories older than maxAgeMs", async () => {
    const staleDir = await fs.mkdtemp(path.join(tmpRoot, HANDOFF_DIR_PREFIX));
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);
    await fs.utimes(staleDir, oldTime, oldTime);

    const removed = await pruneStaleBrowserHandoffDirs({
      tmpRoot,
      maxAgeMs: 10 * 60 * 1000,
    });

    expect(removed).toBe(1);
    await expect(fs.access(staleDir)).rejects.toThrow();
  });
});
