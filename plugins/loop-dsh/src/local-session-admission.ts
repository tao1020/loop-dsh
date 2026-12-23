import { isAbsolute } from "node:path";
import { isLoopModelProvider, type LoopModelSelection } from "./model-catalog.js";

import type { ConfigStore } from "./config.js";
import type { DaemonReceipt } from "./daemon-manager.js";
import { isLocalSourceSession, type HostSessionBinding } from "./local-turn-sync.js";
import type { CordisLikeContext, DshAgentHandle, RuntimeBridge } from "./runtime-bridge.js";

const MAX_ADMISSION_ATTEMPTS = 3;
/** The daemon may deliver `session/open` just after the attach response. */
const DEFAULT_CONTEXT_WAIT_MS = 3_000;

interface LocalSessionRequest {
  serverUrl: string;
  workspaceId: string;
  agentId: string;
  dshSessionId: string;
  cwd: string;
  modelSelection?: Partial<LoopModelSelection>;
}
/** The host's selected route, as reported to the pre-step waterfall. */
interface SelectedModelRoute { provider?: string; model?: string }
interface Attachment {
  identity: string;
  request: LocalSessionRequest;
  receipt?: DaemonReceipt;
  controller: AbortController;
  promise: Promise<void>;
  pending: boolean;
  ready: boolean;
  attempts: number;
  retryAt: number;
}

export interface LocalSessionAdmissionOptions {
  ctx: CordisLikeContext;
  configStore: ConfigStore;
  bridge: Pick<RuntimeBridge, "isConnected" | "currentDaemonInstanceId" | "hasRuntimeSession" | "getSessionContext">;
  resolveReceipt(): Promise<DaemonReceipt | null>;
  resolveBindings(sessionId: string): Promise<HostSessionBinding[]>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  contextWaitMs?: number;
  modelSelection?(agent: DshAgentHandle): LoopModelSelection | undefined;
  onError?: (error: string) => void;
}

/** Admit host-created root sessions before DSH captures the first model tools.
 * Loop owns credentials and business authorization; this host owns only the
 * bounded admission request and its public Cordis lifecycle.
 */
export class LocalSessionAdmission {
  private readonly attachments = new Map<string, Attachment>();
  private readonly disposers: Array<() => void> = [];
  private readonly failures = new Map<string, string>();
  private readonly unavailable = new Map<string, { identity: string; reason: string }>();
  private readonly failurePrompts = new Map<string, () => void>();
  private readonly fetchImpl: typeof fetch;
  private disposed = false;
  private cleanup = Promise.resolve();
  private reconcileWork = Promise.resolve();
  private reconcileQueued = false;
  private retryTimer?: NodeJS.Timeout;

  constructor(private readonly options: LocalSessionAdmissionOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (options.ctx.on) {
      this.disposers.push(options.ctx.on("agent/created", async ({ agent, signal }: { agent: DshAgentHandle; signal?: AbortSignal }) => {
        if (this.busy(agent)) await this.ensure(agent, signal);
      }));
      this.disposers.push(options.ctx.on("agent/inbox/inserted", ({ agent }: { agent: DshAgentHandle }) => {
        this.prepareInput(agent);
      }));
      // Request headers are prepared synchronously, so the Loop credential must
      // already be installed when the step reaches them. This waterfall runs
      // after the step captured its tools and before any model request, which
      // makes it the last place an asynchronous admission can still help.
      this.disposers.push(options.ctx.on("agent/pre-step", async (
        { agent, modelSelection, signal }: { agent: DshAgentHandle; modelSelection?: SelectedModelRoute; signal?: AbortSignal },
        next: () => Promise<unknown>,
      ) => {
        await this.admitSelectedModel(agent, modelSelection, signal);
        return next();
      }, { global: true }));
      // Auxiliary model calls (for example session-title generation) reach the
      // adapter without an agent/pre-step waterfall. Their request headers are
      // still prepared synchronously, so admit the owning session before the
      // stream reaches the pi-ai adapter whenever a Loop-managed route is used.
      this.disposers.push(options.ctx.on("llm/stream", (
        streamOptions: { provider?: string; sessionId?: string; signal?: AbortSignal },
        next: () => AsyncIterable<unknown>,
      ) => {
        if (!isLoopModelProvider(streamOptions?.provider) || !streamOptions?.sessionId) return next();
        return this.streamAfterAdmission(streamOptions.sessionId, streamOptions.signal, next);
      }, { global: true }));
      this.disposers.push(options.ctx.on("agent/disposed", ({ agent }: { agent: DshAgentHandle }) => {
        void this.remove(agent.session.id);
        this.releaseIdleRoot(agent);
      }));
    }
  }

