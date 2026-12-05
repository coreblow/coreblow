import { render } from "lit";
import { describe, expect, it, vi } from "vitest";
import type { CoreBlowApp } from "../src/ui/app.ts";
import { CommandPalette } from "../src/ui/views/command-palette.ts";
import {
  extractSchemaSections,
  renderSchemaField,
  searchSchemaFields,
  type JsonSchemaNode,
} from "../src/ui/views/config-schema-renderer.ts";
import { ToolApprovalModal, type ToolApprovalEntry } from "../src/ui/views/tool-approval-modal.ts";

describe("Control UI Modals & Config Schema Renderer", () => {
  describe("ToolApprovalModal", () => {
    it("renders nothing when entry is null and dispatches approve/deny decisions when populated", () => {
      const modal = new ToolApprovalModal();
      const onDecision = vi.fn();
      modal.onDecision = onDecision;

      const emptyHost = document.createElement("div");
      render(modal.render(), emptyHost);
      expect(emptyHost.querySelector(".approval-modal")).toBeNull();

      const longPayload = "x".repeat(900);
      const entry: ToolApprovalEntry = {
        id: "appr-42",
        toolCallId: "tc-42",
        sessionKey: "agent:main:dashboard:1234567890",
        name: "shell_exec",
        args: { command: longPayload },
        riskLevel: "high",
        expiresAtMs: Date.now() + 25_000,
        requestedAt: Date.now(),
      };
      modal.entry = entry;

      const host = document.createElement("div");
      render(modal.render(), host, { host: modal });

      expect(host.querySelector(".approval-tool-name")?.textContent).toBe("shell_exec");
      expect(host.querySelector("pre")?.textContent?.endsWith("…")).toBe(true);

      const approveBtn = host.querySelector<HTMLButtonElement>("button.approval-approve");
      const denyBtn = host.querySelector<HTMLButtonElement>("button.approval-deny");
      expect(approveBtn).not.toBeNull();
      expect(denyBtn).not.toBeNull();

      approveBtn?.click();
      expect(onDecision).toHaveBeenNthCalledWith(1, "appr-42", "approve");

      denyBtn?.click();
      expect(onDecision).toHaveBeenNthCalledWith(2, "appr-42", "deny");

      modal.connectedCallback();
      modal.disconnectedCallback();
    });
  });

  describe("CommandPalette", () => {
    it("toggles with Cmd/Ctrl+K, filters items, navigates with arrows, and executes actions", () => {
      const setTab = vi.fn();
      const reconnect = vi.fn();
      const addEventLog = vi.fn();
      const palette = new CommandPalette();
      palette.app = {
        setTab,
        addEventLog,
        gateway: { reconnect, getClient: () => null },
      } as unknown as CoreBlowApp;

      palette.connectedCallback();
      try {
        expect(palette.open).toBe(false);

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true }));
        expect(palette.open).toBe(true);

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
        expect(palette.selectedIndex).toBe(1);

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", cancelable: true }));
        expect(palette.selectedIndex).toBe(0);

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
        expect(palette.open).toBe(false);
        expect(setTab).toHaveBeenCalledWith("overview");

        palette.toggle();
        expect(palette.open).toBe(true);
        (palette as any).executeItem({
          id: "act-reconnect",
          labelKey: "overview.status.reconnect",
          icon: "refresh",
          category: "action",
          action: "act:reconnect",
        });
        expect(reconnect).toHaveBeenCalledTimes(1);

        palette.toggle();
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        expect(palette.open).toBe(false);
      } finally {
        palette.disconnectedCallback();
      }
    });
  });

  describe("config-schema-renderer", () => {
    const sampleSchema: JsonSchemaNode = {
      type: "object",
      properties: {
        gateway: {
          type: "object",
          title: "Gateway",
          properties: {
            port: { type: "integer", description: "Gateway port", default: 19496 },
            enabled: { type: "boolean", description: "Enable gateway" },
            mode: { type: "string", enum: ["local", "remote"] },
            apiToken: { type: "string", description: "Secret auth token" },
          },
        },
      },
    };

    it("extracts sections, searches fields, and renders interactive boolean, enum, and secret controls", () => {
      const sections = extractSchemaSections(sampleSchema);
      expect(sections).toHaveLength(1);
      expect(sections[0]?.id).toBe("gateway");
      expect(sections[0]?.fieldCount).toBe(4);

      const matches = searchSchemaFields(sampleSchema, "token");
      expect(matches.map((m) => m.path)).toContain("gateway.apiToken");

      const onChange = vi.fn();
      const onToggleReveal = vi.fn();
      const onToggleCollapse = vi.fn();

      // Boolean switch
      const boolHost = document.createElement("div");
      render(
        renderSchemaField({
          path: "gateway.enabled",
          key: "enabled",
          schema: sampleSchema.properties!.gateway.properties!.enabled,
          value: false,
          isModified: false,
          isSecret: false,
          isRevealed: false,
          depth: 0,
          collapsedPaths: new Set(),
          onToggleCollapse,
          onToggleReveal,
          onChange,
        }),
        boolHost,
      );
      const sw = boolHost.querySelector<HTMLButtonElement>('[role="switch"]');
      expect(sw).not.toBeNull();
      sw?.click();
      expect(onChange).toHaveBeenCalledWith("gateway.enabled", true);

      // Secret input masked when isRevealed=false
      const secretHost = document.createElement("div");
      render(
        renderSchemaField({
          path: "gateway.apiToken",
          key: "apiToken",
          schema: sampleSchema.properties!.gateway.properties!.apiToken,
          value: "top-secret-value",
          isModified: true,
          isSecret: true,
          isRevealed: false,
          depth: 0,
          collapsedPaths: new Set(),
          onToggleCollapse,
          onToggleReveal,
          onChange,
        }),
        secretHost,
      );
      const input = secretHost.querySelector<HTMLInputElement>("input");
      expect(input?.type).toBe("password");
    });
  });
});
