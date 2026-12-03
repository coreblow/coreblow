export type EmbeddedExecApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny";

export type EmbeddedExecApprovalRequest = {
  tool: string;
  command: string;
  workdir: string;
  sessionKey?: string;
  agentId?: string;
  description?: string;
};

export type EmbeddedExecApprovalHandler = (
  request: EmbeddedExecApprovalRequest,
) => Promise<EmbeddedExecApprovalDecision>;

const DEFAULT_EMBEDDED_APPROVAL_TIMEOUT_MS = 60_000;

let activeHandler: EmbeddedExecApprovalHandler | null = null;
let approvalQueueTail: Promise<void> = Promise.resolve();
const sessionApprovedCommands = new Set<string>();

function sessionCacheKey(sessionKey: string | undefined, command: string): string {
  return `${sessionKey?.trim() || "default"}\0${command}`;
}

async function resolveWithTimeoutAndAbort(
  pending: Promise<EmbeddedExecApprovalDecision>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<EmbeddedExecApprovalDecision> {
  if (signal?.aborted) {
    return "deny";
  }

  return await new Promise<EmbeddedExecApprovalDecision>((resolve) => {
    let settled = false;
    const finish = (decision: EmbeddedExecApprovalDecision) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(decision);
    };

    const onAbort = () => finish("deny");
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => finish("deny"), timeoutMs);

    pending.then((decision) => finish(decision)).catch(() => finish("deny"));
  });
}

/**
 * Registers or clears the interactive UI approval handler for embedded `[Local]` runs.
 */
export function setEmbeddedExecApprovalHandler(handler: EmbeddedExecApprovalHandler | null): void {
  activeHandler = handler;
  if (!handler) {
    sessionApprovedCommands.clear();
  }
}

/**
 * Requests local interactive approval for an embedded-mode exec call using a strict FIFO queue
 * so concurrent tool calls never overwrite or drop an active modal prompt.
 */
export async function requestEmbeddedExecApproval(
  request: EmbeddedExecApprovalRequest,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ handled: boolean; decision: EmbeddedExecApprovalDecision }> {
  if (!activeHandler) {
    return { handled: false, decision: "deny" };
  }
  if (opts.signal?.aborted) {
    return { handled: true, decision: "deny" };
  }

  const cacheKey = sessionCacheKey(request.sessionKey, request.command);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EMBEDDED_APPROVAL_TIMEOUT_MS;

  const previous = approvalQueueTail;
  let releaseCurrent!: () => void;
  const currentGate = new Promise<void>((res) => {
    releaseCurrent = res;
  });
  approvalQueueTail = previous.then(
    () => currentGate,
    () => currentGate,
  );

  await previous;
  try {
    const handler = activeHandler;
    if (!handler) {
      return { handled: false, decision: "deny" };
    }
    if (opts.signal?.aborted) {
      return { handled: true, decision: "deny" };
    }
    if (sessionApprovedCommands.has(cacheKey)) {
      return { handled: true, decision: "allow_session" };
    }

    const decision = await resolveWithTimeoutAndAbort(handler(request), timeoutMs, opts.signal);
    if (decision === "allow_session") {
      sessionApprovedCommands.add(cacheKey);
    }
    return { handled: true, decision };
  } finally {
    releaseCurrent();
  }
}