  /** Defer the downstream stream until the Loop session credential is installed. */
  private async *streamAfterAdmission(
    sessionId: string,
    signal: AbortSignal | undefined,
    next: () => AsyncIterable<unknown>,
  ): AsyncIterable<unknown> {
    await this.admitForModelCall(sessionId, signal);
    yield* next();
  }

  /** Install this session's Loop context before a non-step model call targets a Loop route. */
  private async admitForModelCall(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (this.disposed || signal?.aborted) return;
    if (this.options.bridge.getSessionContext(sessionId)?.loopEnv?.LOOP_DSH_MCP_TOKEN) return;
    const agent = this.options.ctx.agents?.get?.(sessionId);
    if (!agent) return;
    const root = this.root(agent);
    if (!root || this.options.bridge.getSessionContext(root.session.id)?.loopEnv?.LOOP_DSH_MCP_TOKEN) return;
    try {
      await this.ensure(root, signal, { retryExhausted: true });
    } catch { /* The request headers report the missing capability if admission fails. */ }
  }

  private busy(agent: DshAgentHandle): boolean {
    return agent.status === "running" || !!agent.inbox?.nextTurn.length || !!agent.inbox?.nextStep.length;
  }

  private root(agent: DshAgentHandle): DshAgentHandle | undefined {
    const seen = new Set<string>();
    while (agent.session.header?.origin === "subagent") {
      if (seen.has(agent.session.id)) return;
      seen.add(agent.session.id);
      const parent = agent.session.header.parentSession;
      const owner = parent && this.options.ctx.agents?.get?.(parent);
      if (!owner) return;
      agent = owner;
    }
    return agent;
  }

  private rootBusy(root: DshAgentHandle): boolean {
    return this.busy(root) || (this.options.ctx.agents?.list?.() ?? []).some(agent =>
      this.busy(agent) && this.root(agent)?.session.id === root.session.id);
  }

  private releaseIdleRoot(agent: DshAgentHandle): void {
    const root = this.root(agent);
    if (!root || this.rootBusy(root)) return;
    // Forget ownership synchronously, before another input can wake this root.
    // Its next maintenance gate joins release before obtaining fresh tools.
    if (this.attachments.get(root.session.id)?.ready) void this.remove(root.session.id);
  }

  private prepareInput(agent: DshAgentHandle): void {
    if (this.disposed || !this.identity() || agent.status !== "idle") return;
    const pending = [...agent.inbox?.nextTurn ?? [], ...agent.inbox?.nextStep ?? []];
    // Native delivery has already admitted its own stream before enqueueing.
    // Taking a second local lease here lets maintenance's idle notification
    // retire the tools just before that delivered input starts its model step.
    if (pending.length && pending.every(message => message.source?.kind === "loop-runtime")) return;
    const root = this.root(agent);
    if (!root || !agent.runMaintenance) return;
    const entry = this.attachments.get(root.session.id);
    if (entry?.ready && entry.identity === this.identity() && this.options.bridge.getSessionContext(root.session.id)) return;
    try {
      // The inbox notification is synchronous and precedes the host wake.
      // Do not await first: claiming maintenance must precede ToolStep.capture.
      void agent.runMaintenance(async signal => {
        if (entry && !entry.pending && !entry.ready) await this.remove(root.session.id);
        await this.ensure(root, signal);
      }).catch(() => { /* Host cancellation does not reject ordinary chat. */ });
    } catch { /* An existing host activity owns its own preparation boundary. */ }
  }

