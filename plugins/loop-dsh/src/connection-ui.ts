import { normalizeLoopServerUrl } from "./config.js";
import type { LoopDshService, LoopDshStatusSnapshot } from "./service.js";
import type { SessionAssociation, SessionAssociationSelection } from "./local-turn-sync.js";

export const CONNECTION_UI_CHANNEL = "/loop-dsh";
export interface LoginView {
  phase: "idle" | "starting" | "authorizing" | "connecting" | "connected" | "cancelled" | "error";
  authorizeUrl?: string;
  error?: string;
}
export interface ConnectionView {
  status: LoopDshStatusSnapshot;
  login: LoginView;
}
export type UiRpcResult = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: object } };

function parseAssociation(raw: unknown, preview = false): SessionAssociationSelection | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Choose a Task or a Project and channel");
  const value = raw as Record<string, unknown>;
  if (value.kind === "task" && typeof value.taskId === "string" && value.taskId.trim()) return { kind: "task", taskId: value.taskId.trim() };
  if (value.kind === "project" && typeof value.projectId === "string" && value.projectId.trim()) {
    if (typeof value.channelId === "string" && value.channelId.trim()) return { kind: "project", projectId: value.projectId.trim(), channelId: value.channelId.trim() };
    if (preview && (value.channelId === undefined || value.channelId === "")) return { kind: "project", projectId: value.projectId.trim() };
  }
  throw new Error("A Task ID or both a Project ID and its linked channel ID are required");
}

/** UI protocol is hosted by DSH's authenticated Connection, never by the daemon control port. */
export class ConnectionUiController {
  private login: LoginView = { phase: "idle" };
  private attempt?: { serverUrl?: string; abort: AbortController; ready: Promise<string>; done: Promise<void> };
  private tokenAttempt?: { abort: AbortController; done: Promise<ConnectionView> };
  private mutation?: string;
  private closed = false;

  constructor(private readonly service: Pick<LoopDshService, "getStatus" | "configure" | "loginAndBootstrap" | "disconnect" | "ensureConnected" | "upgradeDaemon" | "listLocalSessions" | "sessionResourceOrigin" | "setSessionAssociation" | "resolveSessionAssociation" | "setSessionSyncMode" | "getSessionSyncMode" | "readCatalog" | "catalogReference" | "pageSession">) {}

  private async snapshot(): Promise<ConnectionView> {
    return { status: await this.service.getStatus(), login: { ...this.login } };
  }

  private async startLogin(serverUrl?: string): Promise<{ authorizeUrl: string }> {
    if (this.mutation) throw new Error(`Wait for the current ${this.mutation} operation to finish`);
    const requestedServer = serverUrl && normalizeLoopServerUrl(serverUrl);
    if (this.attempt) {
      if (requestedServer && this.attempt.serverUrl !== requestedServer) {
        throw new Error("Finish or cancel the current sign-in before changing Loop servers");
      }
      return { authorizeUrl: await this.attempt.ready };
    }
    let resolveReady!: (url: string) => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<string>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    void ready.catch(() => {});
    const attempt = { serverUrl: requestedServer, abort: new AbortController(), ready, done: Promise.resolve() };
    this.attempt = attempt;
    this.login = { phase: "starting" };
    attempt.done = this.service.loginAndBootstrap({
      loopServerUrl: serverUrl, requestPageSession: true, openBrowser: false, signal: attempt.abort.signal,
      onAuthorizeUrl: (url) => {
        if (this.closed || attempt.abort.signal.aborted) throw new Error("Loop authorization cancelled");
        this.login = { phase: "authorizing", authorizeUrl: url };
        resolveReady(url);
      },
      onProgress: (phase) => {
        if (!this.closed && this.attempt === attempt && !attempt.abort.signal.aborted) this.login = { ...this.login, phase };
      },
    }).then(() => {
      if (this.attempt === attempt && !this.closed) {
        this.login = { phase: attempt.abort.signal.aborted ? "cancelled" : "connected" };
      }
    }).catch((error: unknown) => {
      this.login = attempt.abort.signal.aborted ? { phase: "cancelled" }
        : { phase: "error", error: error instanceof Error ? error.message : String(error) };
      rejectReady(error);
    }).finally(() => {
      if (this.attempt === attempt) this.attempt = undefined;
    });
    return { authorizeUrl: await ready };
  }

