import { describe, expect, it } from "vitest";
import { checkBrowserOrigin } from "./origin-check.js";

describe("checkBrowserOrigin", () => {
  it.each([
    {
      name: "accepts host-header fallback when explicitly enabled",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://127.0.0.1:18789",
        allowHostHeaderOriginFallback: true,
      },
      expected: { ok: true as const, matchedBy: "host-header-fallback" as const },
    },
    {
      name: "rejects same-origin host matches when fallback is disabled",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "https://gateway.example.com:18789",
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: "accepts local loopback mismatches for local clients",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://localhost:5173",
        isLocalClient: true,
      },
      expected: { ok: true as const, matchedBy: "local-loopback" as const },
    },
    {
      name: "rejects loopback mismatches for non-local clients",
      input: {
        requestHost: "127.0.0.1:18789",
        origin: "http://localhost:5173",
        isLocalClient: false,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: "accepts trimmed lowercase-normalized allowlist matches",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "https://CONTROL.example.com",
        allowedOrigins: [" https://control.example.com "],
      },
      expected: { ok: true as const, matchedBy: "allowlist" as const },
    },
    {
      name: "accepts wildcard allowlists even alongside specific entries",
      input: {
        requestHost: "gateway.tailnet.ts.net:18789",
        origin: "https://any-origin.example.com",
        allowedOrigins: ["https://control.example.com", " * "],
      },
      expected: { ok: true as const, matchedBy: "allowlist" as const },
    },
    {
      name: "rejects missing origin",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "",
      },
      expected: { ok: false as const, reason: "origin missing or invalid" },
    },
    {
      name: 'rejects literal "null" origin for non-local clients',
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "null",
        isLocalClient: false,
      },
      expected: { ok: false as const, reason: "origin missing or invalid" },
    },
    {
      name: 'accepts literal "null" origin for local packaged Electron clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "null",
        isLocalClient: true,
      },
      expected: { ok: true as const, matchedBy: "local-file" as const },
    },
    {
      name: 'accepts "file://" origin for local packaged Electron clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "file://",
        isLocalClient: true,
      },
      expected: { ok: true as const, matchedBy: "local-file" as const },
    },
    {
      name: 'rejects "file://" origin for non-local clients',
      input: {
        requestHost: "gateway.example.com:19496",
        origin: "file://",
        isLocalClient: false,
      },
      expected: { ok: false as const, reason: "origin missing or invalid" },
    },
    {
      name: 'accepts "tauri://localhost" origin for local Tauri clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "tauri://localhost",
        isLocalClient: true,
      },
      expected: { ok: true as const, matchedBy: "local-tauri" as const },
    },
    {
      name: 'accepts "http://tauri.localhost" origin for local Tauri clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "http://tauri.localhost",
        isLocalClient: true,
      },
      expected: { ok: true as const, matchedBy: "local-tauri" as const },
    },
    {
      name: 'accepts "https://tauri.localhost" origin for local Tauri clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "https://tauri.localhost",
        isLocalClient: true,
      },
      expected: { ok: true as const, matchedBy: "local-tauri" as const },
    },
    {
      name: "accepts trimmed case-insensitive Tauri origins for local clients",
      input: {
        requestHost: "127.0.0.1:19496",
        origin: " TAURI://LOCALHOST ",
        isLocalClient: true,
      },
      expected: { ok: true as const, matchedBy: "local-tauri" as const },
    },
    {
      name: 'rejects "tauri://localhost" origin for non-local clients',
      input: {
        requestHost: "gateway.example.com:19496",
        origin: "tauri://localhost",
        isLocalClient: false,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "http://tauri.localhost" origin for non-local clients',
      input: {
        requestHost: "gateway.example.com:19496",
        origin: "http://tauri.localhost",
        isLocalClient: false,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "https://tauri.localhost" origin for non-local clients',
      input: {
        requestHost: "gateway.example.com:19496",
        origin: "https://tauri.localhost",
        isLocalClient: false,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "tauri://localhost" origin when isLocalClient is omitted',
      input: {
        requestHost: "gateway.example.com:19496",
        origin: "tauri://localhost",
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "http://tauri.localhost" origin when isLocalClient is omitted',
      input: {
        requestHost: "gateway.example.com:19496",
        origin: "http://tauri.localhost",
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "https://tauri.localhost" origin when isLocalClient is omitted',
      input: {
        requestHost: "gateway.example.com:19496",
        origin: "https://tauri.localhost",
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "tauri://evil.example" even for local clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "tauri://evil.example",
        isLocalClient: true,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "http://tauri.localhost.evil.com" even for local clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "http://tauri.localhost.evil.com",
        isLocalClient: true,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "https://evil.tauri.localhost" even for local clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "https://evil.tauri.localhost",
        isLocalClient: true,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "tauri://localhost:9999" with port even for local clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "tauri://localhost:9999",
        isLocalClient: true,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "tauri://127.0.0.1" even for local clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "tauri://127.0.0.1",
        isLocalClient: true,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: 'rejects "http://tauri.localhost:8080" with port even for local clients',
      input: {
        requestHost: "127.0.0.1:19496",
        origin: "http://tauri.localhost:8080",
        isLocalClient: true,
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
    {
      name: "rejects malformed origin URLs",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "not a url",
      },
      expected: { ok: false as const, reason: "origin missing or invalid" },
    },
    {
      name: "rejects mismatched origins",
      input: {
        requestHost: "gateway.example.com:18789",
        origin: "https://attacker.example.com",
      },
      expected: { ok: false as const, reason: "origin not allowed" },
    },
  ])("$name", ({ input, expected }) => {
    expect(checkBrowserOrigin(input)).toEqual(expected);
  });
});
