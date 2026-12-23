import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ConfigStore } from "../src/config.js";
import { LocalSessionAdmission } from "../src/local-session-admission.js";
import { LocalTurnSyncClient } from "../src/local-turn-sync.js";
import type { CordisLikeContext, DshAgentHandle, SessionRuntimeContext } from "../src/runtime-bridge.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "loop-local-admission-"));
  const configStore = new ConfigStore(root);
  configStore.update(config => ({ ...config, enabled: true, binding: {
    serverUrl: "https://loop.example", workspaceId: "workspace", agentId: "agent", agentName: "Agent", machineId: "machine", machineName: "Machine", isSuperAgent: true,
  } }));
  const listeners = new Map<string, (...args: any[]) => any>();
  const contexts = new Map<string, SessionRuntimeContext>();
  const opening = new Set<string>();
  const agents: DshAgentHandle[] = [];
  const ctx: CordisLikeContext = {
    on(name, callback) { listeners.set(name, callback); return () => { listeners.delete(name); }; },
    agents: { list: () => agents, get: id => agents.find(agent => agent.session.id === id) },
  };
  const agent: DshAgentHandle = { ctx, status: "running", session: { id: "local", header: { cwd: root } }, cancel() {}, whenIdle: async () => {}, send() {} };
  agents.push(agent);
  const bridge = { isConnected: true, currentDaemonInstanceId: "daemon", hasRuntimeSession: (id: string) => opening.has(id) || contexts.has(id), getSessionContext: (id: string) => contexts.get(id) };
  const ready = (id: string) => contexts.set(id, { hostSessionOnly: true, agentId: "agent", loopScopeKey: `agent:host:${id}`, loopEnv: {}, baseInstructions: "", developerInstructions: "" });
  const receipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "daemon", pid: process.pid, baseUrl: "http://127.0.0.1:32123", controlToken: "control" };
  return { root, configStore, ctx, agent, agents, bridge, contexts, opening, ready, receipt, listeners,
    resolveBindings: async () => [],
    emit: async (event: string, payload: unknown, ...rest: unknown[]) => { await listeners.get(event)?.(payload, ...rest); },
    clean: () => rmSync(root, { recursive: true, force: true }),
  };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function idleHost(agent: DshAgentHandle) {
  agent.status = "idle";
  let activity: Promise<unknown> | undefined;
  agent.runMaintenance = <T>(job: (signal: AbortSignal) => Promise<T>) => {
    if (activity || agent.status !== "idle") throw new Error("host already has active work");
    const task = job(new AbortController().signal);
    activity = task;
    void task.finally(() => { activity = undefined; });
    return task;
  };
  agent.whenIdle = async () => { await activity; };
}

test("loaded idle history does not reserve native authorization on creation or reconnect", async () => {
  const f = fixture();
  idleHost(f.agent);
  let calls = 0;
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async () => {
    calls++; throw new Error("idle history must not allocate a Process");
  } });
  try {
    for (let i = 0; i < 600; i++) {
      const agent = { ...f.agent, session: { ...f.agent.session, id: `history-${i}` } };
      f.agents.push(agent);
      await f.emit("agent/created", { agent });
    }
    await admission.reconcile();
    assert.equal(calls, 0);
    assert.equal(admission.lastError, undefined);
  } finally { await admission.dispose(); f.clean(); }
});

test("foreign-bound local sessions explain why Loop credentials are unavailable", async () => {
  const f = fixture();
  // Host-session bindings left by a previous Agent are stale for this fork's
  // local admission (covered above); a native conversation owned by another
  // Agent is genuinely foreign and must still report the unavailable reason.
  const foreignKey = "native-scope:other-agent";
  const persisted = [{ agentId: "other-agent", dshSessionId: "local", loopScopeKey: foreignKey, syncMode: "synced" as const, updatedAt: "now" }];
  let attached = 0;
  const admission = new LocalSessionAdmission({ ...f, resolveBindings: async () => persisted,
    resolveReceipt: async () => f.receipt, fetchImpl: async () => { attached++; return Response.json({}); } });
  try {
    await admission.ensure(f.agent);
    assert.equal(attached, 0);
    assert.match(admission.sessionUnavailableReason("local") ?? "", /different Loop Agent or workspace/);
    assert.equal(admission.sessionUnavailableReason("other"), undefined);
    f.configStore.update(config => ({ ...config, connectionGeneration: "next" }));
    assert.equal(admission.sessionUnavailableReason("local"), undefined);
    f.configStore.update(config => ({ ...config, connectionGeneration: "next-2" }));
    await admission.ensure(f.agent);
    assert.match(admission.sessionUnavailableReason("local") ?? "", /different Loop Agent or workspace/);
    await admission.reset();
    assert.equal(admission.sessionUnavailableReason("local"), undefined);
  } finally { await admission.dispose(); f.clean(); }
});

