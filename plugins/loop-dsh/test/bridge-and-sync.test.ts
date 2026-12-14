import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ConfigStore,
  createCordisHostAdapter,
  type DaemonReceipt,
  LocalTurnSyncClient,
  LOOP_RUNTIME_SOURCE_KIND,
  RuntimeBridge,
} from "../src/index.js";
import { createMockHttpAttachmentRouter, type MockHttpAttachment } from "./helpers/http-attachment-server.js";

test("host-created sessions stay local by default until explicitly opted in", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-default-local-"));
  const store = new ConfigStore(root);
  store.update(config => ({
    ...config,
    sessionSyncModes: {},
    binding: { serverUrl: "https://loop.example", workspaceId: "workspace", machineId: "machine", machineName: "Machine", agentId: "agent", agentName: "Agent", ownerMemberId: "owner", isSuperAgent: true },
  }));
  const receipt: DaemonReceipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "test", pid: process.pid, baseUrl: "http://127.0.0.1:12345", controlToken: "test" };
  const uploads: Array<Record<string, unknown>> = [];
  const client = new LocalTurnSyncClient({
    configStore: store,
    resolveReceipt: () => receipt,
    fetchImpl: async (_url, options) => {
      if (options?.method === "GET") return Response.json({ bindings: [] });
      uploads.push(JSON.parse(String(options?.body)));
      return Response.json({ synced: true, syncMode: "synced", messageId: "msg_1" });
    },
  });
  let listener!: (...args: unknown[]) => void;
  const dispose = client.attachCordisSessionListener({ on: (_event, callback) => { listener = callback; return () => {}; } }, () => false);
  try {
    assert.equal(client.getSessionSyncMode("local"), "local_only");
    const direct = await client.syncLocalTurn({ agentId: "agent", dshSessionId: "local", role: "user", content: "default private" });
    assert.equal(direct.synced, false);
    assert.equal(direct.syncMode, "local_only");
    listener({ id: "local" }, { type: "user/message", data: { id: "u1", content: "listener private", source: { kind: "user" } } });
    listener({ id: "local" }, { type: "assistant/message", data: { message: { id: "a1", content: [{ type: "text", text: "reply" }] } } });
    listener({ id: "local" }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(uploads.length, 0, "unset sessions never upload local turns");

    store.update(config => ({ ...config, sessionSyncModes: { local: "synced" } }));
    assert.equal(client.getSessionSyncMode("local"), "synced");
    const optedIn = await client.syncLocalTurn({ agentId: "agent", dshSessionId: "local", role: "user", content: "explicitly shared" });
    assert.equal(optedIn.synced, true);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0]?.content, "explicitly shared");
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("local privacy changes persist offline and fence uploads already discovering the daemon", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-private-race-"));
  const store = new ConfigStore(root);
  let resolveReceipt!: (receipt: DaemonReceipt) => void;
  let uploads = 0;
  const receipt: DaemonReceipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "test", pid: process.pid, baseUrl: "http://127.0.0.1:12345", controlToken: "test" };
  try {
    const offline = new LocalTurnSyncClient({ configStore: store, resolveReceipt: () => null });
    await assert.rejects(offline.upsertBinding({ agentId: "agent", dshSessionId: "offline-private", syncMode: "local_only" }), /not running/);
    assert.equal(new ConfigStore(root).read().sessionSyncModes["offline-private"], "local_only");
    const client = new LocalTurnSyncClient({ configStore: store,
      resolveReceipt: () => new Promise(resolve => { resolveReceipt = resolve; }),
      fetchImpl: async () => { uploads++; return Response.json({ synced: true, syncMode: "synced" }); },
    });
    for (const privacy of ["local_only", "disconnected"] as const) {
      store.update(config => ({ ...config, enabled: true, sessionSyncModes: { private: "synced" } }));
      const syncing = client.syncLocalTurn({ agentId: "agent", dshSessionId: "private", role: "user", content: "private contents" });
      store.update(config => privacy === "local_only"
        ? { ...config, sessionSyncModes: { private: "local_only" } }
        : { ...config, enabled: false });
      resolveReceipt(receipt);
      assert.equal((await syncing).synced, false);
    }
    assert.equal(uploads, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

test("local turns freeze their Loop destination and distinguish a durable queued ACK", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-outbox-"));
  const store = new ConfigStore(root);
  store.update(config => ({ ...config, sessionSyncModes: { local: "synced" }, binding: { serverUrl: "https://loop.example", workspaceId: "workspace", machineId: "machine", machineName: "Machine", agentId: "agent", agentName: "Agent", ownerMemberId: "owner", isSuperAgent: true } }));
  const receipt: DaemonReceipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "test", pid: process.pid, baseUrl: "http://127.0.0.1:12345", controlToken: "test" };
  const requests: Record<string, unknown>[] = [];
  let existingTarget = "dm:@original-owner";
  const client = new LocalTurnSyncClient({ configStore: store, resolveReceipt: () => receipt, fetchImpl: async (url, options) => {
    assert.equal(options?.redirect, "error");
    assert.ok(options?.signal);
    if (options?.method === "GET") {
      assert.match(String(url), /dshSessionId=local/);
      return Response.json({ bindings: existingTarget ? [{ agentId: "agent", dshSessionId: "local", loopScopeKey: "agent:host-session:local", target: existingTarget }] : [] });
    }
    requests.push(JSON.parse(String(options?.body)));
    return Response.json({ synced: false, queued: true, syncMode: "synced" }, { status: 202 });
  } });
  try {
    const input = { agentId: "agent", dshSessionId: "local", cwd: root, role: "user" as const, content: "message", clientMessageId: "stable-id" };
    const queued = await client.syncLocalTurn(input);
    assert.equal(queued.synced, false);
    assert.equal(queued.queued, true);
    assert.equal(requests[0]?.target, "dm:@original-owner");
    assert.equal(requests[0]?.serverUrl, "https://loop.example");
    assert.equal(requests[0]?.workspaceId, "workspace");
    assert.equal(requests[0]?.clientMessageId, "stable-id");
    existingTarget = "";
    await client.syncLocalTurn({ ...input, clientMessageId: "fresh" });
    assert.equal(requests[1]?.target, "dm:@owner");
    await client.syncLocalTurn({ ...input, clientMessageId: "explicit", target: "channel:original" });
    assert.equal(requests[2]?.target, "channel:original");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the host retries transient daemon absence with the same message identity and cancels private retries", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-outbox-retry-"));
  const store = new ConfigStore(root);
  store.update(config => ({ ...config, sessionSyncModes: { local: "synced", private: "synced" }, binding: { serverUrl: "https://loop.example", workspaceId: "workspace", machineId: "machine", machineName: "Machine", agentId: "agent", agentName: "Agent", isSuperAgent: true } }));
  const receipt: DaemonReceipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "test", pid: process.pid, baseUrl: "http://127.0.0.1:12345", controlToken: "test" };
  let listener!: (...args: unknown[]) => void;
  const requests: Record<string, unknown>[] = [];
  const errors: Error[] = [];
  let unavailable = true;
  const client = new LocalTurnSyncClient({ configStore: store, resolveReceipt: () => receipt, onError: error => errors.push(error), fetchImpl: async (_url, options) => {
    if (options?.method === "GET") return Response.json({ bindings: [] });
    requests.push(JSON.parse(String(options?.body)));
    if (unavailable) { unavailable = false; return Response.json({ error: "temporary" }, { status: 503 }); }
    return Response.json({ synced: false, queued: true, syncMode: "synced" }, { status: 202 });
  } });
  const dispose = client.attachCordisSessionListener({ on: (_event, callback) => { listener = callback; return () => {}; } }, () => false);
  try {
    listener({ id: "local" }, { type: "user/message", data: { id: "stable-id", content: "local", source: { kind: "user" } } });
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(item => item.clientMessageId), ["stable-id", "stable-id"]);
    unavailable = true;
    listener({ id: "private" }, { type: "user/message", data: { id: "private-id", content: "local", source: { kind: "user" } } });
    await new Promise(resolve => setTimeout(resolve, 20));
    store.update(config => ({ ...config, sessionSyncModes: { private: "local_only" } }));
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal(requests.length, 3, "privacy changes fence the retry before HTTP upload");
    assert.deepEqual(errors, []);
  } finally { dispose(); rmSync(root, { recursive: true, force: true }); }
});