  /** A Loop-managed model cannot reach Loop's gateway without this session's
   * short-lived credential, which only an admission installs. Switching the
   * model in an already-created session never re-runs creation and can skip
   * the inbox hook, so install it here before the step prepares its request.
   */
  private async admitSelectedModel(
    agent: DshAgentHandle | undefined,
    selection: SelectedModelRoute | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || !agent || !isLoopModelProvider(selection?.provider) || signal?.aborted) return;
    const root = this.root(agent);
    if (!root || this.options.bridge.getSessionContext(root.session.id)?.loopEnv?.LOOP_DSH_MCP_TOKEN) return;
    try {
      await this.ensure(root, signal, { retryExhausted: true });
    } catch { /* Admission reports its own failure prompt; the step still decides. */ }
  }

  get lastError(): string | undefined {
    if (!this.identity()) return;
    for (const [id, entry] of this.attachments) if (entry.ready && !this.options.bridge.getSessionContext(id)) {
      return `Loop tools were detached from local session ${id}. Reconnect Loop to install them again.`;
    }
    for (const [id, error] of this.failures) if (!this.options.bridge.getSessionContext(id)) return error;
  }

  /** Why a local host session cannot use Loop credentials or models on the current connection. */
  sessionUnavailableReason(sessionId: string): string | undefined {
    const entry = this.unavailable.get(sessionId);
    if (!entry) return undefined;
    if (entry.identity !== this.identity()) {
      this.unavailable.delete(sessionId);
      return undefined;
    }
    return entry.reason;
  }

  /** An automatic admission attempt is still pending, including retry backoff. */
  get connecting(): boolean {
    const identity = this.identity();
    if (!identity) return false;
    return [...this.attachments.values()].some(entry => entry.identity === identity &&
      !entry.controller.signal.aborted && !entry.ready &&
      (entry.pending || (entry.retryAt > 0 && entry.attempts < MAX_ADMISSION_ATTEMPTS)));
  }

  private identity(): string | undefined {
    const config = this.options.configStore.read();
    if (this.disposed || config.enabled === false || !config.binding || !this.options.bridge.isConnected) return;
    return JSON.stringify([config.connectionGeneration, config.binding.serverUrl, config.binding.workspaceId,
      config.binding.agentId, this.options.bridge.currentDaemonInstanceId]);
  }

  async ensure(agent: DshAgentHandle, signal?: AbortSignal, options: { retryExhausted?: boolean } = {}): Promise<void> {
    // A daemon session/open sets this before its agent factory emits created.
    // The adapter copies the parent's existing capability into subagent scopes;
    // descendants never mint a separate daemon authority through this path.
    if (!agent?.session || agent.session.header?.origin === "subagent" || signal?.aborted) return;
    const sessionId = agent.session.id;
    await this.cleanup;
    const currentContext = this.options.bridge.getSessionContext(sessionId);
    if (currentContext && (!currentContext.hostSessionOnly || !this.attachments.has(sessionId))) {
      // A live native stream is owned by its dispatcher, including a resumed
      // local source receiving a subscribed reply. Observing that stream does
      // not grant this local-input admission helper ownership of its release.
      this.failures.delete(sessionId);
      this.unavailable.delete(sessionId);
      this.clearFailurePrompt(sessionId);
      return;
    }
    if (this.options.bridge.hasRuntimeSession(sessionId) && !currentContext?.hostSessionOnly && !this.attachments.has(sessionId)) return;
    const identity = this.identity();
    if (!identity || signal?.aborted) return;
    const previous = this.attachments.get(sessionId);
    if (previous?.identity === identity && !previous.controller.signal.aborted) {
      if (previous.ready && !this.options.bridge.getSessionContext(sessionId)?.hostSessionOnly) {
        await this.remove(sessionId);
        return this.ensure(agent, signal);
      }
      if (previous.ready || previous.retryAt > Date.now() ||
        (previous.attempts >= MAX_ADMISSION_ATTEMPTS && !options.retryExhausted)) return previous.promise;
      if (!previous.retryAt) return previous.promise;
    } else if (previous) {
      await this.remove(sessionId);
      return this.ensure(agent, signal);
    }
    const cwd = agent.session.header?.cwd;
    if (!cwd || !isAbsolute(cwd)) return;
    const binding = this.options.configStore.read().binding!;
    const entry: Attachment = {
      identity, request: { serverUrl: binding.serverUrl, workspaceId: binding.workspaceId, agentId: binding.agentId, dshSessionId: sessionId, cwd },
      controller: new AbortController(), promise: Promise.resolve(), pending: true, ready: false, attempts: (previous?.attempts ?? 0) + 1, retryAt: 0,
    };
    this.attachments.set(sessionId, entry);
    entry.promise = (async () => {
      try {
        if (this.options.modelSelection) entry.request.modelSelection = this.options.modelSelection(agent) ?? {};
        const bindings = await this.options.resolveBindings(sessionId);
        if (this.identity() !== identity || entry.controller.signal.aborted || signal?.aborted) return;
        if (!isLocalSourceSession(entry.request.agentId, sessionId, bindings, this.options.bridge.getSessionContext(sessionId))) {
          if (this.attachments.get(sessionId) === entry) this.attachments.delete(sessionId);
          this.failures.delete(sessionId);
          this.unavailable.set(sessionId, {
            identity,
            reason: "this session belongs to a different Loop Agent or workspace than the current Loop connection",
          });
          this.clearFailurePrompt(sessionId);
          return;
        }
        this.unavailable.delete(sessionId);
        entry.receipt = await this.options.resolveReceipt() ?? undefined;
        if (!entry.receipt) throw new Error("Loop daemon is unavailable");
        if (this.identity() !== identity || entry.controller.signal.aborted) return;
        const response = await this.fetchImpl(`${entry.receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/sessions/attach`, {
          method: "POST", redirect: "error",
          headers: { "X-Loop-Control-Token": entry.receipt.controlToken, "Content-Type": "application/json" },
          body: JSON.stringify(entry.request),
          signal: AbortSignal.any([entry.controller.signal, AbortSignal.timeout(this.options.timeoutMs ?? 12_000), ...(signal ? [signal] : [])]),
        });
        if (!response.ok) throw new Error(`Daemon admission returned HTTP ${response.status}`);
        const result = await response.json() as { attached?: boolean; dshSessionId?: string };
        if (entry.controller.signal.aborted || signal?.aborted || this.identity() !== identity) return;
        if (!result.attached || result.dshSessionId !== sessionId) {
          throw new Error("Daemon did not finish installing local session tools");
        }
        // The attach response can precede the streamed `session/open`. Wait for
        // the installed context so the caller (and the first request headers)
        // never observes a half-admitted session.
        const deadline = Date.now() + (this.options.contextWaitMs ?? DEFAULT_CONTEXT_WAIT_MS);
        while (!this.options.bridge.getSessionContext(sessionId)?.hostSessionOnly) {
          if (entry.controller.signal.aborted || signal?.aborted || this.identity() !== identity) return;
          if (Date.now() >= deadline) throw new Error("Daemon did not finish installing local session tools");
          await new Promise<void>(resolve => { setTimeout(resolve, 25).unref?.(); });
        }
        entry.ready = true;
        this.failures.delete(sessionId);
        this.unavailable.delete(sessionId);
        this.clearFailurePrompt(sessionId);
      } catch {
        if (!entry.controller.signal.aborted && !signal?.aborted && this.identity() === identity) {
          const message = `Loop tools are unavailable in local session ${sessionId}. Check the Loop connection and reconnect to retry; ordinary DSH chat remains available.`;
          this.failures.set(sessionId, message);
          this.showFailurePrompt(agent);
          this.options.onError?.(message);
          entry.retryAt = Date.now() + 3_000;
          this.scheduleRetry();
        }
      } finally {
        entry.pending = false;
        if (!entry.ready) await this.release(entry);
      }
    })();
    await entry.promise;
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; void this.reconcile(); }, 3_100);
    this.retryTimer.unref?.();
  }

  private showFailurePrompt(agent: DshAgentHandle): void {
    const id = agent.session.id;
    if (this.failurePrompts.has(id)) return;
    // Session-scoped public prompt service: this conveys capability state, not
    // an identity or an authorization grant, and never changes ordinary chat.
    try {
      const prompt = (agent.ctx.get?.("systemPrompt") ?? agent.ctx.systemPrompt) as CordisLikeContext["systemPrompt"];
      const dispose = prompt?.section?.({
        name: "loop-connection-unavailable", order: 620, interpolate: false,
        text: "Loop tools are currently unavailable in this session because the Loop connection has not completed. For Loop business requests, report the connection problem and ask to reconnect Loop. Do not substitute the owner's login credentials or local database access for the unavailable Loop tools. Ordinary DSH conversation can continue. This notice does not grant a Loop Agent identity or permissions.",
      });
      if (dispose) this.failurePrompts.set(id, dispose);
    } catch { /* A missing prompt service must not reject local conversation. */ }
  }

  private clearFailurePrompt(id: string): void {
    const dispose = this.failurePrompts.get(id);
    this.failurePrompts.delete(id);
    try { dispose?.(); } catch { /* DSH may already have disposed this scope. */ }
  }

  /** Native Process retirement can close one stream while the host stays connected. */
  async recover(sessionId: string): Promise<void> {
    const entry = this.attachments.get(sessionId);
    if (!entry?.ready || entry.identity !== this.identity()) return;
    if (this.options.ctx.agents?.get?.(sessionId)) await this.reconcile();
  }

  /** Explicit reconnect replenishes failed admissions without interrupting
   * sessions that already have live tools and may be running a local model. */
  async retryFailed(): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    for (const [id, entry] of [...this.attachments]) {
      if (!entry.ready || !this.options.bridge.getSessionContext(id)) await this.remove(id);
    }
    await this.reconcile();
  }

  reconcile(): Promise<void> {
    if (this.reconcileQueued) return this.reconcileWork;
    this.reconcileQueued = true;
    this.reconcileWork = this.reconcileWork.then(async () => {
      this.reconcileQueued = false;
      const identity = this.identity();
      if (!identity) { await this.reset(); return; }
      for (const [id, entry] of this.attachments) if (entry.identity !== identity) await this.remove(id);
      // Loaded history is not active execution. Reconnecting must not allocate
      // a native Process for every root the host has ever opened.
      const all = this.options.ctx.agents?.list?.() ?? [];
      const agents = all.filter(agent => agent.session.header?.origin !== "subagent" && this.rootBusy(agent));
      for (let offset = 0; offset < agents.length; offset += 4) {
        await Promise.all(agents.slice(offset, offset + 4).map(agent => this.ensure(agent)));
      }
    }).catch(() => { /* Per-session errors remain visible without breaking DSH. */ });
    return this.reconcileWork;
  }

  private async release(entry: Attachment): Promise<void> {
    if (!entry.receipt) return;
    await this.fetchImpl(`${entry.receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/sessions/release`, {
      method: "POST", redirect: "error",
      headers: { "X-Loop-Control-Token": entry.receipt.controlToken, "Content-Type": "application/json" },
      body: JSON.stringify(entry.request), signal: AbortSignal.timeout(3_000),
    }).catch(() => {});
  }

  private remove(sessionId: string): Promise<void> {
    this.clearFailurePrompt(sessionId);
    this.unavailable.delete(sessionId);
    const entry = this.attachments.get(sessionId);
    if (!entry) return this.cleanup;
    this.attachments.delete(sessionId);
    this.failures.delete(sessionId);
    entry.controller.abort();
    this.cleanup = this.cleanup.then(async () => { await entry.promise; if (entry.ready) await this.release(entry); });
    return this.cleanup;
  }

  reset(): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.unavailable.clear();
    for (const id of [...this.attachments.keys()]) void this.remove(id);
    return this.cleanup;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
    await this.reset();
    await this.reconcileWork;
  }
}
