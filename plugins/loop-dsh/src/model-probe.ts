import type { CordisLikeContext, DshAgentHandle } from "./runtime-bridge.js";

type Schema = { name: string; description: string; parameters: Record<string, unknown>; deferLoading?: true };
type Chunk = { type: string; text?: string; blockType?: string; block?: { type: string }; reason?: { kind: string; failure?: unknown } };
type Fatal = "authentication" | "invalid-request" | "configuration";
type Llm = { stream(options: Record<string, unknown>): AsyncIterable<Chunk> };
type Sample = {
  toolCount: number;
  status: Fatal | "success" | "error" | "timeout" | "gateway-504" | "tool-call" | "empty" | "cancelled";
  firstTextMs: number | null;
};
export interface ModelProbeReport {
  completed: number;
  cancelled: boolean;
  stoppedReason: Fatal | "model-changed" | "tools-changed" | "session-closed" | null;
  samples: Sample[];
  groups: Array<{
    toolCount: number; attempts: number; successes: number; successRate: number | null;
    medianFirstTextMs: number | null; timeouts: number;
  }>;
}

function summarize(toolCount: number, samples: Sample[]) {
  const rows = samples.filter(s => s.toolCount === toolCount && s.status !== "cancelled");
  const times = rows.filter(s => s.status === "success").map(s => s.firstTextMs!).sort((a, b) => a - b);
  const n = times.length;
  return {
    toolCount, attempts: rows.length, successes: n, successRate: rows.length ? n / rows.length : null,
    medianFirstTextMs: n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null,
    timeouts: rows.filter(s => s.status === "timeout" || s.status === "gateway-504").length,
  };
}

// SERVER alone covers all 5xx. Never infer a gateway status from response or error text.
function failureStatus(value: unknown): Sample["status"] {
  if (!value || typeof value !== "object") return "error";
  try {
    type Facts = { status?: number; code?: string };
    const outer = value as Facts & { failure?: Facts };
    const code = outer.failure?.code ?? outer.code ?? "";
    const status = outer.failure?.status ?? outer.status;
    if (status === 504 || code === "HTTP_504") return "gateway-504";
    if (status === 408 || code === "HTTP_408" || code === "TIMEOUT") return "timeout";
    if (status === 401 || status === 403 || ["HTTP_401", "HTTP_403", "AUTH", "ACCOUNT_SIGN_IN_REQUIRED",
      "ACCOUNT_TOKEN_INVALID", "INVALID_CREDENTIAL", "MISSING_CREDENTIAL", "NO_CREDENTIAL_STORE"].includes(code)) return "authentication";
    if ([400, 413, 422].includes(status ?? 0) || ["HTTP_400", "HTTP_413", "HTTP_422", "INVALID_REQUEST",
      "CONTEXT_WINDOW_EXCEEDED", "UNSUPPORTED_CONTENT", "UNSUPPORTED_OPTION"].includes(code)) return "invalid-request";
    if (status === 404 || ["HTTP_404", "INVALID_CONFIG", "NO_ADAPTER", "INVALID_ADAPTER", "INVALID_CATALOG",
      "UNKNOWN_MODEL", "MODEL_UNSUPPORTED", "INVALID_MODEL_CONTEXT", "INVALID_MODEL_INFO", "INVALID_MODEL_MAX_TOKENS",
      "INVALID_MODEL_REASONING", "UNSUPPORTED_REASONING_EFFORT", "REQUEST_HEADERS", "REGISTRATION_DISPOSED"].includes(code)) return "configuration";
  } catch { /* A foreign error may have throwing accessors. */ }
  return "error";
}