test("admitted input stays attached across idle and is reused by the next turn", async () => {
  const f = fixture();
  idleHost(f.agent);
  const calls: string[] = [];
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const id = JSON.parse(String(options?.body)).dshSessionId;
    if (String(url).endsWith("/release")) { calls.push("release"); f.contexts.delete(id); return Response.json({ attached: false }); }
    calls.push("attach"); f.ready(id);
    return Response.json({ attached: true, dshSessionId: id });
  } });
  try {
    await f.emit("agent/inbox/inserted", { agent: f.agent });
    await f.agent.whenIdle();
    assert.equal(f.contexts.get("local")?.hostSessionOnly, true);
    await f.emit("agent/status", { agent: f.agent, status: "idle" });
    await tick();
    await f.emit("agent/inbox/inserted", { agent: f.agent });
    await f.agent.whenIdle();
    assert.equal(f.contexts.get("local")?.hostSessionOnly, true);
    assert.deepEqual(calls, ["attach"], "idle release must not drop the admitted Loop context");
  } finally { await admission.dispose(); f.clean(); }
});

test("active descendants retain root authority and reuse the persistent root attachment", async () => {
  const f = fixture();
  idleHost(f.agent);
  const child: DshAgentHandle = { ...f.agent, status: "running", session: { id: "child", header: { cwd: f.root, origin: "subagent", parentSession: "local" } } };
  f.agents.push(child);
  const attached: string[] = [], released: string[] = [];
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const id = JSON.parse(String(options?.body)).dshSessionId;
    if (String(url).endsWith("/release")) { released.push(id); f.contexts.delete(id); return Response.json({ attached: false }); }
    attached.push(id); f.ready(id); return Response.json({ attached: true, dshSessionId: id });
  } });
  try {
    await admission.reconcile();
    await f.emit("agent/status", { agent: f.agent, status: "idle" });
    await tick();
    assert.deepEqual(attached, ["local"]);
    assert.deepEqual(released, []);
    idleHost(child);
    await f.emit("agent/status", { agent: child, status: "idle" });
    await tick();
    assert.deepEqual(released, [], "idle descendants keep the admitted root context alive");
    await f.emit("agent/inbox/inserted", { agent: child });
    await child.whenIdle();
    assert.deepEqual(attached, ["local"], "a child reuses the root authority without minting another");
  } finally { await admission.dispose(); f.clean(); }
});

test("stale bindings from a previous Loop Agent never block the current Agent's local admission", async () => {
  const f = fixture();
  idleHost(f.agent);
  let attached = 0;
  const admission = new LocalSessionAdmission({ ...f,
    resolveReceipt: async () => f.receipt,
    resolveBindings: async () => [{
      agentId: "old-agent", dshSessionId: "local", loopScopeKey: "sk1:b2xkLWFnZW50::bG9jYWw:aG9zdA",
      syncMode: "synced", updatedAt: "now",
    }],
    fetchImpl: async (url, options) => {
      const id = JSON.parse(String(options?.body)).dshSessionId;
      if (String(url).endsWith("/release")) return Response.json({ attached: false });
      attached++; f.ready(id); return Response.json({ attached: true, dshSessionId: id });
    },
  });
  try {
    await f.emit("agent/inbox/inserted", { agent: f.agent });
    await f.agent.whenIdle();
    assert.equal(attached, 1);
    assert.equal(f.contexts.get("local")?.hostSessionOnly, true);
  } finally { await admission.dispose(); f.clean(); }
});

