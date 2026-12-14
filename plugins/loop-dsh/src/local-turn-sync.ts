import { randomUUID } from "node:crypto";

import { type ConfigStore, effectiveSessionSyncMode, type HostSyncMode, normalizeSyncMode } from "./config.js";
import { DaemonDrainingError, DaemonUpgradeRequired, type DaemonReceipt } from "./daemon-manager.js";
import { WorkspaceNotReadyError, type LocalWorkspace } from "./workspace-routing.js";
import { type CordisLikeContext, type SessionRuntimeContext, LOOP_RUNTIME_SOURCE_KIND } from "./runtime-bridge.js";

export type SessionAssociation = { kind: "task"; taskId: string } | { kind: "project"; projectId: string; channelId: string };
export type SessionAssociationSelection = { kind: "task"; taskId: string } | { kind: "project"; projectId: string; channelId?: string };
export type SessionAssociationPreview = SessionAssociationSelection & { target?: string; scopeId?: string; title?: string; linkedChannels?: Array<{ id: string; title: string; target: string }> };
export type ResolvedSessionAssociation = SessionAssociation & { target: string; scopeId: string; title?: string };

export interface HostSessionBinding {
  conversationOpeningId?: string;
  hostWorkspaceId?: string;
  hostWorkspaceName?: string;
  channelId?: string;
  /** Existing native journal metadata; also identifies the origin of displayed resource references. */
  syncServerUrl?: string;
  syncWorkspaceId?: string;
  syncOwnerMemberId?: string;
  agentId: string;
  loopScopeKey: string;
  scopeId?: string;
  target?: string;
  title?: string;
  dshSessionId: string;
  cwd?: string;
  syncMode: HostSyncMode;
  updatedAt: string;
  association?: ResolvedSessionAssociation | null;
  associationGeneration?: number;
  confirmedSourceSequence?: number;
  associationReplyGeneration?: number;
  associationOwnerMemberId?: string;
  associationServerUrl?: string;
  associationWorkspaceId?: string;
  replySubscriptions?: Array<{ scopeId: string; generation: number; pending?: boolean; ownerMemberId: string; serverUrl: string; workspaceId: string }>;
  replyReceipts?: Array<{ inputId: string; scopeId: string; subscriptionGeneration: number }>;
}

/**
 * Best-effort local pre-check for whether a binding represents a host-originated
 * conversation belonging to the current Loop connection. Loop Server remains the
 * authoritative gatekeeper for title updates; this helper avoids needless HTTP
 * traffic for bindings already known to be Loop-originated or foreign.
 */
function canSyncSessionTitle(
  binding: HostSessionBinding,
  owner: { serverUrl: string; workspaceId: string; ownerMemberId?: string },
): boolean {
  return Boolean(
    binding.conversationOpeningId &&
    !binding.conversationOpeningId.startsWith("loop:") &&
    binding.syncMode !== "local_only" &&
    (!binding.syncServerUrl || binding.syncServerUrl === owner.serverUrl) &&
    (!binding.syncWorkspaceId || binding.syncWorkspaceId === owner.workspaceId) &&
    (!binding.syncOwnerMemberId || binding.syncOwnerMemberId === owner.ownerMemberId),
  );
}

/** Read-only classification of the daemon's existing source ownership.
 * This is not an authorization grant: the daemon still validates every attach
 * and write. Unknown/native scope encodings are never adopted as local roots.
 */
export function isLocalSourceSession(agentId: string, sessionId: string, bindings: HostSessionBinding[], context?: SessionRuntimeContext): boolean {
  if (context && (!context.hostSessionOnly || context.agentId !== agentId)) return false;
  const hostKey = (id: string) => ["sk1", Buffer.from(id).toString("base64url"), "", Buffer.from(sessionId).toString("base64url"), Buffer.from("host").toString("base64url")].join(":");
  // Host-session bindings left behind by a previous Loop Agent (for example
  // after the Agent was recreated) are stale and must not block the session
  // from being admitted by the current Agent. Native conversations owned by
  // another Agent remain foreign and still block admission.
  const relevant = bindings.filter(binding => binding.dshSessionId === sessionId &&
    (binding.agentId === agentId || binding.loopScopeKey !== hostKey(binding.agentId)));
  return relevant.every(binding =>
    binding.agentId === agentId && (binding.loopScopeKey === hostKey(agentId) || binding.loopScopeKey === `${agentId}:host-session:${sessionId}`));
}

