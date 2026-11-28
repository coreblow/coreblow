import { spawn } from "node:child_process";
import type { SandboxBackendHandle } from "../sandbox/backend.js";
import type { CodeExecutionRunnerFn } from "./tool.js";

const RPC_FRAME_PREFIX = "__COREBLOW_PTC_RPC__:";

type RpcWireRequest = {
  id: number;
  toolName: string;
  args: Record<string, unknown>;
};

type RpcWireResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

function buildChildHarnessSource(): string {
  // Runs in an isolated child Node process; communicates tool RPCs over stdio JSON frames.
  return `
const readline = require("node:readline");
const code = Buffer.from(process.env.COREBLOW_PTC_CODE_B64 || "", "base64").toString("utf8");
const pending = new Map();
let nextId = 1;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.ok) entry.resolve(msg.result);
  else entry.reject(new Error(msg.error || "RPC tool call failed"));
});

globalThis.rpc = {
  callTool(toolName, args = {}) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      process.stdout.write(${JSON.stringify(RPC_FRAME_PREFIX)} + JSON.stringify({ id, toolName, args }) + "\\n");
    });
  },
};

(async () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction(code);
  const result = await fn();
  if (result !== undefined) {
    console.log(typeof result === "string" ? result : JSON.stringify(result));
  }
  rl.close();
})().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  rl.close();
  process.exitCode = 1;
});
`.trim();
}

export function createSandboxCodeExecutionRunner(params: {
  workspaceDir?: string;
  backend?: SandboxBackendHandle;
}): CodeExecutionRunnerFn {
  return async ({ code, timeoutMs, rpc, signal }) => {
    const codeB64 = Buffer.from(code, "utf8").toString("base64");
    const harness = buildChildHarnessSource();
    const childEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      ...(params.workspaceDir ? { HOME: params.workspaceDir, TMPDIR: params.workspaceDir } : {}),
      COREBLOW_PTC_CODE_B64: codeB64,
    };

    let command = process.execPath;
    let args = ["-e", harness];
    let spawnEnv: NodeJS.ProcessEnv = childEnv;

    if (params.backend) {
      const harnessB64 = Buffer.from(harness, "utf8").toString("base64");
      const remoteCmd = `node -e "eval(Buffer.from('${harnessB64}','base64').toString('utf8'))"`;
      const execSpec = await params.backend.buildExecSpec({
        command: remoteCmd,
        workdir: params.workspaceDir,
        env: childEnv,
        usePty: false,
      });
      command = execSpec.argv[0] ?? command;
      args = execSpec.argv.slice(1);
      spawnEnv = execSpec.env;
    }

    return await new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: params.workspaceDir || undefined,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdoutLines: string[] = [];
      const stderrChunks: string[] = [];
      let stdoutRemainder = "";
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };

      const killChild = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      };

      const onAbort = () => {
        killChild();
        finish(() => reject(new Error("execute_code aborted.")));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        killChild();
        finish(() => reject(new Error(`execute_code timed out after ${timeoutMs}ms.`)));
      }, timeoutMs);
      timer.unref?.();

      const handleStdoutLine = (line: string) => {
        if (!line.startsWith(RPC_FRAME_PREFIX)) {
          stdoutLines.push(line);
          return;
        }
        const rawJson = line.slice(RPC_FRAME_PREFIX.length);
        let req: RpcWireRequest;
        try {
          req = JSON.parse(rawJson) as RpcWireRequest;
        } catch {
          return;
        }
        void Promise.resolve()
          .then(() => rpc.invoke(req.toolName, req.args ?? {}, signal))
          .then(
            (result): RpcWireResponse => ({ id: req.id, ok: true, result }),
            (err): RpcWireResponse => ({
              id: req.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          )
          .then((resp) => {
            if (!settled && child.stdin.writable) {
              child.stdin.write(`${JSON.stringify(resp)}\n`);
            }
          });
      };

      child.stdout.on("data", (chunk: Buffer | string) => {
        stdoutRemainder += String(chunk);
        const parts = stdoutRemainder.split(/\r?\n/);
        stdoutRemainder = parts.pop() ?? "";
        for (const line of parts) {
          handleStdoutLine(line);
        }
      });

      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(String(chunk));
      });

      child.on("error", (err) => {
        finish(() => reject(err));
      });

      child.on("close", (code) => {
        if (stdoutRemainder) {
          handleStdoutLine(stdoutRemainder);
        }
        finish(() =>
          resolve({
            stdout: stdoutLines.join("\n"),
            stderr: stderrChunks.join(""),
            exitCode: code ?? 1,
          }),
        );
      });
    });
  };
}
