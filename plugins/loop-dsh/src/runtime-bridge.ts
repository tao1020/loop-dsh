import type { DaemonReceipt } from "./daemon-manager.js";
import { configureHostSessionServices } from "./host-runtime-services.js";
import type { ExecutionTurnChange, UpdateExecutionTurn } from "./local-execution-epochs.js";
import type { IncomingConversation, IncomingConversationLocation } from "./workspace-routing.js";

export const DSH_REQUIRED_CAPABILITIES = [
  "session.open",
  "session.prompt.idempotent",
  "session.input-status",
  "session.input-surfaced",
  "session.cancel",
  "session.interrupt",
  "session.event",
  "session.status",
  "subagent.lifecycle",
] as const;

export const LOOP_RUNTIME_SOURCE_KIND = "loop-runtime";

export interface ContentBlock {
  type: string;
  text?: string;
}

export interface SessionOpenRequest {
  serverUrl?: string;
  workspaceId?: string;
  updateExecutionTurn?: UpdateExecutionTurn;
  /** Public DSH lineage, assembled by this adapter, never by a model/tool argument. */
  executionAncestors?: string[];
  hostSessionOnly?: boolean;
  sessionId: string;
  mode: "create" | "resume" | string;
  agentId: string;
  loopScopeKey: string;
  workDir?: string;
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  loopBinaryPath?: string;
  loopEnv: Record<string, string>;
  baseInstructions: string;
  developerInstructions: string;
  onEvent?: (event: DshSessionEvent) => number;
  onInputSurfaced?: (input: { clientInputId: string; messageId: string; eventSeq: number }) => void;
  onStatus?: (status: "running" | "idle") => void;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
}

export interface SessionTurnRequest {
  /** Wake only an already durable subscribed input; never create a new message. */
  resumeQueued?: boolean;
  /** Set only by an authenticated daemon dispatch for an exact subscribed source session. */
  sourceSessionReply?: { scopeId: string; subscriptionGeneration: number };
  /** Rechecks local privacy after an asynchronous host lookup, immediately before enqueue. */
  assertCurrent?: () => void;
  sessionId: string;
  agentId: string;
  loopScopeKey: string;
  clientInputId: string;
  messageId: string;
  text: string;
  interrupt: boolean;
  signal: AbortSignal;
  workDir?: string;
  loopEnv: Record<string, string>;
  baseInstructions: string;
  developerInstructions: string;
  onTextDelta: (delta: string) => void;
  onUsage?: (usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number }) => void;
  onAccepted?: () => void;
  onInputSurfaced?: () => void;
  onEvent?: (event: DshSessionEvent) => void;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
}

export interface HostSessionAdapter {
  readonly emitsSessionEvents?: boolean;
  readonly acceptsQueuedInputs?: boolean;
  openSession(req: SessionOpenRequest): Promise<void>;
  runTurn(req: SessionTurnRequest): Promise<void>;
  getInputStatus?(sessionId: string, clientInputId: string, identity?: { agentId: string; loopScopeKey: string }): Promise<InputStatus>;
  cancelSession?(sessionId: string, keepInbox: boolean): Promise<void>;
  cancelSourceSessionInput?(sessionId: string, clientInputId: string, reply: NonNullable<SessionTurnRequest["sourceSessionReply"]>, identity: { agentId: string; loopScopeKey: string }): Promise<boolean>;
  disableSourceSessionReplies?(sessionId: string): Promise<void>;
  closeSession?(sessionId: string): Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface WireFrame {
  type: string;
  streamId?: string;
  agentId?: string;
  loopScopeKey?: string;
  sessionId?: string;
  reason?: string;
  error?: string;
  daemonInstanceId?: string;
  protocolVersion?: number;
  envelope?: JsonRpcRequest;
}

interface SurfacedInputRecord {
  messageId: string;
  eventSeq: number;
  content: string;
  status: "queued" | "surfaced" | "terminal";
  outcome?: Record<string, unknown>;
  accepted: boolean;
  replies: Array<string | number | undefined>;
  canceled?: boolean;
}

interface StreamState {
  serverUrl?: string;
  workspaceId?: string;
  hostSessionOnly?: boolean;
  streamId: string;
  agentId: string;
  loopScopeKey: string;
  sessionId: string;
  workDir?: string;
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  loopEnv: Record<string, string>;
  baseInstructions: string;
  developerInstructions: string;
  nextEventSeq: number;
  nextTurn: number;
  surfacedInputs: Map<string, SurfacedInputRecord>;
  activeAbort: AbortController | null;
  turnQueue: Array<() => Promise<void>>;
  draining: boolean;
  operationChain: Promise<void>;
  closed: boolean;
  closeTask?: Promise<void>;
  openingTask?: Promise<void>;
}

export interface InputStatus {
  status: "absent" | "queued" | "surfaced" | "terminal";
  messageId?: string;
  outcome?: Record<string, unknown>;
  content?: string;
}

export interface DshSessionEvent {
  type: string;
  seq?: number;
  time?: number;
  data: Record<string, unknown>;
}

export interface SessionRuntimeContext {
  serverUrl?: string;
  workspaceId?: string;
  hostSessionOnly?: boolean;
  agentId: string;
  loopScopeKey: string;
  loopEnv: Record<string, string>;
  baseInstructions: string;
  developerInstructions: string;
  workDir?: string;
}

export interface RuntimeBridgeOptions {
  resolveConversation?: (request: IncomingConversation, assertCurrent: () => void) => Promise<IncomingConversationLocation>;
  resolveReceipt: () => Promise<DaemonReceipt | null> | DaemonReceipt | null;
  hostAdapter: HostSessionAdapter;
  runtimeName?: string;
  hostVersion?: string;
  dshHome?: string;
  fetchImpl?: typeof fetch;
  resolveLocalTurnSync?: () => { serverUrl: string; workspaceId: string; agentId: string; ownerMemberId?: string; localOnlySessions: string[] } | undefined;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  frameBatchMs?: number;
  onStateChange?: (state: { connected: boolean; daemonInstanceId?: string }) => void;
  onLocalSessionClosed?: (sessionId: string) => void;
}

interface HttpAttachmentState {
  generation: number;
  attachmentId: string;
  baseUrl: string;
  controlToken: string;
  runtimeName: string;
  controller: AbortController;
  closed: boolean;
  ready: boolean;
  pendingFrames: Array<Record<string, unknown>>;
  flushTimer: NodeJS.Timeout | null;
  flushChain: Promise<void>;
}

/**
 * Pure-HTTP (SSE + batched POST) runtime bridge client for
 * `/api/local/v1/runtimes/:runtime/attachments/*`.
 * Bridges Loop Daemon session streams directly into live DSH sessions without WebSockets.
 */
export class RuntimeBridge {
  private readonly options: RuntimeBridgeOptions;
  private readonly fetchImpl: typeof fetch;
  private attachment: HttpAttachmentState | null = null;
  private stopped = true;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private daemonInstanceId: string | undefined;
  private connectionGeneration = 0;
  private stopHeartbeat?: () => void;
  private readonly streams = new Map<string, StreamState>();
  private readonly sessionContexts = new Map<string, SessionRuntimeContext>();
  private readonly activeLoopTurnCounts = new Map<string, number>();
  private readonly closingStreams = new Set<Promise<void>>();