export interface UpsertBindingInput {
  agentId: string;
  dshSessionId: string;
  cwd?: string;
  loopScopeKey?: string;
  scopeId?: string;
  target?: string;
  title?: string;
  syncMode?: HostSyncMode;
}

export interface LocalTurnSyncInput {
  conversation?: { scopeId?: string; channelId?: string; hostWorkspace?: { id: string; name: string } };
  agentId: string;
  dshSessionId: string;
  cwd?: string;
  role: "user" | "assistant";
  content: string;
  clientMessageId?: string;
  target?: string;
  title?: string;
  syncMode?: HostSyncMode;
  retry?: boolean;
  sourceSequence?: number;
  associationGeneration?: number;
  expectedOwnerMemberId?: string;
}

export interface LocalTurnSyncResponse {
  synced: boolean;
  queued?: boolean;
  syncMode: HostSyncMode;
  messageId?: string;
  target?: string;
  scopeId?: string;
  seq?: number;
  replayed?: boolean;
  binding?: HostSessionBinding;
}

export interface LocalTurnSyncClientOptions {
  getWorkspace?: (sessionId: string, cwd?: string) => LocalWorkspace;
  configStore: ConfigStore;
  resolveReceipt: () => Promise<DaemonReceipt | null> | DaemonReceipt | null;
  fetchImpl?: typeof fetch;
  onError?: (error: Error) => void;
  /** Internal retry timing seam; not persisted product configuration. */
  retryDelaysMs?: readonly number[];
  getSessionContext?: (sessionId: string) => SessionRuntimeContext | undefined;
}

class LocalSyncError extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); }
}

