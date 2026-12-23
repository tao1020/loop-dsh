import { localWorkspace, resolveIncomingConversation, restoreWorkspaceMemberships } from "./workspace-routing.js";
import { LoopModelCatalog } from "./model-catalog.js";
import {
  ConfigStore,
  publicLoopDshConfig,
  type ConfigureLoopDshPatch,
  type HostSyncMode,
  type LoopDshConfig,
} from "./config.js";
import {
  DaemonManager,
  DaemonCompatibilityError,
  DaemonUpgradeRequired,
  type DaemonReceipt,
  type EnsureDaemonResult,
  type HostRuntimeBridgeStatus,
} from "./daemon-manager.js";
import {
  type HostSessionBinding,
  LocalTurnSyncClient,
  isLocalSourceSession,
  type LocalTurnSyncInput,
  type LocalTurnSyncResponse,
  type SessionAssociation,
  type SessionAssociationSelection,
} from "./local-turn-sync.js";
import {
  loginAndBootstrap,
  type LoginAndBootstrapOptions,
  type LoginAndBootstrapResult,
} from "./oauth-bootstrap.js";
import {
  type CordisLikeContext,
  createCordisHostAdapter,
  type HostSessionAdapter,
  RuntimeBridge,
} from "./runtime-bridge.js";
import { watchFile, unwatchFile } from "node:fs";
import { randomUUID } from "node:crypto";
import { LocalSessionAdmission } from "./local-session-admission.js";
import { serializeCatalogReference, type CatalogKind, type CatalogPage } from "./catalog.js";

export interface LoopDshServiceOptions {
  stateDir?: string;
  loopServerUrl?: string;
  loopConfigDir?: string;
  loopBinaryPath?: string;
  autoDownloadBinary?: boolean;
  dshHome?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  hostAdapter?: HostSessionAdapter;
  cordisContext?: CordisLikeContext;
  startupTimeoutMs?: number;
  bundledDaemonDir?: string;
}

export interface LoopDshStatusSnapshot {
  config: LoopDshConfig;
  daemonRunning: boolean;
  daemonReceipt: Omit<DaemonReceipt, "controlToken"> | null;
  bridgeStatus: HostRuntimeBridgeStatus | null;
  bridgeConnected: boolean;
  daemonInstanceId?: string;
  connectionError?: string;
  syncError?: string;
  modelCatalogError?: string;
  localSessionsConnecting?: boolean;
  daemonUpgradeRequired?: boolean;
}

export interface LocalSessionView {
  dshSessionId: string;
  title: string;
  cwd?: string;
  syncMode: HostSyncMode;
  binding?: HostSessionBinding;
}

export class LoopDshService {
  readonly configStore: ConfigStore;
  readonly daemonManager: DaemonManager;
  readonly runtimeBridge: RuntimeBridge;
  readonly localTurnSync: LocalTurnSyncClient;
  private readonly fetchImpl: typeof fetch;
  private readonly cleanupCallbacks: Array<() => void> = [];
  private readonly hasHostAdapter: boolean;
  private watching = false;
  private disposed = false;
  private lifecycle = Promise.resolve();
  private lifecycleIdentity = "";
  private lastConnectionError?: string;
  private readonly localSessions?: LocalSessionAdmission;
  private readonly cordisContext?: CordisLikeContext;
  private modelCatalog?: LoopModelCatalog;

