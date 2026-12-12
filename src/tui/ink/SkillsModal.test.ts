import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import type { InstalledSkillMetadata } from "../slash-registry.js";
import { SkillsModal, type SkillsModalService } from "./SkillsModal.js";

function createMockStreams() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    ref?: () => void;
    unref?: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  const chunks: string[] = [];
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number };
  stdout.columns = 100;
  stdout.rows = 32;
  stdout.on("data", (chunk) => {
    chunks.push(chunk.toString("utf8"));
  });

  return {
    stdin,
    stdout,
    getOutput: () => chunks.join(""),
  };
}

const SAMPLE_INSTALLED: InstalledSkillMetadata[] = [
  { name: "github", cmd: "/github", desc: "GitHub PR and issue workflows", source: "bundled" },
  { name: "deploy", cmd: "/deploy", desc: "Workspace deploy checklist", source: "workspace" },
];

describe("SkillsModal", () => {
  it("renders tabs, installs a CoreHub skill with hot-reload, and closes on Esc", async () => {
    const { stdin, stdout, getOutput } = createMockStreams();
    const onInstalledSkillsChange = vi.fn();
    const onClose = vi.fn();

    const service: SkillsModalService = {
      browseCoreHub: vi.fn(async () => ({
        ok: true,
        offline: false,
        items: [
          {
            slug: "docker-ops",
            displayName: "Docker Ops",
            summary: "Container diagnostics",
            version: "1.2.0",
            tapName: "corehub",
          },
        ],
      })),
      inspectSkill: vi.fn(async () => ({
        ok: true as const,
        slug: "docker-ops",
        version: "1.2.0",
        detail: {
          skill: { slug: "docker-ops", displayName: "Docker Ops", createdAt: 1, updatedAt: 2 },
          latestVersion: { version: "1.2.0", createdAt: 2 },
        },
        readmeExcerpt: "# Docker Ops",
        files: ["SKILL.md"],
        scanSummary: { scannedFiles: 1, critical: 0, warn: 0, info: 0, findings: [] },
        alreadyInstalled: false,
        installedVersion: null,
      })),
      installSkill: vi.fn(async () => ({
        ok: true as const,
        slug: "docker-ops",
        version: "1.2.0",
        targetDir: "/tmp/ws/skills/docker-ops",
        detail: {
          skill: { slug: "docker-ops", displayName: "Docker Ops", createdAt: 1, updatedAt: 2 },
          latestVersion: { version: "1.2.0", createdAt: 2 },
        },
        scanSummary: { scannedFiles: 1, critical: 0, warn: 0, info: 0, findings: [] },
      })),
      listPending: vi.fn(async () => []),
      reloadInstalledSkills: vi.fn(() => [
        ...SAMPLE_INSTALLED,
        {
          name: "docker-ops",
          cmd: "/docker-ops",
          desc: "Container diagnostics",
          source: "workspace" as const,
        },
      ]),
    };

    const instance = render(
      React.createElement(SkillsModal, {
        installedSkills: SAMPLE_INSTALLED,
        workspaceDir: "/tmp/ws",
        onInstalledSkillsChange,
        onClose,
        service,
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain("CoreBlow Skills Hub");
    expect(getOutput()).toContain("/github");

    // Switch to CoreHub tab via '2'
    stdin.write("2");
    await new Promise((r) => setTimeout(r, 50));
    expect(getOutput()).toContain("docker-ops");

    // Press Enter to install
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 60));
    expect(service.installSkill).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "docker-ops" }),
    );
    expect(onInstalledSkillsChange).toHaveBeenCalledTimes(1);
    expect(getOutput()).toContain('Installed "docker-ops"@1.2.0');

    // Esc closes modal
    stdin.write("\x1b");
    await new Promise((r) => setTimeout(r, 30));
    expect(onClose).toHaveBeenCalledTimes(1);
    instance.unmount();
  });

  it("prompts confirmation on warn findings and installs after 'y'", async () => {
    const { stdin, stdout, getOutput } = createMockStreams();
    const installSkill = vi.fn(async () => ({
      ok: true as const,
      slug: "warn-skill",
      version: "1.0.0",
      targetDir: "/tmp/ws/skills/warn-skill",
      detail: {
        skill: { slug: "warn-skill", displayName: "Warn Skill", createdAt: 1, updatedAt: 2 },
        latestVersion: { version: "1.0.0", createdAt: 2 },
      },
      scanSummary: {
        scannedFiles: 1,
        critical: 0,
        warn: 1,
        info: 0,
        findings: [
          {
            ruleId: "env-access",
            severity: "warn" as const,
            file: "helper.ts",
            line: 1,
            message: "Reads process.env",
            evidence: "process.env",
          },
        ],
      },
    }));

    const service: SkillsModalService = {
      browseCoreHub: vi.fn(async () => ({
        ok: true,
        offline: false,
        items: [{ slug: "warn-skill", displayName: "Warn Skill", version: "1.0.0" }],
      })),
      inspectSkill: vi.fn(async () => ({
        ok: true as const,
        slug: "warn-skill",
        version: "1.0.0",
        detail: {
          skill: { slug: "warn-skill", displayName: "Warn Skill", createdAt: 1, updatedAt: 2 },
          latestVersion: { version: "1.0.0", createdAt: 2 },
        },
        readmeExcerpt: "# Warn Skill",
        files: ["SKILL.md", "helper.ts"],
        scanSummary: {
          scannedFiles: 1,
          critical: 0,
          warn: 1,
          info: 0,
          findings: [
            {
              ruleId: "env-access",
              severity: "warn" as const,
              file: "helper.ts",
              line: 1,
              message: "Reads process.env",
              evidence: "process.env",
            },
          ],
        },
        alreadyInstalled: false,
        installedVersion: null,
      })),
      installSkill,
      listPending: vi.fn(async () => []),
      reloadInstalledSkills: vi.fn(() => SAMPLE_INSTALLED),
    };

    const instance = render(
      React.createElement(SkillsModal, {
        installedSkills: SAMPLE_INSTALLED,
        workspaceDir: "/tmp/ws",
        initialTab: "corehub",
        onInstalledSkillsChange: vi.fn(),
        onClose: vi.fn(),
        service,
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );

    await new Promise((r) => setTimeout(r, 50));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 50));
    expect(installSkill).not.toHaveBeenCalled();
    expect(getOutput()).toContain("Press y to install");

    stdin.write("y");
    await new Promise((r) => setTimeout(r, 50));
    expect(installSkill).toHaveBeenCalledTimes(1);
    instance.unmount();
  });

  it("approves pending skill proposals on Pending tab", async () => {
    const { stdin, stdout } = createMockStreams();
    const approvePending = vi.fn(async () => ({
      ok: true as const,
      id: "draft-1",
      slug: "draft-skill",
      targetDir: "/tmp/ws/skills/draft-skill",
      scanSummary: { scannedFiles: 0, critical: 0, warn: 0, info: 0, findings: [] },
    }));
    const onInstalledSkillsChange = vi.fn();

    const service: SkillsModalService = {
      listPending: vi.fn(async () => [
        {
          version: 1 as const,
          id: "draft-1",
          slug: "draft-skill",
          source: "learn" as const,
          createdAt: Date.now(),
          targetDir: "/tmp/ws/skills/draft-skill",
          proposedContent: "---\nname: draft-skill\n---\n",
          previousContent: null,
          scanSummary: { scannedFiles: 0, critical: 0, warn: 0, info: 0, findings: [] },
        },
      ]),
      approvePending,
      reloadInstalledSkills: vi.fn(() => SAMPLE_INSTALLED),
    };

    const instance = render(
      React.createElement(SkillsModal, {
        installedSkills: SAMPLE_INSTALLED,
        workspaceDir: "/tmp/ws",
        initialTab: "pending",
        onInstalledSkillsChange,
        onClose: vi.fn(),
        service,
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        debug: true,
        exitOnCtrlC: false,
      },
    );

    await new Promise((r) => setTimeout(r, 50));
    stdin.write("a");
    await new Promise((r) => setTimeout(r, 50));
    expect(approvePending).toHaveBeenCalledWith("draft-1", { stateDir: undefined });
    expect(onInstalledSkillsChange).toHaveBeenCalledTimes(1);
    instance.unmount();
  });
});