test("local input reuses an existing native source stream without adopting its release", async () => {
  const f = fixture();
  idleHost(f.agent);
  f.ready("local"); // Native reply routing already restored the same root.
  const calls: string[] = [];
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const id = JSON.parse(String(options?.body)).dshSessionId;
    calls.push(String(url).split("/").at(-1)!);
    if (String(url).endsWith("/release")) { f.contexts.delete(id); return Response.json({ attached: false }); }
    return Response.json({ attached: true, dshSessionId: id });
  } });
  try {
    await f.emit("agent/inbox/inserted", { agent: f.agent });
    await f.agent.whenIdle();
    await f.emit("agent/status", { agent: f.agent, status: "idle" });
    await tick();
    assert.deepEqual(calls, []);
    assert.ok(f.contexts.has("local"), "the dispatcher retains its native stream lifetime");
  } finally { await admission.dispose(); f.clean(); }
});

test("local creation waits for daemon-installed tools, shares admission and preserves private mode", async () => {
  const f = fixture();
  f.configStore.update(config => ({ ...config, sessionSyncModes: { local: "local_only" } }));
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let complete!: () => void;
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    assert.equal(options?.redirect, "error");
    const body = JSON.parse(String(options?.body));
    requests.push({ url: String(url), body });
    if (String(url).endsWith("/attach")) {
      await new Promise<void>(resolve => { complete = resolve; });
      f.ready(body.dshSessionId);
      return Response.json({ attached: true, dshSessionId: body.dshSessionId });
    }
    f.contexts.delete(body.dshSessionId);
    return Response.json({ attached: false });
  } });
  try {
    let creationFinished = false;
    const creating = f.emit("agent/created", { agent: f.agent }).then(() => { creationFinished = true; });
    await tick();
    const repeated = admission.ensure(f.agent);
    assert.equal(creationFinished, false, "first tool capture must wait for the serial created hook");
    assert.equal(admission.connecting, true);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0]?.body, { serverUrl: "https://loop.example", workspaceId: "workspace", agentId: "agent", dshSessionId: "local", cwd: f.root });
    complete();
    await Promise.all([creating, repeated]);
    assert.equal(creationFinished, true);
    assert.equal(admission.connecting, false);
    assert.equal(admission.lastError, undefined);
    assert.equal(f.configStore.read().sessionSyncModes.local, "local_only");
    await admission.dispose();
    assert.equal(requests.length, 2);
    assert.match(requests[1]!.url, /sessions\/release$/);
  } finally { await admission.dispose(); f.clean(); }
});

test("admission does not recurse into daemon-created sessions or block disconnected chats and descendants", async () => {
  const f = fixture();
  let calls = 0;
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async () => { calls++; throw new Error("unexpected"); } });
  try {
    f.opening.add("local");
    await f.emit("agent/created", { agent: f.agent });
    f.opening.clear();
    f.bridge.isConnected = false;
    await f.emit("agent/created", { agent: f.agent });
    f.bridge.isConnected = true;
    f.agent.session.header!.parentSession = "parent";
    f.agent.session.header!.origin = "subagent";
    await f.emit("agent/created", { agent: f.agent });
    assert.equal(calls, 0);
    assert.equal(admission.lastError, undefined);
  } finally { await admission.dispose(); f.clean(); }
});

test("native resumed source delivery keeps its tools across the host maintenance idle boundary", async () => {
  const f = fixture();
  idleHost(f.agent);
  f.ready("local");
  let maintenance = 0, calls = 0;
  const original = f.agent.runMaintenance!;
  f.agent.runMaintenance = job => { maintenance++; return original(job); };
  f.agent.inbox = { nextTurn: [{ id: "incoming", role: "user", content: [], source: { kind: "loop-runtime" } }], nextStep: [] };
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt,
    fetchImpl: async () => { calls++; throw new Error("native delivery must retain its own lease"); } });
  try {
    await f.emit("agent/inbox/inserted", { agent: f.agent });
    await f.agent.whenIdle();
    assert.equal(maintenance, 0);
    await admission.reconcile();
    f.agent.inbox = { nextTurn: [], nextStep: [] };
    await f.emit("agent/status", { agent: f.agent, status: "idle" });
    await tick();
    await admission.dispose();
    assert.equal(calls, 0, "neither observation nor disposal takes over a native lease");
    assert.ok(f.contexts.has("local"));
  } finally { await admission.dispose(); f.clean(); }
});