  constructor(options: RuntimeBridgeOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get isConnected(): boolean {
    return this.attachment !== null && !this.attachment.closed && this.attachment.ready && Boolean(this.daemonInstanceId);
  }

  get currentDaemonInstanceId(): string | undefined {
    return this.daemonInstanceId;
  }

  getSessionContext(sessionId: string): SessionRuntimeContext | undefined {
    return this.sessionContexts.get(sessionId);
  }

  hasRuntimeSession(sessionId: string): boolean {
    return [...this.streams.values()].some(stream => !stream.closed && stream.sessionId === sessionId);
  }

  async disableSourceSessionReplies(sessionId: string): Promise<void> {
    if (![...this.streams.values()].some(stream => stream.hostSessionOnly && stream.sessionId === sessionId)) return;
    this.activeLoopTurnCounts.delete(sessionId);
    await this.options.hostAdapter.disableSourceSessionReplies?.(sessionId);
  }

  isLoopTurnActive(sessionId: string): boolean {
    return (this.activeLoopTurnCounts.get(sessionId) ?? 0) > 0;
  }

  private attachmentPath(att: Pick<HttpAttachmentState, "baseUrl" | "runtimeName" | "attachmentId">, suffix: string): string {
    return `${att.baseUrl}/api/local/v1/runtimes/${encodeURIComponent(att.runtimeName)}/attachments/${encodeURIComponent(att.attachmentId)}${suffix}`;
  }

  async connectOnce(): Promise<{ daemonInstanceId: string }> {
    const generation = ++this.connectionGeneration;
    const receipt = await this.options.resolveReceipt();
    if (generation !== this.connectionGeneration) {
      throw new Error("Runtime attachment was stopped while discovering loop daemon");
    }
    if (!receipt) {
      throw new Error("No healthy loop daemon receipt available to attach runtime bridge");
    }
    await this.abortAllStreams();
    if (generation !== this.connectionGeneration) {
      throw new Error("Runtime attachment was stopped while closing old sessions");
    }
    this.closeCurrentAttachment();

    const baseUrl = receipt.baseUrl.replace(/\/+$/, "");
    const runtimeName = (this.options.runtimeName?.trim() || "deepseek-harness");
    const controller = new AbortController();

    const hello = {
      type: "host.hello",
      protocolVersion: 1,
      hostVersion: this.options.hostVersion ?? "2.1.17",
      dshHome: this.options.dshHome,
      capabilities: [...DSH_REQUIRED_CAPABILITIES, ...(this.options.resolveConversation ? ["host.conversation.resolve"] : [])],
      localTurnSync: this.options.resolveLocalTurnSync?.(),
    };

    const createRes = await this.fetchImpl(
      `${baseUrl}/api/local/v1/runtimes/${encodeURIComponent(runtimeName)}/attachments`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          "X-Loop-Control-Token": receipt.controlToken,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(hello),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      },
    );
    if (!createRes.ok) {
      const errBody = await createRes.json().catch(() => ({})) as { error?: string };
      throw new Error(errBody.error || `Daemon rejected runtime attachment (HTTP ${createRes.status})`);
    }
    const created = (await createRes.json()) as {
      attachmentId?: string;
      protocolVersion?: number;
      daemonInstanceId?: string;
    };
    if (generation !== this.connectionGeneration) {
      if (created.attachmentId) {
        void this.fetchImpl(
          `${baseUrl}/api/local/v1/runtimes/${encodeURIComponent(runtimeName)}/attachments/${encodeURIComponent(created.attachmentId)}`,
          { method: "DELETE", headers: { "X-Loop-Control-Token": receipt.controlToken }, signal: AbortSignal.timeout(2_000) },
        ).catch(() => {});
      }
      throw new Error("Runtime attachment was stopped while completing handshake");
    }
    if (created.protocolVersion !== 1 || !created.attachmentId || !created.daemonInstanceId) {
      throw new Error("Invalid runtime attachment welcome");
    }

    const att: HttpAttachmentState = {
      generation,
      attachmentId: created.attachmentId,
      baseUrl,
      controlToken: receipt.controlToken,
      runtimeName,
      controller,
      closed: false,
      ready: false,
      pendingFrames: [],
      flushTimer: null,
      flushChain: Promise.resolve(),
    };
    this.attachment = att;

    const sseUrl = this.attachmentPath(att, "/events");
    let sseRes: Response;
    try {
      sseRes = await this.fetchImpl(sseUrl, {
        method: "GET",
        redirect: "error",
        headers: {
          "X-Loop-Control-Token": receipt.controlToken,
          Accept: "text/event-stream",
        },
        signal: controller.signal,
      });
    } catch (err) {
      this.closeAttachment(att, true);
      throw err;
    }
    if (!sseRes.ok || !sseRes.body) {
      this.closeAttachment(att, true);
      throw new Error(`Runtime event stream failed (HTTP ${sseRes.status})`);
    }

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const heartbeatInterval = Math.max(10, this.options.heartbeatIntervalMs ?? 10_000);
    const heartbeatTimeout = Math.max(heartbeatInterval, this.options.heartbeatTimeoutMs ?? 30_000);
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let probe: { startedAt: number; inFlight: boolean } | undefined;

    const stopHeartbeat = () => {
      if (heartbeatTimer) clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
      if (this.stopHeartbeat === stopHeartbeat) this.stopHeartbeat = undefined;
    };

    const failAttachment = () => {
      stopHeartbeat();
      this.closeAttachment(att, true);
    };

    const heartbeat = () => {
      if (generation !== this.connectionGeneration || this.attachment !== att || att.closed) {
        stopHeartbeat();
        return;
      }
      const now = performance.now();
      if (probe && now - probe.startedAt >= heartbeatTimeout) {
        failAttachment();
        return;
      }
      probe ??= { startedAt: now, inFlight: false };
      if (!probe.inFlight) {
        probe.inFlight = true;
        const currentProbe = probe;
        void this.fetchImpl(this.attachmentPath(att, "/heartbeat"), {
          method: "POST",
          redirect: "error",
          headers: { "X-Loop-Control-Token": att.controlToken },
          signal: AbortSignal.any([att.controller.signal, AbortSignal.timeout(heartbeatTimeout)]),
        }).then((res) => {
          if (generation !== this.connectionGeneration || this.attachment !== att || att.closed) return;
          if (res.ok) {
            if (probe === currentProbe) probe = undefined;
            return;
          }
          if (res.status === 404 || res.status === 409) {
            failAttachment();
          }
        }).catch(() => {
          // Timeout budget will trigger failAttachment on the next tick.
        });
      }
      heartbeatTimer = setTimeout(heartbeat, heartbeatInterval);
      heartbeatTimer.unref?.();
    };

    const processBlock = (block: string, onReady: () => void) => {
      let eventName = "message";
      const dataLines: string[] = [];
      for (const rawLine of block.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(":")) continue;
        if (rawLine.startsWith("event:")) {
          eventName = rawLine.slice(6).trim();
        } else if (rawLine.startsWith("data:")) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      const payloadText = dataLines.join("\n");
      let parsed: WireFrame;
      try {
        parsed = JSON.parse(payloadText) as WireFrame;
      } catch {
        return;
      }
      if (eventName === "ready") {
        onReady();
        return;
      }
      if (eventName === "frame" || parsed.type) {
        this.handleInboundWireFrame(att, generation, parsed);
      }
    };

    return await new Promise<{ daemonInstanceId: string }>((resolve, reject) => {
      let welcomed = false;
      const welcomeTimeout = setTimeout(() => {
        if (!welcomed) {
          failAttachment();
          reject(new Error("Timed out waiting for runtime ready event"));
        }
      }, 10_000);
      welcomeTimeout.unref?.();

      const markReady = () => {
        if (welcomed) return;
        welcomed = true;
        clearTimeout(welcomeTimeout);
        att.ready = true;
        this.reconnectAttempt = 0;
        this.stopHeartbeat = stopHeartbeat;
        heartbeat();
        this.daemonInstanceId = created.daemonInstanceId ?? "";
        this.options.onStateChange?.({
          connected: true,
          daemonInstanceId: this.daemonInstanceId,
        });
        resolve({ daemonInstanceId: this.daemonInstanceId });
      };

      void (async () => {
        try {
          while (!att.closed && generation === this.connectionGeneration) {
            const { value, done } = await reader.read();
            if (done) break;
            if (generation !== this.connectionGeneration || this.attachment !== att || att.closed) break;
            buffer += decoder.decode(value, { stream: true });
            while (true) {
              const splitIdx = buffer.search(/\r?\n\r?\n/);
              if (splitIdx < 0) break;
              const sepLen = buffer.startsWith("\r\n\r\n", splitIdx) ? 4 : 2;
              const block = buffer.slice(0, splitIdx);
              buffer = buffer.slice(splitIdx + sepLen);
              processBlock(block, markReady);
            }
          }
        } catch {
          // Treated as stream disconnect below.
        } finally {
          clearTimeout(welcomeTimeout);
          stopHeartbeat();
          try { await reader.cancel(); } catch { /* ignore */ }
          if (this.attachment === att) {
            this.attachment = null;
            this.daemonInstanceId = undefined;
            att.closed = true;
            if (att.flushTimer) {
              clearTimeout(att.flushTimer);
              att.flushTimer = null;
            }
            void this.abortAllStreams();
            if (welcomed) {
              this.options.onStateChange?.({ connected: false });
            }
            if (!this.stopped && generation === this.connectionGeneration) {
              this.scheduleReconnect();
            }
          }
          if (!welcomed) {
            reject(new Error("Runtime attachment event stream closed before ready"));
          }
        }
      })();
    });
  }

