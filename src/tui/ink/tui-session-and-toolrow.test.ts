import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";
import { isHeartbeatContentEffectivelyEmpty } from "../../auto-reply/heartbeat.js";
import { mapTuiApprovalDecisionForGateway, resolveInitialTuiSessionKey } from "./CoreBlowApp.js";
import { ToolRow } from "./ToolRow.js";

function renderInkToPlain(element: React.ReactElement, columns = 80): string {
  const chunks: string[] = [];
  const stdout = new PassThrough() as PassThrough & { columns?: number; rows?: number };
  stdout.columns = columns;
  stdout.rows = 24;
  stdout.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

  const instance = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
    debug: true,
    exitOnCtrlC: false,
  });
  instance.unmount();
  // Strip ANSI escape sequences for deterministic assertions
  return chunks.join("").replace(/\u001b\[[0-9;]*m/g, "");
}

describe("TUI fresh session, approval mapping, ToolRow layout, and default HEARTBEAT template", () => {
  it("creates unique isolated agent:main:tui:* sessions by default and preserves explicit --session", () => {
    const first = resolveInitialTuiSessionKey();
    const second = resolveInitialTuiSessionKey();
    expect(first).toMatch(/^agent:main:tui:[a-f0-9]{8}$/);
    expect(second).toMatch(/^agent:main:tui:[a-f0-9]{8}$/);
    expect(first).not.toBe(second);

    expect(resolveInitialTuiSessionKey("agent:main:main")).toBe("agent:main:main");
    expect(resolveInitialTuiSessionKey("  custom-session  ")).toBe("custom-session");
  });

  it("maps TUI ApprovalModal decisions to canonical Gateway exec.approval.resolve values", () => {
    expect(mapTuiApprovalDecisionForGateway("allow_once")).toBe("allow-once");
    expect(mapTuiApprovalDecisionForGateway("allow_session")).toBe("allow-once");
    expect(mapTuiApprovalDecisionForGateway("allow_always")).toBe("allow-always");
    expect(mapTuiApprovalDecisionForGateway("deny")).toBe("deny");
  });

  it("preserves icon spacing and duration separation in ToolRow on long targets and renders pending_approval", () => {
    const longUrl =
      "from https://raw.githubusercontent.com/coreblow/coreblow/main/README.md?extra=1234567890";
    const renderedLong = renderInkToPlain(
      React.createElement(ToolRow, {
        tool: {
          id: "t1",
          name: "web_fetch",
          target: longUrl,
          status: "success",
          durationMs: 1100,
        },
      }),
      80,
    );
    expect(renderedLong).toContain("✓ web_fetch");
    expect(renderedLong).not.toContain("✓web_fetch");
    expect(renderedLong).toContain("· 1.1s");

    const renderedPending = renderInkToPlain(
      React.createElement(ToolRow, {
        tool: {
          id: "t2",
          name: "exec",
          target: "coreblow --help",
          status: "pending_approval",
          durationMs: 300,
        },
      }),
      80,
    );
    expect(renderedPending).toContain("! exec");
    expect(renderedPending).toContain("[approval required]");
    expect(renderedPending).not.toContain("✓ exec");
  });

  it("keeps docs/reference/templates/HEARTBEAT.md effectively empty so fresh workspaces skip idle heartbeat runs", () => {
    const templatePath = path.resolve(import.meta.dirname, "../../../docs/reference/templates/HEARTBEAT.md");
    const content = fs.readFileSync(templatePath, "utf8");
    expect(isHeartbeatContentEffectivelyEmpty(content)).toBe(true);
  });
});