test("failed admission remains visible and reconnect reinstalls tools into existing live sessions", async () => {
  const f = fixture();
  const sections = new Map<string, Record<string, unknown>>();
  f.agent.ctx.systemPrompt = { section(spec) { sections.set(String(spec.name), spec); return () => { sections.delete(String(spec.name)); }; } };
  let failed = true;
  let attachments = 0;
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const body = JSON.parse(String(options?.body));
    if (String(url).endsWith("/release")) { f.contexts.delete(body.dshSessionId); return Response.json({ attached: false }); }
    attachments++;
    if (failed) return Response.json({ error: "upstream-secret" }, { status: 503 });
    f.ready(body.dshSessionId);
    return Response.json({ attached: true, dshSessionId: body.dshSessionId });
  } });
  try {
    await f.emit("agent/created", { agent: f.agent });
    assert.match(admission.lastError!, /ordinary DSH chat remains available/);
    assert.doesNotMatch(admission.lastError!, /upstream-secret/);
    assert.match(String(sections.get("loop-connection-unavailable")?.text), /Do not substitute the owner's login credentials or local database/);
    assert.match(String(sections.get("loop-connection-unavailable")?.text), /Ordinary DSH conversation can continue/);
    await admission.ensure(f.agent);
    assert.equal(attachments, 1, "a failure must not cause an immediate retry loop");
    assert.equal(admission.connecting, true, "automatic retry backoff is still preparation, not a terminal connection failure");
    assert.equal(sections.size, 1);
    await admission.reset();
    assert.equal(sections.size, 0, "disconnect removes the session-scoped failure notice");
    failed = false;
    f.bridge.currentDaemonInstanceId = "restarted";
    await admission.reconcile();
    assert.equal(attachments, 2);
    assert.equal(admission.lastError, undefined);
    assert.equal(sections.size, 0, "recovery must not retain an obsolete tool-unavailable instruction");
    assert.equal(f.contexts.get("local")?.hostSessionOnly, true);
  } finally { await admission.dispose(); f.clean(); }
});

test("disposal cancels pending admission and releases only its original destination", async () => {
  const f = fixture();
  let attachSignal: AbortSignal | undefined;
  let lateSuccess!: () => void;
  const released: Record<string, unknown>[] = [];
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const body = JSON.parse(String(options?.body));
    if (String(url).endsWith("/release")) { released.push(body); return Response.json({ attached: false }); }
    attachSignal = options?.signal ?? undefined;
    await new Promise<void>(resolve => { lateSuccess = resolve; });
    return Response.json({ attached: true, dshSessionId: body.dshSessionId });
  } });
  try {
    const creating = f.emit("agent/created", { agent: f.agent });
    await tick();
    const disposing = admission.dispose();
    assert.equal(attachSignal?.aborted, true);
    f.configStore.update(config => ({ ...config, binding: { ...config.binding!, agentId: "different-agent", serverUrl: "https://other.example" } }));
    lateSuccess();
    await Promise.all([creating, disposing]);
    assert.equal(released.length, 1);
    assert.equal(released[0]?.agentId, "agent");
    assert.equal(released[0]?.serverUrl, "https://loop.example");
  } finally { await admission.dispose(); f.clean(); }
});

test("a successful HTTP status without installed host services is never reported ready", async () => {
  const f = fixture();
  const admission = new LocalSessionAdmission({ ...f, contextWaitMs: 20, resolveReceipt: async () => f.receipt, fetchImpl: async url => Response.json({ attached: String(url).endsWith("/attach"), dshSessionId: "local" }) });
  try {
    await admission.ensure(f.agent);
    assert.match(admission.lastError!, /Loop tools are unavailable/);
  } finally { await admission.dispose(); f.clean(); }
});

test("an unresponsive admission is bounded and does not reject ordinary local creation", async () => {
  const f = fixture();
  const admission = new LocalSessionAdmission({ ...f, timeoutMs: 20, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    if (String(url).endsWith("/release")) return Response.json({ attached: false });
    return new Promise((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true });
    });
  } });
  const keepAlive = setTimeout(() => {}, 200);
  try {
    await f.emit("agent/created", { agent: f.agent });
    assert.match(admission.lastError!, /ordinary DSH chat remains available/);
  } finally { clearTimeout(keepAlive); await admission.dispose(); f.clean(); }
});

