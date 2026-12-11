# CoreBlow Changelog

All notable changes to this project will be documented in this file.
Entries are listed newest-first within each version block.
Changelog covers user-facing changes only; internal/meta notes are omitted.

## [2.6.1-beta.3] - 2026-12-08

### Changes

- **Unified `coreblow auth` CLI & TUI `/auth` Modal:** Consolidated API key management into `coreblow auth` (interactive menu when run bare, `list`/`status`, `add`/`set` with follow-up model picker prompt, `remove`/`rm`/`logout` across `auth-profiles.json`, custom providers, credential pools, and env vars, plus `reset` for cooldowns), added interactive `coreblow models remove` picker for saved models, fallbacks, and aliases, and exposed `/auth` (alias `/keys`) inside the TUI to manage all credentials in one view.
- **TUI Session Isolation, ToolRow Layout & Exec Approval Modal:** Isolate each TUI launch into its own session (`agent:main:tui:<8hex>`) by default while supporting `--session <key>` and `Ctrl+P` to resume earlier sessions; fix Ink `ToolRow` flex truncation and `pending_approval` detection so tools awaiting approval show an approval-required indicator instead of a false success checkmark; and wire Gateway `exec.approval.requested` events directly to the interactive TUI `ApprovalModal` (`exec.approval.resolve`).
- **Clean Local Operator Prompts & Opt-In `HEARTBEAT.md`:** Omit untrusted `Sender` metadata blocks on authenticated local operator direct sessions (TUI, Web Control UI, and Desktop), update the default `HEARTBEAT.md` workspace template to a comment-only opt-in stub, and treat markdown fenced code blocks and literal `HEARTBEAT_OK` lines as effectively empty during heartbeat checks.
- **OS Sandbox Defaults, Smart Risk Reviewer, Coding-Safe Guardrails & Desktop Security Presets:** Enable OS-level write isolation by default in `Workspace` and `Guarded` profiles (`src/security/os-sandbox.ts` via Apple Seatbelt `sandbox-exec` on macOS and Bubblewrap `bwrap` on Linux, protecting workspace dotfiles and blocking credential directory reads while keeping developer toolchain caches writable, exposed via `GET /api/corehub/security/status`); add `src/security/smart-approval.ts` with 4-tier command risk classification (`safe`, `flagged`, `manual-only`, `hardline`), unquoted `#` comment stripping, fail-closed auxiliary LLM risk review (`APPROVE`/`DENY`/`ESCALATE`), and a 3-strike consecutive-denial circuit breaker; introduce the `coding-safe` enforcement policy across `GuardrailsEngine`, `ContentFilter`, `PIIScanner`, and `SecretRedactor` to suppress false positives on technical coding terms, private/loopback IPv4 addresses, non-Luhn 16-digit numbers, and unformatted numeric timestamps/build IDs; enforce a shared `IterationBudget` across ReAct turns and delegated subagents plus a 3-strike identical tool-failure circuit breaker; and add three 1-click security presets (`Coding Safe (Recommended)`, `Public Channel / Strict`, `Trusted Power Operator`) and a live OS Sandbox Runtime Status badge in Desktop Settings → Safety & Permissions.
- **Unified Cross-Surface Auth Catalog & Provider Sync (`/api/corehub/auth/*`):** Extract the canonical 43-provider `KNOWN_AUTH_PROVIDERS` catalog (plus Ollama and Custom) (`src/commands/auth/known-providers.ts`) and shared endpoint discovery helpers (`src/cli/provider-endpoint-discovery.ts`) across CLI, TUI (`FirstRunWizard.tsx` using normalized `google` IDs with legacy `gemini` alias support), Gateway (`GET /api/corehub/auth/providers`, `POST /api/corehub/auth/credentials`, `POST /api/corehub/auth/models/discover`, `DELETE /api/corehub/auth/credentials/:id`), and CoreBlow Studio Desktop onboarding & Settings (`(Synced ✓)` indicators, 2-field Custom OpenAI-Compatible Endpoint with `/models` discovery, editable Local Ollama setup without clobbering `COREBLOW_CUSTOM_BASE_URL`, and canonical persistence to `auth-profiles.json`, `coreblow.json`, and atomic `0600` `.env`).
- **Redesigned Interactive Setup Wizard, Live `/models` Auto-Sync & Reasoning Effort:** Redesigned `FirstRunWizard` with adaptive Light/Dark radio controls and four entry paths (API Key, Local/Custom Endpoint, Full Setup, and Blank Slate) wired directly to bare `coreblow setup`; enabled automatic live `/models` discovery across cloud and local providers (OpenAI-compatible, Anthropic, Google Gemini, plus Xiaomi MiMo standard `sk-` and regional Token Plan `tp-`/`ttp-` cluster auto-detection synced to `models.providers`); added the `Select reasoning effort:` step (`minimal`, `low`, `medium`, `high`, `xhigh`, `adaptive`, `Disable reasoning`, `Skip`) saved to `agents.defaults.thinkingDefault`; and added a formatted CoreBlow post-setup completion summary with follow-up CLI commands and macOS Full Disk Access guidance.
- **Installer Banner, Live Spinner & Binary Handoff (`scripts/install.sh`):** Added a boxed CoreBlow installer header, colored stage icons, and a live Braille progress spinner with elapsed timer; updated post-install handoff to invoke the freshly installed `coreblow setup` binary directly, warn when another `coreblow` binary shadows `PATH`, and automatically rebuild on `--from-source` updates.
- **Core Runtime Performance & Fail-Fast Container Build:** Switched Gateway file logging (`src/logging/logger.ts`) to asynchronous buffered writes with a `4 MB` backpressure cap and graceful exit flush, cached compiled redaction regexes (`256`-entry bounded cache) and logging config lookups (`5s` TTL) in `src/logging/redact.ts`, reduced linear hybrid BM25 normalization (`src/memory/hybrid-search.ts`) to single-pass `O(N)`, and updated `Dockerfile` to fail fast on `RUN pnpm build` with `CMD ["node", "dist/index.js"]`.
- **Optional `@coreblow/native` Pure-Rust N-API v9 Acceleration Layer:** Added the pure-Rust `crates/coreblow-native` N-API v9 crate and `@coreblow/native` loader (`packages/native/index.ts`, opt-out via `COREBLOW_DISABLE_NATIVE=1`) providing Unix `*at` pinned filesystem writes (`fs_pinned`), sinc PCM resampling and G.711 μ-law codecs (`audio_dsp`, with direct triple resolution in `extensions/voice-call/src/telephony-audio.ts`), binary `f32` vector encoding and batch cosine top-K search (`memory_engine`), ReDoS-free `AhoCorasick` + `RegexSet` secret redaction (`security_scan`), and streaming `.zip`/`.tar`/`.tar.gz` extraction with traversal, symlink, and size guards (`archive_safe`)—all with transparent pure-TypeScript fallbacks, per-triple `@coreblow/native-*` packaging across 8 platform targets (`scripts/stage-native-npm-packages.mjs`), gated OIDC publishing (`scripts/publish-native-packages.mjs`), and release-sync native version guards (`scripts/check-release-sync.mjs`).
- **Rust `coreblow-execd` Sandbox Sidecar:** Added the standalone pure-Rust `crates/coreblow-execd` execution sidecar and TypeScript client (`src/execution/execd-client.ts`, controlled via `COREBLOW_EXECD_PATH` and `COREBLOW_DISABLE_EXECD=1`) using 5-byte length-prefixed binary stdio framing (`0x01`–`0x05`, `16 MiB` max frame) for raw stdout/stderr/stdin streaming, OS-native isolation (`seatbelt` on macOS, `landlock` LSM ABI probing with `bwrap` and `direct` fallbacks on Linux, and `direct` Windows `cmd` execution), and automatic fallback to `buildSandboxedCommand` in `src/execution/execution-backend.ts`.
- **Standalone Pure-Rust `coreblow-bench` CLI Crate:** Added `crates/coreblow-bench` for zero-jitter HTTP/1.1 benchmarking against Gateway endpoints (default `http://127.0.0.1:19496/health`), reporting concurrent connect, TTFB, and RTT latency percentiles (`p50`/`p90`/`p95`/`p99`), throughput, status-code counts, and RTT histograms in human table, `--json`, or `--markdown` formats.
- **Parallel Tauri 2.0 Rust Desktop Shell (PoC):** Added a parallel Proof-of-Concept Tauri 2.0 Rust shell under `apps/desktop/src-tauri/` alongside the canonical production Electron `apps/desktop/` shell, featuring `custom-protocol` frontend asset embedding, a zero-dependency frontend bridge (`apps/desktop/src/bridge/tauri-bridge.ts`), local `tauri:`/`ipc:` CSP directives in `apps/desktop/index.html`, local-only Tauri origin allowances (`tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost` strictly gated on `isLocalClient: true`) in `src/gateway/origin-check.ts`, and 3-OS PoC CI verification (`.github/workflows/desktop-tauri-ci.yml`).
- **Interactive Ink TUI Slash Catalog Expansion (89 Canonical Commands) & Composer Upgrades:** Expanded `src/tui/slash-registry.ts` and `src/tui/ink/slash-dispatch.ts` to 89 canonical slash commands across Session, Context, Background & Automation, Info, Configuration, Tools & Skills, and Exit categories; added the interactive fuzzy `CommandPaletteModal` (`/palette` and `Ctrl+K`), `Up`/`Down` prompt history (`InputHistoryRing`), `PageUp`/`PageDown` (`Shift+Up`/`Shift+Down`) transcript scrolling, runtime color skins (`/skin auto|dark|light|ocean|mono`), `$EDITOR` prompt composition (`/prompt` / `/compose` and `Ctrl+G`), clipboard and local image attachments (`/paste` / `Alt+V` and `/image <path>`), `/queue` (`/q`) prompt queue CRUD with auto-drain, `/loop` recurring in-session prompts, `/worktree` Git worktree management, `/backup` snapshot management, `/save` & `/export` styled HTML export with secret redaction, `/copy [N]`, `/diff` flags, `/curator` `pin`/`archive`/`list-archived`, `/kanban` CRUD, `/plugins` toggles, `/personality`, `/toolsets`, `/tools`, `/timestamps`, `/statusbar`, `/footer`, `/redraw`, `/exit --delete`, and full `/goal` contract subcommands (`show`, `add`, `remove`, `subgoals`, `gate add`, `pause`, `resume`, `unwait`).

