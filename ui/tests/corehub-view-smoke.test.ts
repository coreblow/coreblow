import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreBlowApp } from "../src/ui/app.ts";
import "../src/ui/views/corehub.ts";

const GATEWAY_TOKEN = "gateway-token";
const COREHUB_TOKEN = "corehub-token";

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function createMockApp(): CoreBlowApp {
  return {
    settings: {
      gatewayUrl: "ws://127.0.0.1:18789",
      token: GATEWAY_TOKEN,
      sessionKey: "",
      theme: "core",
      themeMode: "system",
      splitRatio: 0.5,
      coreHubRegistryUrl: "https://coreblow.com/corehub",
      coreHubActor: "github:coreblow-admin",
      coreHubToken: COREHUB_TOKEN,
    },
    applySettings(next: CoreBlowApp["settings"]) {
      this.settings = next;
    },
  } as CoreBlowApp;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > 2_000) {
      throw new Error("Timed out waiting for CoreHub view smoke condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function clickButton(label: string, position: "first" | "last" = "first"): void {
  const buttons = Array.from(document.querySelectorAll("button"));
  const matches = buttons.filter((candidate) => candidate.textContent?.trim() === label);
  const button = position === "last" ? matches.at(-1) : matches[0];
  if (!button) {
    throw new Error(`Missing button: ${label}`);
  }
  button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

function fillLastTextarea(value: string): void {
  const textarea = Array.from(document.querySelectorAll("textarea")).at(-1);
  if (!textarea) {
    throw new Error("Missing textarea");
  }
  textarea.value = value;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function fillTextarea(label: string, value: string): void {
  const textarea = document.querySelector(`textarea[aria-label="${label}"]`) as HTMLTextAreaElement | null;
  if (!textarea) {
    throw new Error(`Missing textarea: ${label}`);
  }
  textarea.value = value;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("CoreHub view authenticated Gateway proxy smoke", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("loads CoreHub admin data through the CoreBlow Gateway proxy", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/corehub/v2/admin/status")) {
        return jsonResponse({
          status: "ready",
          readiness: { status: "ready" },
          runtime: {
            stateStore: { kind: "d1" },
            objectStore: { kind: "r2" },
          },
          queues: {
            submissions: { pending_review: 1 },
            reviews: { open: 1 },
            ownershipTransfers: { requested: 0 },
          },
          analytics: { installs: 7, downloads: 11 },
          audit: { valid: true, count: 42, latestEventId: "evt_42" },
        });
      }
      if (url.endsWith("/api/corehub/v2/publishers/me")) {
        return jsonResponse({
          data: {
            actor: { id: "github:coreblow-admin" },
            defaultPublisher: { handle: "coreblow", displayName: "CoreBlow", status: "verified" },
            permissions: { admin: true },
            memberships: [
              {
                publisherHandle: "coreblow",
                role: "owner",
                status: "active",
                permissions: ["artifact.upload", "submission.create", "review.decide", "admin.read"],
              },
            ],
          },
        });
      }
      if (url.endsWith("/api/corehub/v2/admin/support-bundle?limit=5")) {
        return jsonResponse({
          generatedAt: "2026-05-23T00:00:00.000Z",
          readiness: { status: "ready" },
          audit: { valid: true, latestEventId: "evt_42" },
        });
      }
      if (url.endsWith("/api/corehub/v2/submissions?status=pending_review&limit=25")) {
        return jsonResponse({
          data: [
            {
              packageId: "plugin-lab",
              version: "0.1.0",
              publisherId: "github:coreblow",
              createdAt: "2026-05-23T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.endsWith("/api/corehub/v2/submissions?limit=25")) {
        return jsonResponse({
          data: [
            {
              submission: {
                id: "submission-plugin-lab-0-1-0",
                packageId: "plugin-lab",
                version: "0.1.0",
                publisherHandle: "coreblow",
                status: "pending_review",
              },
            },
          ],
        });
      }
      if (url.endsWith("/api/corehub/v2/reviews?status=open&limit=25")) {
        return jsonResponse({
          data: [
            {
              id: "review-plugin-lab-0-1-0",
              submissionId: "submission-plugin-lab-0-1-0",
              assignee: "github:coreblow-admin",
              createdAt: "2026-05-23T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.endsWith("/api/corehub/v2/transfers?status=requested&limit=25")) {
        return jsonResponse({
          data: [
            {
              id: "transfer-plugin-lab-coreblow-to-example-org",
              packageId: "plugin-lab",
              fromPublisherHandle: "coreblow",
              toPublisherHandle: "example-org",
              status: "requested",
            },
          ],
        });
      }
      if (url.endsWith("/api/corehub/v2/transfers/transfer-plugin-lab-coreblow-to-example-org/accept")) {
        return jsonResponse({ ok: true, status: "completed" });
      }
      if (url.endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0") && init?.method !== "POST") {
        return jsonResponse({
          data: {
            moderationReview: {
              id: "review-plugin-lab-0-1-0",
              submissionId: "submission-plugin-lab-0-1-0",
              status: "open",
              assignee: "github:coreblow-admin",
              evidence: [
                {
                  id: "evidence-review-plugin-lab-0-1-0-source",
                  type: "source_scan",
                  summary: "Artifact checksum and publisher claim verified.",
                  actor: "github:coreblow-admin",
                  createdAt: "2026-05-23T00:00:00.000Z",
                },
              ],
            },
            submission: {
              id: "submission-plugin-lab-0-1-0",
              packageId: "plugin-lab",
              version: "0.1.0",
            },
            artifactUpload: {
              id: "upload-plugin-lab-0-1-0",
              checksum: "sha256:test",
            },
          },
        });
      }
      if (url.endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/assign")) {
        return jsonResponse({ ok: true, status: "assigned" });
      }
      if (url.endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/evidence")) {
        return jsonResponse({ ok: true, status: "evidence_added" });
      }
      if (url.endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/approve")) {
        return jsonResponse({ ok: true, status: "approved" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = document.createElement("coreblow-corehub-view") as HTMLElement & {
      app: CoreBlowApp;
      updateComplete: Promise<boolean>;
    };
    view.app = createMockApp();
    document.body.append(view);

    await waitFor(() => fetchMock.mock.calls.length === 7);
    await view.updateComplete;
    await waitFor(() => (document.body.textContent ?? "").includes("plugin-lab"));
    await view.updateComplete;

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual([
      "http://127.0.0.1:18789/api/corehub/v2/admin/status",
      "http://127.0.0.1:18789/api/corehub/v2/publishers/me",
      "http://127.0.0.1:18789/api/corehub/v2/admin/support-bundle?limit=5",
      "http://127.0.0.1:18789/api/corehub/v2/submissions?status=pending_review&limit=25",
      "http://127.0.0.1:18789/api/corehub/v2/submissions?limit=25",
      "http://127.0.0.1:18789/api/corehub/v2/reviews?status=open&limit=25",
      "http://127.0.0.1:18789/api/corehub/v2/transfers?status=requested&limit=25",
    ]);
    expect(urls.every((url) => !url.startsWith("https://coreblow.com"))).toBe(true);

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.headers).toMatchObject({
      authorization: `Bearer ${GATEWAY_TOKEN}`,
      "x-corehub-token": COREHUB_TOKEN,
      "x-corehub-registry-url": "https://coreblow.com/corehub",
      "x-corehub-user": "github:coreblow-admin",
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Readiness");
    expect(text).toContain("ready");
    expect(text).toContain("State Store");
    expect(text).toContain("d1");
    expect(text).toContain("Object Store");
    expect(text).toContain("r2");
    expect(text).toContain("Pending Submissions");
    expect(text).toContain("plugin-lab");
    expect(text).toContain("Open Reviews");
    expect(text).toContain("review-plugin-lab-0-1-0");
    expect(text).toContain("Publisher Session");
    expect(text).toContain("artifact.upload");
    expect(text).toContain("Publisher Portal");
    expect(text).toContain("Ownership Requests");
    expect(text).toContain("transfer-plugin-lab-coreblow-to-example-org");

    clickButton("Details");
    await waitFor(() =>
      fetchMock.mock.calls.some(([input]) =>
        String(input).endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0"),
      ),
    );
    await view.updateComplete;
    expect(document.body.textContent).toContain("Review Detail");
    await waitFor(() =>
      (document.body.textContent ?? "").includes("Artifact checksum and publisher claim verified."),
    );
    expect(document.body.textContent).toContain("Artifact checksum and publisher claim verified.");

    clickButton("Assign");
    await view.updateComplete;
    clickButton("Assign");
    await waitFor(() =>
      fetchMock.mock.calls.some(([input]) =>
        String(input).endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/assign"),
      ),
    );
    await waitFor(() => !(document.body.textContent ?? "").includes("Working..."));
    await view.updateComplete;

    clickButton("Evidence");
    await view.updateComplete;
    await waitFor(() => (document.body.textContent ?? "").includes("Add Evidence Review"));
    fillTextarea("Evidence Summary", "Manual security note added.");
    clickButton("Add Evidence");
    await waitFor(() =>
      fetchMock.mock.calls.some(([input]) =>
        String(input).endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/evidence"),
      ),
    );
    await waitFor(() => !(document.body.textContent ?? "").includes("Working..."));
    await view.updateComplete;

    clickButton("Approve");
    await view.updateComplete;
    await waitFor(() => (document.body.textContent ?? "").includes("Approve Review"));
    clickButton("Approve");
    await waitFor(() =>
      fetchMock.mock.calls.some(([input]) =>
        String(input).endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/approve"),
      ),
    );

    const actionCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/approve"),
    );
    expect(actionCall?.[1]).toMatchObject({
      method: "POST",
      headers: expect.objectContaining({
        authorization: `Bearer ${GATEWAY_TOKEN}`,
        "x-corehub-token": COREHUB_TOKEN,
        "content-type": "application/json",
      }),
      body: JSON.stringify({ reason: undefined }),
    });

    const assignCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/assign"),
    );
    expect(assignCall?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ assignee: "github:coreblow-admin" }),
    });

    const evidenceCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/api/corehub/v2/reviews/review-plugin-lab-0-1-0/evidence"),
    );
    expect(evidenceCall?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ type: "manual_note", summary: "Manual security note added." }),
    });

    clickButton("accept");
    await waitFor(() =>
      fetchMock.mock.calls.some(([input]) =>
        String(input).endsWith("/api/corehub/v2/transfers/transfer-plugin-lab-coreblow-to-example-org/accept"),
      ),
    );
  });

  it("shows a clean error state when Gateway/CoreHub authentication fails", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(
        { error: { type: "unauthorized", message: "Unauthorized" } },
        { status: 401, statusText: "Unauthorized" },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const view = document.createElement("coreblow-corehub-view") as HTMLElement & {
      app: CoreBlowApp;
      updateComplete: Promise<boolean>;
    };
    view.app = createMockApp();
    document.body.append(view);

    await waitFor(() => (document.body.textContent ?? "").includes("CoreHub admin API unavailable"));
    await view.updateComplete;

    expect(document.body.textContent).toContain("401 Unauthorized");
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.headers).toMatchObject({
      authorization: `Bearer ${GATEWAY_TOKEN}`,
      "x-corehub-token": COREHUB_TOKEN,
    });
  });

  it("lists and toggles live plugins via Gateway WS RPC plugins.*", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: { message: "admin optional" } }, { status: 404, statusText: "Not Found" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let telegramEnabled = false;
    const requestMock = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "plugins.list") {
        return {
          plugins: [
            {
              id: "telegram",
              name: "Telegram",
              description: "Telegram bot channel",
              version: "2.6.1",
              origin: "bundled",
              enabled: telegramEnabled,
              channels: ["telegram"],
              providers: [],
              requiresEnv: ["TELEGRAM_BOT_TOKEN"],
            },
          ],
          total: 1,
        };
      }
      if (method === "plugins.setEnabled") {
        telegramEnabled = Boolean(params?.enabled);
        return {
          ok: true,
          pluginId: String(params?.id ?? "telegram"),
          enabled: telegramEnabled,
          requiresEnv: telegramEnabled ? ["TELEGRAM_BOT_TOKEN"] : [],
          restartRequired: true,
          next: ["Restart the gateway so the updated plugin configuration takes effect."],
        };
      }
      return {};
    });

    const app = createMockApp();
    (app as unknown as { gateway: { getClient: () => { connected: boolean; request: typeof requestMock } } }).gateway = {
      getClient: () => ({ connected: true, request: requestMock }),
    };

    const view = document.createElement("coreblow-corehub-view") as HTMLElement & {
      app: CoreBlowApp;
      updateComplete: Promise<boolean>;
    };
    view.app = app;
    document.body.append(view);

    await waitFor(() =>
      requestMock.mock.calls.some(([method]) => method === "plugins.list"),
    );
    await view.updateComplete;
    await waitFor(() => (document.body.textContent ?? "").includes("TELEGRAM_BOT_TOKEN"));

    expect(document.body.textContent).toContain("Gateway Plugins & Extensions");
    expect(document.body.textContent).toContain("0/1 enabled");

    clickButton("Enable");
    await waitFor(() =>
      requestMock.mock.calls.some(
        ([method, params]) =>
          method === "plugins.setEnabled" &&
          (params as Record<string, unknown>)?.id === "telegram" &&
          (params as Record<string, unknown>)?.enabled === true,
      ),
    );
    await view.updateComplete;
    await waitFor(() => (document.body.textContent ?? "").includes("1/1 enabled"));
    expect(document.body.textContent).toContain("Plugin telegram enabled in coreblow.json.");
    expect(document.body.textContent).toContain("Restart Gateway");
  });
});