  constructor(options: LoopDshServiceOptions = {}) {
    const env = options.env ?? process.env;
    this.cordisContext = options.cordisContext;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.configStore = new ConfigStore(options.stateDir, env);

    const initialPatch: ConfigureLoopDshPatch = {};
    if (options.loopServerUrl?.trim()) {
      initialPatch.loopServerUrl = options.loopServerUrl.trim();
    }
    if (options.loopConfigDir?.trim()) {
      initialPatch.loopConfigDir = options.loopConfigDir.trim();
    }
    if (options.loopBinaryPath?.trim()) {
      initialPatch.loopBinaryPath = options.loopBinaryPath.trim();
    }
    if (options.autoDownloadBinary !== undefined) {
      initialPatch.autoDownloadBinary = options.autoDownloadBinary;
    }
    if (Object.keys(initialPatch).length > 0) {
      this.configStore.configure(initialPatch);
    }

    this.daemonManager = new DaemonManager({
      configStore: this.configStore,
      env,
      fetchImpl: this.fetchImpl,
      startupTimeoutMs: options.startupTimeoutMs,
      bundledDaemonDir: options.bundledDaemonDir,
    });

    let adapter = options.hostAdapter;
    if (!adapter && options.cordisContext) {
      const cordisAdapter = createCordisHostAdapter(options.cordisContext, (sessionId) =>
        this.runtimeBridge.getSessionContext(sessionId),
        { resolveLoopBinaryPath: () => this.daemonManager.bundledBinaryPath(), validateSourceSessionReply: async (request, inputId, reply) => {
          const identity = () => {
            const config = this.configStore.read();
            if (this.disposed || config.enabled === false || config.sessionSyncModes[request.sessionId] === "local_only" ||
              config.binding?.agentId !== request.agentId || config.binding.serverUrl !== request.serverUrl || config.binding.workspaceId !== request.workspaceId) return undefined;
            return JSON.stringify([config.connectionGeneration, config.binding.serverUrl, config.binding.workspaceId, config.binding.agentId, config.binding.ownerMemberId]);
          };
          const current = identity();
          if (!current) return false;
          const bindings = await this.localTurnSync.listBindings(request.agentId, request.sessionId);
          if (current !== identity()) return false;
          const binding = bindings.find(item => item.agentId === request.agentId && item.dshSessionId === request.sessionId && item.syncMode !== "local_only");
          if (!binding?.replyReceipts?.some(item => item.inputId === inputId && item.scopeId === reply.scopeId && item.subscriptionGeneration === reply.subscriptionGeneration)) return false;
          const owner = this.configStore.read().binding?.ownerMemberId;
          if (!owner) return false;
          const matches = (binding.association?.scopeId === reply.scopeId && binding.associationReplyGeneration === reply.subscriptionGeneration &&
              binding.associationOwnerMemberId === owner && binding.associationServerUrl === request.serverUrl && binding.associationWorkspaceId === request.workspaceId) ||
            Boolean(binding.replySubscriptions?.some(item => !item.pending && item.scopeId === reply.scopeId && item.generation === reply.subscriptionGeneration &&
              item.ownerMemberId === owner && item.serverUrl === request.serverUrl && item.workspaceId === request.workspaceId));
          if (!matches) return false;
          const running = await this.daemonManager.inspectRunningDaemon();
          if (!running || running.receipt.instanceId !== this.runtimeBridge.currentDaemonInstanceId || current !== identity()) return false;
          const response = await this.fetchImpl(`${running.receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/bindings/replies/validate`, {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
            headers: { "X-Loop-Control-Token": running.receipt.controlToken, "Content-Type": "application/json" },
            body: JSON.stringify({ serverUrl: request.serverUrl, workspaceId: request.workspaceId, agentId: request.agentId,
              dshSessionId: request.sessionId, clientInputId: inputId }),
          });
          if (!response.ok) {
            const failure = await response.json().catch(() => ({})) as { retryable?: boolean };
            return response.status === 503 && failure.retryable === true && current === identity() ? { valid: false as const, retryable: true as const } : false;
          }
          return (await response.json() as { valid?: boolean }).valid === true && current === identity();
        }, updateExecutionTurn: async (request, change, signal) => {
          if (this.disposed || this.configStore.read().enabled === false || !this.runtimeBridge.isConnected) throw new Error("Loop runtime is disconnected");
          if (!request.serverUrl || !request.workspaceId) throw new Error("Loop Daemon does not provide execution identity metadata; upgrade the daemon");
          const running = await this.daemonManager.inspectRunningDaemon();
          if (!running || running.receipt.instanceId !== this.runtimeBridge.currentDaemonInstanceId) throw new Error("Loop Daemon attachment changed");
          const response = await this.fetchImpl(`${running.receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/sessions/turn`, {
            method: "POST", redirect: "error",
            headers: { "X-Loop-Control-Token": running.receipt.controlToken, "Content-Type": "application/json" },
            body: JSON.stringify({ serverUrl: request.serverUrl, workspaceId: request.workspaceId, agentId: request.agentId, ...change }),
            signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
          });
          if (!response.ok) throw new Error(`Loop execution turn returned HTTP ${response.status}`);
          return await response.json() as { executionId?: string };
        } },
      );
      adapter = cordisAdapter.adapter;
      this.cleanupCallbacks.push(cordisAdapter.dispose);
    }
    this.hasHostAdapter = Boolean(adapter);
    if (!adapter) {
      adapter = {
        async openSession() { throw new Error("A running DSH host is required to execute Loop sessions"); },
        async runTurn() { throw new Error("A running DSH host is required to execute Loop turns"); },
      };
    }

    this.runtimeBridge = new RuntimeBridge({
      resolveConversation: options.cordisContext ? async (request, assertAttached) => {
        const original = this.configStore.read().binding;
        const assertCurrent = () => {
          assertAttached();
          const config = this.configStore.read();
          const current = config.binding;
          if (this.disposed || config.enabled === false || !current || !original || current.serverUrl !== request.serverUrl || current.workspaceId !== request.workspaceId || current.agentId !== request.agentId || current.ownerMemberId !== request.ownerMemberId || JSON.stringify(current) !== JSON.stringify(original)) throw new Error("Loop connection changed. Reconnect the original workspace to receive this conversation.");
          if (!request.scopeId || !request.dshSessionId || config.sessionSyncModes[request.dshSessionId] === "local_only") throw new Error("This conversation is unavailable for Loop sync. Check the session's sync setting.");
        };
        assertCurrent();
        const bindings = await this.localTurnSync.listBindings(request.agentId);
        return resolveIncomingConversation(options.cordisContext!, request, bindings, assertCurrent, options.dshHome);
      } : undefined,
      resolveReceipt: async () => {
        if (this.disposed || !this.hasHostAdapter) return null;
        const config = this.configStore.read();
        if (config.enabled === false) return null;
        const running = config.binding
          ? await this.daemonManager.ensureDaemonRunning()
          : await this.daemonManager.inspectRunningDaemon(config);
        return running?.receipt ?? null;
      },
      hostAdapter: adapter,
      dshHome: options.dshHome,
      onLocalSessionClosed: sessionId => { void this.localSessions?.recover(sessionId); },
      onStateChange: ({ connected }) => {
        void this.modelCatalog?.refresh();
        if (connected) {
          this.localTurnSync?.reconcileSessionTitles();
          void this.localSessions?.reconcile();
          void this.restoreWorkspaceMemberships().catch(error => console.warn(`[loop-dsh] Workspace placement: ${error}`));
        }
        else void this.localSessions?.reset();
      },
      resolveLocalTurnSync: () => {
        const config = this.configStore.read();
        if (config.enabled === false || !config.binding) return undefined;
        return { serverUrl: config.binding.serverUrl, workspaceId: config.binding.workspaceId, agentId: config.binding.agentId, ownerMemberId: config.binding.ownerMemberId,
          localOnlySessions: Object.entries(config.sessionSyncModes).filter(([, mode]) => mode === "local_only").map(([id]) => id) };
      },
    });

    this.localTurnSync = new LocalTurnSyncClient({
      configStore: this.configStore,
      getWorkspace: options.cordisContext ? (sessionId, cwd) => localWorkspace(options.cordisContext!, sessionId, cwd) : undefined,
      getSessionContext: (sessionId) => this.runtimeBridge.getSessionContext(sessionId),
      resolveReceipt: async () => {
        const running = await this.daemonManager.inspectRunningDaemon();
        return running?.receipt ?? null;
      },
      fetchImpl: this.fetchImpl,
    });

    if (options.cordisContext) {
      this.localSessions = new LocalSessionAdmission({
        ctx: options.cordisContext,
        configStore: this.configStore,
        bridge: this.runtimeBridge,
        modelSelection: agent => this.modelCatalog?.selection(agent),
        resolveBindings: (sessionId) => this.localTurnSync.listBindings(undefined, sessionId),
        resolveReceipt: async () => (await this.daemonManager.inspectRunningDaemon())?.receipt ?? null,
        fetchImpl: this.fetchImpl,
        onError: error => console.warn(`[loop-dsh] ${error}`),
      });
      const detachSync = this.localTurnSync.attachCordisSessionListener(
        options.cordisContext,
        (sessionId) => this.runtimeBridge.isLoopTurnActive(sessionId),
      );
      this.cleanupCallbacks.push(detachSync);
    }
  }