  private handleInboundWireFrame(att: HttpAttachmentState, generation: number, frame: WireFrame): void {
    if (generation !== this.connectionGeneration || this.attachment !== att || att.closed) return;

    if (frame.type === "host.error") {
      this.closeAttachment(att, true);
      return;
    }

    if (frame.type === "session.eof" && frame.streamId) {
      this.teardownStream(frame.streamId);
      return;
    }

    if (frame.type === "session.rpc" && frame.streamId && frame.envelope) {
      void this.handleRpcFrame(frame.streamId, frame);
      return;
    }

    if (att.ready && frame.type === "host.rpc" && frame.envelope) {
      const envelope = frame.envelope;
      const assertCurrent = () => {
        if (generation !== this.connectionGeneration || this.attachment !== att || att.closed) {
          throw new Error("DSH connection changed; retry conversation resolution");
        }
      };
      void (async () => {
        let response: Record<string, unknown>;
        try {
          if (envelope.method !== "conversation.resolve" || !this.options.resolveConversation) {
            throw new Error("Unsupported host operation");
          }
          const result = await this.options.resolveConversation(
            envelope.params as unknown as IncomingConversation,
            assertCurrent,
          );
          response = { jsonrpc: "2.0", id: envelope.id, result };
        } catch (error) {
          response = {
            jsonrpc: "2.0",
            id: envelope.id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : "DSH conversation is unavailable",
            },
          };
        }
        if (generation === this.connectionGeneration && this.attachment === att && !att.closed) {
          this.enqueueOutboundFrame(att, { type: "host.rpc", envelope: response }, true);
        }
      })();
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try {
      await this.connectOnce();
    } catch {
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connectionGeneration++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeCurrentAttachment();
    await this.abortAllStreams();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const baseDelay = this.options.reconnectBaseDelayMs ?? 500;
    const maxDelay = this.options.reconnectMaxDelayMs ?? 10_000;
    const delay = Math.min(maxDelay, baseDelay * Math.pow(2, this.reconnectAttempt++));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        void this.start();
      }
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private closeCurrentAttachment(): void {
    this.stopHeartbeat?.();
    const att = this.attachment;
    this.attachment = null;
    this.daemonInstanceId = undefined;
    if (att) {
      this.closeAttachment(att, true);
    }
  }

  private closeAttachment(att: HttpAttachmentState, sendDelete: boolean): void {
    if (att.closed) return;
    att.closed = true;
    if (att.flushTimer) {
      clearTimeout(att.flushTimer);
      att.flushTimer = null;
    }
    att.pendingFrames.length = 0;
    att.controller.abort(new Error("runtime attachment closed"));
    if (sendDelete) {
      void this.fetchImpl(this.attachmentPath(att, ""), {
        method: "DELETE",
        redirect: "error",
        headers: { "X-Loop-Control-Token": att.controlToken },
        signal: AbortSignal.timeout(2_000),
      }).catch(() => {});
    }
  }

  private enqueueOutboundFrame(att: HttpAttachmentState, frame: Record<string, unknown>, immediate: boolean): Promise<void> {
    if (att.closed || this.attachment !== att) return Promise.resolve();
    att.pendingFrames.push(frame);
    if (immediate) {
      if (att.flushTimer) {
        clearTimeout(att.flushTimer);
        att.flushTimer = null;
      }
      return this.flushOutboundFrames(att);
    }
    if (!att.flushTimer) {
      const delay = Math.max(0, this.options.frameBatchMs ?? 25);
      att.flushTimer = setTimeout(() => {
        att.flushTimer = null;
        void this.flushOutboundFrames(att);
      }, delay);
      att.flushTimer.unref?.();
    }
    return att.flushChain;
  }

  private flushOutboundFrames(att: HttpAttachmentState): Promise<void> {
    const task = att.flushChain.then(async () => {
      while (!att.closed && this.attachment === att && att.pendingFrames.length > 0) {
        const frames = att.pendingFrames.splice(0, att.pendingFrames.length);
        const body = frames.length === 1 ? JSON.stringify(frames[0]) : JSON.stringify({ frames });
        try {
          const res = await this.fetchImpl(this.attachmentPath(att, "/frames"), {
            method: "POST",
            redirect: "error",
            headers: {
              "X-Loop-Control-Token": att.controlToken,
              "Content-Type": "application/json",
            },
            body,
            signal: AbortSignal.any([att.controller.signal, AbortSignal.timeout(10_000)]),
          });
          if (!res.ok && (res.status === 404 || res.status === 409)) {
            this.closeAttachment(att, false);
            return;
          }
        } catch {
          return;
        }
      }
    });
    att.flushChain = task.catch(() => {});
    return task;
  }

  private async abortAllStreams(): Promise<void> {
    const streams = [...this.streams.values()];
    for (const stream of streams) this.teardownStream(stream.streamId);
    await Promise.allSettled([...this.closingStreams]);
  }

  private teardownStream(streamId: string): void {
    const stream = this.streams.get(streamId);
    if (!stream) {
      return;
    }
    this.streams.delete(streamId);
    stream.closed = true;
    stream.turnQueue.length = 0;
    stream.activeAbort?.abort(new Error("stream closed"));
    this.sessionContexts.delete(stream.sessionId);
    this.activeLoopTurnCounts.delete(stream.sessionId);
    if (stream.sessionId && this.options.hostAdapter.closeSession) {
      stream.closeTask = (async () => {
        // A detached stream may still be configuring scoped host services.
        // Join that setup before disposal so its late completion cannot leak them.
        await stream.openingTask?.catch(() => {});
        await this.options.hostAdapter.closeSession!(stream.sessionId);
        if (stream.hostSessionOnly && !this.stopped && this.isConnected) {
          this.options.onLocalSessionClosed?.(stream.sessionId);
        }
      })();
      this.closingStreams.add(stream.closeTask);
      void stream.closeTask.then(() => this.closingStreams.delete(stream.closeTask!), error => {
        this.closingStreams.delete(stream.closeTask!);
        console.warn(`[loop-dsh] Could not detach DSH session: ${String(error)}`);
      });
    }
  }

  private ensureStream(streamId: string, frame: WireFrame): StreamState {
    let stream = this.streams.get(streamId);
    if (!stream) {
      stream = {
        streamId,
        agentId: frame.agentId ?? "",
        loopScopeKey: frame.loopScopeKey ?? "",
        sessionId: frame.sessionId ?? "",
        loopEnv: {},
        baseInstructions: "",
        developerInstructions: "",
        nextEventSeq: 0,
        nextTurn: 0,
        surfacedInputs: new Map(),
        activeAbort: null,
        turnQueue: [],
        draining: false,
        operationChain: Promise.resolve(),
        closed: false,
      };
      this.streams.set(streamId, stream);
    }
    if (frame.agentId) {
      stream.agentId = frame.agentId;
    }
    if (frame.loopScopeKey) {
      stream.loopScopeKey = frame.loopScopeKey;
    }
    return stream;
  }

  private sendEnvelope(streamId: string, envelope: Record<string, unknown>, immediate = true): void {
    const att = this.attachment;
    if (!att || att.closed) {
      return;
    }
    void this.enqueueOutboundFrame(
      att,
      {
        type: "session.rpc",
        streamId,
        envelope,
      },
      immediate,
    );
  }

  private sendResult(streamId: string, id: string | number | undefined, result: Record<string, unknown>): void {
    if (id === undefined) {
      return;
    }
    this.sendEnvelope(streamId, {
      jsonrpc: "2.0",
      id,
      result,
    });
  }

  private sendError(
    streamId: string,
    id: string | number | undefined,
    code: number,
    message: string,
  ): void {
    if (id === undefined) {
      return;
    }
    this.sendEnvelope(streamId, {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
  }

  private sendNotification(streamId: string, method: string, params: Record<string, unknown>): void {
    this.sendEnvelope(streamId, {
      jsonrpc: "2.0",
      method,
      params,
    });
  }

  private emitSessionEvent(
    stream: StreamState,
    sessionId: string,
    type: string,
    data: Record<string, unknown>,
  ): number {
    if (stream.closed) return -1;
    const seq = stream.nextEventSeq++;
    const immediate = type !== "assistant/chunk";
    this.sendEnvelope(
      stream.streamId,
      {
        jsonrpc: "2.0",
        method: "session.event",
        params: {
          sessionId,
          event: {
            seq,
            time: Date.now(),
            type,
            data,
          },
        },
      },
      immediate,
    );
    return seq;
  }

  private enterLoopTurn(sessionId: string): void {
    this.activeLoopTurnCounts.set(sessionId, (this.activeLoopTurnCounts.get(sessionId) ?? 0) + 1);
  }

  private async drainTurns(stream: StreamState): Promise<void> {
    if (stream.draining) return;
    stream.draining = true;
    try {
      while (!stream.closed && stream.turnQueue.length) await stream.turnQueue.shift()!();
    } finally {
      stream.draining = false;
    }
  }

  private exitLoopTurn(sessionId: string): void {
    const next = (this.activeLoopTurnCounts.get(sessionId) ?? 1) - 1;
    if (next <= 0) {
      this.activeLoopTurnCounts.delete(sessionId);
    } else {
      this.activeLoopTurnCounts.set(sessionId, next);
    }
  }

  private async handleRpcFrame(streamId: string, frame: WireFrame): Promise<void> {
    const req = frame.envelope;
    if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return;
    }
    const stream = this.ensureStream(streamId, frame);
    const task = stream.operationChain.then(() => this.handleRpcRequest(stream, req));
    stream.operationChain = task.catch(() => {});
    await task;
  }

  private async handleRpcRequest(stream: StreamState, req: JsonRpcRequest): Promise<void> {
    const streamId = stream.streamId;
    if (stream.closed) return;
    const params = (req.params ?? {}) as Record<string, unknown>;

    try {
      switch (req.method) {
        case "initialize": {
          if (typeof params.serverUrl === "string") stream.serverUrl = params.serverUrl;
          if (typeof params.workspaceId === "string") stream.workspaceId = params.workspaceId;
          stream.hostSessionOnly = params.hostSessionOnly === true;
          if (typeof params.agentId === "string" && params.agentId.trim()) {
            stream.agentId = params.agentId.trim();
          }
          if (typeof params.loopScopeKey === "string" && params.loopScopeKey.trim()) {
            stream.loopScopeKey = params.loopScopeKey.trim();
          }
          if (typeof params.cwd === "string" || typeof params.workDir === "string") {
            stream.workDir = (params.cwd ?? params.workDir) as string;
          }
          if (typeof params.provider === "string") {
            stream.provider = params.provider;
          }
          if (typeof params.model === "string") {
            stream.model = params.model;
          }
          if (typeof params.reasoningEffort === "string") {
            stream.reasoningEffort = params.reasoningEffort;
          }
          if (typeof params.baseInstructions === "string") {
            stream.baseInstructions = params.baseInstructions;
          }
          if (typeof params.developerInstructions === "string") {
            stream.developerInstructions = params.developerInstructions;
          }
          if (params.loopEnv && typeof params.loopEnv === "object") {
            const envMap: Record<string, string> = {};
            for (const [k, v] of Object.entries(params.loopEnv as Record<string, unknown>)) {
              if (typeof v === "string") {
                envMap[k] = v;
              }
            }
            stream.loopEnv = envMap;
          }
          this.sendResult(streamId, req.id, {
            protocolVersion: 1,
            capabilities: {
              supported: [...DSH_REQUIRED_CAPABILITIES],
            },
            serverInfo: {
              name: "loop-dsh",
              version: this.options.hostVersion ?? "2.1.17",
            },
          });
          return;
        }

        case "session/open": {
          const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
          const mode = typeof params.mode === "string" ? params.mode : "create";
          if (!sessionId) {
            this.sendError(streamId, req.id, -32602, "sessionId is required");
            return;
          }
          if ([...this.streams.values()].some(other => other !== stream && !other.closed && other.sessionId === sessionId)) {
            this.sendError(streamId, req.id, -32602, "DSH session already belongs to a different runtime stream");
            return;
          }
          stream.sessionId = sessionId;
          const context: SessionRuntimeContext = {
            serverUrl: stream.serverUrl,
            workspaceId: stream.workspaceId,
            hostSessionOnly: stream.hostSessionOnly,
            agentId: stream.agentId,
            loopScopeKey: stream.loopScopeKey,
            loopEnv: { ...stream.loopEnv },
            baseInstructions: stream.baseInstructions,
            developerInstructions: stream.developerInstructions,
            workDir: stream.workDir,
          };
          stream.openingTask = this.options.hostAdapter.openSession({
            serverUrl: stream.serverUrl,
            workspaceId: stream.workspaceId,
            hostSessionOnly: stream.hostSessionOnly,
            sessionId,
            mode,
            agentId: stream.agentId,
            loopScopeKey: stream.loopScopeKey,
            workDir: stream.workDir,
            provider: stream.provider,
            model: stream.model,
            reasoningEffort: stream.reasoningEffort,
            loopEnv: context.loopEnv,
            baseInstructions: stream.baseInstructions,
            developerInstructions: stream.developerInstructions,
            onEvent: (event) => {
              if (stream.closed || (stream.hostSessionOnly && !this.isCurrentSyncedSourceSession(stream))) return -1;
              if (event.type === "turn/start") this.enterLoopTurn(sessionId);
              if (event.type === "turn/end") this.exitLoopTurn(sessionId);
              return this.emitSessionEvent(stream, sessionId, event.type, event.data);
            },
            onInputSurfaced: (input) => {
              if (!stream.closed && (!stream.hostSessionOnly || this.isCurrentSyncedSourceSession(stream))) this.sendNotification(streamId, "session.input-surfaced", { sessionId, ...input });
            },
            onStatus: (status) => { if (!stream.closed) this.sendNotification(streamId, "session.status", { sessionId, status }); },
            onNotification: (method, params) => { if (!stream.closed && (!stream.hostSessionOnly || this.isCurrentSyncedSourceSession(stream))) this.sendNotification(streamId, method, params); },
          });
          await stream.openingTask;
          if (stream.closed) return;
          this.sessionContexts.set(sessionId, context);
          this.sendResult(streamId, req.id, { sessionId, mode });
          return;
        }

        case "session/prompt":
        case "session/interrupt": {
          const reply = params.sourceSessionReply as SessionTurnRequest["sourceSessionReply"];
          const canAcceptSourceReply = () => {
            return req.method === "session/prompt" && this.canAcceptSourceSessionReply(stream, reply);
          };
          if (stream.hostSessionOnly && !canAcceptSourceReply()) {
            this.sendError(streamId, req.id, -32601, "Local host sessions accept only authorized subscribed replies while synchronization is enabled");
            return;
          }
          const sessionId =
            typeof params.sessionId === "string" ? params.sessionId.trim() : stream.sessionId;
          const clientInputId =
            typeof params.clientInputId === "string" ? params.clientInputId.trim() : "";
          const blocks = Array.isArray(params.contentBlocks)
            ? (params.contentBlocks as ContentBlock[])
            : [];
          const resumeQueued = params.resumeQueued === true;
          if (!sessionId || !clientInputId) {
            this.sendError(streamId, req.id, -32602, "sessionId and clientInputId are required");
            return;
          }

          if (sessionId !== stream.sessionId || !this.sessionContexts.has(sessionId)) {
            this.sendError(streamId, req.id, -32602, "The requested session is not open on this stream");
            return;
          }
          if (resumeQueued && (!stream.hostSessionOnly || !this.options.hostAdapter.acceptsQueuedInputs || req.method !== "session/prompt" || params.contentBlocks !== undefined || params.prompt !== undefined)) {
            this.sendError(streamId, req.id, -32602, "resumeQueued requires an exact local subscribed input and no replacement content");
            return;
          }
          if (!resumeQueued && (blocks.length === 0 || blocks.some((block) => block.type !== "text" || typeof block.text !== "string"))) {
            this.sendError(streamId, req.id, -32602, "contentBlocks must contain supported text blocks");
            return;
          }
          let text = blocks.map((block) => block.text).join("\n");

          const existing = stream.surfacedInputs.get(clientInputId);
          const durable = existing ?? await this.options.hostAdapter.getInputStatus?.(sessionId, clientInputId, stream.hostSessionOnly ? stream : undefined);
          if (resumeQueued) {
            if (!durable || durable.status === "absent") {
              this.sendError(streamId, req.id, -32602, "The exact subscribed input is not present in the durable inbox");
              return;
            }
            text = durable.content ?? "";
          }
          if (durable && durable.status !== "absent") {
            if (durable.content !== undefined && durable.content !== text) {
              this.sendError(streamId, req.id, -32602, "clientInputId was already used with different content");
              return;
            }
            if (existing?.canceled && !existing.accepted) {
              this.sendError(streamId, req.id, -32800, "Queued input was cancelled before acceptance");
              return;
            }
            if (existing && !existing.accepted) {
              existing.replies.push(req.id);
              return;
            }
            if (!(this.options.hostAdapter.acceptsQueuedInputs && (req.method === "session/interrupt" || stream.hostSessionOnly) && durable.status === "queued")) {
              this.sendResult(streamId, req.id, {
              sessionId,
              clientInputId,
              messageId: durable.messageId,
              });
              return;
            }
          }

          if (this.options.hostAdapter.acceptsQueuedInputs) {
            if (stream.closed || (stream.hostSessionOnly && !canAcceptSourceReply())) throw new Error("The source session reply authorization changed before acceptance");
            const messageId = durable?.messageId ?? `dsh-${clientInputId}`;
            await this.options.hostAdapter.runTurn({
              resumeQueued,
              sourceSessionReply: stream.hostSessionOnly ? reply : undefined,
              assertCurrent: () => { if (stream.closed || (stream.hostSessionOnly && !canAcceptSourceReply())) throw new Error("Source session authorization changed"); },
              sessionId, agentId: stream.agentId, loopScopeKey: stream.loopScopeKey,
              clientInputId, messageId, text, interrupt: req.method === "session/interrupt",
              signal: new AbortController().signal, workDir: stream.workDir,
              loopEnv: { ...stream.loopEnv }, baseInstructions: stream.baseInstructions,
              developerInstructions: stream.developerInstructions, onTextDelta() {},
            });
            if (!stream.closed) this.sendResult(streamId, req.id, { sessionId, clientInputId, messageId });
            return;
          }

          const isInterrupt = req.method === "session/interrupt";
          if (isInterrupt && stream.activeAbort) {
            stream.activeAbort.abort(new Error("interrupted"));
          }

          const messageId = `dsh-${clientInputId}`;
          const record: SurfacedInputRecord = { messageId, eventSeq: -1, content: text, status: "queued", accepted: false, replies: [req.id] };
          stream.surfacedInputs.set(clientInputId, record);
          const accept = () => {
            if (record.accepted) return;
            record.accepted = true;
            if (stream.closed) return;
            for (const id of record.replies.splice(0)) this.sendResult(streamId, id, { sessionId, clientInputId, messageId });
          };

          const run = async () => {
              if (stream.closed || record.canceled) {
                return;
              }
              const abortController = new AbortController();
              stream.activeAbort = abortController;
              const turn = stream.nextTurn++;
              this.enterLoopTurn(sessionId);

              try {
                this.sendNotification(streamId, "session.status", {
                  sessionId,
                  status: "running",
                });
                if (!this.options.hostAdapter.emitsSessionEvents) {
                  this.emitSessionEvent(stream, sessionId, "turn/start", { turn });
                }

                await this.options.hostAdapter.runTurn({
                  sourceSessionReply: stream.hostSessionOnly ? reply : undefined,
                  assertCurrent: () => { if (stream.closed || (stream.hostSessionOnly && !canAcceptSourceReply())) throw new Error("Source session authorization changed"); },
                  sessionId,
                  agentId: stream.agentId,
                  loopScopeKey: stream.loopScopeKey,
                  clientInputId,
                  messageId,
                  text,
                  interrupt: isInterrupt,
                  signal: abortController.signal,
                  workDir: stream.workDir,
                  loopEnv: { ...stream.loopEnv },
                  baseInstructions: stream.baseInstructions,
                  developerInstructions: stream.developerInstructions,
                  onAccepted: accept,
                  onInputSurfaced: () => {
                    if (stream.closed) return;
                    if (record.eventSeq < 0) {
                      record.eventSeq = this.emitSessionEvent(stream, sessionId, "user/message", { id: messageId });
                    }
                    if (record.status !== "terminal") record.status = "surfaced";
                    this.sendNotification(streamId, "session.input-surfaced", {
                      sessionId, clientInputId, messageId, eventSeq: record.eventSeq,
                    });
                  },
                  onEvent: (event) => {
                    const seq = this.emitSessionEvent(stream, sessionId, event.type, event.data);
                    if (event.type === "user/message" && event.data.id === messageId) record.eventSeq = seq;
                    if (event.type === "turn/end") {
                      record.status = "terminal";
                      record.outcome = { kind: "turn", reason: event.data.reason };
                    }
                  },
                  onNotification: (method, params) => { if (!stream.closed) this.sendNotification(streamId, method, params); },
                  onTextDelta: (delta: string) => {
                    if (delta) {
                      this.emitSessionEvent(stream, sessionId, "assistant/chunk", {
                        turn,
                        step: 0,
                        chunk: {
                          type: "text-delta",
                          text: delta,
                        },
                      });
                    }
                  },
                  onUsage: (usage) => {
                    this.emitSessionEvent(stream, sessionId, "assistant/message", {
                      usage,
                    });
                  },
                });
                accept();

                if (this.options.hostAdapter.emitsSessionEvents) return;
                if (record.eventSeq < 0) {
                  record.eventSeq = this.emitSessionEvent(stream, sessionId, "user/message", { id: messageId });
                  record.status = "surfaced";
                  this.sendNotification(streamId, "session.input-surfaced", { sessionId, clientInputId, messageId, eventSeq: record.eventSeq });
                }
                if (abortController.signal.aborted) {
                  const reasonText = String(abortController.signal.reason ?? "");
                  const kind = reasonText.includes("interrupted") ? "interrupted" : "aborted";
                  this.emitSessionEvent(stream, sessionId, "turn/end", {
                    turn,
                    reason: kind === "aborted" ? { kind, reason: { kind: "user" } } : { kind },
                  });
                } else {
                  this.emitSessionEvent(stream, sessionId, "turn/end", {
                    turn,
                    reason: { kind: "completed" },
                  });
                }
              } catch (turnErr) {
                if (!record.accepted && !stream.closed) {
                  const message = turnErr instanceof Error ? turnErr.message : String(turnErr);
                  for (const id of record.replies.splice(0)) this.sendError(streamId, id, -32603, message);
                }
                if (record.eventSeq < 0) stream.surfacedInputs.delete(clientInputId);
                if (abortController.signal.aborted) {
                  const reasonText = String(abortController.signal.reason ?? "");
                  const kind = reasonText.includes("interrupted") ? "interrupted" : "aborted";
                  this.emitSessionEvent(stream, sessionId, "turn/end", {
                    turn,
                    reason: kind === "aborted" ? { kind, reason: { kind: "user" } } : { kind },
                  });
                } else {
                  const errMsg = turnErr instanceof Error ? turnErr.message : String(turnErr);
                  this.emitSessionEvent(stream, sessionId, "turn/end", {
                    turn,
                    reason: {
                      kind: "error",
                      error: {
                        message: errMsg,
                        code: "dsh_turn_error",
                      },
                    },
                  });
                }
              } finally {
                if (stream.activeAbort === abortController) {
                  stream.activeAbort = null;
                }
                this.exitLoopTurn(sessionId);
                if (!stream.closed) this.sendNotification(streamId, "session.status", { sessionId, status: "idle" });
              }
            };
          if (isInterrupt) stream.turnQueue.unshift(run);
          else stream.turnQueue.push(run);
          void this.drainTurns(stream);
          return;
        }

        case "session/input-status": {
          const sessionId =
            typeof params.sessionId === "string" ? params.sessionId.trim() : stream.sessionId;
          const clientInputId =
            typeof params.clientInputId === "string" ? params.clientInputId.trim() : "";
          if (sessionId !== stream.sessionId || !clientInputId) {
            this.sendError(streamId, req.id, -32602, "An open session and clientInputId are required");
            return;
          }
          if (stream.hostSessionOnly && !this.canAcceptSourceSessionReply(stream, params.sourceSessionReply)) {
            this.sendResult(streamId, req.id, { sessionId, clientInputId, status: "absent" });
            return;
          }
          const found = stream.surfacedInputs.get(clientInputId);
          const durable = await this.options.hostAdapter.getInputStatus?.(sessionId, clientInputId, stream.hostSessionOnly ? stream : undefined);
          if (durable) {
            const { content: _content, ...status } = durable;
            this.sendResult(streamId, req.id, { sessionId, clientInputId, ...status });
          } else if (found) {
            this.sendResult(streamId, req.id, {
              sessionId,
              clientInputId,
              messageId: found.messageId,
              status: found.status,
              ...(found.outcome ? { outcome: found.outcome } : {}),
            });
          } else {
            this.sendResult(streamId, req.id, {
              sessionId,
              clientInputId,
              status: "absent",
            });
          }
          return;
        }

        case "session/cancel": {
          const sessionId =
            typeof params.sessionId === "string" ? params.sessionId.trim() : stream.sessionId;
          const keepInbox = Boolean(params.keepInbox);
          if (sessionId !== stream.sessionId) {
            this.sendError(streamId, req.id, -32602, "The requested session is not open on this stream");
            return;
          }
          if (stream.hostSessionOnly && typeof params.clientInputId === "string" && params.clientInputId.trim()) {
            const reply = params.sourceSessionReply as SessionTurnRequest["sourceSessionReply"];
            if (stream.closed || !reply || typeof reply.scopeId !== "string" || !reply.scopeId.trim() || !Number.isSafeInteger(reply.subscriptionGeneration) || reply.subscriptionGeneration <= 0 || !this.options.hostAdapter.cancelSourceSessionInput) {
              this.sendError(streamId, req.id, -32602, "Exact subscribed input cancellation requires its persisted subscription identity");
              return;
            }
            // Revocation must be able to remove the exact old input, including
            // after privacy or owner changes. No fresh execution authority is granted.
            const cancelledActive = await this.options.hostAdapter.cancelSourceSessionInput(sessionId, params.clientInputId.trim(), reply, stream);
            if (cancelledActive) this.exitLoopTurn(sessionId);
            this.sendResult(streamId, req.id, { sessionId, keepInbox: true });
            return;
          }
          if (stream.hostSessionOnly && !this.canAcceptSourceSessionReply(stream, params.sourceSessionReply)) {
            this.sendError(streamId, req.id, -32602, "Local host session cancellation requires an authorized source-session reply");
            return;
          }
          if (!keepInbox) for (const record of stream.surfacedInputs.values()) {
            if (record.status !== "queued" || record.accepted) continue;
            record.canceled = true;
            record.status = "terminal";
            record.outcome = { kind: "canceled" };
            for (const id of record.replies.splice(0)) this.sendError(streamId, id, -32800, "Queued input was cancelled before acceptance");
          }
          stream.activeAbort?.abort(new Error("cancelled"));
          await this.options.hostAdapter.cancelSession?.(sessionId, keepInbox);
          this.sendResult(streamId, req.id, {
            sessionId,
            keepInbox,
          });
          return;
        }

        case "shutdown": {
          const att = this.attachment;
          this.teardownStream(streamId);
          await stream.closeTask;
          if (!att || this.attachment !== att || att.closed) return;
          this.sendResult(streamId, req.id, {});
          // The daemon's native driver joins this stream's EOF after shutdown.
          // An RPC acknowledgement alone leaves it waiting for its timeout.
          await this.enqueueOutboundFrame(att, { type: "session.close", streamId, reason: "shutdown" }, true);
          return;
        }

        default:
          this.sendError(streamId, req.id, -32601, `Unsupported method: ${req.method}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendError(streamId, req.id, -32603, msg);
    }
  }

  private canAcceptSourceSessionReply(stream: StreamState, raw: unknown): boolean {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const reply = raw as Record<string, unknown>;
    return !stream.closed && typeof reply.scopeId === "string" && Boolean(reply.scopeId.trim()) &&
      Number.isSafeInteger(reply.subscriptionGeneration) && Number(reply.subscriptionGeneration) > 0 &&
      this.isCurrentSyncedSourceSession(stream);
  }

  private isCurrentSyncedSourceSession(stream: StreamState): boolean {
    const current = this.options.resolveLocalTurnSync?.();
    return current?.agentId === stream.agentId && current.serverUrl === stream.serverUrl && current.workspaceId === stream.workspaceId &&
      !current.localOnlySessions.includes(stream.sessionId);
  }
}

/** The public services used by the host adapter; no host internals are patched. */
export interface CordisLikeContext {
  get?(name: string): unknown;
  on?(event: string, listener: (...args: any[]) => any, options?: { global?: boolean }): () => void;
  agents?: {
    get?(sessionId: string): DshAgentHandle | undefined;
    list?(): DshAgentHandle[];
    create?(options: Record<string, unknown>): Promise<{ agent: DshAgentHandle }>;
    resume?(options: Record<string, unknown>): Promise<{ agent: DshAgentHandle }>;
  };
  sessions?: { flush(session: DshSession): Promise<boolean> };
  systemPrompt?: {
    section?(spec: Record<string, unknown>): () => void;
    context?(spec: Record<string, unknown>): () => void;
  };
}

export interface DshSession {
  id: string;
  /** Public DSH next append sequence (not a transcript read). */
  readonly seq?: number;
  title?: string;
  header?: { cwd?: string; parentSession?: string; origin?: string };
  snapshotEvents?(): readonly DshSessionEvent[];
}

export interface DshAgentHandle {
  session: DshSession;
  ctx: CordisLikeContext;
  status?: string;
  model?: { current?(): unknown; select(selection: Record<string, unknown>): void };
  cancel(cause: { kind: string }, options?: { keepInbox?: boolean }): void;
  whenIdle(): Promise<void>;
  /** Public host gate: holds waking input before model/tool capture. */
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  send(message: DshUserMessage, target: "next-turn" | "next-step", triggerTurn: boolean): void;
  inbox?: { nextTurn: readonly DshUserMessage[]; nextStep: readonly DshUserMessage[]; remove?(messageId: string): boolean; prepend?(target: "next-turn" | "next-step", message: DshUserMessage): void };
}

interface DshUserMessage {
  id: string;
  role: "user";
  content: Array<{ type: string; text?: string }>;
  source: { kind: string; clientInputId?: string; agentId?: string; loopScopeKey?: string; sourceSessionReply?: SessionTurnRequest["sourceSessionReply"] };
}

interface DshSessionController {
  create(options: { sessionId: string; cwd?: string }): Promise<{ sessionId: string }>;
  resolveAgent(sessionId: string): Promise<{ agent?: DshAgentHandle; error?: { code?: string; message?: string } }>;
}

/** Reconstruct delivery facts from DSH's durable inbox and transcript, including after host restart. */
function inputStatus(agent: DshAgentHandle, clientInputId: string, identity?: { agentId: string; loopScopeKey: string }): InputStatus {
  let found: (InputStatus & { turn?: number }) | undefined;
  let admitting = false;
  let turn: number | undefined;
  const inbox: Record<string, DshUserMessage[]> = { "next-turn": [], "next-step": [] };
  const remember = (message: DshUserMessage): boolean => {
    if (message?.source?.kind !== LOOP_RUNTIME_SOURCE_KIND || message.source.clientInputId !== clientInputId) return false;
    if (identity && (message.source.agentId !== identity.agentId || message.source.loopScopeKey !== identity.loopScopeKey)) return false;
    found ??= { status: "queued", messageId: message.id, content: message.content.map(part => part.text ?? "").join("\n") };
    return true;
  };
  for (const event of agent.session.snapshotEvents?.() ?? []) {
    if (event.type === "turn/start") turn = event.data.turn as number;
    if (event.type === "agent/inbox/spliced") {
      const data = event.data;
      const target = inbox[String(data.target)];
      if (!target) continue;
      const inserted = (data.inserted ?? []) as DshUserMessage[];
      const removed = target.splice(Number(data.start), Number(data.removedCount ?? 0), ...inserted);
      for (const message of inserted) if (remember(message)) {
        admitting = false;
        found!.status = "queued";
        delete found!.outcome;
        delete found!.turn;
      }
      for (const message of removed) if (remember(message) && !inserted.some(item => item.id === message.id)) {
        if (data.outcome === "canceled") {
          found!.status = "terminal";
          found!.outcome = { kind: "canceled" };
        } else admitting = true;
      }
    }
    // Mirror DSH's admitting projection: a claim is not a durable user message.
    if (admitting && found && (event.type === "request/context" || event.type === "step/end" || event.type === "turn/end")) {
      admitting = false;
      found.status = "terminal";
      found.outcome = { kind: "canceled" };
    }
    if (event.type === "user/message" && remember(event.data as unknown as DshUserMessage)) {
      admitting = false;
      found!.status = "surfaced";
      found!.turn = turn;
    }
    if (event.type === "turn/end" && found && found.turn === event.data.turn) {
      found.status = "terminal";
      found.outcome = { kind: "turn", reason: event.data.reason };
      delete found.turn;
    }
  }
  // Live inbox access also covers a just-queued message before the next observation snapshot.
  if (!found) for (const message of [...agent.inbox?.nextTurn ?? [], ...agent.inbox?.nextStep ?? []]) remember(message);
  if (!found) return { status: "absent" };
  const { turn: _turn, ...result } = found;
  return result;
}

export function createCordisHostAdapter(
  ctx: CordisLikeContext,
  _getSessionContext: (sessionId: string) => SessionRuntimeContext | undefined,
  options: {
    resolveLoopBinaryPath?: () => string | undefined;
    configureSession?: typeof configureHostSessionServices;
    updateExecutionTurn?: (request: SessionOpenRequest, change: ExecutionTurnChange, signal?: AbortSignal) => Promise<{ executionId?: string }>;
    validateSourceSessionReply?: (request: SessionOpenRequest, inputId: string, reply: NonNullable<SessionTurnRequest["sourceSessionReply"]>) => Promise<boolean | { valid: false; retryable: true }>;
  } = {},
): { adapter: HostSessionAdapter; dispose: () => void } {
  const services = new Map<string, () => void | Promise<void>>();
  const observers = new Map<string, { dispose(): void; isLoopActive(): boolean; allowInput(id: string): void; ownsSource(source?: DshUserMessage["source"]): boolean; cancelInput(id: string, reply: NonNullable<SessionTurnRequest["sourceSessionReply"]>): boolean }>();
  const pendingReplyWakes = new Map<string, Set<string>>();
  const sessionAgents = new Map<string, DshAgentHandle>();
  const closing = new Map<string, Promise<void>>();
  const serviceRequests = new Map<string, SessionOpenRequest>();
  const childOwners = new Map<string, string>();
  const childSetups = new Map<string, Promise<void>>();
  const lifecycleDisposers: Array<() => void> = [];
  let disposed = false;
  const controller = () => ctx.get?.("sessionController") as DshSessionController | undefined;
  const resolveAgent = async (sessionId: string): Promise<DshAgentHandle> => {
    const direct = ctx.agents?.get?.(sessionId) ?? sessionAgents.get(sessionId);
    if (direct) return direct;
    const result = await controller()?.resolveAgent(sessionId);
    if (result?.agent) return result.agent;
    throw new Error(result?.error?.message ?? `DSH session "${sessionId}" is unavailable`);
  };
  const flush = async (agent: DshAgentHandle) => {
    const sessions = ctx.sessions ?? ctx.get?.("sessions") as CordisLikeContext["sessions"];
    if (!sessions || !await sessions.flush(agent.session)) throw new Error("DSH session persistence is not configured");
  };
  const observe = (agent: DshAgentHandle, request: SessionOpenRequest) => {
    if (!ctx.on) throw new Error("DSH event service is required for attached runtime execution");
    let active = false;
    let disposed = false;
    let hadLoopTurn = false;
    let pending: DshSessionEvent[] = [];
    let streamed = false;
    let currentTurn = 0;
    let currentStep = 0;
    const children = new Map<string, string>();
    const allowedInputs = new Set<string>();
    const activeInputs = new Map<string, NonNullable<SessionTurnRequest["sourceSessionReply"]>>();
    const isOwnedSource = (source?: DshUserMessage["source"]): boolean => source?.kind === LOOP_RUNTIME_SOURCE_KIND &&
      (!request.hostSessionOnly || (source.agentId === request.agentId && source.loopScopeKey === request.loopScopeKey &&
        Boolean(source.clientInputId && allowedInputs.has(source.clientInputId))));
    const disposers: Array<() => void> = [];
    const publish = (event: DshSessionEvent) => disposed ? -1 : request.onEvent?.(event) ?? event.seq ?? 0;
    const startRemote = () => {
      active = true;
      hadLoopTurn = true;
      if (!request.hostSessionOnly) request.onStatus?.("running");
      for (const event of pending) publish(event);
      pending = [];
    };
    disposers.push(ctx.on("session/event", (session: DshSession, event: DshSessionEvent) => {
      if (session.id !== request.sessionId || disposed) return;
      if (event.type === "turn/start") {
        currentTurn = Number(event.data.turn);
        currentStep = 0;
        streamed = false;
        active = false;
        activeInputs.clear();
        pending = [event];
        // The turn boundary precedes the durable inbox claim. This also
        // identifies turns which fail before publishing user/message.
        const next = agent.inbox?.nextTurn[0] ?? agent.inbox?.nextStep[0];
        // A local callback still needs its awaited permission check before it
        // surfaces. Do not publish a provisional turn that may be requeued.
        if (!request.hostSessionOnly && isOwnedSource(next?.source)) startRemote();
        return;
      }
      const source = event.data.source as DshUserMessage["source"] | undefined;
      if (event.type === "user/message" && isOwnedSource(source) && source?.clientInputId && source.sourceSessionReply) activeInputs.set(source.clientInputId, source.sourceSessionReply);
      if (!active && event.type === "user/message" && isOwnedSource(source)) startRemote();
      if (!active) {
        if (event.type === "step/start") pending.push(event);
        if (event.type === "turn/end") pending = [];
        return;
      }
      if (request.hostSessionOnly) {
        // Inbox edits may contain a different, still-private next-turn message
        // while this subscribed reply is running. They are not reply output.
        if (event.type === "user/message" && !isOwnedSource(source)) return;
        if (!["user/message", "step/start", "step/end", "assistant/message", "tool/call", "tool/result", "turn/end"].includes(event.type)) return;
      }
      if (event.type === "step/start") { currentStep = Number(event.data.step); streamed = false; }
      if (event.type === "assistant/message" && !streamed) {
        const message = event.data.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
        for (const part of message?.content ?? []) if (part.type === "text" && part.text) {
          publish({ type: "assistant/chunk", data: { turn: currentTurn, step: currentStep, chunk: { type: "text-delta", text: part.text } } });
        }
      }
      const eventSeq = publish(event);
      if (event.type === "user/message" && source?.kind === LOOP_RUNTIME_SOURCE_KIND && source.clientInputId && typeof event.data.id === "string") {
        const input = { clientInputId: source.clientInputId, messageId: event.data.id, eventSeq };
        void flush(agent).then(() => {
          if (!disposed && eventSeq >= 0) request.onInputSurfaced?.(input);
        }).catch((error: unknown) => {
          if (disposed) return;
          console.warn(`[loop-dsh] Could not checkpoint surfaced input for ${session.id}: ${error instanceof Error ? error.message : String(error)}`);
          agent.cancel({ kind: "user" }, { keepInbox: true });
        });
      }
      if (event.type === "turn/end") { active = false; activeInputs.clear(); }
    }));
    disposers.push(ctx.on("agent/assistant-stream", ({ agent: sourceAgent, frame }: { agent: DshAgentHandle; frame: { type: string; chunk?: Record<string, unknown> } }) => {
      if (sourceAgent.session.id !== request.sessionId || !active || frame.type !== "chunk" || !frame.chunk) return;
      streamed = true;
      publish({ type: "assistant/chunk", data: { turn: currentTurn, step: currentStep, chunk: frame.chunk } });
    }));
    disposers.push(ctx.on("agent/status", ({ agent: sourceAgent, status }: { agent: DshAgentHandle; status: "idle" | "running" }) => {
      if (sourceAgent.session.id === request.sessionId && status === "idle" && hadLoopTurn && !disposed) {
        hadLoopTurn = false;
        if (!request.hostSessionOnly) request.onStatus?.("idle");
      }
    }));
    disposers.push(ctx.on("subagent/start", (info: Record<string, unknown>) => {
      if (!info.local || !active) return;
      const child = ctx.agents?.get?.(String(info.id));
      if (child?.session.header?.parentSession !== request.sessionId) return;
      children.set(String(info.runId), String(info.id));
      request.onNotification?.("subagent.started", { runId: info.runId, provider: info.provider, agentId: info.id, parentSessionId: request.sessionId, childSessionId: info.id });
    }));
    disposers.push(ctx.on("subagent/end", (info: Record<string, unknown>) => {
      if (!children.delete(String(info.runId))) return;
      request.onNotification?.("subagent.finished", { runId: info.runId, provider: info.provider, agentId: info.id, parentSessionId: request.sessionId, childSessionId: info.id, status: info.stopReason === "completed" ? "ok" : "error", stopReason: info.stopReason });
    }));
    return { isLoopActive: () => active, ownsSource: isOwnedSource, allowInput(id: string) { allowedInputs.add(id); },
      cancelInput(id: string, reply: NonNullable<SessionTurnRequest["sourceSessionReply"]>) {
        const running = activeInputs.get(id);
        if (!running || running.scopeId !== reply.scopeId || running.subscriptionGeneration !== reply.subscriptionGeneration) return false;
        allowedInputs.delete(id);
        if (!active || !running) return false;
        active = false; activeInputs.clear(); pending = [];
        return true;
      },
      dispose() { disposed = true; for (const dispose of disposers) dispose(); children.clear(); allowedInputs.clear(); activeInputs.clear(); } };
  };

  const adapter: HostSessionAdapter = {
    emitsSessionEvents: true,
    acceptsQueuedInputs: true,
    async openSession(req) {
      await closing.get(req.sessionId);
      let agent = ctx.agents?.get?.(req.sessionId);
      if (req.hostSessionOnly && (req.mode !== "resume" || !agent)) {
        throw new Error("Local Loop tools can only attach to an already running DSH session");
      }
      if (!agent) {
        const api = controller();
        if (api) {
          const result = await api.resolveAgent(req.sessionId);
          agent = result.agent;
          if (!agent) {
            if (result.error?.code !== "session/not-found" || req.mode !== "create") {
              throw new Error(result.error?.message ?? `Cannot resume DSH session "${req.sessionId}"`);
            }
            const created = await api.create({ sessionId: req.sessionId, cwd: req.workDir });
            if (created.sessionId !== req.sessionId) throw new Error("DSH created a different session; refusing an incorrect Loop binding");
            const resolved = await api.resolveAgent(req.sessionId);
            if (!resolved.agent) throw new Error(resolved.error?.message ?? "DSH did not publish the created session");
            agent = resolved.agent;
          }
        } else {
          const method = req.mode === "resume" ? ctx.agents?.resume : ctx.agents?.create;
          if (!method) throw new Error("DSH does not expose a session controller or agent factory");
          const handle = await method.call(ctx.agents, req.mode === "resume"
            ? { resumeSessionId: req.sessionId }
            : { sessionId: req.sessionId, seed: [], meta: { cwd: req.workDir } });
          agent = handle.agent;
        }
      }
      if (agent.session.id !== req.sessionId) throw new Error("DSH resolved an incorrect session identity");
      if (req.workDir && agent.session.header?.cwd && req.workDir !== agent.session.header.cwd) {
        throw new Error("DSH session belongs to a different working directory");
      }
      serviceRequests.delete(req.sessionId);
      await Promise.all([...childOwners].filter(([, parent]) => parent === req.sessionId).map(([id]) => adapter.closeSession!(id)));
      observers.get(req.sessionId)?.dispose();
      observers.delete(req.sessionId);
      await services.get(req.sessionId)?.();
      services.delete(req.sessionId);
      const disposeServices = await (options.configureSession ?? configureHostSessionServices)(agent, {
        ...req, provider: req.hostSessionOnly ? "host-default" : req.provider,
        updateExecutionTurn: options.updateExecutionTurn ? (change, signal) => options.updateExecutionTurn!(req, change, signal) : undefined,
        loopBinaryPath: options.resolveLoopBinaryPath?.() ?? req.loopBinaryPath,
      });
      const stopReplyGuard = req.hostSessionOnly ? ctx.on?.("agent/pre-step", async (payload: { agent: DshAgentHandle; messages: DshUserMessage[]; signal: AbortSignal }, next: () => Promise<{ kind: "reject" } | { kind: "enter"; messages: DshUserMessage[] }>) => {
        if (payload.agent.session.id !== req.sessionId) return await next();
        const rejected = new Set<string>();
        const deferred: DshUserMessage[] = [];
        for (const message of payload.messages) {
          if (message.source?.kind !== LOOP_RUNTIME_SOURCE_KIND) continue;
          const source = message.source;
          if (source.clientInputId) pendingReplyWakes.get(req.sessionId)?.delete(source.clientInputId);
          let allowed = false;
          if (source.agentId === req.agentId && source.loopScopeKey === req.loopScopeKey && source.clientInputId && source.sourceSessionReply) {
            try {
              const result = await options.validateSourceSessionReply?.(req, source.clientInputId, source.sourceSessionReply) ?? false;
              allowed = result === true;
              if (typeof result === "object" && result.retryable) deferred.push(message);
            }
            catch {
              // A lost validation response grants no authority. Keep the exact
              // durable input for native reconciliation without waking it here.
              deferred.push(message);
            }
          }
          payload.signal.throwIfAborted();
          if (!allowed) rejected.add(message.id);
        }
        for (const message of deferred) {
          if (![...agent.inbox?.nextTurn ?? [], ...agent.inbox?.nextStep ?? []].some(item => item.id === message.id)) agent.send(message, "next-turn", false);
        }
        if (deferred.length) await flush(agent);
        if (rejected.size && payload.messages.every(message => rejected.has(message.id))) return { kind: "reject" };
        const decision = await next();
        return decision.kind === "enter" && rejected.size ? { ...decision, messages: decision.messages.filter(message => !rejected.has(message.id)) } : decision;
      }) : undefined;
      // Native retirement needs local activity even when transcript sync is off.
      // Observe only status; the reply observer owns authorized Loop content.
      const stopStatus = req.hostSessionOnly && req.onStatus ? ctx.on?.("agent/status", ({ agent: sourceAgent, status }: { agent: DshAgentHandle; status: "idle" | "running" }) => {
        if (sourceAgent.session.id === req.sessionId) req.onStatus?.(status);
      }) : undefined;
      services.set(req.sessionId, async () => { stopStatus?.(); stopReplyGuard?.(); await disposeServices?.(); });
      serviceRequests.set(req.sessionId, req);
      sessionAgents.set(req.sessionId, agent);
      if (req.hostSessionOnly) req.onStatus?.(agent.status === "running" ? "running" : "idle");
      try {
        await restoreLiveDescendants(req.sessionId);
        if (disposed || serviceRequests.get(req.sessionId) !== req) {
          throw new Error("DSH session authorization was released while restoring subagent tools");
        }
      } catch (error) {
        await adapter.closeSession!(req.sessionId);
        throw error;
      }
      if (req.hostSessionOnly) return;
      observers.set(req.sessionId, observe(agent, req));
      await flush(agent);
      // A resumed DSH agent does not wake a persisted inbox automatically.
      // Requeue the same durable messages, preserving their identity and order.
      if (agent.status !== "running") {
        const pending = [...agent.inbox?.nextTurn ?? []].filter(message => message.source.kind === LOOP_RUNTIME_SOURCE_KIND);
        if (pending.length && !agent.inbox?.remove) throw new Error("DSH inbox cannot safely resume queued Loop input");
        for (const message of pending) agent.inbox!.remove!(message.id);
        for (const message of pending) agent.send(message, "next-turn", true);
        if (pending.length) await flush(agent);
      }
    },
    async getInputStatus(sessionId, clientInputId, identity) {
      const agent = await resolveAgent(sessionId);
      await flush(agent);
      return inputStatus(agent, clientInputId, identity);
    },
    async cancelSession(sessionId, keepInbox) {
      const agent = await resolveAgent(sessionId);
      if (serviceRequests.get(sessionId)?.hostSessionOnly) {
        const observer = observers.get(sessionId);
        if (!keepInbox) {
          const pending = [...agent.inbox?.nextTurn ?? [], ...agent.inbox?.nextStep ?? []].filter(message => observer?.ownsSource(message.source));
          if (pending.length && !agent.inbox?.remove) throw new Error("DSH cannot cancel only the subscribed reply inputs");
          for (const message of pending) agent.inbox!.remove!(message.id);
        }
        if (observer?.isLoopActive()) { agent.cancel({ kind: "user" }, { keepInbox: true }); await agent.whenIdle(); }
        await flush(agent);
        return;
      }
      agent.cancel({ kind: "user" }, { keepInbox });
      await agent.whenIdle();
      await flush(agent);
    },
    async cancelSourceSessionInput(sessionId, clientInputId, reply, identity) {
      const request = serviceRequests.get(sessionId);
      if (!request?.hostSessionOnly || request.agentId !== identity.agentId || request.loopScopeKey !== identity.loopScopeKey) return false;
      const agent = await resolveAgent(sessionId);
      const matches = (source: DshUserMessage["source"]) => source.kind === LOOP_RUNTIME_SOURCE_KIND && source.clientInputId === clientInputId &&
        source.agentId === identity.agentId && source.loopScopeKey === identity.loopScopeKey && source.sourceSessionReply?.scopeId === reply.scopeId &&
        source.sourceSessionReply?.subscriptionGeneration === reply.subscriptionGeneration;
      const queued = [...agent.inbox?.nextTurn ?? [], ...agent.inbox?.nextStep ?? []].filter(message => matches(message.source));
      if (queued.length && !agent.inbox?.remove) throw new Error("DSH cannot remove the exact revoked reply");
      for (const message of queued) agent.inbox!.remove!(message.id);
      const active = observers.get(sessionId)?.cancelInput(clientInputId, reply) ?? false;
      if (queued.length || active) pendingReplyWakes.get(sessionId)?.delete(clientInputId);
      if (active) { agent.cancel({ kind: "user" }, { keepInbox: true }); await agent.whenIdle(); }
      await flush(agent);
      return active;
    },
    async disableSourceSessionReplies(sessionId) {
      if (!serviceRequests.get(sessionId)?.hostSessionOnly) return;
      pendingReplyWakes.delete(sessionId);
      // Disposal suppresses late output immediately; cancellation below removes
      // only this observer's replies, retaining private pending messages/tools.
      const observer = observers.get(sessionId);
      if (!observer) return;
      const agent = sessionAgents.get(sessionId) ?? await resolveAgent(sessionId);
      const pending = [...agent.inbox?.nextTurn ?? [], ...agent.inbox?.nextStep ?? []].filter(message => observer.ownsSource(message.source));
      const active = observer.isLoopActive();
      observer.dispose(); observers.delete(sessionId);
      if (pending.length && !agent.inbox?.remove) throw new Error("DSH cannot remove the subscribed replies from the private session inbox");
      for (const message of pending) agent.inbox!.remove!(message.id);
      if (active) { agent.cancel({ kind: "user" }, { keepInbox: true }); await agent.whenIdle(); }
      await flush(agent);
    },
    async closeSession(sessionId) {
      const prior = closing.get(sessionId);
      if (prior) return prior;
      serviceRequests.delete(sessionId);
      pendingReplyWakes.delete(sessionId);
      childOwners.delete(sessionId);
      const descendants = [...childOwners].filter(([, parentId]) => parentId === sessionId).map(([id]) => id);
      const observer = observers.get(sessionId);
      observers.delete(sessionId);
      const active = observer?.isLoopActive();
      observer?.dispose();
      const agent = sessionAgents.get(sessionId);
      sessionAgents.delete(sessionId);
      const disposeServices = services.get(sessionId);
      services.delete(sessionId);
      const task = (async () => {
        await Promise.all(descendants.map(id => adapter.closeSession!(id)));
        await childSetups.get(sessionId)?.catch(() => {});
        if (agent && active) {
          agent.cancel({ kind: "user" }, { keepInbox: true });
          await agent.whenIdle();
          await flush(agent);
        }
        await disposeServices?.();
      })();
      closing.set(sessionId, task);
      try { await task; } finally { if (closing.get(sessionId) === task) closing.delete(sessionId); }
    },
    async runTurn(req) {
      const agent = await resolveAgent(req.sessionId);
      if (req.signal.aborted) throw req.signal.reason;
      req.assertCurrent?.();
      const request = serviceRequests.get(req.sessionId);
      if (request?.hostSessionOnly) {
        if (!req.sourceSessionReply || req.interrupt || request.agentId !== req.agentId || request.loopScopeKey !== req.loopScopeKey) {
          throw new Error("Local host session requires an exact authorized source-session reply");
        }
        if (!observers.has(req.sessionId)) observers.set(req.sessionId, observe(agent, request));
        observers.get(req.sessionId)!.allowInput(req.clientInputId);
      }
      if (!observers.has(req.sessionId)) throw new Error("DSH session is not attached to a runtime stream");
      const existing = inputStatus(agent, req.clientInputId, request?.hostSessionOnly ? request : undefined);
      if (req.resumeQueued && (!request?.hostSessionOnly || existing.status === "absent")) {
        throw new Error("Cannot resume a missing subscribed reply");
      }
      if (existing.content !== undefined && existing.content !== req.text) throw new Error("clientInputId was already accepted with different content");
      if (existing.status !== "absent" && !(req.interrupt && existing.status === "queued")) {
        if (req.resumeQueued && request?.hostSessionOnly && existing.status === "queued" && agent.status !== "running") {
          const queued = agent.inbox?.nextTurn.find(message => message.source.kind === LOOP_RUNTIME_SOURCE_KIND && message.source.clientInputId === req.clientInputId &&
            message.source.agentId === req.agentId && message.source.loopScopeKey === req.loopScopeKey);
          if (!queued || !agent.inbox?.remove) throw new Error("Cannot resume the exact subscribed reply from the DSH inbox");
          if (queued.source.sourceSessionReply?.scopeId !== req.sourceSessionReply?.scopeId || queued.source.sourceSessionReply?.subscriptionGeneration !== req.sourceSessionReply?.subscriptionGeneration) {
            throw new Error("The queued subscribed reply belongs to a different subscription generation");
          }
          const wakes = pendingReplyWakes.get(req.sessionId) ?? new Set<string>();
          pendingReplyWakes.set(req.sessionId, wakes);
          if (!wakes.has(req.clientInputId)) {
            wakes.add(req.clientInputId);
            agent.inbox.remove(queued.id);
            agent.send(queued, "next-turn", true);
          }
        }
        await flush(agent);
        req.onAccepted?.();
        return;
      }
      const queued = [...agent.inbox?.nextTurn ?? [], ...agent.inbox?.nextStep ?? []].find(message => message.source.kind === LOOP_RUNTIME_SOURCE_KIND && message.source.clientInputId === req.clientInputId);
      const message: DshUserMessage = queued ?? { id: req.messageId, role: "user", content: [{ type: "text", text: req.text }], source: {
        kind: LOOP_RUNTIME_SOURCE_KIND, clientInputId: req.clientInputId, agentId: req.agentId, loopScopeKey: req.loopScopeKey,
        ...(req.sourceSessionReply ? { sourceSessionReply: { ...req.sourceSessionReply } } : {}),
      } };
      if (req.interrupt) {
        if (!agent.inbox?.remove || !agent.inbox.prepend) throw new Error("DSH inbox does not support interrupt promotion");
        agent.cancel({ kind: "user" }, { keepInbox: true });
        agent.inbox.remove(message.id);
      }
      agent.send(message, "next-turn", true);
      if (req.interrupt && agent.inbox!.nextTurn.some(item => item.id === message.id)) {
        agent.inbox!.remove!(message.id);
        agent.inbox!.prepend!("next-turn", message);
      }
      await flush(agent);
      req.onAccepted?.();
    },
  };
  const installChildServices = async (agent: DshAgentHandle, signal?: AbortSignal) => {
      const parentId = agent?.session.header?.parentSession;
      if (disposed || signal?.aborted || agent?.session.header?.origin !== "subagent" || !parentId) return;
      const parent = serviceRequests.get(parentId);
      if (!parent) return;
      const id = agent.session.id;
      if (id === parentId || closing.has(id)) return;
      const current = childSetups.get(id);
      if (current) { await current; return; }
      // A concurrent recovery scan and the one-shot agent/created event may
      // encounter the same child. Never replace an independent session binding
      // or install a second set of credentials over an already inherited one.
      if (serviceRequests.has(id)) return;
      childOwners.set(id, parentId);
      const request: SessionOpenRequest = { ...parent, sessionId: id, mode: "resume", hostSessionOnly: true,
        executionAncestors: [...parent.executionAncestors ?? [], parentId],
        workDir: agent.session.header?.cwd ?? parent.workDir, provider: "host-default",
        onEvent: undefined, onInputSurfaced: undefined, onStatus: undefined, onNotification: undefined,
      };
      const setup = (async () => {
        const release = await (options.configureSession ?? configureHostSessionServices)(agent, {
          ...request, loopBinaryPath: options.resolveLoopBinaryPath?.() ?? request.loopBinaryPath,
          updateExecutionTurn: options.updateExecutionTurn ? (change, signal) => options.updateExecutionTurn!(request, {
            ...change, ancestorDshSessionIds: request.executionAncestors,
          }, signal) : undefined,
        });
        if (disposed || signal?.aborted || serviceRequests.get(parentId) !== parent || childOwners.get(id) !== parentId) {
          await release?.();
          return;
        }
        if (release) services.set(id, release);
        serviceRequests.set(id, request);
        sessionAgents.set(id, agent);
      })();
      childSetups.set(id, setup);
      try { await setup; } finally { if (childSetups.get(id) === setup) childSetups.delete(id); }
  };
  const restoreLiveDescendants = async (parentId: string, visited = new Set<string>()): Promise<void> => {
    if (disposed || visited.has(parentId)) return;
    visited.add(parentId);
    const parent = serviceRequests.get(parentId);
    if (!parent) return;
    // agent/created fires once per live Agent, not once per Loop attachment.
    // Reconnect and host-only -> native handoff must therefore rediscover live
    // descendants through the public registry, in parent-before-child order.
    for (const child of ctx.agents?.list?.() ?? []) {
      if (disposed || serviceRequests.get(parentId) !== parent) return;
      const id = child.session.id;
      if (visited.has(id) || child.session.header?.origin !== "subagent" || child.session.header.parentSession !== parentId) continue;
      if (ctx.agents?.get && ctx.agents.get(id) !== child) continue;
      await installChildServices(child);
      if (serviceRequests.get(parentId) !== parent) return;
      if (childOwners.get(id) === parentId && serviceRequests.has(id)) await restoreLiveDescendants(id, visited);
    }
  };
  if (ctx.on) {
    lifecycleDisposers.push(ctx.on("agent/created", async ({ agent, signal }: { agent: DshAgentHandle; signal?: AbortSignal }) => {
      await installChildServices(agent, signal);
      if (!signal?.aborted) await restoreLiveDescendants(agent.session.id);
    }));
    lifecycleDisposers.push(ctx.on("agent/disposed", ({ agent }: { agent: DshAgentHandle }) => {
      if (childOwners.has(agent.session.id)) void adapter.closeSession!(agent.session.id).catch(error => console.warn(`[loop-dsh] Could not detach subagent tools: ${String(error)}`));
    }));
  }
  return { adapter, dispose: () => {
    disposed = true;
    for (const dispose of lifecycleDisposers.splice(0)) dispose();
    serviceRequests.clear();
    childOwners.clear();
    for (const observer of observers.values()) observer.dispose();
    observers.clear();
    for (const dispose of services.values()) void Promise.resolve().then(dispose).catch(error => console.warn(`[loop-dsh] Session services disposal failed: ${String(error)}`));
    services.clear();
    sessionAgents.clear();
  } };
}
