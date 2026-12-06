import fs from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { App } from "../App";
import { storageService, DEFAULT_PREFERENCES } from "../services/storage";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("App Desktop Component", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    storageService.resetCache();
    (global as any).fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [],
    } as any);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
  });

  it("instantiates App root component cleanly", () => {
    const element = <App />;
    expect(element).toBeDefined();
    expect(element.type).toBe(App);
  });

  it("enforces strict script-src/default-src CSP while allowing remote https/wss gateway connect-src", () => {
    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), "index.html"), "utf8");
    expect(indexHtml).toContain("default-src 'self'");
    expect(indexHtml).toContain("script-src 'self'");
    expect(indexHtml).toMatch(
      /connect-src[^"]*http:\/\/127\.0\.0\.1:\*[^"]*ws:\/\/127\.0\.0\.1:\*[^"]*http:\/\/localhost:\*[^"]*ws:\/\/localhost:\*[^"]*https:[^"]*wss:/,
    );
  });

  it("passes selected non-Anthropic activeModel from Composer through App handleSend to /api/corehub/chat/react", async () => {
    storageService.savePreferences({
      ...DEFAULT_PREFERENCES,
      setupCompleted: true,
      onboardingCompleted: true,
      activeModel: "gemini-2.5-pro",
      modelTier: "Balanced",
    });

    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/corehub/chat/react")) {
        return {
          ok: true,
          status: 200,
          body: {
            getReader: () => {
              let idx = 0;
              const chunks = [
                'data: {"choices":[{"delta":{"content":"Gemini reply"}}]}\n\n',
                "data: [DONE]\n\n",
              ];
              return {
                read: async () =>
                  idx < chunks.length
                    ? { value: encoder.encode(chunks[idx++]), done: false }
                    : { value: undefined, done: true },
              };
            },
          },
        } as any;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, nodes: [], sessions: [], paused: false }),
      } as any;
    });
    (global as any).fetch = fetchMock;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<App />);
    });

    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setter?.call(textarea, "Test non-Anthropic model routing");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
      textarea?.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const sendBtn = container.querySelector<HTMLButtonElement>('button[title="Send message"]');
    expect(sendBtn).not.toBeNull();

    await act(async () => {
      sendBtn?.click();
    });

    const chatCall = fetchMock.mock.calls.find(([u]) =>
      String(u).endsWith("/api/corehub/chat/react"),
    );
    expect(chatCall).toBeDefined();
    const payload = JSON.parse(String((chatCall?.[1] as RequestInit)?.body));
    expect(payload.model).toBe("gemini-2.5-pro");
    expect(payload.model).not.toBe("claude-3-7-sonnet-20250219");
    expect(payload.auxiliaryModel).toBe("coreblow/fast");
    expect(payload.security).toBeDefined();
    expect(payload.security.guardrailsPolicy).toBe("coding-safe");
    expect(payload.executionProfile).toBe("Workspace");
  });
});