  configure(patch: ConfigureLoopDshPatch): LoopDshConfig {
    return this.configStore.configure(patch);
  }

  /** Both daemon welcome and the host workspace service becoming ready can
   * finish startup; neither is assumed to precede the other. */
  async restoreWorkspaceMemberships(): Promise<void> {
    if (!this.cordisContext?.get?.("workspaceRegistry") || !this.runtimeBridge.isConnected) return;
    const config = this.configStore.read();
    const original = config.binding;
    if (!original || config.enabled === false) return;
    const assertCurrent = () => {
      const current = this.configStore.read();
      if (this.disposed || !this.runtimeBridge.isConnected || current.enabled === false ||
        current.connectionGeneration !== config.connectionGeneration || JSON.stringify(current.binding) !== JSON.stringify(original)) {
        throw new Error("Loop connection changed while restoring workspace placement");
      }
    };
    const bindings = await this.localTurnSync.listBindings(original.agentId);
    assertCurrent();
    await restoreWorkspaceMemberships(this.cordisContext, bindings.filter(b =>
      b.agentId === original.agentId && b.syncServerUrl === original.serverUrl && b.syncWorkspaceId === original.workspaceId &&
      b.syncOwnerMemberId === original.ownerMemberId && b.syncMode !== "local_only" && config.sessionSyncModes[b.dshSessionId] !== "local_only"), assertCurrent);
  }

