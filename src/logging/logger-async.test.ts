import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  flushLogger,
  flushLoggerSync,
  getLogger,
  resetLogger,
  setLoggerOverride,
} from "./logger.js";

describe("logger async buffered writes", () => {
  const tempRoots: string[] = [];

  beforeEach(() => {
    vi.stubEnv("COREBLOW_TEST_ASYNC_FILE_LOG", "1");
  });

  afterEach(async () => {
    await flushLogger();
    resetLogger();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  it("batches hot writes asynchronously without calling appendFileSync", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-logger-async-"));
    tempRoots.push(root);
    const file = path.join(root, "async.log");

    const syncSpy = vi.spyOn(fs, "appendFileSync");
    const asyncSpy = vi.spyOn(fs, "appendFile");

    setLoggerOverride({ level: "info", file });
    const logger = getLogger();
    logger.info("line-1");
    logger.info("line-2");
    logger.info("line-3");

    expect(syncSpy).not.toHaveBeenCalled();

    await flushLogger();

    expect(asyncSpy).toHaveBeenCalledTimes(1);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("line-1");
    expect(lines[1]).toContain("line-2");
    expect(lines[2]).toContain("line-3");
  });

  it("flushes buffered async writes synchronously on flushLoggerSync / resetLogger", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-logger-flush-sync-"));
    tempRoots.push(root);
    const file = path.join(root, "flush-sync.log");

    setLoggerOverride({ level: "info", file });
    const logger = getLogger();
    logger.info("buffered-before-exit");

    flushLoggerSync();

    const content = fs.readFileSync(file, "utf8");
    expect(content).toContain("buffered-before-exit");
  });

  it("swallows async appendFile errors without throwing", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-logger-async-err-"));
    tempRoots.push(root);
    const file = path.join(root, "err.log");

    vi.spyOn(fs, "appendFile").mockImplementation(((_path, _data, _opts, cb) => {
      const callback = typeof _opts === "function" ? _opts : cb;
      if (typeof callback === "function") {
        queueMicrotask(() => callback(new Error("ENOSPC")));
      }
    }) as typeof fs.appendFile);

    setLoggerOverride({ level: "info", file });
    const logger = getLogger();
    expect(() => logger.info("should-not-throw")).not.toThrow();
    await expect(flushLogger()).resolves.toBeUndefined();
  });

  it("enforces maxFileBytes across rapid async writes and warns once", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-logger-async-cap-"));
    tempRoots.push(root);
    const file = path.join(root, "cap.log");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    setLoggerOverride({ level: "info", file, maxFileBytes: 1024 });
    const logger = getLogger();
    logger.info("first-async-entry");
    logger.info("y".repeat(1200));
    logger.info("dropped-async-entry");

    await flushLogger();

    const content = fs.readFileSync(file, "utf8");
    expect(content).toContain("first-async-entry");
    expect(content).toContain("log file size cap reached");
    expect(content).not.toContain("dropped-async-entry");
    expect(stderrSpy).toHaveBeenCalledTimes(1);
  });
});