test("pending final replies respect turn completion, privacy, identity and native ownership", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-final-turn-"));
  const store = new ConfigStore(root);
  const binding = { serverUrl: "https://loop.example", workspaceId: "workspace", machineId: "machine", machineName: "Machine", agentId: "agent", agentName: "Agent", ownerMemberId: "owner", isSuperAgent: true };
  store.update(config => ({ ...config, binding }));
  const receipt: DaemonReceipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "test", pid: process.pid, baseUrl: "http://127.0.0.1:12345", controlToken: "test" };
  const uploads: Record<string, unknown>[] = [];
  let listener!: (...args: unknown[]) => void;
  const client = new LocalTurnSyncClient({ configStore: store, resolveReceipt: () => receipt, fetchImpl: async (_url, options) => {
    if (options?.method === "GET") return Response.json({ bindings: [] });
    uploads.push(JSON.parse(String(options?.body)));
    return Response.json({ synced: true, syncMode: "synced" });
  } });
  const dispose = client.attachCordisSessionListener({ on: (_event, callback) => { listener = callback; return () => {}; } }, () => false);
  const emit = (session: string, type: string, data: Record<string, unknown> = {}) => listener({ id: session }, { type, data });
  try {
    const scenarios = ["cancelled", "error", "max-tokens", "interrupted", "reasoning-only", "tool-concluded", "private", "reconnected", "loop-owned", "next-step", "completed"];
    for (const scenario of scenarios) {
      store.update(config => ({ ...config, enabled: true, binding, sessionSyncModes: Object.fromEntries(scenarios.map(id => [id, "synced" as const])) }));
      emit(scenario, "turn/start", { turn: 1 });
      emit(scenario, "user/message", { id: `user-${scenario}`, content: "Local request", source: { kind: "user" } });
      await new Promise(resolve => setTimeout(resolve, 10));
      emit(scenario, "assistant/message", { message: { id: `reply-${scenario}`, content: [{ type: "text", text: "Candidate reply" }] }, ...(scenario === "interrupted" ? { interrupted: true } : {}) });
      if (scenario === "reasoning-only" || scenario === "tool-concluded") emit(scenario, "assistant/message", { message: { content: [{ type: scenario === "reasoning-only" ? "reasoning" : "tool-call", text: "Not a final reply" }] } });
      if (scenario === "private") store.update(config => ({ ...config, sessionSyncModes: { [scenario]: "local_only" } }));
      if (scenario === "reconnected") store.update(config => ({ ...config, connectionGeneration: "new-connection" }));
      if (scenario === "loop-owned") emit(scenario, "user/message", { content: "Native input", source: { kind: LOOP_RUNTIME_SOURCE_KIND } });
      if (scenario === "next-step") emit(scenario, "step/start", { turn: 1, step: 2 });
      emit(scenario, "turn/end", { turn: 1, reason: { kind: ["cancelled", "error", "max-tokens"].includes(scenario) ? scenario : "completed" } });
    }
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(uploads.filter(input => input.role === "assistant").map(input => input.clientMessageId), ["reply-completed"]);
    assert.equal(uploads.filter(input => input.role === "user").length, 11);
  } finally { dispose(); rmSync(root, { recursive: true, force: true }); }
});