  attachModelCatalog(ctx: CordisLikeContext): () => void {
    this.modelCatalog?.dispose();
    const catalog = new LoopModelCatalog({ ctx, configStore:this.configStore, bridge:this.runtimeBridge,
      resolveReceipt:async () => (await this.daemonManager.inspectRunningDaemon())?.receipt ?? null, fetchImpl:this.fetchImpl,
      sessionUnavailableReason:sessionId => this.localSessions?.sessionUnavailableReason(sessionId) });
    this.modelCatalog = catalog;
    return () => { catalog.dispose(); if (this.modelCatalog === catalog) this.modelCatalog = undefined; };
  }

  /** Start the host attachment and observe login/disconnect performed by the CLI. */
  async start(): Promise<void> {
    if (this.disposed || !this.hasHostAdapter) return;
    if (!this.watching) {
      this.watching = true;
      const changed = () => { void this.reconcileHost(); };
      watchFile(this.configStore.configPath, { persistent: false, interval: 500 }, changed);
      this.cleanupCallbacks.push(() => unwatchFile(this.configStore.configPath, changed));
    }
    await this.reconcileHost();
  }

  private reconcileHost(): Promise<void> {
    this.lifecycle = this.lifecycle.then(async () => {
      if (this.disposed || !this.hasHostAdapter) return;
      const config = this.configStore.read();
      const identity = JSON.stringify([config.enabled !== false, config.loopConfigDir,
        config.loopServerUrl, config.binding?.workspaceId, config.binding?.agentId, config.connectionGeneration]);
      if (identity === this.lifecycleIdentity && (config.enabled === false || this.runtimeBridge.isConnected)) return;
      this.lifecycleIdentity = identity;
      await Promise.all([this.localSessions?.reset(), this.runtimeBridge.stop()]);
      // A CLI disconnect or configuration change can arrive while sessions are closing.
      const latest = this.configStore.read();
      this.lifecycleIdentity = JSON.stringify([latest.enabled !== false, latest.loopConfigDir,
        latest.loopServerUrl, latest.binding?.workspaceId, latest.binding?.agentId, latest.connectionGeneration]);
      if (latest.enabled !== false && !this.disposed) await this.runtimeBridge.start();
      await this.localSessions?.reconcile();
      this.lastConnectionError = undefined;
    }).catch((error: unknown) => {
      this.lastConnectionError = error instanceof Error ? error.message : String(error);
    });
    return this.lifecycle;
  }

