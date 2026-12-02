import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function parseNdjsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function resolveNodePlatformArch(): { nodeOs: string; nodeArch: string } | null {
  let nodeOs: string;
  if (process.platform === "darwin") {
    nodeOs = "darwin";
  } else if (process.platform === "linux") {
    nodeOs = "linux";
  } else {
    return null;
  }

  let nodeArch: string;
  if (process.arch === "x64") {
    nodeArch = "x64";
  } else if (process.arch === "arm64") {
    nodeArch = "arm64";
  } else {
    return null;
  }
  return { nodeOs, nodeArch };
}

async function createNoNodeShimPath(shimBin: string): Promise<void> {
  await fs.mkdir(shimBin, { recursive: true });
  const tools = [
    "sh",
    "awk",
    "sed",
    "cut",
    "grep",
    "cat",
    "rm",
    "mv",
    "mkdir",
    "chmod",
    "mktemp",
    "dirname",
    "date",
    "head",
    "stat",
    "tar",
    "gzip",
    "uname",
    "curl",
    "wget",
    "shasum",
    "sha256sum",
    "openssl",
    "git",
  ];
  for (const tool of tools) {
    const res = spawnSync("which", [tool], { encoding: "utf8" });
    if (res.status !== 0) {
      continue;
    }
    const target = res.stdout.trim().split(/\r?\n/)[0];
    if (!target) {
      continue;
    }
    await fs.symlink(target, path.join(shimBin, tool)).catch(() => {});
  }
}

