import React, { useState, useEffect, useRef, useCallback } from "react";
import type { UpdateStatus } from "../electron/preload";
import {
  AgentEditorModal,
  NewSectionModal,
  NewGroupChatModal,
  ManageGroupsModal,
} from "./components/AgentModals";
import { CommandPalette } from "./components/CommandPalette";
import { ConversationArea } from "./components/ConversationArea";
import { FirstRunSetup } from "./components/FirstRunSetup";
import { InspectorDrawer } from "./components/InspectorDrawer";
import { Layout } from "./components/Layout";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { StatusBar } from "./components/StatusBar";
import { Topbar } from "./components/Topbar";
import { UpdateBanner } from "./components/UpdateBanner";
import { gatewayClient, GATEWAY_BASE_URL } from "./services/gateway-client";
import { storageService } from "./services/storage";
import type {
  ActiveProjectState,
  AgentGroup,
  AgentSection,
  ChatMessage,
  ChatThread,
  DesktopAgent,
  ModelTier,
  PermissionMode,
  RemoteNodeConfig,
  ToolExecutionStep,
} from "./types/gateway";

const AGENTS_STORAGE_KEY = "coreblow_desktop_agents_v1";
const SECTIONS_STORAGE_KEY = "coreblow_desktop_agent_sections_v1";
const GROUPS_STORAGE_KEY = "coreblow_desktop_agent_groups_v1";

const DEFAULT_AGENT: DesktopAgent = {
  id: "agent_coreblow",
  name: "CoreBlow",
  tagline: "Say something to get started.",
  accentColor: "#2DD4BF",
  updatedAt: Date.now(),
  messages: [],
};