async function sample(llm: Llm, route: object, tools: Schema[], parent: AbortSignal): Promise<Sample> {
  const controller = new AbortController();
  const signal = controller.signal;
  const cancel = () => controller.abort();
  parent.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 90_000);
  const started = performance.now();
  let firstTextMs: number | null = null;
  async function consume(): Promise<Sample["status"]> {
    const stream = llm.stream({
      ...route, signal, tools, maxTokens: 128,
      messages: [{ role: "user", content: [{ type: "text", text: "Reply only OK. Do not use tools." }] }],
    });
    for await (const chunk of stream) {
      if (signal.aborted) return "cancelled";
      if (chunk.type === "text-delta" && chunk.text?.trim()) firstTextMs ??= Math.round(performance.now() - started);
      if (chunk.type === "tool-call-delta" || chunk.blockType === "tool-call" || chunk.block?.type === "tool-call") return "tool-call";
      if (chunk.type === "finish") {
        if (chunk.reason?.kind === "tool-calls") return "tool-call";
        if (chunk.reason?.kind !== "stop") return failureStatus(chunk.reason?.failure);
        return firstTextMs === null ? "empty" : "success";
      }
    }
    return "error";
  }
  try {
    // Bound even a stalled iterator. Never retain provider messages, output or tool arguments.
    const interrupted = new Promise<Sample["status"]>(resolve => {
      signal.addEventListener("abort", () => resolve(parent.aborted ? "cancelled" : "timeout"), { once: true });
    });
    const status = await Promise.race([interrupted, consume().catch(failureStatus)]);
    return { toolCount: tools.length, status, firstTextMs };
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", cancel);
    controller.abort();
  }
}

/** Manual auxiliary calls only: no Agent turn, transcript, tool executor or retry loop. */
export async function runModelProbe(
  ctx: CordisLikeContext, agent: DshAgentHandle, signal: AbortSignal,
  onProgress?: (report: ModelProbeReport) => void,
): Promise<ModelProbeReport> {
  const sessionId = agent.session.id;
  const selected = () => agent.model?.current?.() as { provider?: string; model?: string; reasoningEffort?: string } | undefined;
  const { provider, model, reasoningEffort } = selected() ?? {};
  if (!sessionId || !provider || !/^loop-(?:model-)?[a-f0-9]{24}$/.test(provider) || !model) {
    throw new Error("Select a Loop model first");
  }
  const llm = ctx.get?.("llm") as Llm | undefined;
  const registry = ctx.get?.("tools") as { getAll(scope: object): readonly Schema[] } | undefined;
  if (!llm?.stream || !registry?.getAll) throw new Error("Model probe services unavailable");
  function visible() {
    try {
      return registry!.getAll(agent).map(({ name, description, parameters, deferLoading }) =>
        ({ name, description, parameters, ...(deferLoading ? { deferLoading } : {}) }));
    } catch { throw new Error("Tool snapshot unavailable"); }
  }
  const all = visible();
  if (all.length <= 10 || new Set(all.map(t => t.name)).size !== all.length) throw new Error("Need more than 10 distinct visible tools");
  const snapshot = JSON.stringify(all);
  const counts = [0, 10, all.length];
  const samples: Sample[] = [];
  let stoppedReason: ModelProbeReport["stoppedReason"] = null;
  const report = (): ModelProbeReport => ({
    completed: samples.filter(s => s.status !== "cancelled").length, cancelled: signal.aborted, stoppedReason,
    samples: structuredClone(samples), groups: counts.map(count => summarize(count, samples)),
  });
  for (let i = 0; i < 30 && !signal.aborted; i++) {
    if (ctx.agents?.get?.(sessionId) !== agent) { stoppedReason = "session-closed"; break; }
    const current = selected();
    if (current?.provider !== provider || current.model !== model || current.reasoningEffort !== reasoningEffort) {
      stoppedReason = "model-changed"; break;
    }
    if (JSON.stringify(visible()) !== snapshot) { stoppedReason = "tools-changed"; break; }
    const count = counts[(i + Math.floor(i / 3)) % 3];
    const row = await sample(llm, { provider, model, reasoningEffort, sessionId }, structuredClone(all.slice(0, count)), signal);
    samples.push(row);
    if (row.status === "authentication" || row.status === "invalid-request" || row.status === "configuration") stoppedReason = row.status;
    onProgress?.(report());
    if (stoppedReason) break;
  }
  return report();
}
