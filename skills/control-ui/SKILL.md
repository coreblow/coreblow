---
name: control-ui
description: "Open and troubleshoot the CoreBlow Web Control UI safely using one-time bootstrap handoff links (`coreblow dashboard`) instead of unauthenticated URLs."
user-invocable: true
---

# Control UI

Always use the CoreBlow CLI handoff flow when opening or troubleshooting the Web Control UI.

## Opening the Web UI from CLI, TUI, or Chat

When the user asks to open the Web UI, Dashboard, or Control UI:

1. Run `coreblow dashboard` directly on the Gateway host.
   - `coreblow dashboard` performs a Gateway HTTP readiness check, mints a single-use `bootstrapToken` scoped to `operator` / `operator.admin`, and opens a private local `handoff.html` redirect so credentials do not leak into process arguments.
   - In headless or SSH environments where a local browser is unavailable, run `coreblow dashboard --no-open` to generate and print the one-time handoff URL (`#bootstrapToken=...&gatewayUrl=...`) and SSH port-forwarding hint.
2. **Never** open or print a bare unauthenticated URL such as `http://127.0.0.1:19496/` or `http://127.0.0.1:19496/#overview` for initial browser pairing. Without a `#bootstrapToken=`, stored `deviceToken`, or manual token, the Gateway rejects WebSocket handshakes with `code=1008` (`unauthorized: gateway token missing`).

## Troubleshooting `1008` Authentication Errors

If the Control UI shows **Gateway Authentication Required (1008)** or `unauthorized: gateway token missing`:

1. Verify the Gateway is running (`coreblow gateway status` or `coreblow status`).
2. Run `coreblow dashboard` in the terminal to open a fresh one-time `bootstrapToken` pairing link.
3. Once paired, the browser stores a per-device `deviceToken` locally and clears `#bootstrapToken=` from the address bar so subsequent visits to `http://127.0.0.1:19496/` reconnect automatically.
