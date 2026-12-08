import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToString } from "ink";
import { VERSION } from "../../version.js";
import { abbreviateHomePath, WelcomeHero } from "./WelcomeHero.js";

function stripAnsi(text: string): string {
  // Strip CSI escape sequences cleanly for layout content assertions.
  const esc = String.fromCharCode(27);
  const ansiRegex = new RegExp(`${esc}\\[[0-9;]*m`, "g");
  return text.replace(ansiRegex, "");
}

describe("WelcomeHero component", () => {
  const sampleWorkspace = path.join(os.homedir(), "coreblow");

  it("abbreviates paths inside the home directory cleanly", () => {
    expect(abbreviateHomePath(sampleWorkspace)).toBe("~/coreblow");
    expect(abbreviateHomePath(os.homedir())).toBe("~");
  });

  it("renders wide two-column dashboard with coreblow symbol logo, Available Tools, and Available Skills when columns = 110", () => {
    const raw = renderToString(
      React.createElement(WelcomeHero, {
        model: "anthropic/claude-3-7-sonnet",
        uiMode: "pro",
        backendBadge: "Local",
        columns: 110,
        cwd: sampleWorkspace,
        sessionKey: "agent:main:main",
        skills: [
          { name: "github", cmd: "/github", desc: "GitHub ops", source: "bundled" },
          { name: "weather", cmd: "/weather", desc: "Forecast", source: "bundled" },
          { name: "my-local", cmd: "/my-local", desc: "Workspace skill", source: "workspace" },
        ],
      }),
      { columns: 110 },
    );
    const plain = stripAnsi(raw);

    expect(plain).toContain(`CoreBlow v${VERSION} · CoreFlow · Local`);
    expect(plain).toContain("claude-3-7-sonnet · pro");
    expect(plain).toContain("~/coreblow");
    expect(plain).toContain("Session: main");
    expect(plain).toContain("Available Tools");
    expect(plain).toContain("coreflow: goal, plan, kanban, swarm");
    expect(plain).toContain("Available Skills");
    expect(plain).toContain("workspace: my-local");
    expect(plain).toContain("20 tools · 3 skills · /help for commands");
    expect(plain).toContain("(and 6 more toolsets...)");
    expect(plain).toContain("───");
    expect(plain).not.toContain("╭");
  });

  it("renders wide dashboard with Gateway backend status when columns = 96", () => {
    const raw = renderToString(
      React.createElement(WelcomeHero, {
        model: "anthropic/claude-3-7-sonnet",
        uiMode: "basic",
        backendBadge: "Gateway :19496",
        columns: 96,
        cwd: sampleWorkspace,
      }),
      { columns: 96 },
    );
    const plain = stripAnsi(raw);

    expect(plain).toContain(`CoreBlow v${VERSION} · CoreFlow · Gateway :19496`);
    expect(plain).toContain("claude-3-7-sonnet · basic");
    expect(plain).toContain("~/coreblow");
    expect(plain).toContain("Available Tools");
    expect(plain).toContain("Available Skills");
  });

  it("renders perfected 30x14 Braille swirl logo with C O R E B L O W signature and balanced layout when columns >= 94", () => {
    const raw = renderToString(
      React.createElement(WelcomeHero, {
        model: "anthropic/claude-3-7-sonnet",
        uiMode: "pro",
        backendBadge: "Local",
        columns: 112,
        cwd: sampleWorkspace,
      }),
      { columns: 112 },
    );
    const plain = stripAnsi(raw);
    const nonEmptyLines = plain.split("\n").filter((line) => line.trim().length > 0);

    expect(plain).toContain("⣿⣿⣿⣿");
    expect(plain).toContain("C O R E B L O W");
    expect(plain).toContain("Available Tools");
    expect(plain).toContain("Quick Commands:");
    expect(plain).toContain("/model");
    expect(plain).toContain("/resume");
    expect(nonEmptyLines.length).toBeLessThanOrEqual(24);
  });

  it("falls back to compact borderless header when columns = 58", () => {
    const raw = renderToString(
      React.createElement(WelcomeHero, {
        model: "openai/gpt-4o",
        uiMode: "pro",
        backendBadge: "Local",
        columns: 58,
        cwd: sampleWorkspace,
      }),
    );
    const plain = stripAnsi(raw);
    const lines = plain.split("\n").filter((l) => l.trim().length > 0);

    expect(plain).toContain(`▌ CoreBlow v${VERSION} · CoreFlow`);
    expect(plain).toContain("gpt-4o · Local · pro ●");
    expect(plain).toContain("~/coreblow · 20 tools · 0 skills");
    expect(plain).toContain("/model · /sessions · /desktop");
    expect(plain).toContain("/pool · /help");
    expect(lines.length).toBe(5);
  });

  it("renders not configured cleanly when no model is configured", () => {
    const raw = renderToString(
      React.createElement(WelcomeHero, {
        model: "",
        uiMode: "pro",
        backendBadge: "Local",
        columns: 110,
        cwd: sampleWorkspace,
      }),
      { columns: 110 },
    );
    const plain = stripAnsi(raw);

    expect(plain).toContain("not configured");
    expect(plain).toContain("Local");
    expect(plain).not.toContain("claude-opus");
    expect(plain).not.toContain("coreblow/native");
  });

  it("falls back to compact hero on short terminals (rows < 30) so Ink never overflows scrollback", () => {
    const raw = renderToString(
      React.createElement(WelcomeHero, {
        model: "xiaomi/mimo-v2.6-flash",
        uiMode: "pro",
        backendBadge: "Local",
        columns: 120,
        rows: 24,
        cwd: sampleWorkspace,
      }),
      { columns: 120 },
    );
    const plain = stripAnsi(raw);
    const lines = plain.split("\n").filter((l) => l.trim().length > 0);

    expect(plain).toContain(`▌ CoreBlow v${VERSION} · CoreFlow`);
    expect(plain).toContain("mimo-v2.6-flash · Local · pro ●");
    expect(lines.length).toBeLessThanOrEqual(6);
  });

  it("never wraps border lines when columns = 94 (minimum wide threshold)", () => {
    const raw = renderToString(
      React.createElement(WelcomeHero, {
        model: "xiaomi/mimo-v2.6-flash",
        uiMode: "pro",
        backendBadge: "Local",
        columns: 94,
        rows: 36,
        cwd: sampleWorkspace,
      }),
      { columns: 94 },
    );
    const plain = stripAnsi(raw);
    const lines = plain.split("\n");
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(94);
    }
    expect(plain).toContain("Available Tools");
  });
});