### Fixes

- **Auth Config Schema, Pool Live Reload & Model Picker Prefixes:** Stopped `coreblow auth set` from writing invalid root `provider`/`providers` keys to `coreblow.json`, added automatic `coreblow doctor` migration for legacy root provider keys, added disk `mtime` auto-reload and `COREBLOW_STATE_DIR` support to `CredentialPoolManager`, and fixed `normalizeModelId` so multi-segment model IDs (such as `openrouter/nvidia/...` and `custom-.../...`) preserve their provider prefix when selected in `/model`.
- **Web Control UI Gateway Contract Alignment:** Align `ModelsView` `config.patch` payloads with strict `CoreBlowSchema` (`agents.defaults.model` `primary` + `fallbacks`, `models.mode` `merge`/`replace`, `env.vars`/`models.providers` without unsupported `enabled` keys, and `plugins.entries.<id>.enabled`); align `ChannelsView` to global `session.dmScope` and channel-specific credential keys (`telegram`/`slack` `botToken`, `discord` `token`, `signal` `account`); refresh `baseHash` and surface or roll back errors across `ModelsView`, `ChannelsView`, and `McpView` (reserving offline MCP placeholders strictly for disconnected mode); add Bearer auth and `coreBlowGatewayHttpBaseUrl` support to CoreHub storefront fetches and `/api/corehub/rollback`; route `AgentsView` chat navigation to `agent:<id>:main`; align `ConfigView` offline defaults to `~/.coreblow/coreblow.json`; and remove stale version labels from `ui/index.html`.
- **CoreBlow Studio Desktop & Gateway Hardening:** Allow local-only packaged Electron `Origin: null` and `file://` origins in `checkBrowserOrigin` (`local-file` match strictly for `isLocalClient: true`) alongside `OPTIONS` preflight `Access-Control-Request-Method` handling on CoreHub/Cory mutation routes; permit remote HTTPS/WSS/HTTP/WS gateways in Desktop CSP `connect-src`/`frame-src` while keeping `default-src 'self'` and `script-src 'self'` strict; propagate composer `activeModel` directly to `streamReAct` without hardcoded `modelTier` overrides; use authenticated `fetch()` SSE streaming for War Room screen frames when a Gateway Bearer token is configured; switch external terminal launching (`apps/desktop/electron/terminal-launcher.ts`) to `shell: false` argument arrays; handle both desktop-managed and externally-managed daemons in Tray Restart Gateway (`coreblow gateway restart` + user guidance); and surface `runtimeSyncStatus` feedback plus interactive SSH tunnel configuration and reconnect verification in Desktop Settings.
- **Defense-in-Depth Security Audit Remediation (Sandbox, Electron IPC, Gateway Auth, Zone 0 & SSRF):** Reject compound, chained, redirected, or substituted commands (`&&`, `;`, `|`, `$()`, backticks, newlines) in `docker`/`podman` OS sandbox exclusions, escape Seatbelt S-expression paths and single-quote Bubblewrap arguments, and terminate SSH backend options with `--` while rejecting `-`-prefixed hostnames (`buildSshArgs`); enforce `will-navigate`, `will-attach-webview`, and trusted renderer origin verification (`apps/desktop/electron/ipc-guard.ts`) across all Electron `ipcMain` handlers; require scoped Gateway auth and validated browser `Origin` (removing wildcard `*` CORS) on sensitive CoreHub and Cory routes (`/api/corehub/{auth/*,providers/pools,sessions*,nodes,checkpoints,mcp/servers,pairing,channels,config}` and `/api/cory/*`) plus atomic `0600` writes for `channels/config.json`; block newline and process-substitution allowlist bypasses (`matchesAllowlistSafely`) and isolate Trust Zone `0` (`zone0`/`public`/`webhook`) from mutating durable Cory memory across prompt directives, `memory_store`, and Dialectic User Modeling; enforce URL scheme, metadata IP, and redirect validation on `/api/corehub/auth/models/discover`, `/api/corehub/auth/credentials`, and `web_fetch` (`browserPrivateUrlGuard`); wire Desktop runtime settings (`maxSubagentDepth`, `maxParallelSubagents`, `contextCompressionEnabled`, `protectLastMessages`, `persistentShell`, `browserPrivateUrlGuard`) end-to-end; switch `PIIScanner` to single-pass offset replacement; and handle prerelease distribution skipping cleanly in `scripts/fleet/fleet-engine.mjs status`.
- **Clean-Install Provider Discovery, Gateway Auth Reload & First-Run Wizard Input Stability:** Treat `auth.profiles.*` config updates as a no-op reload in the Gateway so saving provider credentials from Desktop or CLI never triggers an unexpected daemon exit, and automatically respawn the Desktop-managed Gateway with bounded backoff on unexpected exits; scope default provider environment discovery (`coreblow model`, `coreblow auth list`, and TUI `/model`) to CoreBlow-managed state (`.env` and `coreblow.json`) so ambient shell API keys no longer pre-populate unconfigured clean installs; and keep the TUI `FirstRunWizard` Ink `useInput` listener stable across renders to prevent dropped keystrokes during rapid step transitions.
- **Ink TUI Scrollback Stability, Silent Console Logs, Reasoning Hydration & Hero Cleanup:** Prevented `WelcomeHero` horizontal border wrapping and duplicate scrollback frames on short or resized terminals by enforcing safe column/row budgets (`WIDE_DASHBOARD_MIN_ROWS = 30`), removing forced root `minHeight`, and debouncing TTY resize redraws; silenced subsystem console logging while Ink owns the TTY so raw `[agent/embedded]` diagnostics never corrupt the active chat screen; hydrated `CoreBlowApp` reasoning effort from saved `agents.defaults.thinkingDefault`; and removed the retired `pixel-octopus` hero renderer so the TUI and CLI `--fetch` consistently display the CoreBlow Braille swirl logo.
- **Cross-OS Rust, Native Packaging & Desktop PoC Stabilization:** Stripped local `.node` binaries from the root `@coreblow/native` package manifest so prebuilt platform packages stay isolated per triple, fixed a duplicate spread property in `apps/desktop/src/services/gateway-client.ts`, resolved Linux/Windows/musl cross-compilation and Tauri icon packaging issues across `crates/coreblow-native`, `crates/coreblow-execd`, and `apps/desktop/src-tauri/`, added a no-Cargo multi-arch Docker regression guard (`src/dockerfile.test.ts`), and migrated retired `macos-14` runner labels to `macos-latest` across native and Tauri CI workflows.
- **Ink TUI Routing, Embedded Backend & Provider Discovery Fixes:** Enabled Gateway slash passthrough (`GATEWAY_PASSTHROUGH_COMMANDS`) in `src/tui/ink/slash-dispatch.ts` so all 29 previously blocked Gateway commands forward cleanly instead of failing locally; handled `chat.side_result` events in `src/tui/ink/CoreBlowApp.tsx` so `/btw` side answers display in Ink TUI; replaced no-op `patchSession` and `resetSession` stubs in `src/tui/embedded-backend.ts` with real per-session state, fresh session ID rotation, and an autonomous `/goal` continuation loop (`maybeEvaluateGoalContinuation`); enforced `permissionMode` (`manual`, `acceptEdits`, `plan`, `auto`) in `setEmbeddedExecApprovalHandler` and backend sync alongside `.coreblow/plans/<slug>.md` creation on `/plan`; implemented all four `/rewind` modes (`code`, `conversation`, `both`, `fork`), `/compact` `here [N]`/`focus`/`--preview` with Gateway sync, explicit `/effort off` and `max`/`--global` handling, `ApprovalModal` steering comment forwarding, live `/api/corehub/channels` probing in `BotsModal.tsx`, `\`+Enter cursor advancement and `Alt+Enter` newlines; added `normalizeNvidiaModelId` in `extensions/nvidia/index.ts` so `nvidia/nemotron-*` model refs resolve without `Unknown model` errors; and fixed `autoDiscoverRuntimeEndpoints` in `src/agents/coreblow-react-engine.ts` so configured `custom/*` and `COREBLOW_CUSTOM_BASE_URL` endpoints take precedence over unrelated ambient environment API keys.

## [2.6.1-beta.2] - 2026-12-02

### Fixes

- **Config Schema Version Sync:** Synchronized `src/config/schema.base.generated.ts` version metadata with the prerelease runtime version via `pnpm build:config-schema` so Gateway config schema checks align cleanly with the CLI and Desktop release builds.

## [2.6.1-beta.1] - 2026-12-02

### Highlights

- **CLI & TUI Experience:** Unified chat entrypoint, live-detected `coreblow model` picker with unconfigured default model kept empty, `30x14` Braille hero & orbital logo dashboard (`--fetch`), unified slash-command & skills registry, native terminal foreground legibility across Light/Dark themes, borderless `/help`, startup race & Esc/Ctrl+C/Ctrl+D modal deadlock fixes, and UX polish including faster cold start on `coreblow model --json` by avoiding eager TypeBox/jiti warmup.
- **Staged Installer & Safe Uninstall:** Upgraded `scripts/install.sh` to a 100% POSIX `sh` staged bootstrapper (`--manifest`, `--stage`, `--json`, `--dry-run`, `--channel`, SHA-256 Node.js 22 LTS verification, broken checkout quarantine, dirty-tree autostash, atomic `# CoreBlow` RC entries, `install-receipt.json`), added a `zsh` `compdef` guard in `src/cli/completion-cli.ts`, and hardened `coreblow uninstall` (`--full`, `--keep-data`, `--data`, `--gui`, Whole-Home/workspace/sibling-profile guards, Desktop/shell cleanup, and runtime/source preservation under `--data`).
- **Web Control UI:** Added Workspace Drawer (`workspace.files`/`workspace.read`), `/goal` contract management, `/` slash-command and skills autocomplete synced with `commands.list`, image attachments, and dynamic version & Gateway status sync.
- **Security & Release Hardening:** Added transitive `cross-spawn` override (`GHSA-ghv9-86vm-4v8m`), SemVer prerelease release workflow guards (`npm --tag beta`, GitHub Pre-release `make_latest: false`, Docker `:beta`), canonical `docs.coreblow.com` links, and cross-repo docs snapshot freshness enforcement.

## [2.6.0] - 2026-11-27

### Highlights

- **Production Rewiring & Diagnostics:** Wired codex route warnings, device pairing checks, and plugin registry diagnostics into `coreblow doctor`; enforced dependency denylist checks during plugin installation (`src/plugins/install.ts`); wired staged `package-update-steps` with backup and rollback into `coreblow update`; retired duplicate `src/utils/log-redaction.ts`.
- **Monorepo Root & Workspace Hygiene:** Removed 14 dead root dotfiles/configs and obsolete `docker-setup.sh` / `changelog/v0.1.0.md`, relocated PaaS templates (`fly.toml`, `fly.private.toml`, `render.yaml`) to `deploy/examples/`, and removed inactive companion apps (`apps/ios`, `apps/macos-mlx-tts`, `apps/swabble`) plus superseded legacy packages (`packages/gateway-sdk`, `packages/plugin-package-contract`, `packages/sdk`) while preserving `apps/shared/`, `packages/plugin-sdk/`, and `packages/memory-host-sdk/`.

## [2.5.0] (2026-11-27)

### Highlights

- **Persistent Cloud MicroVM Backends:** Added unified `PersistentSandboxSession` contract, real Daytona & E2B REST API adapters (`create`, `exec`, `syncFilesToSandbox`/`syncFilesFromSandbox`, `pause`, `resume`, `destroy`), and lazy-loaded `coreblow sandbox` CLI.
- **CoreFlow Deterministic PR 5-Gate & 3-Tier Auto-Bypass:** Added zero-token Gates 1–4 (`typecheck`, `lint`, `unit_tests`, `security`), hard 2-retry circuit breaker, single-pass diff-only Gate 5 auditor (Tier 2), 3-tier auto-bypass router in `CognitiveCoordinator`, and CoreFlow branding with backward-compatible `/api/corehub/war-room/*` route aliases.
- **Security & Supply-Chain Hardening:** Added SHA-pinned OSV-Scanner (`v2.7.1`) and blocking `pnpm audit --prod --audit-level=critical` in `.github/workflows/security.yml`, plus explicit third-party plugin consent checks and sync/async fault containment in `src/plugins/loader.ts`.
- **Zero-Friction Cross-Platform Distribution:** Wired native Windows `install.ps1` and auto-Node 22 Unix installers into `fleet-engine.mjs sync` (6/6 targets) and `check-ecosystem-contracts.mjs`, plus Light/Dark transparent `README.md` banner and `.svg` badges.

## [2.4.0] (2026-11-27)

### Highlights

- **Security Audit Speedup & OWASP Agentic AI Policy Bridge:** Accelerated `coreblow security audit` by 12.7x (`23.2s` -> `1.82s` standalone, `1.96s` with `coreblow-trust`) by skipping eager context-window warmup on `security` CLI invocations and parallelizing filesystem collectors; added optional `coreblow-trust` OWASP Top 10 for Agentic AI evaluation (`$PATH` / `COREBLOW_TRUST_BIN`, 100% standalone-safe when absent).
- **Sandbox Execution Hardening:** Removed unimplemented cloud backend fake-success stubs (`daytona`, `modal`, `vercel`, `e2b`) in favor of fail-closed `<BACKEND>_NOT_IMPLEMENTED` responses, and enforced `--read-only` + `--tmpfs /tmp:rw,noexec,nosuid,size=64m` on the Docker backend.
- **Declarative Satellite Fleet Engine:** Added `scripts/fleet/fleet-manifest.json` and `scripts/fleet/fleet-engine.mjs` (`status`, `verify`, `sync`) to deterministically synchronize distribution satellites across the 12-repo active public fleet.
- **Codebase Diet & Extension Hardening:** Removed 438 verified dead source/legacy files (~27.8k LOC) with zero regressions and hardened preview extension metadata across `./extensions/`.
- **Release Automation:** Updated `.github/workflows/coreblow-npm-release.yml` for SemVer tags and tokenless npm OIDC Trusted Publishing with SLSA provenance, and cleaned up `.github/workflows/desktop-release.yml`.

## [2.3.1] (2026-11-26)

### Fixes

- **Desktop Release CI (`desktop-release.yml`):** Unset empty `CSC_LINK` and `CSC_KEY_PASSWORD` variables on macOS packaging runners and added `homepage`, author email, and Linux `.deb` `maintainer` metadata in `@coreblow/desktop` and `electron-builder.json`.
- **Docker Release CI (`docker-release.yml`):** Refactored `Dockerfile.sandbox-common` into a self-contained multi-stage build while keeping `dist` excluded in `.dockerignore`, parameterized `BASE_IMAGE` across `Dockerfile.sandbox` and `Dockerfile.sandbox-browser`, restored `USER root` before `apt-get` inside `Dockerfile.sandbox-browser`, and aligned sandbox container `WORKDIR` and `CMD` to `/app` and `dist/entry.js`.

## [2.3.0] (2026-11-26)

### Highlights

- **Fast CLI Cold-Start (`dist/entry.js`):** Switched CLI entrypoint to direct `dist/entry.js` execution with lazy command module loading, achieving 3x-24x faster startup (`--version` 82.5ms, `--help` 100.3ms, `doctor --net --json` 204.5ms, `mcp --help` 126.4ms).
- **Lean npm Package Distribution:** Reduced unpacked npm tarball size by 28.6% to 74.7 MB by excluding uncompiled `src/**/*.ts` sources while bundling compiled `dist/canvas-host/a2ui/` runtime assets.
- **Micro 8-Bit CLI WelcomeHero & Adaptive Wordmark:** Redesigned the CLI WelcomeHero banner with a seamless Micro 8-bit CoreBlow Pixel Octopus (`14x10`) and Light/Dark terminal-adaptive `COREBLOW` block wordmark.
- **Desktop Daemon Spawn Compatibility:** Improved CoreBlow Desktop daemon launching with verified host Node >= 22.12 binary resolution across desktop environments.
- **Repository Hygiene & CI Stabilization:** Completed brand sovereignty cleanup, repository hygiene updates, and 4-shard parallel CI stabilization.

## [2.2.0] (2026-11-25)

### Highlights

- **Unified Cross-Platform CoreBlow Desktop (`apps/desktop/`):** Consolidated macOS, Linux, and Windows into a single Electron desktop shell (`apps/desktop/`) and retired the legacy `apps/macos/` Swift target, `appcast.xml`, and `macos-release.yml`.
- **Built-In Menu Bar & System Tray:** Added an integrated native Menu Bar icon (macOS template icon) and System Tray (Windows/Linux) directly inside CoreBlow Desktop with live Gateway Online/Offline status, Open CoreBlow, New Chat (`coreblow:tray:new-chat`), Restart Gateway, Check for Updates, and Quit CoreBlow actions plus graceful hide-to-tray window closing.
- **Automatic Update Notifications (`electron-updater`):** Added GitHub Releases update detection (`electron/updater.ts`), a dismissible update banner in the desktop window, manual **Check for Updates** controls in General & About Settings, an **Automatically Check for Updates** toggle, and offline-resilient error handling.
- **Cross-Platform Desktop Build & Release Matrix:** Replaced POSIX build commands in `@coreblow/desktop` with Node-native scripts, restored native window frames on Windows and Linux with OS-aware PATH separators and default shells, configured macOS entitlements in `apps/desktop/build/entitlements.mac.plist`, and added `.github/workflows/desktop-release.yml` for multi-OS `.dmg`, `.zip`, `.AppImage`, `.deb`, `.exe`, `latest*.yml`, `SHA256SUMS.txt`, and provenance attestations.

## [2.1.5] (2026-11-25)

### Fixes

- **Web Control UI & Build Pipeline:** Fixed `pnpm build` ordering so `dist/control-ui/` is preserved after runtime bundling; implemented WebCrypto Ed25519 challenge-response Gateway WS authentication (`coreblow-control-ui`) and an interactive Gateway URL/token connect form in Overview; replaced `javascript:void(0)` links, inline `onmouseover`/`onmouseout` handlers, and CSP-blocked external frames in CoreHub; aligned `/api/corehub/nodes` and `/api/nodes` + `/sync-sessions` + `/api/corehub/v2/*` Gateway routes; and fixed Command Palette (`⌘K`) toggle semantics.
- **CoreBlow Studio Desktop:** Propagated `COREBLOW_GATEWAY_URL`/`COREBLOW_GATEWAY_PORT` into Electron preload/renderer, removed `'unsafe-eval'` from Desktop CSP while allowing local Gateway sockets, and ensured spawned local Gateway processes set `ELECTRON_RUN_AS_NODE=1`.
- **Plugin Loading, MCP & Diagnostics:** Fixed the circular `jiti` import crash blocking `memory-core` in `src/auto-reply/reply/queue/cleanup.ts` and `src/auto-reply/reply/abort.ts`, aligned `google-meet` and `qqbot` host compatibility bounds, updated `coreblow mcp serve` to expose all 75 sovereign native tools standalone over stdio (with `--url` / `--channel-bridge` for channel bridging), and added fast compatibility checking in `coreblow status --all` to complete in under 5 seconds.
- **CoreChat Go Client:** Added Gateway v3 `connect` WebSocket handshake in `ConnectWebSocket`.

## [2.1.4] (2026-11-25)

### Fixes

- **Fresh-Install Packaging Resolution (`ERR_MODULE_NOT_FOUND`):** Decoupled core session normalization (`src/config/sessions/discord-session-key.ts`), Matrix account/storage helpers (`src/infra/matrix-account-core.ts`), Discord timeout constants, generated bundled channel/plugin loaders, and `src/plugin-sdk/*` facades from npm-excluded `extensions/*` directories; packaged `packages/memory-host-sdk/src`, `tool-display.json`, and runtime `scripts/lib/*` metadata files; extracted `withFetchPreconnect` into `src/infra/net/fetch-preconnect.ts`; and made `typescript` optional in `src/security/skill-scanner.ts` so standalone npm installs execute `--version`, `--help`, `doctor`, `security audit`, and `mcp` cleanly.
- **Automated Excluded-Extension Import Regression Gate:** Added a packaging boundary guard to `scripts/check-release-sync.mjs` enforcing zero non-test imports from npm-excluded `extensions/<name>/**` paths.

## [2.1.3] (2026-11-25)

### Highlights

- **Leaner npm Distribution:** Reduced unpacked publish footprint by 48.3% (202.2 MB to 104.6 MB) with 0 leaked test declaration files (`*.test.d.ts`).
- **Real RTT Latency Diagnostics & Companion Handoff:** Added `coreblow doctor --net` for real-time provider RTT latency analysis and `coreblow chat --go` for zero-friction companion desktop handoff.
- **Safe Fleet Dispatcher:** Added `scripts/fleet-exec.mjs` for federated tool execution with zero cross-repo runtime imports.
- **Legacy TUI Quarantine & Plugin Parity:** Safely isolated legacy-only interactive components (`src/tui/legacy/`) and verified 142/142 extension plugin manifests.
- **Fleet Supply-Chain Hardening:** Enforced 100% 40-character SHA pinning across all GitHub Actions workflows, CycloneDX SBOM generation, and signed provenance attestations across all 26 fleet repositories.

## [2.1.2] (2026-11-23)

### Security

- **Critical CVE Patches:** Patched 4 production dependency vulnerabilities, achieving 0 critical CVEs: upgraded `tar` to `>=7.5.19` (GHSA-23hp-3jrh-7fpw), `proxy-addr` to `>=2.0.8` (GHSA-jqcg-44mw-7w3h), `simple-git` to `>=4.0.1` (GHSA-x6jw-m9v5-85vh), and `@simple-git/argv-parser` to `>=2.0.1` (GHSA-v5rq-49vh-5v5c).

### Changes

- **Control UI Release Assets:** Pre-built and packaged CoreBlow Web Cockpit assets into release distribution (`dist/control-ui`) for out-of-the-box browser dashboard access without development toolchains.
- **Automated Release-Sync Contract Gate:** Added `scripts/check-release-sync.mjs` contract verification enforcing strict version alignment, brand sovereignty, and path hygiene across monorepo surfaces and CI.
- **Package Hygiene:** Cleaned root `package.json` scripts and hardened repository metadata across SDK packages.

## [2.1.1] (2026-11-22)

### Fixes

- **Hoisted tsx Resolution in CLI:** Fixed `coreblow` launcher failure when installed globally via `npm` or `npx` in hoisted environments by checking parent `.bin/tsx` and resolving an absolute file URL for `tsx/esm`.
- **Security Update for WhatsApp Channel:** Upgraded `@whiskeysockets/baileys` to patched release `7.0.0-rc14` to resolve GHSA-qvv5-jq5g-4cgg (message upsert and app state corruption).

## [2.1.0] (2026-11-22)

### Highlights

CoreBlow v2.1.0 release introduces a full React + Ink declarative terminal experience with a centered welcome hero, bottom-pinned rounded composer, 24/7 cron job orchestration, unified bot messaging channels, multi-provider model switching, and pluggable local/remote execution backends.

### Features

- **Declarative React + Ink Flexbox TUI:** Modular, flicker-free terminal interface with adaptive Light/Dark contrast, centered hero emblem, bottom-pinned rounded orange composer, and exclusive modal overlays.
- **Headless & Stdin Pipe Execution (`-p`):** Clean scriptable execution with stdin piping up to 10 MB and structured `--output-format text|json|stream-json` NDJSON streaming.
- **Session Continuation & SQLite FTS5 Resume (`-c` / `-r`):** Instant workspace session continuation and interactive full-text search session picker with fork and rename support.
- **24/7 Cron Orchestration (`/cron`, `coreblow cron`):** Live job scheduler, execution history inspection, and run-now triggering across local and bot destinations.
- **Unified Bot Messaging & Gateway Lifecycle (`/bots`, `coreblow bots`):** Unified channel monitor for Telegram, Discord, Slack, WhatsApp, Signal, and WebChat with automatic bot loop-protection.
- **Pluggable Execution Backends (`/backend`, `--backend`):** Per-session execution switching across host shell, OS-level Seatbelt/Bubblewrap sandbox, Docker container, remote SSH, paired CoreBlow remote node, and cloud runners.
- **Desktop Session Handoff (`--session` / `COREBLOW_SESSION_ID`):** Seamless one-click session handoff from CLI/TUI to CoreBlow Studio Desktop with single-instance window focus and live session switching.

### Security

- **AST-Based Skill Security Scanner:** Deep JavaScript/TypeScript syntax tree inspection via TypeScript Compiler API detecting dynamic code evaluation, constructor-chain bypasses, and obfuscated dynamic imports.
- **Desktop Hardening:** Enabled Chromium OS-level process sandboxing (`sandbox: true`) and interactive user consent confirmation before window screen captures.
- **Channel Session Isolation:** Default `dmScope` set to `per-channel-peer` for strict direct message separation across channels.
- **MCP Tool Collision Guard:** Automatic namespacing and warning for duplicate tool registrations across plugins and servers.
- **OS-Level Bash Sandbox:** Apple Seatbelt (macOS) and Bubblewrap (Linux) profiles restricting write operations to project workspace and temp directories while blocking sensitive credential paths.
- **Packaging & Installer Resilience:** Entitlements-secured macOS packaging pipeline supporting Developer ID runtime signing and automatic `$HOME/.local` permission fallback for universal installation.

## v1.0.0 (2026-05-14)

### Highlights

CoreBlow reaches General Availability. All platforms (macOS, iOS, Android) achieve structural
parity with the reference architecture. Security audit clean, zero known vulnerabilities.

### Security

- Resolve all 12 npm vulnerabilities (6 high, 5 moderate, 1 low)
- Bump `@opentelemetry/*` 0.215.0 → 0.217.0 (fix Prometheus exporter crash)
- Add pnpm overrides for `hono` (≥4.12.18), `fast-uri` (≥3.1.2), `fast-xml-builder` (≥1.1.7), `basic-ftp` (≥5.3.1)
- `pnpm audit` returns 0 vulnerabilities

### Changes

- SharedKit test stabilization: 190/190 tests pass
- iOS architectural parity: 256 files, 21,689 lines (106% of reference)
- iOS Xcode project generation: `project.yml` + `CoreBlow.xcodeproj`
- `xcodebuild` BUILD SUCCEEDED for iOS scheme
- macOS structural parity with reference codebase
- DeviceAuthStore test isolation via temp-directory COREBLOW_STATE_DIR
- Fix ChatViewModel concurrency test ordering
- Fix AnyCodable.encode() for dictionary and array types
- Fix GatewayChannelActor session injection
- Relocate DiagnosticsFileLog, NodeMode files to match reference structure
- Create CoreBlowApp.swift, RootCanvas, SettingsTab, and 9 other iOS files
- Expand 32 iOS files to ≥80% parity
- Enforced 100% CoreBlow brand naming across the codebase
- Add production-ready CLI, runtime, and Control UI localization across 10 languages

## v0.9.0 (2026-05-09)

### Changes

- Android: achieve 89.6% parity with reference architecture
- Android: final stub elimination across all modules
- Expand OnboardingFlow, SettingsSheet, NodeRuntime, SmsManager
- Expand ChatMarkdown, TalkModeManager, GatewaySession, GatewayDiscovery
- Expand 12 test files across Android test suite
- Create 21 Android test files + expand 2 stubs
- Fix LocalMobileColors and MobileColors import paths

## v0.8.0 (2026-05-06)

### Changes

- Android: Phase 1A–1F core infrastructure (voice config, protocols, chat UI)
- Create 24+ Android source files with 4,000+ lines
- Deep expansion of handlers, gateway, and UI modules
- Cross 80% parity milestone for Android

## v0.7.0 (2026-05-04)

### Changes

- Android: gateway and UI expansion phases H–O
- Handlers deep expansion
- Voice + gateway expansion
- Settings and widget expansion

## v0.6.0 (2026-05-02)

### Changes

- Android: initial architecture phases A–G
- Create core module structure for Android app
- Establish parity tracking infrastructure
- Gateway protocol implementation

## v0.5.0 (2026-04-29)

### Changes

- Rename package `@coreblow/coreblow` → `coreblow`
- ESM import compatibility for npm install
- Add coreblow self-reference alias for bare import resolution
- Rewrite CLI launcher to use tsx instead of dist/entry.js

## v1.0.0-rc.1 (2026-03-04)

### Highlights

First release candidate of CoreBlow — Self-hosted AI Agent-OS & enterprise gateway.

### Changes

- Multi-provider gateway (OpenAI, Anthropic, Gemini, Groq, DeepSeek)
- Agent framework with tool execution
- Auto-reply system with configurable triggers
- Browser automation via Puppeteer
- Channel extensions (Discord, Slack, Telegram, WhatsApp)
- CLI tooling (`coreblow` command)
- Gateway WebSocket protocol
- Session management and compaction
- Plugin SDK with extension loading
- MCP (Model Context Protocol) support
- Observability via OpenTelemetry
- Docker deployment configuration
- macOS, iOS, Android companion app scaffolding