test("explicit reconnect retries exhausted failures without releasing ready sessions", async t => {
  const f = fixture();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const good: DshAgentHandle = { ...f.agent, session: { ...f.agent.session, id: "ready" } };
  f.agents.push(good);
  const attached: string[] = [], released: string[] = [];
  let fail = true;
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const { dshSessionId: id } = JSON.parse(String(options?.body));
    if (String(url).endsWith("/release")) { released.push(id); f.contexts.delete(id); return Response.json({ attached: false }); }
    attached.push(id);
    if (id === "local" && fail) return Response.json({}, { status: 503 });
    f.ready(id);
    return Response.json({ attached: true, dshSessionId: id });
  } });
  try {
    await admission.reconcile();
    for (let i = 0; i < 3; i++) { now += 4_000; await admission.reconcile(); }
    assert.equal(attached.filter(id => id === "local").length, 3);
    assert.equal(admission.connecting, false, "exhausted retries must expose the connection failure");
    assert.equal(attached.filter(id => id === "ready").length, 1);
    assert.match(admission.lastError!, /unavailable/);
    fail = false;
    await admission.retryFailed();
    assert.equal(attached.filter(id => id === "local").length, 4);
    assert.equal(attached.filter(id => id === "ready").length, 1);
    assert.equal(released.includes("ready"), false);
    assert.equal(admission.lastError, undefined);
    assert.equal(f.contexts.get("local")?.hostSessionOnly, true);
  } finally { await admission.dispose(); f.clean(); }
});

test("restart classifies persistent current local, native and foreign Agent sessions before local admission", async () => {
  for (const kind of ["local", "native", "foreign"] as const) {
    const f = fixture();
    const hostKey = ["sk1", Buffer.from("agent").toString("base64url"), "", Buffer.from("local").toString("base64url"), Buffer.from("host").toString("base64url")].join(":");
    const persisted = [{ agentId: kind === "foreign" ? "worker" : "agent", dshSessionId: "local", loopScopeKey: kind === "local" ? hostKey : "native-scope", syncMode: "synced" as const, updatedAt: "now" }];
    let attached = 0;
    const options = { ...f, resolveReceipt: async () => f.receipt, resolveBindings: async () => persisted,
      fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/attach")) { attached++; f.ready(body.dshSessionId); return Response.json({ attached: true, dshSessionId: body.dshSessionId }); }
        return Response.json({ attached: false });
      } };
    const admission = new LocalSessionAdmission(options);
    try {
      f.contexts.set("local", { hostSessionOnly: kind === "local", agentId: persisted[0]!.agentId, loopScopeKey: persisted[0]!.loopScopeKey, loopEnv: {}, baseInstructions: "", developerInstructions: "" });
      if (kind !== "local") await admission.ensure(f.agent);
      assert.equal(attached, 0);
      f.contexts.clear(); // Plugin replacement/reconnect loses only transient contexts.
      await admission.ensure(f.agent);
      assert.equal(attached, kind === "local" ? 1 : 0, `${kind} persisted ownership must survive plugin replacement`);
      assert.equal(admission.lastError, undefined);
    } finally { await admission.dispose(); f.clean(); }
  }
});


test("persistent native and foreign sessions never upload a local UI turn using the selected SuperAgent", async () => {
  for (const kind of ["local", "native", "foreign"] as const) {
    const f = fixture();
    f.configStore.update(config => ({ ...config, sessionSyncModes: { local: "synced" }, binding: { ...config.binding!, ownerMemberId: "owner" } }));
    const hostKey = ["sk1", Buffer.from("agent").toString("base64url"), "", Buffer.from("local").toString("base64url"), Buffer.from("host").toString("base64url")].join(":");
    const persisted = [{ agentId: kind === "foreign" ? "worker" : "agent", dshSessionId: "local", loopScopeKey: kind === "local" ? hostKey : "native-scope", syncMode: "synced" as const, updatedAt: "now" }];
    let posts = 0;
    const sync = new LocalTurnSyncClient({ configStore: f.configStore, resolveReceipt: async () => f.receipt, fetchImpl: async (_url, options) => {
      if (options?.method === "GET") return Response.json({ bindings: persisted });
      posts++; return Response.json({ synced: true, syncMode: "synced", messageId: "message" });
    } });
    try {
      await sync.syncLocalTurn({ agentId: "agent", dshSessionId: "local", role: "user", content: "private UI follow-up", sourceSequence: 0, expectedOwnerMemberId: "owner" });
      assert.equal(posts, kind === "local" ? 1 : 0, `${kind} source cannot become selected-Agent private sync`);
    } finally { f.clean(); }
  }
});

