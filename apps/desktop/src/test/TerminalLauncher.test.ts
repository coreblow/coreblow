import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  openExternalTerminal,
  resolveExternalTerminalCwd,
} from "../../electron/terminal-launcher";

describe("External terminal safe launcher", () => {
  it("falls back safely to fallbackDir or homedir when cwd does not exist or is not a directory", () => {
    const resolvedFallback = resolveExternalTerminalCwd(
      "/nonexistent/path",
      "/valid/project",
      {
        existsFn: (p) => p === "/valid/project",
        statFn: (p) => ({ isDirectory: () => p === "/valid/project" }),
        homeDir: "/Users/operator",
      },
    );
    expect(resolvedFallback).toBe("/valid/project");

    const resolvedHome = resolveExternalTerminalCwd(
      "/tmp/a-file.txt",
      "/app.asar/dist",
      {
        existsFn: () => true,
        statFn: () => ({ isDirectory: () => false }),
        homeDir: "/Users/operator",
      },
    );
    expect(resolvedHome).toBe("/Users/operator");
  });

  it("passes paths containing quotes, spaces, $, and backticks as discrete arguments without shell interpolation", async () => {
    const trickyDir = `/tmp/proj "quoted" $(whoami) \`id\` 'single'`;
    const execFileCalls: Array<{ file: string; args: readonly string[]; shell: unknown }> = [];

    const macOk = await openExternalTerminal({
      cwd: trickyDir,
      fallbackDir: "/tmp",
      platform: "darwin",
      existsFn: () => true,
      statFn: () => ({ isDirectory: () => true }),
      execFileFn: (file, args, opts, cb) => {
        execFileCalls.push({ file, args, shell: opts.shell });
        cb(null);
      },
    });
    expect(macOk).toBe(true);
    expect(execFileCalls).toEqual([
      {
        file: "open",
        args: ["-a", "Terminal", trickyDir],
        shell: false,
      },
    ]);

    const spawnCalls: Array<{ cmd: string; args: readonly string[]; cwd: unknown; shell: unknown }> = [];
    const makeFakeChild = (shouldFail: boolean): ChildProcess => {
      const ee = new EventEmitter() as ChildProcess & { unref: () => void };
      ee.unref = vi.fn();
      queueMicrotask(() => {
        ee.emit(shouldFail ? "error" : "spawn", shouldFail ? new Error("ENOENT") : undefined);
      });
      return ee;
    };

    const linuxOk = await openExternalTerminal({
      cwd: trickyDir,
      fallbackDir: "/tmp",
      platform: "linux",
      existsFn: () => true,
      statFn: () => ({ isDirectory: () => true }),
      spawnFn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, cwd: opts.cwd, shell: opts.shell });
        return makeFakeChild(cmd === "x-terminal-emulator");
      },
    });
    expect(linuxOk).toBe(true);
    expect(spawnCalls).toEqual([
      {
        cmd: "x-terminal-emulator",
        args: ["--working-directory", trickyDir],
        cwd: trickyDir,
        shell: false,
      },
      {
        cmd: "gnome-terminal",
        args: ["--working-directory", trickyDir],
        cwd: trickyDir,
        shell: false,
      },
    ]);

    const winSpawns: Array<{ cmd: string; args: readonly string[]; cwd: unknown; shell: unknown }> = [];
    const winOk = await openExternalTerminal({
      cwd: trickyDir,
      fallbackDir: "/tmp",
      platform: "win32",
      existsFn: () => true,
      statFn: () => ({ isDirectory: () => true }),
      spawnFn: (cmd, args, opts) => {
        winSpawns.push({ cmd, args, cwd: opts.cwd, shell: opts.shell });
        return makeFakeChild(false);
      },
    });
    expect(winOk).toBe(true);
    expect(winSpawns).toEqual([
      {
        cmd: "powershell.exe",
        args: ["-NoExit"],
        cwd: trickyDir,
        shell: false,
      },
    ]);
  });
});
