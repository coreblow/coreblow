/**
 * CoreBlow — Chat Command (Unified Interactive TUI / Simple REPL / Go Companion)
 *
 * CLI command: `coreblow chat`
 * Routes into the unified TUI (`runTui` -> Gateway or EmbeddedTuiBackend) unless
 * `--simple` (readline REPL) or `--go` (Go companion) is specified.
 *
 * @packageDocumentation
 */

import type { Command } from "commander";

export interface ChatCommandOpts {
  port?: string;
  model?: string;
  session?: string;
  simple?: boolean;
  go?: boolean;
}

export async function runChatCommand(opts: ChatCommandOpts): Promise<void> {
  if (opts.go) {
    const { runChatGoHandoff } = await import("../chat-go-handoff.js");
    const ok = await runChatGoHandoff(undefined, {
      gatewayUrl: opts.port ? `http://127.0.0.1:${opts.port}` : undefined,
      sessionKey: opts.session,
    });
    if (!ok) {
      process.exit(1);
    }
    return;
  }

  if (opts.simple) {
    const { runInteractiveCliChat } = await import("../interactive-chat.js");
    await runInteractiveCliChat();
    return;
  }

  const { runTui } = await import("../../tui/tui.js");
  await runTui({
    url: opts.port ? `ws://127.0.0.1:${opts.port}` : undefined,
    session: opts.session,
    model: opts.model,
  });
}

export function registerChatCommand(program: Command): void {
  program
    .command("chat")
    .description("Start an interactive chat session with CoreBlow")
    .option("-p, --port <port>", "Gateway WebSocket port override")
    .option("-m, --model <model>", "Model to use")
    .option("--session <key>", "Session key")
    .option("--simple", "Use simple readline REPL instead of Ink TUI", false)
    .option("--go", "Launch Go companion (corechat) instead of Node TUI", false)
    .action(async (opts: ChatCommandOpts) => {
      await runChatCommand(opts);
    });
}