test("ownership discovery cannot admit after disconnect, generation change or stop", async () => {
  for (const change of ["disconnect", "generation", "stop"] as const) {
    const f = fixture();
    let resolve!: (bindings: []) => void;
    let posts = 0;
    const admission = new LocalSessionAdmission({ ...f, resolveBindings: () => new Promise<[]>(r => { resolve = r; }), resolveReceipt: async () => f.receipt,
      fetchImpl: async () => { posts++; return Response.json({}); } });
    try {
      const pending = admission.ensure(f.agent);
      await tick();
      let stopping: Promise<void> | undefined;
      if (change === "stop") stopping = admission.dispose();
      else f.configStore.update(config => change === "disconnect" ? { ...config, enabled: false } : { ...config, connectionGeneration: "next" });
      resolve([]);
      await pending; await stopping;
      assert.equal(posts, 0);
      assert.equal(admission.lastError, undefined);
    } finally { await admission.dispose(); f.clean(); }
  }
});

test("disposing local sync observation while ownership is loading prevents its write", async () => {
  const f = fixture();
  f.configStore.update(config => ({ ...config, sessionSyncModes: { local: "synced" } }));
  let resolve!: (response: Response) => void;
  let posts = 0;
  let current = true;
  const sync = new LocalTurnSyncClient({ configStore: f.configStore, resolveReceipt: async () => f.receipt, fetchImpl: async (_url, options) => {
    if (options?.method === "GET") return new Promise<Response>(r => { resolve = r; });
    posts++; return Response.json({ synced: true, syncMode: "synced" });
  } });
  try {
    const pending = sync.syncLocalTurn({ agentId: "agent", dshSessionId: "local", role: "user", content: "retired source" }, () => current);
    await tick(); current = false; resolve(Response.json({ bindings: [] }));
    assert.equal((await pending).synced, false);
    assert.equal(posts, 0);
  } finally { f.clean(); }
});


test("native stream retirement readmits only a live, previously admitted local session", async () => {
  const f = fixture();
  const attached: string[] = [];
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const { dshSessionId: id } = JSON.parse(String(options?.body));
    if (String(url).endsWith("/release")) { f.contexts.delete(id); return Response.json({ attached: false }); }
    attached.push(id); f.ready(id);
    return Response.json({ attached: true, dshSessionId: id });
  } });
  try {
    await admission.ensure(f.agent);
    f.contexts.delete("local");
    await admission.recover("local");
    assert.deepEqual(attached, ["local", "local"]);
    assert.equal(f.contexts.get("local")?.hostSessionOnly, true);
    await admission.recover("local");
    await admission.recover("unknown");
    assert.equal(attached.length, 2, "current and unknown sessions are not reopened");
    f.contexts.delete("local");
    f.agents.length = 0;
    await admission.recover("local");
    f.agents.push(f.agent);
    f.configStore.update(config => ({ ...config, enabled: false }));
    await admission.recover("local");
    assert.equal(attached.length, 2, "host disposal and disconnect prevent recovery");
  } finally { await admission.dispose(); f.clean(); }
});

test("switching to a Loop-managed model admits the session before its first step", async () => {
  const f = fixture();
  const attached: string[] = [];
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const { dshSessionId: id } = JSON.parse(String(options?.body));
    if (String(url).endsWith("/release")) { f.contexts.delete(id); return Response.json({ attached: false }); }
    attached.push(id); f.ready(id);
    return Response.json({ attached: true, dshSessionId: id });
  } });
  try {
    let continued = 0;
    const decision = { kind: "enter", messages: [] };
    const next = async () => { continued++; return decision; };
    // The session was created with another provider, so no admission ran yet.
    await f.emit("agent/pre-step", { agent: f.agent, modelSelection: { provider: "loop-model-abc", model: "deepseek-v4-pro" }, signal: new AbortController().signal }, next);
    assert.deepEqual(attached, ["local"], "a Loop-managed route must install its credential before the step");
    assert.equal(f.contexts.get("local")?.hostSessionOnly, true);
    assert.equal(continued, 1, "the step decision is preserved");
    assert.equal(admission.lastError, undefined);
    // An already-admitted session reuses its credential without another attach.
    await f.emit("agent/pre-step", { agent: f.agent, modelSelection: { provider: "loop-model-abc", model: "deepseek-v4-pro" }, signal: new AbortController().signal }, next);
    assert.deepEqual(attached, ["local"]);
    // Providers that are not Loop-managed never allocate a Loop session.
    f.contexts.delete("local");
    await f.emit("agent/pre-step", { agent: f.agent, modelSelection: { provider: "anthropic", model: "claude" }, signal: new AbortController().signal }, next);
    assert.deepEqual(attached, ["local"], "ordinary providers must not be admitted");
    assert.equal(continued, 3);
  } finally { await admission.dispose(); f.clean(); }
});