function loadStoredAgents(): DesktopAgent[] {
  try {
    const raw = localStorage.getItem(AGENTS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DesktopAgent[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {}
  return [DEFAULT_AGENT];
}

function loadStoredSections(): AgentSection[] {
  try {
    const raw = localStorage.getItem(SECTIONS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as AgentSection[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

function loadStoredGroups(): AgentGroup[] {
  try {
    const raw = localStorage.getItem(GROUPS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as AgentGroup[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

export const App: React.FC = () => {
  // Storage & State Initialization
  const [threads, setThreads] = useState<ChatThread[]>(() => storageService.getThreads());
  const [activeThreadId, setActiveThreadId] = useState<string | null>(() =>
    storageService.getActiveThreadId(),
  );
  const [sidebarMode, setSidebarMode] = useState<"sessions" | "agent">("sessions");
  const [agents, setAgents] = useState<DesktopAgent[]>(() => loadStoredAgents());
  const [activeAgentId, setActiveAgentId] = useState<string>(
    () => loadStoredAgents()[0]?.id || "agent_coreblow",
  );
  const [agentSections, setAgentSections] = useState<AgentSection[]>(() => loadStoredSections());
  const [agentGroups, setAgentGroups] = useState<AgentGroup[]>(() => loadStoredGroups());

  // Agent Modals State
  const [editorModalOpen, setEditorModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<DesktopAgent | null>(null);
  const [newSectionModalOpen, setNewSectionModalOpen] = useState(false);
  const [newGroupChatModalOpen, setNewGroupChatModalOpen] = useState(false);
  const [manageGroupsModalOpen, setManageGroupsModalOpen] = useState(false);
  const [manageGroupsAgent, setManageGroupsAgent] = useState<DesktopAgent | null>(null);
  const [preferences, setPreferences] = useState(() => {
    const p = storageService.getPreferences();
    return {
      ...p,
      inspectorOpen: false,
    };
  });
  const [project, setProject] = useState<ActiveProjectState>(() => storageService.getProject());

  const [prompt, setPrompt] = useState("");
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<any>(undefined);
  const [gatewayHealthy, setGatewayHealthy] = useState(true);
  const [showSetupWizard, setShowSetupWizard] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  // Always-On 24/7 Remote Nodes state
  const [nodes, setNodes] = useState<RemoteNodeConfig[]>([
    {
      id: "local",
      name: "Local Gateway",
      url: GATEWAY_BASE_URL,
      kind: "local",
      enabled: true,
      healthy: true,
      latencyMs: 1,
    },
  ]);
  const [activeNodeId, setActiveNodeId] = useState<string>(() => {
    try {
      return localStorage.getItem("coreblow_active_node_id") || "local";
    } catch {
      return "local";
    }
  });
  const [isSyncingSessions, setIsSyncingSessions] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);

  // Live Voice Mode state
  const [autoSpeak, setAutoSpeak] = useState<boolean>(() => {
    try {
      return localStorage.getItem("coreblow_auto_speak") === "true";
    } catch {
      return false;
    }
  });
  const [isSpeaking, setIsSpeaking] = useState(false);

  // Active Model, Agent Teamwork, and Execution Mode
  const [activeModel, setActiveModel] = useState<string>(
    preferences.activeModel || "Auto (DecisionRouter)",
  );
  const [agentTeamwork, setAgentTeamwork] = useState<boolean>(() => {
    try {
      const stored = localStorage.getItem("coreblow_agent_teamwork");
      if (stored !== null) return stored === "true";
      return preferences.agentTeamwork ?? false;
    } catch {
      return false;
    }
  });
  const [executionMode, setExecutionMode] = useState<"standard" | "autonomous" | "warroom">(
    preferences.executionMode || "standard",
  );
  const [estopPaused, setEstopPaused] = useState(false);

  useEffect(() => {
    // 1. Initialize OS Keychain Vault and transparently decrypt secrets
    storageService.initVault().then((decrypted) => {
      setPreferences((prev) => ({
        ...prev,
        ...decrypted,
        inspectorOpen: prev.inspectorOpen,
      }));
    });

    // 2. Hydrate local Gateway auth token via Electron IPC, then load initial E-Stop state
    gatewayClient
      .hydrateLocalAuthToken()
      .catch(() => undefined)
      .then(() => gatewayClient.getEstopState())
      .then((state) => {
        setEstopPaused(state.paused);
      });
  }, []);

  const switchOrLoadSession = useCallback(async (sessionId: string) => {
    if (!sessionId) return;
    setActiveThreadId(sessionId);
    setThreads((curr) => {
      if (!curr.some((t) => t.id === sessionId)) {
        return [
          {
            id: sessionId,
            title: `Session ${sessionId.slice(0, 8)}`,
            messages: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
            executionProfile: preferences.permissionMode,
            model: preferences.modelTier,
          },
          ...curr,
        ];
      }
      return curr;
    });

    try {
      const remote = await gatewayClient.getSession(sessionId);
      if (remote) {
        setThreads((curr) => {
          const exists = curr.some((t) => t.id === remote.id);
          if (exists) {
            return curr.map((t) => (t.id === remote.id ? remote : t));
          }
          return [remote, ...curr];
        });
      }
    } catch {}
  }, []);

  // Listen for CLI session handoff (initial or warm second-instance)
  useEffect(() => {
    if (window.coreblowDesktop?.session) {
      window.coreblowDesktop.session.getInitialSessionId().then((initialId) => {
        if (initialId) {
          switchOrLoadSession(initialId);
        }
      });
      const unsubscribe = window.coreblowDesktop.session.onHandoff((handedId) => {
        if (handedId) {
          switchOrLoadSession(handedId);
        }
      });
      return () => {
        unsubscribe();
      };
    }
  }, [switchOrLoadSession]);

  const handleToggleEstop = async () => {
    const next = !estopPaused;
    const res = await gatewayClient.setEstopPaused(
      next,
      next ? "Paused via Desktop UI" : undefined,
    );
    setEstopPaused(res.paused);
  };

  const handleToggleAgentTeamwork = (enabled: boolean) => {
    setAgentTeamwork(enabled);
    setPreferences((p) => ({ ...p, agentTeamwork: enabled }));
    try {
      localStorage.setItem("coreblow_agent_teamwork", String(enabled));
    } catch {}
  };

  const handleChangeExecutionMode = (mode: "standard" | "autonomous" | "warroom") => {
    setExecutionMode(mode);
    setPreferences((p) => ({ ...p, executionMode: mode }));
    if (mode === "warroom") {
      handleToggleAgentTeamwork(true);
    }
  };

  const handleChangeActiveModel = (model: string) => {
    setActiveModel(model);
    setPreferences((p) => ({ ...p, activeModel: model }));
  };

  const handleSelectWorkspace = async () => {
    if (window.coreblowDesktop?.dialog?.selectDirectory) {
      const newPath = await window.coreblowDesktop.dialog.selectDirectory();
      if (newPath) {
        const name = newPath.split("/").pop() || newPath;
        setProject((p) => ({ ...p, path: newPath, name }));
      }
    } else {
      const fallbackPaths = ["~/coreblow", "~/workspaces/agent-suite", "~/dev/sovereign-kernel"];
      const nextIdx = (fallbackPaths.indexOf(project.path) + 1) % fallbackPaths.length;
      const newPath = fallbackPaths[nextIdx];
      const name = newPath.split("/").pop() || newPath;
      setProject((p) => ({ ...p, path: newPath, name }));
    }
  };

  const abortControllerRef = useRef<AbortController | null>(null);

  // Active Thread & Active Agent
  const activeThread = threads.find((t) => t.id === activeThreadId) || null;
  const activeAgent = agents.find((a) => a.id === activeAgentId) || agents[0] || DEFAULT_AGENT;
  const messages =
    sidebarMode === "agent" ? activeAgent.messages : activeThread ? activeThread.messages : [];

  // Persist agents whenever they change
  useEffect(() => {
    try {
      localStorage.setItem(AGENTS_STORAGE_KEY, JSON.stringify(agents));
    } catch {}
  }, [agents]);

  // Persist agent sections whenever they change
  useEffect(() => {
    try {
      localStorage.setItem(SECTIONS_STORAGE_KEY, JSON.stringify(agentSections));
    } catch {}
  }, [agentSections]);

  // Persist agent groups whenever they change
  useEffect(() => {
    try {
      localStorage.setItem(GROUPS_STORAGE_KEY, JSON.stringify(agentGroups));
    } catch {}
  }, [agentGroups]);

  const handleCreateAgent = (name: string) => {
    const palette = ["#2DD4BF", "#10B981", "#38BDF8", "#8B5CF6", "#F59E0B"];
    const newAgent: DesktopAgent = {
      id: `agent_${Date.now()}`,
      name,
      tagline: "Say something to get started.",
      accentColor: palette[agents.length % palette.length],
      updatedAt: Date.now(),
      messages: [],
    };
    setAgents((prev) => [...prev, newAgent]);
    setActiveAgentId(newAgent.id);
  };

  const handleSaveAgent = (data: {
    name: string;
    tagline: string;
    systemPrompt: string;
    defaultModel: string;
    accentColor: string;
    sectionId: string | null;
  }) => {
    if (editingAgent) {
      setAgents((prev) =>
        prev.map((a) =>
          a.id === editingAgent.id
            ? {
                ...a,
                ...data,
                updatedAt: Date.now(),
              }
            : a,
        ),
      );
    } else {
      const newAgent: DesktopAgent = {
        id: `agent_${Date.now()}`,
        name: data.name,
        tagline: data.tagline,
        systemPrompt: data.systemPrompt,
        defaultModel: data.defaultModel,
        accentColor: data.accentColor,
        sectionId: data.sectionId,
        updatedAt: Date.now(),
        messages: [],
      };
      setAgents((prev) => [...prev, newAgent]);
      setActiveAgentId(newAgent.id);
      setSidebarMode("agent");
    }
  };

  const handleDuplicateAgent = (agent: DesktopAgent) => {
    const dup: DesktopAgent = {
      ...agent,
      id: `agent_${Date.now()}`,
      name: `${agent.name} (Copy)`,
      updatedAt: Date.now(),
      messages: [],
      pinned: false,
    };
    setAgents((prev) => [...prev, dup]);
    setActiveAgentId(dup.id);
    setSidebarMode("agent");
  };

  const handleTogglePinAgent = (agent: DesktopAgent) => {
    setAgents((prev) => prev.map((a) => (a.id === agent.id ? { ...a, pinned: !a.pinned } : a)));
  };

  const handleToggleHideAgent = (agent: DesktopAgent) => {
    setAgents((prev) => prev.map((a) => (a.id === agent.id ? { ...a, hidden: !a.hidden } : a)));
  };

  const handleToggleAutoOpenScreen = (agent: DesktopAgent) => {
    setAgents((prev) =>
      prev.map((a) => (a.id === agent.id ? { ...a, autoOpenScreen: !a.autoOpenScreen } : a)),
    );
  };

  const handleOpenAgentChatInNewTab = (agent: DesktopAgent) => {
    setActiveAgentId(agent.id);
    setSidebarMode("agent");
  };

  const handleOpenScreen = (_agent: DesktopAgent) => {
    setPreferences((p) => ({ ...p, inspectorOpen: true, inspectorTab: "warroom" }));
  };

  const handleNewChatWithAgent = (agent: DesktopAgent) => {
    setAgents((prev) =>
      prev.map((a) => (a.id === agent.id ? { ...a, messages: [], updatedAt: Date.now() } : a)),
    );
    setActiveAgentId(agent.id);
    setSidebarMode("agent");
  };

  const handleOpenRecentSession = (agent: DesktopAgent) => {
    if (agent.lastSessionId && threads.some((t) => t.id === agent.lastSessionId)) {
      setActiveThreadId(agent.lastSessionId);
      setSidebarMode("sessions");
    } else if (threads.length > 0) {
      setActiveThreadId(threads[0].id);
      setSidebarMode("sessions");
    }
  };

  const handleMoveToSection = (agent: DesktopAgent, sectionId: string | null) => {
    setAgents((prev) => prev.map((a) => (a.id === agent.id ? { ...a, sectionId } : a)));
  };

  const handleCreateSection = (name: string) => {
    const newSection: AgentSection = {
      id: `section_${Date.now()}`,
      name,
      collapsed: false,
      createdAt: Date.now(),
    };
    setAgentSections((prev) => [...prev, newSection]);
  };

  const handleToggleSectionCollapse = (sectionId: string) => {
    setAgentSections((prev) =>
      prev.map((s) => (s.id === sectionId ? { ...s, collapsed: !s.collapsed } : s)),
    );
  };

  const handleCreateGroupChat = (name: string, selectedAgentIds: string[]) => {
    const newGroup: AgentGroup = {
      id: `group_${Date.now()}`,
      name,
      agentIds: selectedAgentIds,
      messages: [],
      updatedAt: Date.now(),
    };
    setAgentGroups((prev) => [...prev, newGroup]);
    setPreferences((p) => ({ ...p, inspectorOpen: true, inspectorTab: "warroom" }));
  };

  const handleToggleAgentGroup = (groupId: string, agentId: string) => {
    setAgentGroups((prev) =>
      prev.map((g) => {
        if (g.id !== groupId) return g;
        const has = g.agentIds.includes(agentId);
        return {
          ...g,
          agentIds: has ? g.agentIds.filter((id) => id !== agentId) : [...g.agentIds, agentId],
          updatedAt: Date.now(),
        };
      }),
    );
  };

  const handleCreateGroupForAgent = (name: string, agentId: string) => {
    const newGroup: AgentGroup = {
      id: `group_${Date.now()}`,
      name,
      agentIds: [agentId],
      messages: [],
      updatedAt: Date.now(),
    };
    setAgentGroups((prev) => [...prev, newGroup]);
  };

  const handleDeleteAgent = (id: string) => {
    if (id === "agent_coreblow") return;
    setAgents((prev) => {
      const next = prev.filter((a) => a.id !== id);
      if (activeAgentId === id) {
        setActiveAgentId(next[0]?.id || "agent_coreblow");
      }
      return next.length > 0 ? next : [DEFAULT_AGENT];
    });
  };

  const handleToggleMuteAgent = (id: string) => {
    setAgents((prev) => prev.map((a) => (a.id === id ? { ...a, muted: !a.muted } : a)));
  };

  // Persist threads whenever they change
  useEffect(() => {
    storageService.saveThreads(threads);
  }, [threads]);

  // Persist active thread id
  useEffect(() => {
    storageService.setActiveThreadId(activeThreadId);
  }, [activeThreadId]);

  // Persist preferences
  useEffect(() => {
    storageService.savePreferences(preferences);
  }, [preferences]);

  // Synchronize dynamic theme and accent color on document root
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-theme", preferences.themeMode || "dark");
      if (preferences.accentColor) {
        document.documentElement.style.setProperty("--accent-teal", preferences.accentColor);
        document.documentElement.style.setProperty(
          "--accent-teal-glow",
          `${preferences.accentColor}33`,
        );
        document.documentElement.style.setProperty(
          "--accent-teal-subtle",
          `${preferences.accentColor}18`,
        );
      }
    }
  }, [preferences.themeMode, preferences.accentColor]);

  const handleTogglePinThread = (id: string) => {
    setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, pinned: !t.pinned } : t)));
  };

  const handleToggleLayoutMode = (mode?: "basic" | "pro") => {
    const next = mode || (preferences.layoutMode === "basic" ? "pro" : "basic");
    setPreferences((p) => ({
      ...p,
      layoutMode: next,
      inspectorOpen: next === "pro",
    }));
  };

  const handleSaveApiKey = (provider: string, key: string) => {
    const normalized = provider.trim().toLowerCase();
    const map: Record<string, "anthropicApiKey" | "openAiApiKey" | "geminiApiKey" | "groqApiKey"> =
      {
        anthropic: "anthropicApiKey",
        openai: "openAiApiKey",
        google: "geminiApiKey",
        gemini: "geminiApiKey",
        groq: "groqApiKey",
      };
    const prefKey = map[normalized];
    if (prefKey) {
      setPreferences((p) => ({ ...p, [prefKey]: key }));
    }
  };

  const handleSaveProviderSetup = async (params: {
    provider: string;
    apiKey?: string;
    baseUrl?: string;
    model?: string;
  }) => {
    const res = await gatewayClient.saveAuthCredential(params);
    if (params.provider === "ollama" && params.baseUrl) {
      setPreferences((p) => ({ ...p, localOllamaUrl: params.baseUrl }));
    }
    if (res.ok && res.model) {
      setActiveModel(res.model);
      setPreferences((p) => ({ ...p, activeModel: res.model }));
    }
    return res;
  };

  const handleSetupComplete = () => {
    setPreferences((p) => ({ ...p, setupCompleted: true }));
    setShowSetupWizard(false);
  };

  const handleSetupSkip = () => {
    setPreferences((p) => ({ ...p, setupCompleted: true }));
    setShowSetupWizard(false);
  };

  // Persist project
  useEffect(() => {
    storageService.saveProject(project);
  }, [project]);

  // Gateway health check polling
  const checkHealth = useCallback(async () => {
    const ok = await gatewayClient.checkHealth();
    setGatewayHealthy(ok);
  }, []);

  const loadNodes = useCallback(async () => {
    try {
      const list = await gatewayClient.listNodes();
      if (list && list.length > 0) {
        setNodes(list);
      }
    } catch {}
  }, []);

  useEffect(() => {
    void gatewayClient
      .hydrateLocalAuthToken()
      .catch(() => undefined)
      .then(() => {
        void checkHealth();
        void loadNodes();
      });
    const interval = setInterval(() => {
      checkHealth();
    }, 5000);
    return () => clearInterval(interval);
  }, [checkHealth, loadNodes]);

  // Handle active node change: update gateway client target & reload sessions
  useEffect(() => {
    const targetNode = nodes.find((n) => n.id === activeNodeId) || nodes[0];
    if (targetNode) {
      const applyTarget = async () => {
        const resolvedToken =
          targetNode.bearerToken ??
          (targetNode.id === "local" ? await gatewayClient.hydrateLocalAuthToken() : undefined);
        gatewayClient.setTargetNode(targetNode.url, resolvedToken);
        await checkHealth();

        const remoteSessions = await gatewayClient.listSessions();
        if (!remoteSessions || remoteSessions.length === 0) return;
        setThreads((localThreads) => {
          const localMap = new Map(localThreads.map((t) => [t.id, t]));
          for (const rem of remoteSessions) {
            const local = localMap.get(rem.id);
            if (!local || rem.updatedAt > local.updatedAt) {
              localMap.set(rem.id, rem);
            }
          }
          return Array.from(localMap.values()).sort((a, b) => b.updatedAt - a.updatedAt);
        });
      };
      void applyTarget();
    }

    try {
      localStorage.setItem("coreblow_active_node_id", activeNodeId);
    } catch {}
  }, [activeNodeId, nodes, checkHealth]);

  const handleSelectNode = (nodeId: string) => {
    setActiveNodeId(nodeId);
  };

  const handleSyncSessions = async () => {
    setIsSyncingSessions(true);
    try {
      const res = await gatewayClient.syncNodeSessions(activeNodeId);
      if (res.ok) {
        const reloaded = await gatewayClient.listSessions();
        if (reloaded.length > 0) {
          setThreads(reloaded);
        }
      }
    } finally {
      setIsSyncingSessions(false);
    }
  };

  const speakReply = useCallback((text: string) => {
    if (!text.trim()) return;
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1.0;
      utterance.onstart = () => setIsSpeaking(true);
      utterance.onend = () => setIsSpeaking(false);
      utterance.onerror = () => setIsSpeaking(false);
      window.speechSynthesis.speak(utterance);
    }
  }, []);

  const handleStopSpeaking = useCallback(() => {
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    setIsSpeaking(false);
  }, []);

  const handleToggleAutoSpeak = () => {
    setAutoSpeak((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("coreblow_auto_speak", String(next));
      } catch {}
      if (!next) {
        handleStopSpeaking();
      }
      return next;
    });
  };

  const handleReconnectGateway = async () => {
    if (window.coreblowDesktop) {
      await window.coreblowDesktop.gateway.ensure();
    }
    await checkHealth();
    await loadNodes();
  };

  // Thread actions
  const handleNewThread = () => {
    const newId = `thread_${Date.now()}`;
    const newThread: ChatThread = {
      id: newId,
      title: "New Conversation",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
      executionProfile: preferences.permissionMode,
      model: preferences.modelTier,
      cwd: project.path,
    };
    setThreads((prev) => [newThread, ...prev]);
    setActiveThreadId(newId);
  };

  const handleDeleteThread = (id: string) => {
    setThreads((prev) => prev.filter((t) => t.id !== id));
    gatewayClient.deleteSession(id).catch(() => {});
    if (activeThreadId === id) {
      const remaining = threads.filter((t) => t.id !== id);
      setActiveThreadId(remaining.length > 0 ? remaining[0].id : null);
    }
  };

  const handleSelectThread = (id: string) => {
    setActiveThreadId(id);
    // Refresh from Gateway in the background so cross-surface turns (Web UI / CLI / Channels) stay fresh
    void gatewayClient
      .getSession(id)
      .then((remote) => {
        if (!remote) return;
        setThreads((curr) =>
          curr.map((t) => {
            if (t.id !== remote.id) return t;
            if (remote.updatedAt >= t.updatedAt && remote.messages.length >= t.messages.length) {
              return { ...t, ...remote };
            }
            return t;
          }),
        );
      })
      .catch(() => undefined);
  };

  const newThreadRef = useRef<() => void>(() => {});
  newThreadRef.current = () => {
    setSidebarMode("sessions");
    handleNewThread();
  };

  useEffect(() => {
    const desktop = window.coreblowDesktop;
    if (!desktop) return;

    const unsubTray = desktop.tray?.onNewChat?.(() => {
      newThreadRef.current();
    });

    if (desktop.updater) {
      desktop.updater
        .getStatus()
        .then((initial) => setUpdateStatus(initial))
        .catch(() => {});
      const unsubUpdater = desktop.updater.onStatusChange((next) => {
        setUpdateStatus(next);
      });
      return () => {
        unsubTray?.();
        unsubUpdater?.();
      };
    }

    return () => {
      unsubTray?.();
    };
  }, []);

  useEffect(() => {
    const enabled = preferences.autoCheckUpdates ?? true;
    window.coreblowDesktop?.updater?.setAutoCheck(enabled).catch(() => {});
  }, [preferences.autoCheckUpdates]);

  const handleInstantScreenCapture = async () => {
    if (window.coreblowDesktop?.screen?.captureActive) {
      try {
        const filePath = await window.coreblowDesktop.screen.captureActive();
        if (filePath) {
          setAttachedFiles((prev) => Array.from(new Set([...prev, filePath])));
        }
      } catch {
        // Screenshot capture error
      }
    }
  };

  // Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isCmdOrCtrl = e.metaKey || e.ctrlKey;
      if (isCmdOrCtrl && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      } else if (isCmdOrCtrl && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setPreferences((p) => ({ ...p, inspectorOpen: true, inspectorTab: "files" }));
      } else if (e.ctrlKey && (e.key === "`" || e.code === "Backquote")) {
        e.preventDefault();
        setPreferences((p) => ({ ...p, inspectorOpen: true, inspectorTab: "terminal" }));
      } else if (isCmdOrCtrl && e.key.toLowerCase() === "t") {
        e.preventDefault();
        setPreferences((p) => ({ ...p, inspectorOpen: true, inspectorTab: "browser" }));
      } else if (isCmdOrCtrl && e.shiftKey && e.key.toLowerCase() === "h") {
        e.preventDefault();
        window.coreblowDesktop?.window?.toggleHud?.();
      } else if (isCmdOrCtrl && e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        handleInstantScreenCapture();
      } else if (isCmdOrCtrl && e.key.toLowerCase() === "n") {
        e.preventDefault();
        handleNewThread();
      } else if (isCmdOrCtrl && e.key === ",") {
        e.preventDefault();
        setSettingsOpen((prev) => !prev);
      } else if (isCmdOrCtrl && e.key.toLowerCase() === "i") {
        e.preventDefault();
        setPreferences((p) => ({ ...p, inspectorOpen: !p.inspectorOpen }));
      } else if (isCmdOrCtrl && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setPreferences((p) => ({ ...p, sidebarCollapsed: !p.sidebarCollapsed }));
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [threads, preferences]);

  // Main chat submission handler (supports both SESSIONS and AGENT modes)
  const handleSend = async () => {
    const currentPrompt = prompt.trim();
    if (!currentPrompt || isStreaming) return;

    const isAgentMode = sidebarMode === "agent";
    const targetAgentId = activeAgent.id;

    let targetThreadId = activeThreadId;
    if (!isAgentMode && !targetThreadId) {
      targetThreadId = `thread_${Date.now()}`;
      const newThread: ChatThread = {
        id: targetThreadId,
        title: currentPrompt.slice(0, 30) + (currentPrompt.length > 30 ? "..." : ""),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
        executionProfile: preferences.permissionMode,
        model: preferences.modelTier,
        cwd: project.path,
      };
      setThreads((prev) => [newThread, ...prev]);
      setActiveThreadId(targetThreadId);
    }

    const userMessageId = `msg_${Date.now()}`;
    const assistantMessageId = `msg_${Date.now() + 1}`;

    const userMessage: ChatMessage = {
      id: userMessageId,
      role: "user",
      content: currentPrompt,
      timestamp: Date.now(),
      attachedFiles: attachedFiles.length > 0 ? [...attachedFiles] : undefined,
    };

    const assistantPlaceholder: ChatMessage = {
      id: assistantMessageId,
      role: "assistant",
      content: "",
      timestamp: Date.now() + 1,
      streaming: true,
      toolSteps: [],
    };

    const updateActiveMessages = (updater: (msgs: ChatMessage[]) => ChatMessage[]) => {
      if (isAgentMode) {
        setAgents((prev) =>
          prev.map((a) =>
            a.id === targetAgentId
              ? { ...a, updatedAt: Date.now(), messages: updater(a.messages) }
              : a,
          ),
        );
      } else {
        setThreads((prev) =>
          prev.map((t) => {
            if (t.id === targetThreadId) {
              return { ...t, updatedAt: Date.now(), messages: updater(t.messages) };
            }
            return t;
          }),
        );
      }
    };

    if (isAgentMode) {
      setAgents((prev) =>
        prev.map((a) =>
          a.id === targetAgentId
            ? {
                ...a,
                updatedAt: Date.now(),
                messages: [...a.messages, userMessage, assistantPlaceholder],
              }
            : a,
        ),
      );
    } else {
      setThreads((prev) =>
        prev.map((t) => {
          if (t.id === targetThreadId) {
            const isFirstTurn = t.messages.length === 0;
            return {
              ...t,
              title: isFirstTurn
                ? currentPrompt.slice(0, 32) + (currentPrompt.length > 32 ? "..." : "")
                : t.title,
              updatedAt: Date.now(),
              messages: [...t.messages, userMessage, assistantPlaceholder],
            };
          }
          return t;
        }),
      );
    }

    setPrompt("");
    setAttachedFiles([]);
    setIsStreaming(true);

    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    const historySource = isAgentMode ? activeAgent.messages : activeThread?.messages || [];
    const contextMessages: { role: string; content: string }[] = [];
    if (isAgentMode && activeAgent.systemPrompt) {
      contextMessages.push({ role: "system", content: activeAgent.systemPrompt });
    }
    const compressionEnabled = preferences.contextCompressionEnabled ?? true;
    const protectLastCount = Math.max(2, preferences.protectLastMessages ?? 6);
    if (compressionEnabled && historySource.length > protectLastCount + 4) {
      const older = historySource.slice(0, historySource.length - protectLastCount);
      const recent = historySource.slice(historySource.length - protectLastCount);
      const compactSummary = older
        .map((m) => `${m.role}: ${m.content.replace(/\s+/g, " ").slice(0, 140)}`)
        .join("\n")
        .slice(0, 1600);
      contextMessages.push({
        role: "system",
        content: `[Compacted earlier conversation (${older.length} messages)]\n${compactSummary}`,
      });
      for (const m of recent) {
        contextMessages.push({ role: m.role, content: m.content });
      }
    } else {
      for (const m of historySource) {
        contextMessages.push({ role: m.role, content: m.content });
      }
    }
    contextMessages.push({ role: "user", content: currentPrompt });

    try {
      await gatewayClient.streamChat(
        {
          sessionId: isAgentMode ? targetAgentId : (targetThreadId as string),
          prompt: currentPrompt,
          messages: contextMessages,
          executionProfile: preferences.permissionMode,
          cwd: project.path,
          model: activeModel || undefined,
          auxiliaryModel: preferences.auxiliaryModel || undefined,
          modelTier:
            (isAgentMode && (activeAgent.defaultModel as ModelTier)) || preferences.modelTier,
          agentTeamwork: agentTeamwork,
          security: {
            commandAllowlist: preferences.commandAllowlist,
            commandDenylist: preferences.commandDenylist,
            approvalTimeoutSec: preferences.approvalTimeoutSec,
            checkpointSnapshotLimit: preferences.checkpointSnapshotLimit,
            secretRedactionEnabled: preferences.secretRedactionEnabled,
            guardrailsPolicy: preferences.guardrailsPolicy,
            piiMaskingEnabled: preferences.piiMaskingEnabled,
            browserPrivateUrlGuard: preferences.browserPrivateUrlGuard,
          },
          runtime: {
            maxSubagentDepth: preferences.maxSubagentDepth,
            maxParallelSubagents: preferences.maxParallelSubagents,
            contextCompressionEnabled: preferences.contextCompressionEnabled,
            protectLastMessages: preferences.protectLastMessages,
            persistentShell: preferences.persistentShell,
          },
          signal: abortController.signal,
          credentials: {
            anthropicApiKey: preferences.anthropicApiKey || undefined,
            openAiApiKey: preferences.openAiApiKey || undefined,
            geminiApiKey: preferences.geminiApiKey || undefined,
            groqApiKey: preferences.groqApiKey || undefined,
            localOllamaUrl: preferences.localOllamaUrl || undefined,
          },
        },
        {
          onDelta: (delta: string) => {
            updateActiveMessages((msgs) =>
              msgs.map((m) =>
                m.id === assistantMessageId ? { ...m, content: m.content + delta } : m,
              ),
            );
          },
          onToolStep: (toolStep: ToolExecutionStep) => {
            if (isAgentMode && activeAgent.autoOpenScreen) {
              setPreferences((p) => ({ ...p, inspectorOpen: true, inspectorTab: "warroom" }));
            }
            updateActiveMessages((msgs) =>
              msgs.map((m) => {
                if (m.id === assistantMessageId) {
                  const existingSteps = m.toolSteps || [];
                  const existingIndex = existingSteps.findIndex(
                    (s) => s.stepIndex === toolStep.stepIndex,
                  );
                  let updatedSteps: ToolExecutionStep[];
                  if (existingIndex >= 0) {
                    updatedSteps = [...existingSteps];
                    updatedSteps[existingIndex] = { ...updatedSteps[existingIndex], ...toolStep };
                  } else {
                    updatedSteps = [...existingSteps, toolStep];
                  }
                  return { ...m, toolSteps: updatedSteps };
                }
                return m;
              }),
            );
          },
          onDone: (fullReply: string) => {
            setIsStreaming(false);
            if (autoSpeak && fullReply) {
              speakReply(fullReply);
            }
            updateActiveMessages((msgs) =>
              msgs.map((m) => (m.id === assistantMessageId ? { ...m, streaming: false } : m)),
            );
          },
          onError: (err) => {
            setIsStreaming(false);
            updateActiveMessages((msgs) =>
              msgs.map((m) =>
                m.id === assistantMessageId ? { ...m, streaming: false, error: err.message } : m,
              ),
            );
          },
        },
      );
    } catch {
      setIsStreaming(false);
    }
  };

  const handleStop = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    handleStopSpeaking();
    setIsStreaming(false);
  };

  return (
    <>
      <Layout
        sidebar={
          <Sidebar
            threads={threads}
            activeThreadId={activeThreadId}
            onSelectThread={(id) => {
              setSidebarMode("sessions");
              handleSelectThread(id);
            }}
            onNewThread={() => {
              setSidebarMode("sessions");
              handleNewThread();
            }}
            onDeleteThread={handleDeleteThread}
            onTogglePinThread={handleTogglePinThread}
            collapsed={preferences.sidebarCollapsed}
            onToggleCollapse={() =>
              setPreferences((p) => ({ ...p, sidebarCollapsed: !p.sidebarCollapsed }))
            }
            onOpenSettings={(section) => {
              setSettingsSection(section as any);
              setSettingsOpen(true);
            }}
            onOpenTab={(tab) => {
              setPreferences((p) => ({ ...p, inspectorOpen: true, inspectorTab: tab }));
            }}
            activeMode={sidebarMode}
            onChangeMode={setSidebarMode}
            agents={agents}
            activeAgentId={activeAgent.id}
            onSelectAgent={(id) => {
              setSidebarMode("agent");
              setActiveAgentId(id);
            }}
            onCreateAgent={handleCreateAgent}
            onCreateAgentModal={() => {
              setEditingAgent(null);
              setEditorModalOpen(true);
            }}
            onCreateGroupChatModal={() => setNewGroupChatModalOpen(true)}
            onCreateSectionModal={() => setNewSectionModalOpen(true)}
            onToggleMuteAgent={handleToggleMuteAgent}
            onDeleteAgent={handleDeleteAgent}
            onEditAgent={(ag) => {
              setEditingAgent(ag);
              setEditorModalOpen(true);
            }}
            onManageGroups={(ag) => {
              setManageGroupsAgent(ag);
              setManageGroupsModalOpen(true);
            }}
            onDuplicateAgent={handleDuplicateAgent}
            onTogglePinAgent={handleTogglePinAgent}
            onToggleHideAgent={handleToggleHideAgent}
            onToggleAutoOpenScreen={handleToggleAutoOpenScreen}
            onOpenAgentChatInNewTab={handleOpenAgentChatInNewTab}
            onOpenScreen={handleOpenScreen}
            onNewChatWithAgent={handleNewChatWithAgent}
            onOpenRecentSession={handleOpenRecentSession}
            onMoveToSection={handleMoveToSection}
            agentSections={agentSections}
            onToggleSectionCollapse={handleToggleSectionCollapse}
          />
        }
        topbar={
          <>
            <Topbar
              sidebarCollapsed={preferences.sidebarCollapsed}
              inspectorOpen={preferences.inspectorOpen}
              onToggleInspector={() =>
                setPreferences((p) => ({ ...p, inspectorOpen: !p.inspectorOpen }))
              }
            />
            <UpdateBanner
              status={updateStatus}
              dismissedVersion={dismissedUpdateVersion}
              onDownloadAndRestart={() => {
                window.coreblowDesktop?.updater?.downloadUpdate().catch(() => {});
              }}
              onInstallNow={() => {
                window.coreblowDesktop?.updater?.quitAndInstall().catch(() => {});
              }}
              onDismiss={() => {
                const versionTag =
                  updateStatus?.availableVersion ?? updateStatus?.currentVersion ?? null;
                setDismissedUpdateVersion(versionTag);
              }}
            />
          </>
        }
        content={
          <ConversationArea
            messages={messages}
            activeAgent={sidebarMode === "agent" ? activeAgent : null}
            prompt={prompt}
            onChangePrompt={setPrompt}
            onSend={handleSend}
            onStop={handleStop}
            isStreaming={isStreaming}
            permissionMode={preferences.permissionMode}
            onChangePermissionMode={(mode) =>
              setPreferences((p) => ({ ...p, permissionMode: mode }))
            }
            modelTier={preferences.modelTier}
            onChangeModelTier={(tier) => setPreferences((p) => ({ ...p, modelTier: tier }))}
            activeModel={activeModel}
            onChangeActiveModel={handleChangeActiveModel}
            agentTeamwork={agentTeamwork}
            onToggleAgentTeamwork={handleToggleAgentTeamwork}
            executionMode={executionMode}
            onChangeExecutionMode={handleChangeExecutionMode}
            attachedFiles={attachedFiles}
            onAddFiles={(files) => setAttachedFiles((prev) => [...prev, ...files])}
            onRemoveFile={(file) => setAttachedFiles((prev) => prev.filter((f) => f !== file))}
            projectName={project.name}
            projectBranch={project.branch}
            onSelectWorkspace={handleSelectWorkspace}
            autoSpeak={autoSpeak}
            onToggleAutoSpeak={handleToggleAutoSpeak}
            isSpeaking={isSpeaking}
            onStopSpeaking={handleStopSpeaking}
            showOnboarding={preferences.setupCompleted && !preferences.onboardingCompleted}
            onboardingProps={{
              userName: preferences.userName,
              onUpdateUserName: (name: string) => {
                setPreferences((p) => ({ ...p, userName: name }));
                gatewayClient
                  .rememberMemory(`User prefers to be called ${name}`, "identity")
                  .catch(() => {});
              },
              accentColor: preferences.accentColor || "#2DD4BF",
              onUpdateAccentColor: (color: string) => {
                setPreferences((p) => ({ ...p, accentColor: color }));
              },
              themeMode: preferences.themeMode || "dark",
              onUpdateThemeMode: (mode: "dark" | "light") => {
                setPreferences((p) => ({ ...p, themeMode: mode }));
              },
              layoutMode: preferences.layoutMode || "basic",
              onUpdateLayoutMode: (mode: "basic" | "pro") => {
                setPreferences((p) => ({ ...p, layoutMode: mode, inspectorOpen: mode === "pro" }));
              },
              onSaveApiKey: handleSaveApiKey,
              onSaveProviderSetup: handleSaveProviderSetup,
              onFinish: () => setPreferences((p) => ({ ...p, onboardingCompleted: true })),
              onSkip: () => setPreferences((p) => ({ ...p, onboardingCompleted: true })),
            }}
          />
        }
        inspector={
          <InspectorDrawer
            open={preferences.inspectorOpen}
            onClose={() => setPreferences((p) => ({ ...p, inspectorOpen: false }))}
            activeTab={preferences.inspectorTab}
            onChangeTab={(tab) => setPreferences((p) => ({ ...p, inspectorTab: tab }))}
            project={project}
            onAttachFile={(path) => setAttachedFiles((prev) => [...prev, path])}
          />
        }
        statusBar={undefined}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => {
          setSettingsOpen(false);
          setSettingsSection(undefined);
          loadNodes();
        }}
        preferences={preferences}
        onUpdatePreferences={(p) => setPreferences((prev) => ({ ...prev, ...p }))}
        initialSection={settingsSection}
        onRunSetupWizard={() => {
          setSettingsOpen(false);
          setShowSetupWizard(true);
        }}
        updateStatus={updateStatus}
        onCheckForUpdates={() => {
          setDismissedUpdateVersion(null);
          window.coreblowDesktop?.updater?.checkForUpdates().catch(() => {});
        }}
        onDownloadUpdate={() => {
          window.coreblowDesktop?.updater?.downloadUpdate().catch(() => {});
        }}
        onInstallUpdate={() => {
          window.coreblowDesktop?.updater?.quitAndInstall().catch(() => {});
        }}
      />

      {(!preferences.setupCompleted || showSetupWizard) && (
        <FirstRunSetup onComplete={handleSetupComplete} onSkip={handleSetupSkip} />
      )}

      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        threads={threads}
        activeThreadId={activeThreadId}
        onSelectThread={handleSelectThread}
        onNewChat={handleNewThread}
        onToggleLayoutMode={handleToggleLayoutMode}
        layoutMode={preferences.layoutMode || "basic"}
        onToggleHud={() => window.coreblowDesktop?.window?.toggleHud?.()}
        onCaptureScreen={handleInstantScreenCapture}
        onRollback={() => gatewayClient.rollbackCheckpoint().catch(() => {})}
        onToggleEstop={handleToggleEstop}
        estopPaused={estopPaused}
        onOpenSettings={(section) => {
          setSettingsSection(section);
          setSettingsOpen(true);
        }}
        onSyncSessions={() => handleSyncSessions()}
        onRunSetupWizard={() => {
          setShowSetupWizard(true);
        }}
      />

      <AgentEditorModal
        open={editorModalOpen}
        agent={editingAgent}
        sections={agentSections}
        onClose={() => {
          setEditorModalOpen(false);
          setEditingAgent(null);
        }}
        onSave={handleSaveAgent}
      />

      <NewSectionModal
        open={newSectionModalOpen}
        onClose={() => setNewSectionModalOpen(false)}
        onCreate={handleCreateSection}
      />

      <NewGroupChatModal
        open={newGroupChatModalOpen}
        agents={agents}
        onClose={() => setNewGroupChatModalOpen(false)}
        onCreate={handleCreateGroupChat}
      />

      {manageGroupsAgent && (
        <ManageGroupsModal
          open={manageGroupsModalOpen}
          agent={manageGroupsAgent}
          groups={agentGroups}
          onClose={() => {
            setManageGroupsModalOpen(false);
            setManageGroupsAgent(null);
          }}
          onToggleAgentGroup={handleToggleAgentGroup}
          onCreateGroup={handleCreateGroupForAgent}
        />
      )}
    </>
  );
};