  async getStatus(): Promise<LoopDshStatusSnapshot> {
    const config = this.configStore.read();
    let running;
    try { running = await this.daemonManager.inspectRunningDaemon(config); }
    catch (error) {
      const incompatible = error instanceof DaemonCompatibilityError;
      return {
        config: publicLoopDshConfig(config), daemonRunning: incompatible,
        daemonReceipt: incompatible ? (({ controlToken: _secret, ...receipt }) => receipt)(error.receipt) : null,
        bridgeStatus: null, bridgeConnected: false, daemonUpgradeRequired: incompatible,
        connectionError: error instanceof DaemonUpgradeRequired ? undefined :
          error instanceof Error ? error.message : String(error),
      };
    }
    return {
      config: publicLoopDshConfig(config),
      daemonRunning: Boolean(running),
      daemonReceipt: running ? (({ controlToken: _secret, ...receipt }) => receipt)(running.receipt) : null,
      bridgeStatus: running?.status ?? null,
      bridgeConnected: this.runtimeBridge.isConnected,
      daemonInstanceId: this.runtimeBridge.currentDaemonInstanceId,
      localSessionsConnecting: this.localSessions?.connecting,
      connectionError: this.lastConnectionError ?? (this.localSessions?.connecting ? undefined : this.localSessions?.lastError),
      syncError: this.localTurnSync.lastSyncError,
      modelCatalogError: this.modelCatalog?.lastError,
    };
  }

  /** Browser and Agent-token bootstrap both attach through the same host lifecycle. */
  async loginAndBootstrap(
    params: Omit<LoginAndBootstrapOptions, "configStore" | "daemonManager" | "fetchImpl"> = {},
  ): Promise<LoginAndBootstrapResult> {
    const result = await loginAndBootstrap({
      ...params,
      configStore: this.configStore,
      daemonManager: this.daemonManager,
      fetchImpl: this.fetchImpl,
    });
    params.signal?.throwIfAborted();
    if (this.hasHostAdapter) await this.start();
    return result;
  }

  pageSession(serverUrl: unknown, grantId: unknown) {
    const config = this.configStore.read();
    const { oauth, binding } = config;
    if (config.enabled !== true || !binding || !oauth?.pageUserId || !oauth.grantId ||
        serverUrl !== binding.serverUrl || grantId !== oauth.grantId) throw new Error("Loop page authorization changed");
    return { userId: oauth.pageUserId, workspaceId: binding.workspaceId, grantId: oauth.grantId,
      ticket: (oauth.pageTicketExpiresAt ?? 0) > Date.now() ? oauth.pageSessionTicket : undefined };
  }

  async ensureConnected(): Promise<EnsureDaemonResult> {
    this.configStore.update((config) => ({ ...config, enabled: true }));
    const daemon = await this.daemonManager.ensureDaemonRunning();
    if (this.hasHostAdapter) await this.start();
    await this.localSessions?.retryFailed();
    return daemon;
  }

  async setSessionSyncMode(
    dshSessionId: string,
    mode: HostSyncMode,
    options: { agentId?: string; target?: string; title?: string } = {},
  ): Promise<HostSessionBinding | null> {
    const update = this.localTurnSync.setSessionSyncMode(dshSessionId, mode, options);
    // Config is persisted synchronously before discovery starts. Apply the
    // incoming reply privacy fence immediately, even while the daemon is offline.
    const [updated, stopped] = await Promise.allSettled([update,
      mode === "local_only" ? this.runtimeBridge.disableSourceSessionReplies(dshSessionId) : Promise.resolve()]);
    if (stopped.status === "rejected") throw stopped.reason;
    if (updated.status === "rejected") throw updated.reason;
    return updated.value;
  }