  private async loginWithToken(serverUrl: string | undefined, accessToken: string, signal?: AbortSignal): Promise<ConnectionView> {
    if (this.attempt) throw new Error("Finish or cancel the current browser sign-in first");
    if (this.tokenAttempt) throw new Error("Wait for the current login operation to finish");
    const abort = new AbortController();
    const loginSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const done = this.mutate("login", async () => {
      this.login = { phase: "connecting" };
      try {
        await this.service.loginAndBootstrap({
          loopServerUrl: serverUrl, accessToken, requestPageSession: false, openBrowser: false, signal: loginSignal,
        });
        this.login = { phase: loginSignal.aborted ? "cancelled" : "connected" };
      } catch {
        if (loginSignal.aborted) this.login = { phase: "cancelled" };
        else {
          this.login = { phase: "error", error: "tokenLoginFailed" };
          throw new Error("Access Token sign-in failed. Check the token and Loop server address.");
        }
      }
      return await this.snapshot();
    });
    this.tokenAttempt = { abort, done };
    try { return await done; }
    finally { this.tokenAttempt = undefined; }
  }

  /** Hold only bounded connection mutations; the browser authorization wait stays cancellable. */
  private async mutate<T>(name: string, action: () => Promise<T>): Promise<T> {
    if (this.mutation) throw new Error(`Wait for the current ${this.mutation} operation to finish`);
    this.mutation = name;
    try { return await action(); }
    finally { this.mutation = undefined; }
  }

