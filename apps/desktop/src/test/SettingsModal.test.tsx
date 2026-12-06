import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SettingsModal, type SettingsModalProps } from "../components/SettingsModal";
import { gatewayClient } from "../services/gateway-client";
import { storageService, DEFAULT_PREFERENCES } from "../services/storage";
import type { CuratedMemoryFile } from "../types/gateway";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const setTextareaValue = (textarea: HTMLTextAreaElement, value: string) => {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  nativeSetter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.dispatchEvent(new Event("change", { bubbles: true }));
};

const setInputValue = (input: HTMLInputElement, value: string) => {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
};

const setSelectValue = (select: HTMLSelectElement, value: string) => {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLSelectElement.prototype,
    "value",
  )?.set;
  nativeSetter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
};

describe("SettingsModal Component", () => {
  let container: HTMLDivElement;
  let root: Root;

  const createProps = (overrides?: Partial<SettingsModalProps>): SettingsModalProps => ({
    open: true,
    onClose: vi.fn(),
    preferences: { ...DEFAULT_PREFERENCES },
    onUpdatePreferences: vi.fn(),
    ...overrides,
  });

  beforeEach(() => {
    localStorage.clear();
    storageService.resetCache();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it("returns null when open is false", () => {
    act(() => {
      root.render(<SettingsModal {...createProps({ open: false })} />);
    });
    expect(container.innerHTML).toBe("");
  });

  it("renders all 10 root categories in the left sidebar when open is true", () => {
    act(() => {
      root.render(<SettingsModal {...createProps()} />);
    });

    const text = container.textContent || "";
    expect(text).toContain("General");
    expect(text).toContain("Models");
    expect(text).toContain("Memory & Context");
    expect(text).toContain("Workspace & Browser");
    expect(text).toContain("Safety & Permissions");
    expect(text).toContain("Channels");
    expect(text).toContain("Skills & Tool Keys");
    expect(text).toContain("Gateways");
    expect(text).toContain("Automations");
    expect(text).toContain("About");
  });

  it("toggles Models accordion and switches sub-views updating breadcrumbs", () => {
    act(() => {
      root.render(<SettingsModal {...createProps({ initialSection: "models:main" })} />);
    });

    expect(container.textContent).toContain("Settings");
    expect(container.textContent).toContain("Models");
    expect(container.textContent).toContain("Main & Reasoning");

    // Click "Fallback & Pools"
    const fallbackButton = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Fallback & Pools"),
    );
    expect(fallbackButton).toBeDefined();

    act(() => {
      fallbackButton?.click();
    });

    expect(container.textContent).toContain("Fallback & Pools");
    expect(container.textContent).toContain("DAYBREAK PROVIDER FALLBACK CHAIN");

    // Click "Auxiliary & Subagents"
    const subagentsButton = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Auxiliary & Subagents"),
    );
    expect(subagentsButton).toBeDefined();

    act(() => {
      subagentsButton?.click();
    });

    expect(container.textContent).toContain("Auxiliary & Subagents");
    expect(container.textContent).toContain("SUBAGENT DELEGATION LIMITS");
  });

  it("toggles Gateways accordion and switches sub-views updating breadcrumbs", () => {
    act(() => {
      root.render(<SettingsModal {...createProps({ initialSection: "remotes:primary" })} />);
    });

    expect(container.textContent).toContain("Settings");
    expect(container.textContent).toContain("Gateways");
    expect(container.textContent).toContain("Primary gateway");
    expect(container.textContent).toContain("PRIMARY GATEWAY CONNECTION");

    // Click "Saved nodes"
    const savedNodesButton = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Saved nodes"),
    );
    expect(savedNodesButton).toBeDefined();

    act(() => {
      savedNodesButton?.click();
    });

    expect(container.textContent).toContain("Saved nodes");
    expect(container.textContent).toContain("ALWAYS-ON REMOTE NODES");
    expect(container.textContent).toContain("ADD REMOTE NODE");
  });

  it("updates preferences when selecting each Connection Mode card and reveals contextual SSH inputs", () => {
    const onUpdatePreferences = vi.fn();
    act(() => {
      root.render(
        <SettingsModal
          {...createProps({
            initialSection: "remotes:primary",
            onUpdatePreferences,
          })}
        />,
      );
    });

    // 1. Click "Remote gateway"
    const remoteCard = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Remote gateway"),
    );
    expect(remoteCard).toBeDefined();
    act(() => {
      remoteCard?.click();
    });
    expect(onUpdatePreferences).toHaveBeenCalledWith({ connectionMode: "remote" });

    // 2. Click "Connect via SSH"
    const sshCard = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Connect via SSH"),
    );
    expect(sshCard).toBeDefined();
    act(() => {
      sshCard?.click();
    });
    expect(onUpdatePreferences).toHaveBeenCalledWith({ connectionMode: "ssh" });

    // Verify contextual SSH inputs are visible
    expect(container.textContent).toContain("SSH Tunnel Parameters");
    expect(container.textContent).toContain("SSH Host");
    expect(container.textContent).toContain("SSH Username");
    expect(container.textContent).toContain("Tunnel Command Preview");

    // 3. Click "Local gateway"
    const localCard = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Local gateway"),
    );
    expect(localCard).toBeDefined();
    act(() => {
      localCard?.click();
    });
    expect(onUpdatePreferences).toHaveBeenCalledWith({ connectionMode: "local" });
  });

  it("OS keychain encryption toggle defaults to enabled and updates preferences", () => {
    const onUpdatePreferences = vi.fn();
    act(() => {
      root.render(
        <SettingsModal
          {...createProps({
            initialSection: "remotes:primary",
            preferences: { ...DEFAULT_PREFERENCES, encryptSecretsWithKeychain: true },
            onUpdatePreferences,
          })}
        />,
      );
    });

    expect(container.textContent).toContain("Encrypt saved secrets with the OS keychain");

    // Find the toggle button in the Security & Diagnostics section
    const toggleButton = container.querySelector(
      'button[role="switch"]',
    ) as HTMLButtonElement | null;
    expect(toggleButton).not.toBeNull();

    act(() => {
      toggleButton?.click();
    });

    expect(onUpdatePreferences).toHaveBeenCalledWith({
      encryptSecretsWithKeychain: false,
    });
  });

  it("invokes window.coreblowDesktop.diagnostics.openLogs when clicking Open logs button", async () => {
    const openLogsMock = vi.fn().mockResolvedValue({ ok: true, path: "/mock/logs/desktop.log" });
    (window as any).coreblowDesktop = {
      diagnostics: { openLogs: openLogsMock },
    };

    act(() => {
      root.render(
        <SettingsModal
          {...createProps({
            initialSection: "remotes:primary",
          })}
        />,
      );
    });

    const openLogsBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Open logs"),
    );
    expect(openLogsBtn).toBeDefined();

    await act(async () => {
      openLogsBtn?.click();
    });

    expect(openLogsMock).toHaveBeenCalled();
    delete (window as any).coreblowDesktop;
  });

  it("filters settings through instant search index and jumps to target section", () => {
    act(() => {
      root.render(<SettingsModal {...createProps()} />);
    });

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[placeholder*="Search settings"]',
    );
    expect(searchInput).not.toBeNull();

    act(() => {
      if (searchInput) {
        setInputValue(searchInput, "Tavily");
      }
    });

    // Should display search results matching keyword "tavily"
    expect(container.textContent).toContain("External Tool API Keys");

    // Clicking the search result switches section to "skills" (Skills & Tool Keys)
    const resultItem = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("External Tool API Keys"),
    );
    expect(resultItem).toBeDefined();

    act(() => {
      resultItem?.click();
    });

    expect(container.textContent).toContain("EXTERNAL TOOL API KEYS");
  });

  it("invokes onUpdatePreferences when modifying Tier 1 preference controls", () => {
    const onUpdatePreferences = vi.fn();
    act(() => {
      root.render(
        <SettingsModal
          {...createProps({
            initialSection: "memory",
            onUpdatePreferences,
          })}
        />,
      );
    });

    // Change memory backend
    const memoryBackendSelect = container.querySelector<HTMLSelectElement>("select");
    expect(memoryBackendSelect).not.toBeNull();

    act(() => {
      if (memoryBackendSelect) {
        setSelectValue(memoryBackendSelect, "qmd");
      }
    });

    expect(onUpdatePreferences).toHaveBeenCalledWith(
      expect.objectContaining({ memoryBackend: "qmd" }),
    );
  });

  it("handles Escape key to clear search or close modal", () => {
    const onClose = vi.fn();
    act(() => {
      root.render(<SettingsModal {...createProps({ onClose })} />);
    });

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[placeholder*="Search settings"]',
    );
    expect(searchInput).not.toBeNull();

    // Type search query
    act(() => {
      if (searchInput) {
        setInputValue(searchInput, "Safety");
      }
    });

    // Press Escape -> clears search query, does not close modal yet
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Press Escape again -> closes modal
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("renders Curated Memory Files (USER.md, MEMORY.md, CONSTRAINTS.md) and saves edits", async () => {
    const mockFiles: CuratedMemoryFile[] = [
      {
        id: "user",
        filename: "USER.md",
        path: "~/.coreblow/memory/users/default/USER.md",
        content: "# User Profile\n- Dark mode",
        charCount: 26,
        charLimit: 1375,
        updatedAt: new Date().toISOString(),
      },
      {
        id: "memory",
        filename: "MEMORY.md",
        path: "~/.coreblow/memory/workspaces/default/MEMORY.md",
        content: "# Workspace Memory\n- TypeScript",
        charCount: 31,
        charLimit: 2200,
        updatedAt: new Date().toISOString(),
      },
      {
        id: "constraints",
        filename: "CONSTRAINTS.md",
        path: "~/.coreblow/memory/workspaces/default/CONSTRAINTS.md",
        content: "# Invariants\n- No any",
        charCount: 21,
        charLimit: 1500,
        updatedAt: new Date().toISOString(),
      },
    ];

    const getFilesSpy = vi.spyOn(gatewayClient, "getMemoryFiles").mockResolvedValue(mockFiles);
    const saveFileSpy = vi.spyOn(gatewayClient, "saveMemoryFile").mockResolvedValue({
      ok: true,
      file: {
        id: "user",
        filename: "USER.md",
        path: "~/.coreblow/memory/users/default/USER.md",
        content: "# User Profile\n- Dark mode\n- Sovereign Teal",
        charCount: 43,
        charLimit: 1375,
        updatedAt: new Date().toISOString(),
      },
    });

    await act(async () => {
      root.render(<SettingsModal {...createProps({ initialSection: "memory" })} />);
    });

    expect(getFilesSpy).toHaveBeenCalled();
    const text = container.textContent || "";
    expect(text).toContain("CURATED MEMORY FILES (MARKDOWN)");
    expect(text).toContain("USER.md");
    expect(text).toContain("MEMORY.md");
    expect(text).toContain("CONSTRAINTS.md");

    // Verify all 3 textareas exist simultaneously for the 3 stacked cards
    const textareas = container.querySelectorAll<HTMLTextAreaElement>("textarea");
    expect(textareas.length).toBe(3);

    const userTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit USER.md"]',
    );
    const memoryTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit MEMORY.md"]',
    );
    const constraintsTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit CONSTRAINTS.md"]',
    );

    expect(userTextarea).not.toBeNull();
    expect(memoryTextarea).not.toBeNull();
    expect(constraintsTextarea).not.toBeNull();

    expect(userTextarea?.value).toBe("# User Profile\n- Dark mode");
    expect(memoryTextarea?.value).toBe("# Workspace Memory\n- TypeScript");
    expect(constraintsTextarea?.value).toBe("# Invariants\n- No any");
    expect(text).toContain("26 / 1375 chars");

    // Edit USER.md textarea
    act(() => {
      if (userTextarea) {
        setTextareaValue(userTextarea, "# User Profile\n- Dark mode\n- Sovereign Teal");
      }
    });

    // Check live char count updated for USER.md while memory textarea is unchanged
    expect(container.textContent).toContain("43 / 1375 chars");
    expect(memoryTextarea?.value).toBe("# Workspace Memory\n- TypeScript");

    // Click Save on the USER.md card
    const userCard = userTextarea?.parentElement;
    const saveButton = Array.from(userCard?.querySelectorAll("button") || []).find(
      (b) => b.textContent?.trim() === "Save",
    );
    expect(saveButton).toBeDefined();

    await act(async () => {
      saveButton?.click();
    });

    expect(saveFileSpy).toHaveBeenCalledWith(
      "user",
      "# User Profile\n- Dark mode\n- Sovereign Teal",
    );
  });

  describe("StorageService Export and Import", () => {
    it("exports preferences as JSON and strips all sensitive keys", () => {
      storageService.savePreferences({
        userName: "Operator",
        anthropicApiKey: "sk-ant-secret-key-12345", // pragma: allowlist secret
        tavilyApiKey: "tvly-secret-key-67890", // pragma: allowlist secret
        memoryBackend: "builtin",
      });

      const exportedJson = storageService.exportPreferencesJson();
      expect(exportedJson).toContain('"userName": "Operator"');
      expect(exportedJson).toContain('"memoryBackend": "builtin"');
      expect(exportedJson).not.toContain("sk-ant-secret-key-12345");
      expect(exportedJson).not.toContain("tvly-secret-key-67890");
      expect(exportedJson).not.toContain("anthropicApiKey");
      expect(exportedJson).not.toContain("tavilyApiKey");
    });

    it("imports preferences JSON, strips sensitive keys, and updates preferences", () => {
      const payload = JSON.stringify({
        userName: "New Operator",
        browserMode: "headless",
        tavilyApiKey: "should-be-stripped", // pragma: allowlist secret
      });

      const result = storageService.importPreferencesJson(payload);
      expect(result.ok).toBe(true);
      expect(result.preferences?.userName).toBe("New Operator");
      expect(result.preferences?.browserMode).toBe("headless");

      const saved = storageService.getPreferences();
      expect(saved.userName).toBe("New Operator");
      expect(saved.browserMode).toBe("headless");
      expect((saved as any).tavilyApiKey).toBeUndefined();
    });

    it("returns error for invalid JSON on import", () => {
      const result = storageService.importPreferencesJson("not-a-json");
      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("Prioritas 3A & 3B: Gateway Channels & Runtime Config Sync", () => {
    it("loads channels from Gateway and syncs toggle via configureChannel", async () => {
      const listChannelsSpy = vi.spyOn(gatewayClient, "listChannels").mockResolvedValue({
        ok: true,
        channels: [
          {
            platform: "telegram",
            name: "Telegram",
            desc: "Telegram bot",
            tokenLabel: "Bot Token",
            enabled: false,
            token: "",
            status: "unconfigured",
          },
        ],
      });
      const listPairingSpy = vi
        .spyOn(gatewayClient, "listPairingState")
        .mockResolvedValue({ ok: true, pending: [], approved: [] });
      const configureSpy = vi
        .spyOn(gatewayClient, "configureChannel")
        .mockResolvedValue({ ok: true, channel: { platform: "telegram", enabled: true } });

      await act(async () => {
        root.render(<SettingsModal {...createProps({ initialSection: "channels" })} />);
      });

      expect(listChannelsSpy).toHaveBeenCalled();
      expect(listPairingSpy).toHaveBeenCalled();
      expect(container.textContent).toContain("MESSAGING CHANNELS (SYNCED WITH COREBLOW.JSON)");

      const toggleBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle Telegram channel"]',
      );
      expect(toggleBtn).not.toBeNull();

      await act(async () => {
        toggleBtn?.click();
      });

      expect(configureSpy).toHaveBeenCalledWith("telegram", { enabled: true });
    });

    it("hydrates Gateway config baseHash and patches runtime memory backend", async () => {
      const getCfgSpy = vi.spyOn(gatewayClient, "getGatewayConfig").mockResolvedValue({
        ok: true,
        hash: "hash-v1",
        config: { memory: { backend: "builtin" } },
      });
      const patchCfgSpy = vi.spyOn(gatewayClient, "patchGatewayConfig").mockResolvedValue({
        ok: true,
        hash: "hash-v2",
        config: { memory: { backend: "qmd" } },
      });
      vi.spyOn(gatewayClient, "getMemoryFiles").mockResolvedValue([]);

      await act(async () => {
        root.render(<SettingsModal {...createProps({ initialSection: "memory" })} />);
      });

      expect(getCfgSpy).toHaveBeenCalled();

      const memorySelect = container.querySelector<HTMLSelectElement>("select");
      expect(memorySelect).not.toBeNull();

      await act(async () => {
        if (memorySelect) {
          setSelectValue(memorySelect, "qmd");
        }
      });

      expect(patchCfgSpy).toHaveBeenCalledWith({ memory: { backend: "qmd" } }, "hash-v1");
    });

    it("fetches latest baseHash before patching when unhydrated and retries once on 409 conflict", async () => {
      const getCfgSpy = vi
        .spyOn(gatewayClient, "getGatewayConfig")
        .mockResolvedValueOnce({ ok: false, error: "warming up" })
        .mockResolvedValueOnce({
          ok: true,
          hash: "hash-hydrated",
          config: { memory: { backend: "builtin" } },
        });
      const patchCfgSpy = vi
        .spyOn(gatewayClient, "patchGatewayConfig")
        .mockResolvedValueOnce({
          ok: false,
          conflict: true,
          hash: "hash-latest",
          error: "config changed since last load; reload and retry",
        })
        .mockResolvedValueOnce({
          ok: true,
          hash: "hash-final",
          config: { memory: { backend: "qmd" } },
        });
      vi.spyOn(gatewayClient, "getMemoryFiles").mockResolvedValue([]);

      await act(async () => {
        root.render(<SettingsModal {...createProps({ initialSection: "memory" })} />);
      });

      const memorySelect = container.querySelector<HTMLSelectElement>("select");
      expect(memorySelect).not.toBeNull();

      await act(async () => {
        if (memorySelect) {
          setSelectValue(memorySelect, "qmd");
        }
      });

      expect(getCfgSpy).toHaveBeenCalledTimes(2);
      expect(patchCfgSpy).toHaveBeenNthCalledWith(
        1,
        { memory: { backend: "qmd" } },
        "hash-hydrated",
      );
      expect(patchCfgSpy).toHaveBeenNthCalledWith(2, { memory: { backend: "qmd" } }, "hash-latest");
    });

    it("surfaces runtimeSyncStatus visibly on both sync success and sync error", async () => {
      vi.spyOn(gatewayClient, "getGatewayConfig").mockResolvedValue({
        ok: true,
        hash: "hash-v1",
        config: { memory: { backend: "builtin" } },
      });
      vi.spyOn(gatewayClient, "getMemoryFiles").mockResolvedValue([]);
      const patchCfgSpy = vi
        .spyOn(gatewayClient, "patchGatewayConfig")
        .mockResolvedValueOnce({
          ok: true,
          hash: "hash-v2",
          config: { memory: { backend: "qmd" } },
        })
        .mockResolvedValueOnce({
          ok: false,
          error: "permission denied",
        });

      await act(async () => {
        root.render(<SettingsModal {...createProps({ initialSection: "memory" })} />);
      });

      const memorySelect = container.querySelector<HTMLSelectElement>("select");
      expect(memorySelect).not.toBeNull();

      await act(async () => {
        if (memorySelect) setSelectValue(memorySelect, "qmd");
      });

      const successBanner = container.querySelector('[data-testid="runtime-sync-status"]');
      expect(successBanner?.textContent).toContain("Synced memory backend to coreblow.json");

      await act(async () => {
        if (memorySelect) setSelectValue(memorySelect, "builtin");
      });

      const errorBanner = container.querySelector('[data-testid="runtime-sync-status"]');
      expect(errorBanner?.textContent).toContain("Sync skipped: permission denied");
      expect(patchCfgSpy).toHaveBeenCalledTimes(2);
    });

    it("probes localhost:19496 and shows SSH tunnel command guidance without calling local ensure in SSH mode", async () => {
      vi.spyOn(gatewayClient, "listNodes").mockResolvedValue([]);
      const ensureMock = vi.fn().mockResolvedValue(true);
      (window as any).coreblowDesktop = {
        gateway: { ensure: ensureMock },
      };
      const healthSpy = vi
        .spyOn(gatewayClient, "health")
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      await act(async () => {
        root.render(
          <SettingsModal
            {...createProps({
              initialSection: "remotes:primary",
              preferences: {
                ...DEFAULT_PREFERENCES,
                connectionMode: "ssh",
                sshTunnelHost: "vps.example.net",
                sshTunnelUser: "operator",
                sshTunnelPort: 2222,
                sshTunnelRemotePort: 19496,
              },
            })}
          />,
        );
      });

      const reconnectBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Save and reconnect"),
      );
      expect(reconnectBtn).toBeDefined();

      // 1. Tunnel unreachable -> does not start local daemon, instructs user with SSH command
      await act(async () => {
        reconnectBtn?.click();
      });

      expect(ensureMock).not.toHaveBeenCalled();
      expect(healthSpy).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("localhost:19496 is unreachable");
      expect(container.textContent).toContain(
        "ssh -N -L 19496:127.0.0.1:19496 operator@vps.example.net -p 2222",
      );

      // 2. Tunnel reachable -> reports connected via SSH tunnel
      await act(async () => {
        reconnectBtn?.click();
      });
      expect(ensureMock).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Connected via SSH tunnel at localhost:19496");
      delete (window as any).coreblowDesktop;
    });

    it("defaults permissionMode to Workspace and applies 1-Click Security Presets in permissions view", async () => {
      expect(DEFAULT_PREFERENCES.permissionMode).toBe("Workspace");
      expect(DEFAULT_PREFERENCES.guardrailsPolicy).toBe("coding-safe");

      const getStatusSpy = vi.spyOn(gatewayClient, "getSecurityStatus").mockResolvedValue({
        ok: true,
        sandbox: {
          available: true,
          engine: "seatbelt",
          details: "Apple Seatbelt (sandbox-exec) active",
        },
        defaultProfile: "Workspace",
      });
      vi.spyOn(gatewayClient, "getGatewayConfig").mockResolvedValue({ ok: false });

      const onUpdatePreferences = vi.fn();
      await act(async () => {
        root.render(
          <SettingsModal
            {...createProps({
              initialSection: "permissions",
              onUpdatePreferences,
            })}
          />,
        );
      });

      expect(getStatusSpy).toHaveBeenCalled();
      const badge = container.querySelector('[data-testid="os-sandbox-status-badge"]');
      expect(badge?.textContent).toContain("Apple Seatbelt (sandbox-exec) active");

      const strictPresetBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="preset-public-strict"]',
      );
      expect(strictPresetBtn).not.toBeNull();
      act(() => {
        strictPresetBtn?.click();
      });

      expect(onUpdatePreferences).toHaveBeenCalledWith({
        permissionMode: "Guarded",
        guardrailsPolicy: "standard",
        piiMaskingEnabled: true,
        secretRedactionEnabled: true,
        checkpointSnapshotLimit: 30,
      });
    });
  });
});
