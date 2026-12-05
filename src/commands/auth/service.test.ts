import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStoreWithoutExternalProfiles,
  markAuthProfileFailure,
  saveAuthProfileStore,
} from "../../agents/auth-profiles.js";
import { AUTH_STORE_VERSION } from "../../agents/auth-profiles/constants.js";
import { readConfigFileSnapshot, writeConfigFile } from "../../config/config.js";
import { validateConfigObjectRaw } from "../../config/validation.js";
import {
  getGlobalCredentialPoolManager,
  resetGlobalCredentialPoolManagerForTest,
} from "../../providers/credential-pool.js";
import type { RuntimeEnv } from "../../runtime.js";
import {
  authAddCommand,
  authListCommand,
  authRemoveCommand,
  authResetCommand,
} from "./service.js";
import { resolveAuthTargetScope } from "./target-agent.js";

function createTestRuntime() {
  const logs: string[] = [];
  const errors: string[] = [];
  const runtime: RuntimeEnv = {
    log: (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    },
    error: (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    },
    exit: ((code?: number) => {
      throw new Error(`exit(${code ?? 0})`);
    }) as RuntimeEnv["exit"],
  };
  return { runtime, logs, errors };
}

describe("unified auth service (src/commands/auth/)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;
  let prevOpenRouterKey: string | undefined;

  beforeEach(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreblow-unified-auth-test-"));
    prevStateDir = process.env.COREBLOW_STATE_DIR;
    prevConfigPath = process.env.COREBLOW_CONFIG_PATH;
    prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.COREBLOW_STATE_DIR = stateDir;
    process.env.COREBLOW_CONFIG_PATH = path.join(stateDir, "coreblow.json");
    delete process.env.OPENROUTER_API_KEY;
    clearRuntimeAuthProfileStoreSnapshots();
    resetGlobalCredentialPoolManagerForTest();
    await writeConfigFile({});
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
    if (prevOpenRouterKey === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("authAddCommand writes to auth-profiles.json + valid strict coreblow.json without root providers", async () => {
    const { runtime, logs } = createTestRuntime();
    const res = await authAddCommand(
      {
        provider: "openai",
        apiKey: "sk-test-valid-key-9876",
        isTTY: false,
        offerModelPicker: false,
      },
      runtime,
    );

    expect(res).toEqual({ profileId: "openai:default", provider: "openai" });
    expect(logs.join("\n")).toContain("sk-...9876");
    expect(logs.join("\n")).not.toContain("sk-test-valid-key-9876");

    const rawConfig = JSON.parse(fs.readFileSync(path.join(stateDir, "coreblow.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(rawConfig.provider).toBeUndefined();
    expect(rawConfig.providers).toBeUndefined();
    expect(validateConfigObjectRaw(rawConfig).ok).toBe(true);

    const agentDir = path.join(stateDir, "agents", "main", "agent");
    const store = ensureAuthProfileStoreWithoutExternalProfiles(agentDir);
    expect(store.profiles["openai:default"]).toMatchObject({
      type: "api_key",
      provider: "openai",
      key: "sk-test-valid-key-9876",
    });
  });

  it("authListCommand merges profile, custom config, pool, and env with effective/shadowed status and masked JSON", async () => {
    await writeConfigFile({
      models: {
        providers: {
          custom: {
            baseUrl: "https://api.mimo.example/v1",
            apiKey: "sk-mimo-secret-4321",
            models: [],
          },
        },
      },
    });
    const { runtime: addRt } = createTestRuntime();
    await authAddCommand(
      { provider: "openrouter", apiKey: "sk-or-v1-primary-1111", isTTY: false },
      addRt,
    );
    getGlobalCredentialPoolManager().addCredential({
      providerId: "openrouter",
      apiKey: "sk-or-v1-pooled-2222",
      label: "Pool Backup",
    });

    const { runtime, logs } = createTestRuntime();
    const entries = await authListCommand(
      {
        json: true,
        env: { OPENROUTER_API_KEY: "sk-or-v1-envvar-3333" },
      },
      runtime,
    );

    const testScopedEntries = entries.filter((e) => e.source !== "external-cli");
    expect(testScopedEntries.length).toBe(4);
    const jsonOut = logs.join("\n");
    expect(jsonOut).not.toContain("sk-or-v1-primary-1111");
    expect(jsonOut).not.toContain("sk-or-v1-pooled-2222");
    expect(jsonOut).not.toContain("sk-or-v1-envvar-3333");
    expect(jsonOut).not.toContain("sk-mimo-secret-4321");

    const parsed = JSON.parse(jsonOut) as {
      credentials: Array<{ id: string; isEffective: boolean; status: string }>;
    };
    const orProfile = parsed.credentials.find((c) => c.id === "profile:openrouter:default");
    const orEnv = parsed.credentials.find((c) => c.id === "env:OPENROUTER_API_KEY");
    const customCfg = parsed.credentials.find((c) => c.id === "config:custom");
    expect(orProfile?.isEffective).toBe(true);
    expect(orEnv?.status).toBe("shadowed");
    expect(customCfg?.isEffective).toBe(true);
  });

  it("authRemoveCommand removes profiles, custom provider keys (and --purge-provider), and warns on env fallback", async () => {
    await writeConfigFile({
      models: {
        providers: {
          custom: {
            baseUrl: "https://api.mimo.example/v1",
            apiKey: "sk-mimo-secret-4321",
            models: [],
          },
        },
      },
    });
    const { runtime: addRt } = createTestRuntime();
    await authAddCommand(
      { provider: "openrouter", apiKey: "sk-or-v1-primary-1111", isTTY: false },
      addRt,
    );

    // Non-TTY without --yes must fail closed
    await expect(
      authRemoveCommand({ target: "openrouter:default", isTTY: false }, createTestRuntime().runtime),
    ).rejects.toThrow(/--yes/);

    // Non-TTY numeric index must fail closed
    await expect(
      authRemoveCommand({ target: "#1", yes: true, isTTY: false }, createTestRuntime().runtime),
    ).rejects.toThrow(/interactive mode/i);

    // Remove openrouter:default while OPENROUTER_API_KEY env exists -> emits post-check warning
    const { runtime: rmRt, logs: rmLogs } = createTestRuntime();
    const res = await authRemoveCommand(
      {
        target: "openrouter:default",
        yes: true,
        isTTY: false,
        env: { OPENROUTER_API_KEY: "sk-or-v1-envvar-3333" },
      },
      rmRt,
    );
    expect(res.removedCount).toBe(1);
    expect(rmLogs.join("\n")).toContain("still resolvable");
    expect(rmLogs.join("\n")).toContain("OPENROUTER_API_KEY");

    // Remove custom provider apiKey only -> preserves baseUrl
    const { runtime: rmCustomRt } = createTestRuntime();
    await authRemoveCommand(
      { target: "config:custom", yes: true, purgeProvider: false, isTTY: false },
      rmCustomRt,
    );
    let snap = await readConfigFileSnapshot();
    expect(snap.config.models?.providers?.custom?.baseUrl).toBe("https://api.mimo.example/v1");
    expect(snap.config.models?.providers?.custom?.apiKey).toBeUndefined();

    // Put apiKey back and test --purge-provider
    await writeConfigFile({
      models: {
        providers: {
          custom: {
            baseUrl: "https://api.mimo.example/v1",
            apiKey: "sk-mimo-secret-4321",
            models: [],
          },
        },
      },
    });
    await authRemoveCommand(
      { target: "config:custom", yes: true, purgeProvider: true, isTTY: false },
      createTestRuntime().runtime,
    );
    snap = await readConfigFileSnapshot();
    expect(snap.config.models?.providers?.custom).toBeUndefined();
  });

  it("authResetCommand clears cooldowns in both auth-profiles.json and CredentialPoolManager", async () => {
    const agentDir = path.join(stateDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(
      {
        version: AUTH_STORE_VERSION,
        profiles: {
          "groq:default": {
            type: "api_key",
            provider: "groq",
            key: "gsk_test_12345678",
          },
        },
      },
      agentDir,
      { filterExternalAuthProfiles: false },
    );
    const storeBefore = ensureAuthProfileStoreWithoutExternalProfiles(agentDir);
    await markAuthProfileFailure({
      store: storeBefore,
      profileId: "groq:default",
      reason: "rate_limit",
      agentDir,
    });

    const pool = getGlobalCredentialPoolManager();
    const pooled = pool.addCredential({
      providerId: "groq",
      apiKey: "gsk_pool_87654321",
    });
    pool.reportCredentialOutcome(pooled.id, { ok: false, statusCode: 429 });

    const { runtime } = createTestRuntime();
    const resetRes = await authResetCommand({ target: "groq", isTTY: false }, runtime);
    expect(resetRes.resetCount).toBe(2);

    const storeAfter = ensureAuthProfileStoreWithoutExternalProfiles(agentDir);
    expect(storeAfter.usageStats?.["groq:default"]?.cooldownUntil).toBeUndefined();
    expect(pool.getMaskedPools().pools.groq[0]?.cooldownUntilMs).toBeUndefined();
  });

  it("resolveAuthTargetScope handles 3-tier multi-agent resolution (read all, tty prompt, non-tty fail-closed)", async () => {
    const multiCfg = {
      agents: {
        list: [{ id: "main" }, { id: "coder" }],
      },
    };

    const readTargets = await resolveAuthTargetScope(multiCfg, { mode: "read", isTTY: false });
    expect(readTargets.map((t) => t.agentId)).toEqual(["main", "coder"]);

    await expect(
      resolveAuthTargetScope(multiCfg, { mode: "mutation", isTTY: false }),
    ).rejects.toThrow(/Multiple agents configured/);

    const prompted = await resolveAuthTargetScope(multiCfg, {
      mode: "mutation",
      isTTY: true,
      selectAgent: async () => "coder",
    });
    expect(prompted.map((t) => t.agentId)).toEqual(["coder"]);

    const explicit = await resolveAuthTargetScope(multiCfg, {
      agent: "main",
      mode: "mutation",
      isTTY: false,
    });
    expect(explicit.map((t) => t.agentId)).toEqual(["main"]);
  });
});
