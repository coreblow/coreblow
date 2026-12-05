import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToString } from "ink";
import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
} from "../../agents/auth-profiles.js";
import { AUTH_STORE_VERSION } from "../../agents/auth-profiles/constants.js";
import { writeConfigFile } from "../../config/config.js";
import {
  getGlobalCredentialPoolManager,
  resetGlobalCredentialPoolManagerForTest,
} from "../../providers/credential-pool.js";
import { PoolModal } from "./PoolModal.js";

describe("PoolModal unified /auth view (src/tui/ink/PoolModal.tsx)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;

  beforeEach(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-pool-modal-test-"));
    prevStateDir = process.env.COREBLOW_STATE_DIR;
    prevConfigPath = process.env.COREBLOW_CONFIG_PATH;
    process.env.COREBLOW_STATE_DIR = stateDir;
    process.env.COREBLOW_CONFIG_PATH = path.join(stateDir, "coreblow.json");
    clearRuntimeAuthProfileStoreSnapshots();
    resetGlobalCredentialPoolManagerForTest();

    await writeConfigFile({
      models: {
        providers: {
          custom: {
            baseUrl: "https://api.mimo.example/v1",
            apiKey: "sk-mimo-secret-7777",
            models: [],
          },
        },
      },
    });

    const agentDir = path.join(stateDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(
      {
        version: AUTH_STORE_VERSION,
        profiles: {
          "openrouter:default": {
            type: "api_key",
            provider: "openrouter",
            key: "sk-or-v1-secret-8888",
          },
        },
      },
      agentDir,
      { filterExternalAuthProfiles: false },
    );

    getGlobalCredentialPoolManager().addCredential({
      providerId: "groq",
      apiKey: "gsk_secret_pool_9999",
      label: "Groq Free",
    });
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    resetGlobalCredentialPoolManagerForTest();
    if (prevStateDir === undefined) {
      delete process.env.COREBLOW_STATE_DIR;
    } else {
      process.env.COREBLOW_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.COREBLOW_CONFIG_PATH;
    } else {
      process.env.COREBLOW_CONFIG_PATH = prevConfigPath;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("renders credentials from auth-profiles.json, custom providers, and pool with masked previews only", () => {
    const output = renderToString(
      React.createElement(PoolModal, {
        onClose: () => {},
        onAddKey: () => {},
        isActive: false,
      }),
    );

    expect(output).toContain("API Keys & Provider Credentials (/auth)");
    expect(output).toContain("openrouter");
    expect(output).toContain("custom");
    expect(output).toContain("groq");
    expect(output).toContain("8888");
    expect(output).toContain("7777");
    expect(output).toContain("9999");
    expect(output).not.toContain("sk-or-v1-secret-8888");
    expect(output).not.toContain("sk-mimo-secret-7777");
    expect(output).not.toContain("gsk_secret_pool_9999");
    expect(output).toContain("a: Add");
    expect(output).toContain("d: Delete");
    expect(output).toContain("c: Reset Limit");
  });
});
