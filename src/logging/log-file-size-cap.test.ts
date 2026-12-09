import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  flushLogger,
  getLogger,
  getResolvedLoggerSettings,
  resetLogger,
  setLoggerOverride,
} from "./logger.js";

describe("log-file-size-cap", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    resetLogger();
    vi.restoreAllMocks();
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  it("defaults maxFileBytes to 500 MB when unset", () => {
    setLoggerOverride({ level: "info" });

    expect(getResolvedLoggerSettings().maxFileBytes).toBe(500 * 1024 * 1024);
  });

  it("uses configured maxFileBytes", () => {
    const file = path.join(process.cwd(), ".tmp", "configured-size-cap.log");
    setLoggerOverride({ level: "info", file, maxFileBytes: 4096 });

    expect(getResolvedLoggerSettings()).toMatchObject({ file, maxFileBytes: 4096 });
  });

  it("ignores invalid maxFileBytes values", () => {
    setLoggerOverride({ level: "info", maxFileBytes: -1 });

    expect(getResolvedLoggerSettings().maxFileBytes).toBe(500 * 1024 * 1024);
  });

  it("suppresses file writes after cap is reached and warns once", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-size-cap-"));
    tempRoots.push(root);
    const file = path.join(root, "capped.log");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    setLoggerOverride({ level: "info", file, maxFileBytes: 1024 });
    const logger = getLogger();
    logger.info("first-entry");
    logger.info("x".repeat(1200));
    logger.info("suppressed-after-cap");
    await flushLogger();

    const content = fs.readFileSync(file, "utf8");
    expect(content).toContain("first-entry");
    expect(content).toContain("log file size cap reached");
    expect(content).not.toContain("suppressed-after-cap");
    expect(stderrSpy).toHaveBeenCalledTimes(1);
  });
});