describe("scripts/install.sh", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempDir(prefix = "coreblow-inst-test-"): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("passes strict POSIX sh syntax check and returns valid --manifest JSON", () => {
    const syntax = spawnSync("sh", ["-n", INSTALL_SCRIPT], { encoding: "utf8" });
    expect(syntax.status).toBe(0);

    const manifestRun = spawnSync("sh", [INSTALL_SCRIPT, "--manifest"], { encoding: "utf8" });
    expect(manifestRun.status).toBe(0);

    const manifest = JSON.parse(manifestRun.stdout) as {
      name: string;
      defaultChannel: string;
      channels: string[];
      stages: Array<{ id: string; order: number }>;
    };
    expect(manifest.name).toBe("coreblow-installer");
    expect(manifest.defaultChannel).toBe("stable");
    expect(manifest.channels).toEqual(["stable", "beta", "next", "dev", "main"]);
    expect(manifest.stages.map((s) => s.id)).toEqual([
      "preflight",
      "runtime",
      "acquire",
      "install",
      "shell-setup",
      "finalize",
    ]);
  });

  it("handles --state-dir containing spaces with valid POSIX JSON-escaping and dry-run isolation", async () => {
    const root = await makeTempDir();
    const fakeHome = path.join(root, "home dir");
    const spacedStateDir = path.join(root, "coreblow test dir");
    const spacedSrcDir = path.join(root, "coreblow src dir");
    await fs.mkdir(fakeHome, { recursive: true });

    const res = spawnSync(
      "sh",
      [
        INSTALL_SCRIPT,
        "--dry-run",
        "--json",
        "--channel",
        "dev",
        "--state-dir",
        spacedStateDir,
        "--dir",
        spacedSrcDir,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: fakeHome },
      },
    );

    expect(res.status).toBe(0);
    const events = parseNdjsonLines(res.stdout);
    const resultEvent = events.at(-1);
    expect(resultEvent).toMatchObject({
      type: "result",
      ok: true,
      channel: "dev",
      mode: "git-source",
      stateDir: spacedStateDir,
      installDir: spacedSrcDir,
      receiptPath: path.join(spacedStateDir, "install-receipt.json"),
      dryRun: true,
    });
    await expect(fs.lstat(spacedStateDir)).rejects.toThrow();
  });

  it("fails closed on invalid channels, stages, unknown options, and unsafe home/root targets", async () => {
    const root = await makeTempDir();
    const fakeHome = path.join(root, "home");
    await fs.mkdir(fakeHome, { recursive: true });

    const badChannel = spawnSync(
      "sh",
      [INSTALL_SCRIPT, "--channel", "nightly", "--json"],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome } },
    );
    expect(badChannel.status).not.toBe(0);
    expect(parseNdjsonLines(badChannel.stdout)[0]).toMatchObject({
      type: "error",
      ok: false,
    });

    const badStage = spawnSync(
      "sh",
      [INSTALL_SCRIPT, "--stage", "unknown-stage", "--json"],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome } },
    );
    expect(badStage.status).not.toBe(0);

    const unknownFlag = spawnSync("sh", [INSTALL_SCRIPT, "--unknown-flag", "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: fakeHome },
    });
    expect(unknownFlag.status).not.toBe(0);

    const homeState = spawnSync(
      "sh",
      [INSTALL_SCRIPT, "--stage", "preflight", "--state-dir", fakeHome, "--json"],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome } },
    );
    expect(homeState.status).not.toBe(0);
    expect(JSON.stringify(parseNdjsonLines(homeState.stdout))).toContain(
      "Refusing unsafe state directory",
    );
  });

  it("verifies Node.js 22 LTS tarball SHA-256 checksum (rejects mismatch and installs verified runtime + receipt with spaces)", async () => {
    const target = resolveNodePlatformArch();
    if (!target) {
      return;
    }

    const root = await makeTempDir();
    const fakeHome = path.join(root, "home");
    const shimBin = path.join(root, "shim-bin");
    const distDir = path.join(root, "dist-server");
    const stagedRoot = path.join(root, "staged-tar");
    const spacedStateDir = path.join(root, "coreblow test dir");

    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(distDir, { recursive: true });
    await createNoNodeShimPath(shimBin);

    const pkgBase = `node-v22.99.0-${target.nodeOs}-${target.nodeArch}`;
    const fakeNodeBinDir = path.join(stagedRoot, pkgBase, "bin");
    await fs.mkdir(fakeNodeBinDir, { recursive: true });
    await fs.writeFile(
      path.join(fakeNodeBinDir, "node"),
      "#!/bin/sh\nif [ \"${1:-}\" = \"-v\" ]; then echo 'v22.99.0'; exit 0; fi\nexit 0\n",
      { encoding: "utf8", mode: 0o755 },
    );

    const tarballName = `${pkgBase}.tar.gz`;
    const tarballPath = path.join(distDir, tarballName);
    execFileSync("tar", ["-czf", tarballPath, "-C", stagedRoot, pkgBase]);
    const tgzBytes = await fs.readFile(tarballPath);
    const actualSha = crypto.createHash("sha256").update(tgzBytes).digest("hex");

    // 1. Mismatch SHA-256 fails closed and deletes bad tarball
    await fs.writeFile(
      path.join(distDir, "SHASUMS256.txt"),
      `${"0".repeat(64)}  ${tarballName}\n`,
      "utf8",
    );
    const mismatchRes = spawnSync(
      "sh",
      [INSTALL_SCRIPT, "--stage", "runtime", "--state-dir", spacedStateDir, "--json"],
      {
        encoding: "utf8",
        env: {
          HOME: fakeHome,
          PATH: shimBin,
          TMPDIR: os.tmpdir(),
          COREBLOW_NODE_DIST_URL: `file://${distDir}`,
        },
      },
    );
    expect(mismatchRes.status).not.toBe(0);
    expect(mismatchRes.stdout).toContain("SHA-256 mismatch");
    await expect(
      fs.lstat(path.join(spacedStateDir, "runtime", tarballName)),
    ).rejects.toThrow();
    await expect(
      fs.lstat(path.join(spacedStateDir, "runtime", "node")),
    ).rejects.toThrow();

    // 2. Matching SHA-256 installs Node into spaced state dir and finalize writes valid JSON receipt
    await fs.writeFile(
      path.join(distDir, "SHASUMS256.txt"),
      `${actualSha}  ${tarballName}\n`,
      "utf8",
    );
    const validRuntimeRes = spawnSync(
      "sh",
      [INSTALL_SCRIPT, "--stage", "runtime", "--state-dir", spacedStateDir, "--json"],
      {
        encoding: "utf8",
        env: {
          HOME: fakeHome,
          PATH: shimBin,
          TMPDIR: os.tmpdir(),
          COREBLOW_NODE_DIST_URL: `file://${distDir}`,
        },
      },
    );
    expect(validRuntimeRes.status).toBe(0);
    const extractedNode = path.join(spacedStateDir, "runtime", "node", "bin", "node");
    const verCheck = spawnSync(extractedNode, ["-v"], { encoding: "utf8" });
    expect(verCheck.stdout.trim()).toBe("v22.99.0");

    // 3. Finalize writes valid install-receipt.json even when --state-dir has spaces
    const finalizeRes = spawnSync(
      "sh",
      [
        INSTALL_SCRIPT,
        "--stage",
        "finalize",
        "--state-dir",
        spacedStateDir,
        "--non-interactive",
        "--json",
      ],
      {
        encoding: "utf8",
        env: {
          HOME: fakeHome,
          PATH: `${path.join(spacedStateDir, "runtime", "node", "bin")}:${shimBin}`,
          TMPDIR: os.tmpdir(),
        },
      },
    );
    expect(finalizeRes.status).toBe(0);

    const receiptRaw = await fs.readFile(path.join(spacedStateDir, "install-receipt.json"), "utf8");
    const receipt = JSON.parse(receiptRaw) as Record<string, unknown>;
    expect(receipt.stateDir).toBe(spacedStateDir);
    expect(receipt.nodeVersion).toBe("22.99.0");
    await expect(
      fs.lstat(path.join(spacedStateDir, ".coreblow-bootstrap-complete")),
    ).resolves.toBeDefined();
  });

  it("quarantines broken checkouts and autostashes dirty worktrees during acquire", async () => {
    const root = await makeTempDir();
    const fakeHome = path.join(root, "home");
    const bareRepo = path.join(root, "remote.git");
    const seedRepo = path.join(root, "seed");
    const spacedTarget = path.join(root, "src checkout dir");
    const spacedStateDir = path.join(root, "coreblow test dir");

    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(seedRepo, { recursive: true });

    execFileSync("git", ["init", "--bare", "-b", "main", bareRepo]);
    execFileSync("git", ["init", "-b", "main", seedRepo]);
    execFileSync("git", ["-C", seedRepo, "config", "user.email", "test@coreblow.local"]);
    execFileSync("git", ["-C", seedRepo, "config", "user.name", "CoreBlow Test"]);
    await fs.writeFile(path.join(seedRepo, "coreblow.mjs"), "#!/usr/bin/env node\n", "utf8");
    execFileSync("git", ["-C", seedRepo, "add", "coreblow.mjs"]);
    execFileSync("git", ["-C", seedRepo, "commit", "-m", "init"]);
    execFileSync("git", ["-C", seedRepo, "remote", "add", "origin", bareRepo]);
    execFileSync("git", ["-C", seedRepo, "push", "origin", "main"]);

    // Place a broken non-git folder at target first
    await fs.mkdir(spacedTarget, { recursive: true });
    await fs.writeFile(path.join(spacedTarget, "corrupt.txt"), "bad", "utf8");

    const recoverRes = spawnSync(
      "sh",
      [
        INSTALL_SCRIPT,
        "--stage",
        "acquire",
        "--channel",
        "dev",
        "--dir",
        spacedTarget,
        "--state-dir",
        spacedStateDir,
        "--json",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          COREBLOW_REPO_URL: `file://${bareRepo}`,
          GIT_DIR: path.join(root, "polluted-git-dir"),
        },
      },
    );
    expect(recoverRes.status).toBe(0);
    await expect(fs.lstat(path.join(spacedTarget, "coreblow.mjs"))).resolves.toBeDefined();
    const entriesAfterRecover = await fs.readdir(root);
    expect(entriesAfterRecover.some((e) => e.startsWith("src checkout dir.broken."))).toBe(true);

    // Dirty the cloned repo with an untracked file and re-run acquire -> autostashes & succeeds
    await fs.writeFile(path.join(spacedTarget, "local-wip.txt"), "dirty", "utf8");
    const updateRes = spawnSync(
      "sh",
      [
        INSTALL_SCRIPT,
        "--stage",
        "acquire",
        "--channel",
        "dev",
        "--dir",
        spacedTarget,
        "--state-dir",
        spacedStateDir,
        "--json",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          COREBLOW_REPO_URL: `file://${bareRepo}`,
        },
      },
    );
    expect(updateRes.status).toBe(0);
    const stashList = execFileSync("git", ["-C", spacedTarget, "stash", "list"], {
      encoding: "utf8",
    });
    expect(stashList).toContain("coreblow-installer-autostash");
  });
});
