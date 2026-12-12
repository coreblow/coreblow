import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";
import { buildSlashHelpDocument } from "../slash-registry.js";
import { HelpView } from "./HelpView.js";
import { inkDarkPalette, inkLightPalette } from "./theme.js";

function renderHelpToText(
  doc: ReturnType<typeof buildSlashHelpDocument>,
  opts: { columns?: number; light?: boolean; showCloseHint?: boolean } = {},
): Promise<string> {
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
  stdout.columns = opts.columns ?? 100;
  stdout.rows = 120;
  stdout.on("data", (chunk) => {
    chunks.push(chunk.toString("utf8"));
  });

  const instance = render(
    React.createElement(HelpView, {
      doc,
      palette: opts.light ? inkLightPalette : inkDarkPalette,
      terminalColumns: opts.columns ?? 100,
      showCloseHint: opts.showCloseHint,
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
      debug: true,
      exitOnCtrlC: false,
    },
  );

  return new Promise((resolve) => {
    setTimeout(() => {
      const output = chunks.join("");
      instance.unmount();
      resolve(output);
    }, 30);
  });
}

describe("HelpView", () => {
  const sampleSkills = [
    {
      name: "deploy-check",
      cmd: "/deploy-check",
      desc: "Verify deployment readiness across targets",
      source: "workspace" as const,
    },
    {
      name: "github",
      cmd: "/github",
      desc: "Inspect pull requests and CI checks",
      source: "bundled" as const,
    },
  ];

  it("renders full categorized catalog with ASCII banner, alias rows, and CoreBlow shortcut footer", async () => {
    const doc = buildSlashHelpDocument({ installedSkills: sampleSkills, surface: "tui" });
    const out = await renderHelpToText(doc, { columns: 108, showCloseHint: true });

    const normalized = out.replace(/\s+/g, " ");
    expect(out).toContain("CoreBlow · Available Commands");
    expect(out).not.toContain("╭");
    expect(out).not.toContain("╰");
    expect(out).toContain("── Session ──");
    expect(out).toContain("── Context ──");
    expect(out).toContain("── Background & Automation ──");
    expect(out).toContain("── Info ──");
    expect(out).toContain("── Configuration ──");
    expect(out).toContain("── Tools & Skills ──");
    expect(out).toContain("── Exit ──");
    expect(out).toContain("/new");
    expect(out).toContain("/reset");
    expect(out).toContain("(alias for /new)");
    expect(normalized).toContain("(usage: /export [md|json|html] [path] [redact])");
    // Verify wrapped continuation lines stay hanging-indented under column 2
    expect(out).toMatch(/\/export\s+- Export.*\n\s{20,}\[md\|json\|html\]/);
    expect(out).toContain("Skill Commands:");
    expect(out).toContain("2 installed");
    expect(normalized).toContain("Ctrl+K opens command palette");
    expect(out).toContain("Draft editor: Ctrl+G");
    expect(out).toContain("Esc, q, or Enter to close.");
  });

  it("renders cleanly on narrow 72-column terminals and light theme", async () => {
    const doc = buildSlashHelpDocument({
      filter: "skills",
      installedSkills: sampleSkills,
      surface: "tui",
    });
    const out = await renderHelpToText(doc, { columns: 72, light: true });

    expect(out).toContain("CoreBlow · Installed Skills");
    expect(out).toContain("Workspace Skills");
    expect(out).toContain("Bundled Skills");
    expect(out).toContain("/deploy-check");
    expect(out).toContain("/github");
  });

  it("renders filter results and empty-match feedback cleanly", async () => {
    const filteredDoc = buildSlashHelpDocument({
      filter: "worktree",
      installedSkills: sampleSkills,
      surface: "tui",
    });
    const filteredOut = await renderHelpToText(filteredDoc, { columns: 100 });
    expect(filteredOut).toContain("CoreBlow · Command Search");
    expect(filteredOut).toContain("/worktree");
    expect(filteredOut).toContain("[Session]");

    const emptyDoc = buildSlashHelpDocument({
      filter: "zzz-missing-cmd",
      installedSkills: sampleSkills,
      surface: "tui",
    });
    const emptyOut = await renderHelpToText(emptyDoc, { columns: 100 });
    expect(emptyOut).toContain('No CoreBlow commands or skills matching "zzz-missing-cmd"');
  });
});