test("an auxiliary stream on a Loop-managed model admits the session before the adapter runs", async () => {
  const f = fixture();
  const attached: string[] = [];
  const admission = new LocalSessionAdmission({ ...f, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const { dshSessionId: id } = JSON.parse(String(options?.body));
    if (String(url).endsWith("/release")) { f.contexts.delete(id); return Response.json({ attached: false }); }
    attached.push(id);
    f.contexts.set(id, {
      hostSessionOnly: true, agentId: "agent", loopScopeKey: `agent:host:${id}`,
      loopEnv: { LOOP_DSH_MCP_TOKEN: "session-token" }, baseInstructions: "", developerInstructions: "",
    });
    return Response.json({ attached: true, dshSessionId: id });
  } });
  try {
    const next = () => {
      let seenContext: SessionRuntimeContext | undefined;
      return {
        contextAtNext: () => seenContext,
        iterable: (async function* () {
          seenContext = f.contexts.get("local");
          yield { type: "text-delta", index: 0, text: "ok" };
        })(),
      };
    };
    const run = async (provider: string) => {
      const gate = next();
      const iterable = f.listeners.get("llm/stream")!(
        { provider, model: "deepseek-v4-pro", sessionId: "local", signal: new AbortController().signal },
        () => gate.iterable,
      );
      const chunks = [];
      for await (const chunk of iterable) chunks.push(chunk);
      return { chunks, contextAtNext: gate.contextAtNext() };
    };

    const first = await run("loop-model-abc");
    assert.deepEqual(attached, ["local"], "the title request must install its Loop credential before the adapter");
    assert.equal(first.contextAtNext?.loopEnv.LOOP_DSH_MCP_TOKEN, "session-token");
    assert.deepEqual(first.chunks, [{ type: "text-delta", index: 0, text: "ok" }]);

    // An already-admitted session reuses its credential without another attach.
    await run("loop-model-abc");
    assert.deepEqual(attached, ["local"]);

    // Ordinary providers never allocate a Loop session.
    f.contexts.delete("local");
    await run("anthropic");
    assert.deepEqual(attached, ["local"]);
  } finally { await admission.dispose(); f.clean(); }
});

test("admission waits for the streamed session/open before reporting ready", async () => {
  const f = fixture();
  const admission = new LocalSessionAdmission({ ...f, contextWaitMs: 2_000, resolveReceipt: async () => f.receipt, fetchImpl: async (url, options) => {
    const { dshSessionId: id } = JSON.parse(String(options?.body));
    if (String(url).endsWith("/release")) { f.contexts.delete(id); return Response.json({ attached: false }); }
    // The attach response precedes the streamed session/open.
    setTimeout(() => f.ready(id), 60);
    return Response.json({ attached: true, dshSessionId: id });
  } });
  try {
    await admission.ensure(f.agent);
    assert.equal(f.contexts.get("local")?.hostSessionOnly, true, "ready means the credential is already installed");
    assert.equal(admission.lastError, undefined);
  } finally { await admission.dispose(); f.clean(); }
});

test("an admission that never installs tools is still bounded", async () => {
  const f = fixture();
  const admission = new LocalSessionAdmission({ ...f, contextWaitMs: 120, resolveReceipt: async () => f.receipt, fetchImpl: async url => Response.json({ attached: String(url).endsWith("/attach"), dshSessionId: "local" }) });
  try {
    const started = Date.now();
    await admission.ensure(f.agent);
    assert.ok(Date.now() - started >= 100, "the wait must not spin forever");
    assert.match(admission.lastError!, /Loop tools are unavailable/);
  } finally { await admission.dispose(); f.clean(); }
});
