import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertTrustedIpcSender,
  isSafeExternalUrl,
  isTrustedRendererUrl,
} from "../../electron/ipc-guard";

describe("Electron IPC & navigation origin guard", () => {
  let tempRoot: string;
  let distDir: string;
  let distIndexPath: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-ipc-guard-"));
    distDir = path.join(tempRoot, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    distIndexPath = path.join(distDir, "index.html");
    fs.writeFileSync(distIndexPath, "<!doctype html><title>CoreBlow</title>", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("allows packaged dist/index.html file:// URLs and rejects arbitrary file:// paths", () => {
    const allowedUrl = pathToFileURL(distIndexPath).toString();
    expect(
      isTrustedRendererUrl(allowedUrl, { allowedDistDirs: [distDir] }),
    ).toBe(true);
    expect(
      isTrustedRendererUrl(`${allowedUrl}#settings`, { allowedDistDirs: [distDir] }),
    ).toBe(true);

    const outsideHtml = path.join(tempRoot, "evil.html");
    fs.writeFileSync(outsideHtml, "<script>alert(1)</script>", "utf8");
    expect(
      isTrustedRendererUrl(pathToFileURL(outsideHtml).toString(), { allowedDistDirs: [distDir] }),
    ).toBe(false);

    const nestedOtherFile = path.join(distDir, "other.html");
    fs.writeFileSync(nestedOtherFile, "<h1>other</h1>", "utf8");
    expect(
      isTrustedRendererUrl(pathToFileURL(nestedOtherFile).toString(), {
        allowedDistDirs: [distDir],
      }),
    ).toBe(false);
  });

  it("allows loopback Vite dev server origin only when explicitly configured and rejects remote origins", () => {
    const opts = {
      devServerUrl: "http://localhost:5173",
      allowedDistDirs: [distDir],
    };
    expect(isTrustedRendererUrl("http://localhost:5173/", opts)).toBe(true);
    expect(isTrustedRendererUrl("http://localhost:5173/#/chat", opts)).toBe(true);
    expect(isTrustedRendererUrl("http://localhost:9999/", opts)).toBe(false);
    expect(isTrustedRendererUrl("https://evil.example/", opts)).toBe(false);
    expect(isTrustedRendererUrl("javascript:alert(1)", opts)).toBe(false);
    expect(isTrustedRendererUrl("data:text/html,<h1>pwn</h1>", opts)).toBe(false);

    // Non-loopback devServerUrl must never be trusted
    expect(
      isTrustedRendererUrl("https://attacker.example/", {
        devServerUrl: "https://attacker.example",
        allowedDistDirs: [distDir],
      }),
    ).toBe(false);
  });

  it("assertTrustedIpcSender blocks untrusted sender frames and permits trusted frames", () => {
    const opts = { allowedDistDirs: [distDir] };
    expect(() =>
      assertTrustedIpcSender(
        { senderFrame: { url: pathToFileURL(distIndexPath).toString() } },
        opts,
      ),
    ).not.toThrow();

    expect(() =>
      assertTrustedIpcSender({ senderFrame: { url: "https://evil.example" } }, opts),
    ).toThrow(/untrusted renderer origin/i);

    expect(() => assertTrustedIpcSender({}, opts)).toThrow(/untrusted renderer origin/i);
  });

  it("isSafeExternalUrl allows only http:// and https:// URLs", () => {
    expect(isSafeExternalUrl("https://docs.coreblow.com")).toBe(true);
    expect(isSafeExternalUrl("http://127.0.0.1:19496")).toBe(true);
    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
  });
});