function extractMessageText(data: Record<string, unknown> | undefined): string {
  if (!data) {
    return "";
  }
  if (typeof data.content === "string") {
    return data.content.trim();
  }
  if (Array.isArray(data.content)) {
    return data.content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (part && typeof part === "object" && part.type === "text" && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (typeof data.text === "string") {
    return data.text.trim();
  }
  return "";
}

/**
 * Syncs local DeepSeek Harness user/assistant turns and session bindings to
 * `/api/local/v1/runtimes/deepseek-harness/{bindings,local-turns}` on `loop daemon`.
 */
export class LocalTurnSyncClient {
  private readonly getWorkspace?: LocalTurnSyncClientOptions["getWorkspace"];
  private readonly configStore: ConfigStore;
  private readonly resolveReceipt: () => Promise<DaemonReceipt | null> | DaemonReceipt | null;
  private readonly fetchImpl: typeof fetch;
  private readonly onError: (error: Error) => void;
  private readonly getSessionContext?: (sessionId: string) => SessionRuntimeContext | undefined;
  private readonly retryDelaysMs: readonly number[];
  private readonly syncFailures = new Map<string, { identity: string; messageId?: string; error: string }>();
  private bindingIdentity = "";
  private readonly associationGenerations = new Map<string, number>();
  private readonly associationMutations = new Set<string>();
  private bindingRevision = 0;
  private readonly bindingUpdates = new Map<string, Promise<HostSessionBinding | null>>();
  reconcileSessionTitles: () => void = () => {};

  constructor(options: LocalTurnSyncClientOptions) {
    this.retryDelaysMs = options.retryDelaysMs?.length ? options.retryDelaysMs : [500, 1_000, 2_000, 4_000, 8_000, 30_000];
    this.getWorkspace = options.getWorkspace;
    this.configStore = options.configStore;
    this.getSessionContext = options.getSessionContext;
    this.resolveReceipt = options.resolveReceipt;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onError = options.onError ?? ((error) => console.warn(`[loop-dsh] ${error.message}`));
  }

  get lastSyncError(): string | undefined {
    const config = this.configStore.read();
    for (const [sessionId, failure] of this.syncFailures) {
      if (failure.identity !== this.identity() || config.enabled === false || effectiveSessionSyncMode(config, sessionId) === "local_only") {
        this.syncFailures.delete(sessionId);
      } else return failure.error;
    }
    return undefined;
  }

  private async requireReceipt(): Promise<DaemonReceipt> {
    const receipt = await this.resolveReceipt();
    if (!receipt) {
      throw new LocalSyncError("loop daemon is not running; cannot access /api/local/v1/runtimes/deepseek-harness", true);
    }
    return receipt;
  }

  getSessionSyncMode(dshSessionId: string): HostSyncMode {
    const config = this.configStore.read();
    return effectiveSessionSyncMode(config, dshSessionId);
  }

  private identity(): string {
    const config = this.configStore.read();
    return JSON.stringify([config.enabled !== false, config.connectionGeneration, config.binding?.serverUrl, config.binding?.workspaceId, config.binding?.agentId, config.binding?.ownerMemberId]);
  }

  private resetAssociationIdentity(): string {
    const identity = this.identity();
    if (this.bindingIdentity !== identity) {
      this.bindingIdentity = identity;
      this.associationGenerations.clear();
      this.bindingRevision++;
    }
    return identity;
  }

  /** Capture at event arrival, never when a queued event is later uploaded. */
  private associationGeneration(sessionId: string): number {
    this.resetAssociationIdentity();
    return this.associationMutations.has(sessionId) ? 0 : this.associationGenerations.get(sessionId) ?? 0;
  }

  async listBindings(agentId?: string, dshSessionId?: string): Promise<HostSessionBinding[]> {
    const identity = this.resetAssociationIdentity();
    const revision = this.bindingRevision;
    const receipt = await this.requireReceipt();
    const url = new URL(`${receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/bindings`);
    if (agentId?.trim()) {
      url.searchParams.set("agentId", agentId.trim());
    }
    if (dshSessionId) url.searchParams.set("dshSessionId", dshSessionId);
    const response = await this.fetchImpl(url.toString(), {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "X-Loop-Control-Token": receipt.controlToken,
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      throw new LocalSyncError(`Failed to list DSH session bindings (${response.status})`, response.status >= 500 || response.status === 429);
    }
    const body = (await response.json()) as { bindings?: HostSessionBinding[] };
    if (identity === this.identity() && revision === this.bindingRevision) {
      for (const binding of body.bindings ?? []) {
        if (!this.associationMutations.has(binding.dshSessionId) && binding.agentId === this.configStore.read().binding?.agentId) {
          this.associationGenerations.set(binding.dshSessionId, binding.associationGeneration ?? 0);
        }
      }
    }
    return body.bindings ?? [];
  }

  async setSessionAssociation(input: {
    dshSessionId: string;
    expectedGeneration: number;
    confirmedSourceSequence: number;
    association: SessionAssociation | null;
  }): Promise<HostSessionBinding> {
    const config = this.configStore.read();
    if (!config.binding || config.enabled === false) throw new Error("Connect to Loop before linking a session");
    if (this.getSessionSyncMode(input.dshSessionId) === "local_only" && input.association) throw new Error("A local-only session cannot share new messages");
    if (this.associationMutations.has(input.dshSessionId)) throw new Error("This session's association is already changing");
    const identity = this.resetAssociationIdentity();
    this.associationMutations.add(input.dshSessionId);
    this.bindingRevision++;
    // A failed/unknown mutation must not keep publishing under a stale cache.
    this.associationGenerations.delete(input.dshSessionId);
    try {
      const receipt = await this.requireReceipt();
      if (identity !== this.identity()) throw new Error("Loop connection changed before linking this session");
      const response = await this.fetchImpl(`${receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/bindings/association`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { "X-Loop-Control-Token": receipt.controlToken, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ serverUrl: config.binding.serverUrl, workspaceId: config.binding.workspaceId,
          agentId: config.binding.agentId, ...input }),
      });
      if (!response.ok) throw new Error(`Could not change the session association (${response.status}): ${await response.text()}`);
      const { binding } = await response.json() as { binding: HostSessionBinding };
      if (identity !== this.identity()) throw new Error("Loop connection changed while linking this session");
      if (binding.agentId !== config.binding.agentId || binding.dshSessionId !== input.dshSessionId ||
        !Number.isSafeInteger(binding.associationGeneration) || binding.associationGeneration! <= input.expectedGeneration) {
        throw new Error("Loop Daemon returned a mismatched session association");
      }
      this.associationGenerations.set(input.dshSessionId, binding.associationGeneration!);
      return binding;
    } finally {
      this.bindingRevision++;
      this.associationMutations.delete(input.dshSessionId);
    }
  }

  async resolveSessionAssociation(dshSessionId: string, association: SessionAssociationSelection): Promise<SessionAssociationPreview> {
    const config = this.configStore.read();
    if (!config.binding || config.enabled === false) throw new Error("Connect to Loop before selecting a shared target");
    const identity = this.identity();
    const receipt = await this.requireReceipt();
    if (identity !== this.identity()) throw new Error("Loop connection changed before resolving the target");
    const response = await this.fetchImpl(`${receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/bindings/association/resolve`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "X-Loop-Control-Token": receipt.controlToken, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ serverUrl: config.binding.serverUrl, workspaceId: config.binding.workspaceId, agentId: config.binding.agentId, dshSessionId, association }),
    });
    if (!response.ok) throw new Error(`Could not resolve this target (${response.status}): ${await response.text()}`);
    const resolved = await response.json() as { association: SessionAssociationSelection; target?: string; scopeId?: string; title?: string; linkedChannels?: SessionAssociationPreview["linkedChannels"] };
    if (identity !== this.identity()) throw new Error("Loop connection changed while resolving the target");
    const projectPreview = !resolved.target && !resolved.scopeId && resolved.association?.kind === "project" && typeof resolved.association.projectId === "string" && Boolean(resolved.association.projectId.trim()) && !resolved.association.channelId &&
      (resolved.linkedChannels === undefined || Array.isArray(resolved.linkedChannels));
    if (!resolved.association || (!(resolved.target && resolved.scopeId) && !projectPreview)) throw new Error("Loop Daemon did not return a canonical target");
    // The native response omits an empty linkedChannels slice. An empty
    // canonical Project preview is valid, but still cannot confirm a target.
    return { ...resolved.association, target: resolved.target, scopeId: resolved.scopeId, title: resolved.title, linkedChannels: projectPreview ? resolved.linkedChannels ?? [] : resolved.linkedChannels };
  }

  async upsertBinding(input: UpsertBindingInput): Promise<HostSessionBinding> {
    return (await this.updateBinding(input, false))!;
  }

  async setSessionSyncMode(
    dshSessionId: string,
    mode: HostSyncMode,
    options: { agentId?: string; target?: string; title?: string } = {},
  ): Promise<HostSessionBinding | null> {
    return this.updateBinding({ dshSessionId, target: options.target, title: options.title, syncMode: normalizeSyncMode(mode),
      agentId: options.agentId ?? this.configStore.read().binding?.agentId ?? "" }, true);
  }

  private async updateBinding(input: UpsertBindingInput, allowOffline: boolean): Promise<HostSessionBinding | null> {
    const syncMode = input.syncMode ? normalizeSyncMode(input.syncMode) : undefined;
    // Persist privacy before waiting for either discovery or an earlier update.
    // Both public entry points use this one write; a delayed request never
    // persists its older choice again after another caller has changed it.
    if (syncMode) {
      this.configStore.update(current => ({ ...current,
        sessionSyncModes: { ...current.sessionSyncModes, [input.dshSessionId]: syncMode },
      }));
    }
    const identity = this.identity();
    const sessionId = input.dshSessionId;
    const agentId = input.agentId;
    const body = JSON.stringify({ ...input, syncMode });
    const previous = this.bindingUpdates.get(sessionId);
    const update = (async () => {
      // This is only an in-flight control request chain, not a delivery queue.
      // A failed request must not prevent the next explicit privacy change.
      if (previous) await previous.catch(() => {});
      const receipt = await this.resolveReceipt();
      if (identity !== this.identity()) throw new Error("Loop connection changed before updating the session; reconnect and try again");
      if (syncMode && this.getSessionSyncMode(sessionId) !== syncMode) throw new Error("Session privacy changed; this update was superseded by a newer choice");
      if (allowOffline && (!agentId || !receipt)) return null;
      if (!receipt) throw new LocalSyncError("loop daemon is not running; cannot access /api/local/v1/runtimes/deepseek-harness", true);
      const response = await this.fetchImpl(`${receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/bindings`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { "X-Loop-Control-Token": receipt.controlToken, "Content-Type": "application/json", Accept: "application/json" },
        body,
      });
      if (!response.ok) throw new Error(`Failed to upsert DSH session binding (${response.status}): ${await response.text()}`);
      return ((await response.json()) as { binding: HostSessionBinding }).binding;
    })();
    this.bindingUpdates.set(sessionId, update);
    try { return await update; }
    finally {
      if (this.bindingUpdates.get(sessionId) === update) this.bindingUpdates.delete(sessionId);
    }
  }

  async syncLocalTurn(input: LocalTurnSyncInput, isCurrent: () => boolean = () => true): Promise<LocalTurnSyncResponse> {
    const config = this.configStore.read();
    const effectiveMode = normalizeSyncMode(
      effectiveSessionSyncMode(config, input.dshSessionId) === "local_only"
        ? "local_only"
        : input.syncMode ?? this.getSessionSyncMode(input.dshSessionId),
    );
    if (!isCurrent() || config.enabled === false || effectiveMode === "local_only") {
      return { synced: false, syncMode: effectiveMode };
    }
    const receipt = await this.requireReceipt();
    if (!isCurrent()) return { synced: false, syncMode: effectiveMode };
    const binding = config.binding;
    const expectedOwnerMemberId = input.expectedOwnerMemberId ?? binding?.ownerMemberId;
    if (input.expectedOwnerMemberId && input.expectedOwnerMemberId !== binding?.ownerMemberId) {
      return { synced: false, syncMode: effectiveMode };
    }
    // A restored DSH Agent can be a native inbound session or another Loop
    // Agent's session even while its transient runtime context is still absent.
    // Read all owners for this exact source, not only the selected SuperAgent.
    const sourceBindings = binding ? await this.listBindings(undefined, input.dshSessionId) : [];
    const sourceOwned = () => {
      const context = this.getSessionContext?.(input.dshSessionId);
      if (isLocalSourceSession(binding!.agentId, input.dshSessionId, sourceBindings, context)) return true;
      if (!input.conversation || !sourceBindings.length || sourceBindings.some(item => item.agentId !== binding?.agentId)) return false;
      return context ? context.agentId === binding?.agentId && context.serverUrl === binding?.serverUrl && context.workspaceId === binding?.workspaceId :
        sourceBindings.every(item => item.syncServerUrl === binding?.serverUrl && item.syncWorkspaceId === binding?.workspaceId);
    };
    if (binding && (input.agentId !== binding.agentId || !sourceOwned())) {
      return { synced: false, syncMode: effectiveMode };
    }
    let target = input.target?.trim();
    if (!input.conversation && !target && binding?.ownerMemberId) {
      const existing = sourceBindings.find(item => item.dshSessionId === input.dshSessionId);
      target = existing?.target || `dm:@${binding.ownerMemberId}`;
    }
    // Daemon discovery may await process/network I/O. A disconnect, workspace
    // change, or privacy switch made meanwhile must take effect before upload.
    const current = this.configStore.read();
    if (!isCurrent() || current.enabled === false || effectiveSessionSyncMode(current, input.dshSessionId) === "local_only" ||
      current.binding?.agentId !== config.binding?.agentId || current.binding?.serverUrl !== config.binding?.serverUrl ||
      current.binding?.workspaceId !== config.binding?.workspaceId ||
      current.binding?.ownerMemberId !== config.binding?.ownerMemberId ||
      current.connectionGeneration !== config.connectionGeneration ||
      (binding && !sourceOwned())) {
      return { synced: false, syncMode: effectiveSessionSyncMode(current, input.dshSessionId) };
    }
    const clientMessageId = input.clientMessageId?.trim() || `dsh-local-${randomUUID()}`;
    const response = await this.fetchImpl(
      `${receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/local-turns`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          "X-Loop-Control-Token": receipt.controlToken,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          ...((target || input.conversation) && binding && binding.agentId === input.agentId ? { serverUrl: binding.serverUrl, workspaceId: binding.workspaceId } : {}),
          conversation: input.conversation,
          agentId: input.agentId,
          dshSessionId: input.dshSessionId,
          cwd: input.cwd,
          role: input.role,
          content: input.content,
          clientMessageId,
          target,
          title: input.title,
          syncMode: effectiveMode,
          retry: input.retry,
          sourceSequence: input.sourceSequence,
          associationGeneration: input.associationGeneration ?? 0,
          expectedOwnerMemberId,
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      const errText = await response.text();
      throw new LocalSyncError(`Failed to sync local DSH turn (${response.status}): ${errText}`, response.status >= 500 || response.status === 429 || response.status === 408);
    }
    return (await response.json()) as LocalTurnSyncResponse;
  }

  private async syncSessionTitle(sessionId: string, title: string, sequence: number, identity: string, signal: AbortSignal): Promise<boolean> {
    const current = () => !signal.aborted && this.identity() === identity && this.configStore.read().enabled !== false && this.getSessionSyncMode(sessionId) !== "local_only";
    if (!current()) return true;
    const config = this.configStore.read();
    const owner = config.binding;
    if (!owner) return true;
    const bindings = await this.listBindings(undefined, sessionId);
    if (!current()) return true;
    if (!isLocalSourceSession(owner.agentId, sessionId, bindings, this.getSessionContext?.(sessionId))) return true;
    const binding = bindings.find(item => item.agentId === owner.agentId);
    // Wait for the ordinary first-message receipt. Never create a conversation
    // for a title, and skip bindings already known locally not to be host-owned
    // conversations on the active Loop connection.
    if (!binding?.scopeId) return false;
    if (!canSyncSessionTitle(binding, owner)) return true;
    const receipt = await this.requireReceipt();
    if (!current()) return true;
    const response = await this.fetchImpl(`${receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/sessions/title`, {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { "X-Loop-Control-Token": receipt.controlToken, "Content-Type": "application/json" },
      body: JSON.stringify({ serverUrl: owner.serverUrl, workspaceId: owner.workspaceId, agentId: owner.agentId,
        expectedOwnerMemberId: owner.ownerMemberId, dshSessionId: sessionId, scopeId: binding.scopeId, title, sourceSequence: sequence }),
    });
    if (!response.ok) throw new LocalSyncError(`Loop session title sync returned HTTP ${response.status}`, response.status === 409 || response.status === 429 || response.status >= 500);
    return true;
  }

  /**
   * Subscribes to DSH `session/event` notifications and forwards strictly local
   * turns (never Loop-dispatched `source.kind === "loop-runtime"` turns) to `loop daemon`.
   */
  attachCordisSessionListener(
    ctx: CordisLikeContext,
    isLoopTurnActive: (sessionId: string) => boolean,
  ): () => void {
    if (!ctx.on) {
      return () => {};
    }
    const localTurnActive = new Set<string>();
    const loopOwnedTurns = new Set<string>();
    const pendingAssistant = new Map<string, { input: LocalTurnSyncInput; identity: string }>();
    const queues = new Map<string, Promise<void>>();
    let disposed = false;
    const titleLifetime = new AbortController();
    const titles = new Map<string, { title: string; sequence: number; identity: string; retryAt: number; attempts: number }>();
    let flushingTitles = false;
    const rememberTitle = (sessionId: string, title: unknown, sequence: unknown) => {
      if (typeof title !== "string" || !title.trim() || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) return;
      const old = titles.get(sessionId);
      if (old && old.identity === this.identity() && old.sequence >= sequence) return;
      titles.set(sessionId, { title: title.trim(), sequence, identity: this.identity(), retryAt: 0, attempts: 0 });
    };
    const readTitle = (session: unknown) => {
      const source = session as { id?: string };
      const service = ctx.get?.("sessionTitle") as { get(session: unknown): { title: string; eventSeq: number } | undefined } | undefined;
      const title = service?.get(session);
      if (source?.id && title) rememberTitle(source.id, title.title, title.eventSeq);
    };
    const flushTitles = async () => {
      if (disposed || flushingTitles) return;
      flushingTitles = true;
      try {
        // One bounded in-flight metadata request. Durable source events remain
        // in DSH; this coalesced retry state is not a second delivery journal.
        for (const [id, entry] of titles) {
          if (disposed) break;
          if (entry.identity !== this.identity() || this.getSessionSyncMode(id) === "local_only") { titles.delete(id); continue; }
          if (entry.retryAt > Date.now()) continue;
          try {
            if (await this.syncSessionTitle(id, entry.title, entry.sequence, entry.identity, titleLifetime.signal)) {
              if (titles.get(id) === entry) titles.delete(id);
              continue;
            }
          } catch (error) {
            if (disposed) break;
            // Session title sync is best-effort display metadata: never pollute
            // message syncFailures or global connection status when Loop rejects
            // or defers a per-session title update (e.g. archived/deleted thread,
            // revoked access, Loop-originated scope, or older server).
            if (error instanceof LocalSyncError && !error.retryable) {
              if (titles.get(id) === entry) titles.delete(id);
              this.onError(new Error(`Loop skipped session title sync for ${id} (${error.message}).`));
              continue;
            }
            if (entry.attempts === 4) {
              this.onError(new Error(`Loop session title for ${id} is waiting to sync; it will retry when the connection is ready.`));
            }
          }
          entry.attempts++;
          entry.retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(entry.attempts, 5));
        }
      } finally { flushingTitles = false; }
    };
    const titleTimer = setInterval(() => void flushTitles(), 1000);
    titleTimer.unref();
    this.reconcileSessionTitles = () => {
      for (const agent of ctx.agents?.list?.() ?? []) readTitle(agent.session);
      void flushTitles();
    };
    this.reconcileSessionTitles();
    const unsubscribeTitle = ctx.on("agent/created", ({ agent }: { agent: { session: unknown } }) => { readTitle(agent.session); void flushTitles(); });
    const retryWaiters = new Set<() => void>();
    const enqueue = (input: LocalTurnSyncInput) => {
      const identity = () => this.identity();
      const acceptedIdentity = identity();
      let conversationPrepared = false;
      const next = (queues.get(input.dshSessionId) ?? Promise.resolve()).then(async () => {
        for (let attempt = 0; !disposed && identity() === acceptedIdentity; attempt++) {
          const config = this.configStore.read();
          if (config.enabled === false || effectiveSessionSyncMode(config, input.dshSessionId) === "local_only") return;
          try {
            if (this.getWorkspace && !conversationPrepared) {
              const bindings = await this.listBindings(undefined, input.dshSessionId);
              const existing = bindings.find(item => item.agentId === input.agentId);
              if (existing?.scopeId && ((existing.conversationOpeningId && existing.conversationOpeningId !== input.clientMessageId) || !isLocalSourceSession(input.agentId, input.dshSessionId, bindings, this.getSessionContext?.(input.dshSessionId)))) {
                input.conversation = { scopeId: existing.scopeId };
              } else if (existing?.conversationOpeningId) {
                input.conversation = existing.hostWorkspaceId ? { hostWorkspace: { id: existing.hostWorkspaceId, name: existing.hostWorkspaceName! } } : {};
              } else if (!existing?.target) {
                const workspace = this.getWorkspace(input.dshSessionId, input.cwd);
                input.conversation = workspace.kind === "standalone" ? {} : { hostWorkspace: { id: workspace.id, name: workspace.name } };
              }
            }
            conversationPrepared = true;
            await this.syncLocalTurn(input, () => !disposed && identity() === acceptedIdentity);
            if (this.syncFailures.get(input.dshSessionId)?.messageId === input.clientMessageId) this.syncFailures.delete(input.dshSessionId);
            return;
          }
          catch (error) {
            const retryable = error instanceof LocalSyncError ? error.retryable :
              error instanceof DaemonDrainingError || error instanceof DaemonUpgradeRequired ||
              error instanceof WorkspaceNotReadyError || error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
            if (!retryable) throw error;
            if (attempt === 5) {
              const message = `DSH session ${input.dshSessionId} is waiting to sync to Loop. Keep DSH open; syncing will retry automatically when the connection or workspace is ready. Your local messages are retained.`;
              this.syncFailures.set(input.dshSessionId, { identity: acceptedIdentity, messageId: input.clientMessageId, error: message });
              this.onError(new Error(message));
            }
            // Keep this same ordered input until the daemon accepts it. After
            // acceptance its existing durable outbox owns delivery/recovery.
            await new Promise<void>(resolve => {
              const done = () => { clearTimeout(timer); retryWaiters.delete(done); resolve(); };
              const timer = setTimeout(done, this.retryDelaysMs[Math.min(attempt, this.retryDelaysMs.length - 1)]!);
              timer.unref();
              retryWaiters.add(done);
            });
          }
        }
      }).catch((error: unknown) => {
        if (disposed || identity() !== acceptedIdentity) return;
        const message = `DSH session ${input.dshSessionId} could not sync to Loop: ${error instanceof Error ? error.message : String(error)}. Your local conversation is retained. Check Loop access and connection settings.`;
        this.syncFailures.set(input.dshSessionId, { identity: acceptedIdentity, messageId: input.clientMessageId, error: message });
        this.onError(new Error(message));
      });
      queues.set(input.dshSessionId, next);
      void next.then(() => { if (queues.get(input.dshSessionId) === next) queues.delete(input.dshSessionId); });
    };

    const unsubscribe = ctx.on("session/event", (rawSession: unknown, rawEvent: unknown) => {
      const session = rawSession as { id?: string; title?: string; header?: { cwd?: string } } | undefined;
      const sessionId = session?.id?.trim();
      if (!sessionId) {
        return;
      }
      const config = this.configStore.read();
      const agentId = config.binding?.agentId;
      if (!agentId || config.enabled === false || effectiveSessionSyncMode(config, sessionId) === "local_only") {
        localTurnActive.delete(sessionId);
        loopOwnedTurns.delete(sessionId);
        pendingAssistant.delete(sessionId);
        return;
      }

      const event = rawEvent as {
        seq?: number;
        type?: string;
        data?: Record<string, unknown>;
      };
      if (!event?.type) {
        return;
      }

      if (event.type === "session/title") {
        rememberTitle(sessionId, event.data?.title, event.seq);
        void flushTitles();
        return;
      }
      if (event.type === "user/message") readTitle(session);

      if (event.type === "turn/start" || event.type === "turn/end") {
        const pending = pendingAssistant.get(sessionId);
        pendingAssistant.delete(sessionId);
        const reason = event.data?.reason as { kind?: string } | undefined;
        if (event.type === "turn/end" && reason?.kind === "completed" && pending &&
          localTurnActive.has(sessionId) && !loopOwnedTurns.has(sessionId) && !isLoopTurnActive(sessionId) &&
          pending.identity === this.identity()) {
          enqueue(pending.input);
        }
        localTurnActive.delete(sessionId);
        loopOwnedTurns.delete(sessionId);
        return;
      }
      if (event.type === "step/start") pendingAssistant.delete(sessionId);

      const source = event.data?.source as { kind?: string } | undefined;
      if (source?.kind === LOOP_RUNTIME_SOURCE_KIND) {
        pendingAssistant.delete(sessionId);
        localTurnActive.delete(sessionId);
        loopOwnedTurns.add(sessionId);
        return;
      }
      // A local steering message can enter a running Loop-owned turn. Its
      // continuation still belongs to that native stream; do not mirror it a
      // second time to the owner's DM. A later ordinary local turn is separate.
      if (loopOwnedTurns.has(sessionId) || isLoopTurnActive(sessionId)) {
        pendingAssistant.delete(sessionId);
        localTurnActive.delete(sessionId);
        return;
      }

      if (event.type === "user/message") {
        if (source?.kind && source.kind !== "user") {
          return;
        }
        const content = extractMessageText(event.data);
        if (!content) {
          return;
        }
        pendingAssistant.delete(sessionId);
        localTurnActive.add(sessionId);
        const msgId =
          typeof event.data?.id === "string" && event.data.id.trim()
            ? event.data.id.trim()
            : `dsh-user-${sessionId}-${event.seq ?? Date.now()}`;
        enqueue({
          agentId,
          dshSessionId: sessionId,
          cwd: session?.header?.cwd,
          role: "user",
          content,
          clientMessageId: msgId,
          title: session?.title,
          sourceSequence: Number.isSafeInteger(event.seq) && event.seq! >= 0 ? event.seq : undefined,
          associationGeneration: this.associationGeneration(sessionId),
          expectedOwnerMemberId: config.binding?.ownerMemberId,
        });
        return;
      }

      if (event.type === "assistant/message" && localTurnActive.has(sessionId)) {
        pendingAssistant.delete(sessionId);
        const message = event.data?.message && typeof event.data.message === "object"
          ? event.data.message as Record<string, unknown>
          : event.data;
        // DSH settles an assistant message for every model step, including
        // tool-call commentary and interrupted prefixes. Only a completed
        // turn's final text belongs in Loop; publishing progress can otherwise
        // invalidate the same turn's native message freshness checks.
        if (event.data?.interrupted || (Array.isArray(message?.content) &&
          message.content.some(part => part && typeof part === "object" && part.type === "tool-call"))) return;
        const content = extractMessageText(message);
        if (!content) {
          return;
        }
        const msgId =
          typeof message?.id === "string" && message.id.trim()
            ? message.id.trim()
            : `dsh-assistant-${sessionId}-${event.seq ?? Date.now()}`;
        pendingAssistant.set(sessionId, { identity: this.identity(), input: {
          agentId,
          dshSessionId: sessionId,
          cwd: session?.header?.cwd,
          role: "assistant",
          content,
          clientMessageId: msgId,
          title: session?.title,
          sourceSequence: Number.isSafeInteger(event.seq) && event.seq! >= 0 ? event.seq : undefined,
          associationGeneration: this.associationGeneration(sessionId),
          expectedOwnerMemberId: config.binding?.ownerMemberId,
        } });
        return;
      }

    });
    return () => { disposed = true; this.reconcileSessionTitles = () => {}; titleLifetime.abort(); clearInterval(titleTimer); titles.clear(); unsubscribeTitle(); unsubscribe(); for (const done of retryWaiters) done(); this.syncFailures.clear(); localTurnActive.clear(); loopOwnedTurns.clear(); pendingAssistant.clear(); queues.clear(); };
  }
}
