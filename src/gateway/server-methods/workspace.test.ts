import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../../config/config.js";

describe("gateway server-methods/workspace & models.list defaultModel", () => {
  const tempDirs: string[] = [];
  let prevStateDir: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    clearConfigCache();
    if (prevStateDir === undefined) {
      delete process.env.COREBLOW_STATE_DIR;
    } else {
      process.env.COREBLOW_STATE_DIR = prevStateDir;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupWorkspaceFixture() {
    prevStateDir = process.env.COREBLOW_STATE_DIR;
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-ws-state-"));
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-ws-root-"));
    const outsideFile = path.join(stateDir, "secret-outside.txt");
    tempDirs.push(stateDir, workspaceDir);

    fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE", "utf8");
    fs.writeFileSync(path.join(workspaceDir, "README.md"), "# Workspace Demo\nHello!", "utf8");
    fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "src", "app.ts"), "export const ok = true;\n", "utf8");

    try {
      fs.symlinkSync(outsideFile, path.join(workspaceDir, "escape-link.txt"));
    } catch {
      // Symlink creation may fail on restricted filesystems
    }

    fs.writeFileSync(
      path.join(stateDir, "coreblow.json"),
      JSON.stringify({
        agents: {
          defaults: {
            workspace: workspaceDir,
            model: { primary: "ollama/gemma4:12b" },
          },
        },
      }),
      "utf8",
    );
    process.env.COREBLOW_STATE_DIR = stateDir;
    clearConfigCache();

    return { stateDir, workspaceDir, outsideFile };
  }

  it("lists workspace files and reads real files while blocking traversal and symlinks outside root", async () => {
    const { outsideFile } = setupWorkspaceFixture();
    const { workspaceHandlers } = await import("./workspace.js");

    const listRespond = vi.fn();
    await workspaceHandlers["workspace.files"]!({
      params: {},
      respond: listRespond,
      context: {} as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(listRespond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        files: expect.arrayContaining([
          expect.objectContaining({ name: "README.md", type: "file" }),
          expect.objectContaining({ name: "src/app.ts", type: "file" }),
        ]),
      }),
      undefined,
    );

    const badCwdRespond = vi.fn();
    await workspaceHandlers["workspace.files"]!({
      params: { cwd: "../../" },
      respond: badCwdRespond,
      context: {} as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(badCwdRespond).toHaveBeenCalledWith(false, undefined, expect.anything());

    const readOkRespond = vi.fn();
    await workspaceHandlers["workspace.read"]!({
      params: { path: "README.md" },
      respond: readOkRespond,
      context: {} as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(readOkRespond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        name: "README.md",
        content: "# Workspace Demo\nHello!",
        language: "markdown",
      }),
      undefined,
    );

    const traversalRespond = vi.fn();
    await workspaceHandlers["workspace.read"]!({
      params: { path: "../secret-outside.txt" },
      respond: traversalRespond,
      context: {} as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(traversalRespond).toHaveBeenCalledWith(false, undefined, expect.anything());

    const absRespond = vi.fn();
    await workspaceHandlers["workspace.read"]!({
      params: { path: outsideFile },
      respond: absRespond,
      context: {} as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(absRespond).toHaveBeenCalledWith(false, undefined, expect.anything());

    const symlinkRespond = vi.fn();
    await workspaceHandlers["workspace.read"]!({
      params: { path: "escape-link.txt" },
      respond: symlinkRespond,
      context: {} as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(symlinkRespond).toHaveBeenCalledWith(false, undefined, expect.anything());
  });

  it("includes dynamic defaultModel in models.list response", async () => {
    setupWorkspaceFixture();
    const { modelsHandlers } = await import("./models.js");
    const respond = vi.fn();
    await modelsHandlers["models.list"]!({
      params: {},
      respond,
      context: {
        loadGatewayModelCatalog: async () => [
          { id: "gemma4:12b", name: "gemma4:12b", provider: "ollama" },
        ],
      } as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        defaultModel: "ollama/gemma4:12b",
      }),
      undefined,
    );
  });
});