  async handle(endpoint: string, payload: unknown, peer: { principal?: { kind?: string } }, signal?: AbortSignal): Promise<UiRpcResult> {
    if (peer.principal?.kind !== "owner") return { ok: false, error: { code: "loop-dsh/forbidden", message: "Only the DSH owner can manage the Loop connection", details: {} } };
    if (this.closed) return { ok: false, error: { code: "loop-dsh/closed", message: "Loop plugin has stopped", details: {} } };
    try {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Expected an object request");
      const input = payload as Record<string, unknown>;
      switch (endpoint) {
        case "catalog": {
          if ((input.kind !== "agents" && input.kind !== "knowledge") ||
              (input.query !== undefined && (typeof input.query !== "string" || input.query.length > 200)) ||
              (input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length > 512))) throw new Error("Invalid catalog query");
          return { ok: true, value: await this.service.readCatalog(input.kind, input.query as string | undefined, input.cursor as string | undefined, signal) };
        }
        case "catalog-reference": return { ok: true, value: this.service.catalogReference(input.reference) };
        case "page-session": return { ok: true, value: this.service.pageSession(input.serverUrl, input.grantId) };
        case "status": return { ok: true, value: await this.snapshot() };
        case "sessions": return { ok: true, value: await this.service.listLocalSessions() };
        case "session-resource-origin": {
          if (typeof input.dshSessionId !== "string" || !input.dshSessionId.trim()) throw new Error("dshSessionId is required");
          return { ok: true, value: await this.service.sessionResourceOrigin(input.dshSessionId) };
        }
        case "session-association-resolve": {
          if (typeof input.dshSessionId !== "string" || !input.dshSessionId.trim()) throw new Error("dshSessionId is required");
          const association = parseAssociation(input.association, true);
          if (!association) throw new Error("Choose a target to resolve");
          return { ok: true, value: await this.service.resolveSessionAssociation(input.dshSessionId, association) };
        }
        case "session-association": {
          if (this.attempt) throw new Error("Finish or cancel sign-in before linking a session");
          if (typeof input.dshSessionId !== "string" || !input.dshSessionId.trim()) throw new Error("dshSessionId is required");
          if (!Number.isSafeInteger(input.expectedGeneration) || Number(input.expectedGeneration) < 0) throw new Error("expectedGeneration must be a non-negative integer");
          const association = parseAssociation(input.association);
          if (association) {
            if (input.confirmFutureOnly !== true) throw new Error("Confirm that only future messages should be shared");
          }
          return { ok: true, value: await this.mutate("session association", () => this.service.setSessionAssociation({
            dshSessionId: input.dshSessionId as string, expectedGeneration: Number(input.expectedGeneration), association: association as SessionAssociation | null,
          })) };
        }
        case "session-sync-mode": {
          if (typeof input.dshSessionId !== "string" || !input.dshSessionId.trim()) throw new Error("dshSessionId is required");
          if (input.syncMode !== "synced" && input.syncMode !== "local_only") throw new Error("Invalid session sync mode");
          return { ok: true, value: await this.mutate("session privacy", () => this.service.setSessionSyncMode(input.dshSessionId as string, input.syncMode as "synced" | "local_only")) };
        }
        case "session-sync-state": {
          if (typeof input.dshSessionId !== "string" || !input.dshSessionId.trim()) throw new Error("dshSessionId is required");
          return { ok: true, value: { syncMode: this.service.getSessionSyncMode(input.dshSessionId as string) } };
        }
        case "login-with-token": {
          if (input.serverUrl !== undefined && typeof input.serverUrl !== "string") throw new Error("serverUrl must be a string");
          if (typeof input.accessToken !== "string" || !input.accessToken.trim()) throw new Error("Access Token is required");
          return { ok: true, value: await this.loginWithToken(input.serverUrl, input.accessToken.trim(), signal) };
        }
        case "login": {
          if (input.serverUrl !== undefined && typeof input.serverUrl !== "string") throw new Error("serverUrl must be a string");
          return { ok: true, value: await this.startLogin(input.serverUrl as string | undefined) };
        }
        case "configure": {
          if (this.attempt) throw new Error("Finish or cancel the current login before changing servers");
          if (typeof input.serverUrl !== "string" || !input.serverUrl.trim()) throw new Error("serverUrl is required");
          return { ok: true, value: await this.mutate("configure", async () => {
            this.service.configure({ loopServerUrl: input.serverUrl as string });
            return await this.snapshot();
          }) };
        }
        case "connect": {
          if (this.attempt) throw new Error("Finish or cancel the current login before reconnecting");
          return { ok: true, value: await this.mutate("connect", async () => {
            await this.service.ensureConnected();
            return await this.snapshot();
          }) };
        }
        case "upgrade-daemon": {
          if (this.attempt) throw new Error("Finish or cancel the current login before upgrading Loop");
          return { ok: true, value: await this.mutate("upgrade-daemon", async () => {
            await this.service.upgradeDaemon();
            await this.service.ensureConnected();
            return await this.snapshot();
          }) };
        }
        case "cancel-login": {
          if (this.tokenAttempt) {
            this.tokenAttempt.abort.abort();
            return { ok: true, value: await this.tokenAttempt.done };
          }
          return { ok: true, value: await this.mutate("cancel-login", async () => {
            const attempt = this.attempt;
            attempt?.abort.abort();
            await attempt?.done;
            return await this.snapshot();
          }) };
        }
        case "disconnect": {
          if (this.tokenAttempt) {
            this.tokenAttempt.abort.abort();
            await this.tokenAttempt.done.catch(() => {});
          }
          return { ok: true, value: await this.mutate("disconnect", async () => {
            const attempt = this.attempt;
            attempt?.abort.abort();
            await attempt?.done;
            await this.service.disconnect();
            this.login = { phase: "idle" };
            return await this.snapshot();
          }) };
        }
        default: throw new Error(`Unknown Loop connection operation: ${endpoint}`);
      }
    } catch (error) {
      return { ok: false, error: { code: "loop-dsh/request-failed", message: error instanceof Error ? error.message : String(error), details: {} } };
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.attempt?.abort.abort();
    this.tokenAttempt?.abort.abort();
    await Promise.allSettled([this.attempt?.done, this.tokenAttempt?.done]);
  }
}