  getSessionSyncMode(dshSessionId: string): HostSyncMode {
    return this.localTurnSync.getSessionSyncMode(dshSessionId);
  }

  async listBindings(agentId?: string): Promise<HostSessionBinding[]> {
    return await this.localTurnSync.listBindings(agentId);
  }

  private catalogIdentity() {
    const config = this.configStore.read();
    if (this.disposed || config.enabled === false || !config.binding || !this.runtimeBridge.isConnected) throw new Error("Connect to Loop before browsing its resources");
    return { serverUrl: config.binding.serverUrl, workspaceId: config.binding.workspaceId, agentId: config.binding.agentId };
  }

  async readCatalog(kind: CatalogKind, query = "", cursor = "", signal?: AbortSignal): Promise<CatalogPage> {
    const identity = this.catalogIdentity();
    const generation = this.configStore.read().connectionGeneration;
    const running = await this.daemonManager.inspectRunningDaemon();
    if (!running || running.receipt.instanceId !== this.runtimeBridge.currentDaemonInstanceId) throw new Error("Loop daemon connection changed; reconnect Loop");
    const response = await this.fetchImpl(`${running.receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/catalog?${new URLSearchParams({ kind, query, cursor })}`, {
      redirect: "error", headers: { "X-Loop-Control-Token": running.receipt.controlToken },
      signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new Error(response.status === 404 ? "Update Loop Daemon to restore input catalog support" : `Loop catalog could not be loaded (HTTP ${response.status})`);
    const page = await response.json() as Omit<CatalogPage, "identity">;
    if (generation !== this.configStore.read().connectionGeneration || JSON.stringify(identity) !== JSON.stringify(this.catalogIdentity()) ||
        running.receipt.instanceId !== this.runtimeBridge.currentDaemonInstanceId) throw new Error("Loop connection changed while loading resources; try again");
    if (!Array.isArray(page.entries) || page.entries.length > 100 || typeof page.hasMore !== "boolean" || (page.hasMore && !page.nextCursor)) throw new Error("Loop returned an invalid catalog page");
    return { ...page, identity };
  }

  catalogReference(value: unknown): string {
    return serializeCatalogReference(value, this.catalogIdentity());
  }

  /** Navigation metadata only. Loop's normal browser session authorizes the resource read. */
  async sessionResourceOrigin(dshSessionId: string): Promise<{ serverUrl: string; workspaceId: string }> {
    const context = this.runtimeBridge.getSessionContext(dshSessionId);
    if (context?.serverUrl && context.workspaceId) return { serverUrl: context.serverUrl, workspaceId: context.workspaceId };
    const origins = new Map<string, { serverUrl: string; workspaceId: string }>();
    for (const binding of await this.listBindings()) {
      if (binding.dshSessionId !== dshSessionId || !binding.syncServerUrl || !binding.syncWorkspaceId) continue;
      const origin = { serverUrl: binding.syncServerUrl, workspaceId: binding.syncWorkspaceId };
      origins.set(JSON.stringify(origin), origin);
    }
    if (origins.size === 1) return origins.values().next().value!;
    // Never send an old session's relative link to whichever workspace happens to be selected now.
    throw new Error("The Loop workspace for this session is unavailable. Reconnect Loop and reopen this session.");
  }

  async listLocalSessions(): Promise<LocalSessionView[]> {
    const config = this.configStore.read();
    if (!config.binding || config.enabled === false) return [];
    const bindings = await this.localTurnSync.listBindings();
    const current = this.configStore.read();
    if (this.disposed || current.enabled === false || current.connectionGeneration !== config.connectionGeneration ||
      current.binding?.agentId !== config.binding.agentId || current.binding?.serverUrl !== config.binding.serverUrl ||
      current.binding?.workspaceId !== config.binding.workspaceId || current.binding?.ownerMemberId !== config.binding.ownerMemberId) return [];
    const titles = this.cordisContext?.get?.("sessionTitle") as { get(session: unknown): { title?: string } | undefined } | undefined;
    return (this.cordisContext?.agents?.list?.() ?? [])
      .filter(agent => agent.session.header?.origin !== "subagent" &&
        isLocalSourceSession(config.binding!.agentId, agent.session.id, bindings, this.runtimeBridge.getSessionContext(agent.session.id)))
      .map(({ session }) => ({ dshSessionId: session.id, title: titles?.get(session)?.title || session.title || session.id,
        cwd: session.header?.cwd, syncMode: this.localTurnSync.getSessionSyncMode(session.id),
        binding: bindings.find(binding => binding.dshSessionId === session.id) }));
  }

  async setSessionAssociation(input: { dshSessionId: string; expectedGeneration: number; association: SessionAssociation | null }): Promise<HostSessionBinding> {
    const agent = this.cordisContext?.agents?.get?.(input.dshSessionId);
    if (!agent || agent.session.header?.origin === "subagent") throw new Error("Open the local root session in DSH before linking it");
    if (!Number.isSafeInteger(agent.session.seq) || agent.session.seq! < 0) throw new Error("The DSH session does not expose its current event position");
    // The browser supplies only a selected resource. Its claimed watermark or
    // Agent identity is never accepted across the owner RPC boundary.
    await this.runtimeBridge.disableSourceSessionReplies(input.dshSessionId);
    return await this.localTurnSync.setSessionAssociation({ ...input, confirmedSourceSequence: agent.session.seq! - 1 });
  }

  async resolveSessionAssociation(dshSessionId: string, association: SessionAssociationSelection) {
    const agent = this.cordisContext?.agents?.get?.(dshSessionId);
    if (!agent || agent.session.header?.origin === "subagent") throw new Error("Open the local root session in DSH before selecting its shared target");
    return await this.localTurnSync.resolveSessionAssociation(dshSessionId, association);
  }

  async syncLocalTurn(input: LocalTurnSyncInput): Promise<LocalTurnSyncResponse> {
    return await this.localTurnSync.syncLocalTurn(input);
  }

  async upgradeDaemon(): Promise<{ ok: true; stdout: string; stderr: string }> {
    return await this.daemonManager.upgradeDaemon();
  }

  async disconnect(options: { revokeOAuth?: boolean } = {}): Promise<void> {
    const current = this.configStore.read();
    // Publish the local stop first, including when the remote revoke endpoint is unavailable.
    this.configStore.update((cfg) => ({ ...cfg, enabled: false, connectionGeneration: randomUUID(), oauth: undefined,
      lastBinding: cfg.lastBinding ?? (cfg.enabled !== false ? cfg.binding : undefined), binding: undefined }));
    await Promise.all([this.localSessions?.reset(), this.runtimeBridge.stop()]);
    if (options.revokeOAuth !== false && current.loopServerUrl && current.oauth?.refreshToken) {
      const form = new URLSearchParams({
        token: current.oauth.refreshToken,
        client_id: current.oauth.clientId,
      });
      const response = await this.fetchImpl(`${current.loopServerUrl}/api/v1/auth/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      }).catch((error: unknown) => {
        throw new Error(`Disconnected locally; OAuth revocation failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (!response.ok) throw new Error(`Disconnected locally; OAuth revocation failed (${response.status})`);
    }
  }

  async dispose(options: { stopSpawnedDaemon?: boolean } = {}): Promise<void> {
    this.disposed = true;
    this.modelCatalog?.dispose();
    // Detach once through the native bridge while per-session cleanup drains.
    // Keeping the attachment alive until every release finishes serializes
    // native shutdown timeouts across all loaded local sessions.
    await Promise.all([this.localSessions?.dispose(), this.runtimeBridge.stop()]);
    for (const cleanup of this.cleanupCallbacks.splice(0)) {
      cleanup();
    }
    await this.lifecycle;
    await this.runtimeBridge.stop();
    if (options.stopSpawnedDaemon) {
      await this.daemonManager.stopOwnedDaemon();
    }
  }
}