test("RuntimeBridge multiplexes JSON-RPC 2.0 sessions with contiguous event sequences and idempotency", async () => {
  const controlToken = "control-test-token-bridge";
  let activeAttachment: MockHttpAttachment | null = null;
  let receivedHello: Record<string, unknown> | undefined;
  const inboundFrames: Array<Record<string, unknown>> = [];
  let frameWaiters: Array<() => void> = [];

  const router = createMockHttpAttachmentRouter({
    controlToken,
    daemonInstanceId: () => "inst-bridge-1",
    onAttachment: (att) => {
      activeAttachment = att;
      receivedHello = att.hello;
    },
    onFrame: (_att, frame) => {
      inboundFrames.push(frame);
      for (const notify of frameWaiters.splice(0)) {
        notify();
      }
    },
  });

  const httpServer = createServer((req, res) => {
    void router.handle(req, res).then((handled) => {
      if (handled) return;
      if (req.headers.origin) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (req.headers["x-loop-control-token"] !== controlToken) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  const receipt: DaemonReceipt = {
    schemaVersion: 1,
    desktopApiVersion: 2,
    instanceId: "inst-bridge-1",
    pid: process.pid,
    baseUrl: `http://127.0.0.1:${port}`,
    controlToken,
  };

  let promptExecutions = 0;
  const closedSessions: string[] = [];
  const localClosures: string[] = [];
  const bridge = new RuntimeBridge({
    resolveReceipt: () => receipt,
    resolveConversation: async (request, assertCurrent) => {
      assertCurrent();
      assert.equal(request.scopeId, "incoming-thread");
      return { dshSessionId: request.dshSessionId, cwd: "/host/default" };
    },
    resolveLocalTurnSync: () => ({ serverUrl: "https://loop.example", workspaceId: "workspace", agentId: "agent", localOnlySessions: ["private"] }),
    onLocalSessionClosed: id => { assert.ok(closedSessions.includes(id)); assert.equal(bridge.getSessionContext(id), undefined); localClosures.push(id); },
    hostAdapter: {
      async openSession() {},
      async closeSession(sessionId) { closedSessions.push(sessionId); },
      async runTurn(req) {
        promptExecutions++;
        req.onAccepted?.();
        req.onInputSurfaced?.();
        req.onTextDelta(`Reply to: ${req.text}`);
        req.onUsage?.({ inputTokens: 12, outputTokens: 8, totalTokens: 20 });
      },
    },
  });

  const waitForFrames = async (predicate: () => boolean, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for frames; got: ${JSON.stringify(inboundFrames)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        frameWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  try {
    await bridge.start();
    assert.equal(bridge.currentDaemonInstanceId, "inst-bridge-1");
    assert.equal(bridge.isConnected, true);
    assert.deepEqual(receivedHello?.localTurnSync, { serverUrl: "https://loop.example", workspaceId: "workspace", agentId: "agent", localOnlySessions: ["private"] });
    assert.ok((receivedHello?.capabilities as string[]).includes("host.conversation.resolve"));
    activeAttachment!.sendFrame({ type: "host.rpc", envelope: { jsonrpc: "2.0", id: "location-1", method: "conversation.resolve", params: { scopeId: "incoming-thread", dshSessionId: "incoming-session" } } });
    await waitForFrames(() => inboundFrames.some(frame => frame.type === "host.rpc"));
    const location = inboundFrames.find(frame => frame.type === "host.rpc")!.envelope as { id: string; result: unknown };
    assert.equal(location.id, "location-1");
    assert.deepEqual(location.result, { dshSessionId: "incoming-session", cwd: "/host/default" });
    assert.equal(promptExecutions, 0, "location preparation must not dispatch a model turn");

    const sendRpc = (id: string, method: string, params: Record<string, unknown>, streamId = "stream-1") => {
      activeAttachment!.sendFrame({
        type: "session.rpc",
        streamId,
        agentId: "agt_1",
        loopScopeKey: "agt_1:conv:scope:dm:dm_1",
        envelope: { jsonrpc: "2.0", id, method, params },
      });
    };

    sendRpc("1", "initialize", {
      agentId: "agt_1",
      loopScopeKey: "agt_1:conv:scope:dm:dm_1",
      baseInstructions: "You are a Loop teammate.",
      developerInstructions: "Reply concisely.",
      loopEnv: {
        LOOP_EXEC_BASE_URL: "http://127.0.0.1:19999",
      },
    });
    await waitForFrames(() => inboundFrames.length >= 1);

    sendRpc("2", "session/open", {
      sessionId: "dsh_sess_1",
      mode: "create",
    });
    await waitForFrames(() => inboundFrames.length >= 2);

    sendRpc("3", "session/prompt", {
      sessionId: "dsh_sess_1",
      clientInputId: "inp_1",
      contentBlocks: [{ type: "text", text: "Hello from Loop" }],
    });

    await waitForFrames(() =>
      inboundFrames.some((f) => {
        const env = f.envelope as Record<string, unknown> | undefined;
        const params = env?.params as Record<string, unknown> | undefined;
        return env?.method === "session.status" && params?.status === "idle";
      }),
    );

    assert.equal(promptExecutions, 1);

    // Verify strict contiguous event seq (0, 1, 2, 3, 4) and surfaced ordering!
    const envelopes = inboundFrames.map((f) => f.envelope as Record<string, unknown>);
    const sessionEvents = envelopes.filter((e) => e.method === "session.event");
    const seqs = sessionEvents.map(
      (e) => ((e.params as Record<string, unknown>).event as Record<string, unknown>).seq,
    );
    assert.deepEqual(seqs, [0, 1, 2, 3, 4]);

    const surfacedIdx = envelopes.findIndex((e) => e.method === "session.input-surfaced");
    const userMsgIdx = envelopes.findIndex(
      (e) =>
        e.method === "session.event" &&
        ((e.params as Record<string, unknown>).event as Record<string, unknown>).type ===
          "user/message",
    );
    assert.ok(userMsgIdx >= 0 && surfacedIdx > userMsgIdx);

    // Verify idempotency: re-sending clientInputId "inp_1" does NOT re-execute runTurn.
    const countBeforeReplay = inboundFrames.length;
    sendRpc("4", "session/prompt", {
      sessionId: "dsh_sess_1",
      clientInputId: "inp_1",
      contentBlocks: [{ type: "text", text: "Hello from Loop" }],
    });
    await waitForFrames(() => inboundFrames.length > countBeforeReplay);
    assert.equal(promptExecutions, 1);

    // Verify session/input-status returns surfaced.
    const countBeforeStatus = inboundFrames.length;
    sendRpc("5", "session/input-status", {
      sessionId: "dsh_sess_1",
      clientInputId: "inp_1",
    });
    await waitForFrames(() => inboundFrames.length > countBeforeStatus);
    const statusReply = inboundFrames[inboundFrames.length - 1]!.envelope as Record<string, unknown>;
    assert.equal((statusReply.result as Record<string, unknown>).status, "surfaced");

    sendRpc("other-open", "session/open", { sessionId: "dsh_sess_2", mode: "create" }, "stream-2");
    await waitForFrames(() => inboundFrames.some(f => (f.envelope as Record<string, unknown>)?.id === "other-open"));
    sendRpc("shutdown-1", "shutdown", {});
    await waitForFrames(() => inboundFrames.some(f => f.type === "session.close" && f.streamId === "stream-1"));
    const shutdownReply = inboundFrames.findIndex(f => (f.envelope as Record<string, unknown>)?.id === "shutdown-1");
    const streamClose = inboundFrames.findIndex(f => f.type === "session.close" && f.streamId === "stream-1");
    assert.ok(shutdownReply >= 0 && shutdownReply < streamClose, "Shutdown acknowledges resource disposal before EOF");
    assert.deepEqual(closedSessions, ["dsh_sess_1"]);
    assert.equal(bridge.isConnected, true, "Closing one session preserves the shared attachment");
    sendRpc("other-prompt", "session/prompt", {
      sessionId: "dsh_sess_2", clientInputId: "other-input", contentBlocks: [{ type: "text", text: "Still connected" }],
    }, "stream-2");
    await waitForFrames(() => inboundFrames.some(f => f.streamId === "stream-2" &&
      (f.envelope as Record<string, unknown>)?.method === "session.status" &&
      ((f.envelope as Record<string, unknown>)?.params as Record<string, unknown>)?.status === "idle"));
    assert.equal(promptExecutions, 2);
    assert.ok(!inboundFrames.some(f => f.type === "session.close" && f.streamId === "stream-2"));
    assert.deepEqual(localClosures, [], "native sessions remain Daemon-owned");
    sendRpc("local-init", "initialize", { agentId: "agent", hostSessionOnly: true, loopScopeKey: "agent:host-session:local", serverUrl: "https://loop.example", workspaceId: "workspace" }, "stream-local");
    sendRpc("local-open", "session/open", { sessionId: "local", mode: "resume" }, "stream-local");
    await waitForFrames(() => Boolean(bridge.getSessionContext("local")));
    activeAttachment!.sendFrame({ type: "session.eof", streamId: "stream-local" });
    await waitForFrames(() => localClosures.length === 1);
    assert.deepEqual(localClosures, ["local"]);
    assert.equal(bridge.isConnected, true);
    sendRpc("stop-init", "initialize", { agentId: "agent", hostSessionOnly: true, loopScopeKey: "agent:host-session:stop" }, "stream-stop");
    sendRpc("stop-open", "session/open", { sessionId: "stop", mode: "resume" }, "stream-stop");
    await waitForFrames(() => Boolean(bridge.getSessionContext("stop")));
    await bridge.stop();
    assert.deepEqual(localClosures, ["local"], "stopping the shared connection does not readmit local sessions");
  } finally {
    await bridge.stop();
    router.closeAll();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test("LocalTurnSyncClient forwards local turns, suppresses loop-runtime echoes, and honors local_only", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "loop-dsh-sync-"));
  const controlToken = "control-test-token-sync";
  const localTurnRequests: Array<Record<string, unknown>> = [];
  const bindingRequests: Array<Record<string, unknown>> = [];

  const server = createServer(async (req, res) => {
    if (req.headers["x-loop-control-token"] !== controlToken || req.headers.origin) {
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/api/local/v1/runtimes/deepseek-harness/bindings")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ bindings: [] }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/local/v1/runtimes/deepseek-harness/bindings") {
      const body = await readJsonBody(req);
      bindingRequests.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          binding: {
            agentId: body.agentId,
            loopScopeKey: body.agentId,
            dshSessionId: body.dshSessionId,
            syncMode: body.syncMode ?? "synced",
            updatedAt: new Date().toISOString(),
          },
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/api/local/v1/runtimes/deepseek-harness/local-turns") {
      const body = await readJsonBody(req);
      localTurnRequests.push(body);
      const mode = (body.syncMode as string) || "synced";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          synced: mode === "synced",
          syncMode: mode,
          messageId: mode === "synced" ? "msg_1" : undefined,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const receipt: DaemonReceipt = {
    schemaVersion: 1,
    desktopApiVersion: 2,
    instanceId: "inst-sync-1",
    pid: process.pid,
    baseUrl: `http://127.0.0.1:${port}`,
    controlToken,
  };

  try {
    const store = new ConfigStore(join(workDir, "state"));
    store.update((cfg) => ({
      ...cfg,
      sessionSyncModes: { "sess-1": "synced" },
      binding: {
        serverUrl: "https://loop.pingcap.cn",
        workspaceId: "wsp_1",
        machineId: "mac_1",
        machineName: "Mac",
        agentId: "agt_sync_1",
        agentName: "DSH Agent",
        isSuperAgent: true,
      },
    }));

    const syncClient = new LocalTurnSyncClient({
      configStore: store,
      resolveReceipt: () => receipt,
    });

    const eventListeners: Array<(session: unknown, event: unknown) => void> = [];
    const fakeCordis = {
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === "session/event") {
          eventListeners.push(listener as (session: unknown, event: unknown) => void);
        }
        return () => {};
      },
    };
    const emitEvent = (sessionId: string, event: Record<string, unknown>) => {
      for (const listener of eventListeners) {
        listener({ id: sessionId, title: "Test Session" }, event);
      }
    };

    let loopTurnActive = false;
    syncClient.attachCordisSessionListener(fakeCordis, () => loopTurnActive);
    createCordisHostAdapter(fakeCordis, () => undefined);

    // 1. Loop-originated message (source.kind === "loop-runtime") MUST NOT echo back.
    emitEvent("sess-1", {
      seq: 1,
      type: "user/message",
      data: {
        id: "m-loop-1",
        content: [{ type: "text", text: "From Loop" }],
        source: { kind: LOOP_RUNTIME_SOURCE_KIND, clientInputId: "inp-1" },
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(localTurnRequests.length, 0);
    loopTurnActive = true;
    emitEvent("sess-1", { seq: 2, type: "user/message", data: { id: "local-steer", content: "Local steering in the same Loop turn", source: { kind: "user" } } });
    emitEvent("sess-1", { seq: 3, type: "assistant/message", data: { message: { id: "mixed-reply", content: "Already published through the native Loop stream" } } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(localTurnRequests.length, 0, "local steering must not cause a duplicate native assistant upload");
    emitEvent("sess-1", { seq: 4, type: "turn/end", data: { turn: 1 } });
    loopTurnActive = false;

    // 2. Local human message (source.kind === "user") + assistant reply syncs cleanly.
    emitEvent("sess-1", {
      seq: 2,
      type: "user/message",
      data: {
        id: "m-local-user-1",
        content: [{ type: "text", text: "Local prompt in DSH" }],
        source: { kind: "user" },
      },
    });
    emitEvent("sess-1", {
      seq: 3,
      type: "assistant/message",
      data: { message: { id: "m-local-progress", content: [
        { type: "text", text: "I have read the target; now sending the message." },
        { type: "tool-call", id: "send", name: "mcp__loop__message_send", arguments: "{}" },
      ] } },
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(localTurnRequests.map(request => request.role), ["user"], "tool-step commentary must not advance the target while a send checks freshness");
    emitEvent("sess-1", {
      seq: 4,
      type: "assistant/message",
      data: {
        message: {
          id: "m-local-assistant-1",
          content: [
            { type: "reasoning", text: "PRIVATE_REASONING_MUST_NOT_SYNC" },
            { type: "text", text: "Local answer in DSH" },
          ],
        },
      },
    });
    emitEvent("sess-1", { seq: 5, type: "tool/result", data: {
      content: [{ type: "text", text: "PRIVATE_TOOL_RESULT" }],
    } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(localTurnRequests.length, 1, "a settled model step is not yet a completed local turn");
    emitEvent("sess-1", { seq: 6, type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(localTurnRequests.length, 2);
    assert.equal(localTurnRequests[0]!.role, "user");
    assert.equal(localTurnRequests[0]!.syncMode, "synced");
    assert.equal(localTurnRequests[1]!.role, "assistant");
    assert.equal(localTurnRequests[1]!.clientMessageId, "m-local-assistant-1");
    assert.equal(localTurnRequests[1]!.content, "Local answer in DSH");

    // 3. Switching session to local_only persists mode and marks turns local_only.
    await syncClient.setSessionSyncMode("sess-private", "local_only");
    assert.equal(bindingRequests.length, 1);
    assert.equal(bindingRequests[0]!.syncMode, "local_only");

    const localOnlyResult = await syncClient.syncLocalTurn({
      agentId: "agt_sync_1",
      dshSessionId: "sess-private",
      role: "user",
      content: "Private scratch note",
    });
    assert.equal(localOnlyResult.synced, false);
    assert.equal(localOnlyResult.syncMode, "local_only");
    assert.equal(localTurnRequests.length, 2, "private contents never leave the host plugin");
    await syncClient.syncLocalTurn({ agentId: "agt_sync_1", dshSessionId: "sess-private", role: "user", content: "still private", syncMode: "synced" });
    assert.equal(localTurnRequests.length, 2, "an individual turn cannot override a private session");
    store.update(current => ({ ...current, enabled: false }));
    await syncClient.syncLocalTurn({ agentId: "agt_sync_1", dshSessionId: "sess-1", role: "user", content: "signed out" });
    assert.equal(localTurnRequests.length, 2, "disconnect immediately stops outbound turns");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workDir, { recursive: true, force: true });
  }
});
