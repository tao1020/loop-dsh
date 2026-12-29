import assert from "node:assert/strict";
import test from "node:test";
import {
  createCordisHostAdapter,
  type CordisLikeContext,
  type DshAgentHandle,
  type DshSessionEvent,
  type SessionTurnRequest,
  type SessionOpenRequest,
  LOOP_RUNTIME_SOURCE_KIND,
} from "../src/runtime-bridge.js";

type Listener = (...args: any[]) => void;
function hostFixture() {
  const listeners = new Map<string, Set<Listener>>();
  const events: DshSessionEvent[] = [];
  const pending: any[] = [];
  const sent: any[] = [];
  const cancellations: any[] = [];
  let idle = Promise.resolve();
  let finishIdle = () => {};
  let flushImpl = async () => true;
  const emit = (type: string, ...args: any[]) => {
    for (const listener of [...listeners.get(type) ?? []]) listener(...args);
  };
  const ctx: CordisLikeContext = {
    on(name, listener) {
      const collection = listeners.get(name) ?? new Set();
      collection.add(listener);
      listeners.set(name, collection);
      return () => { collection.delete(listener); };
    },
    agents: { get: (id) => id === "session-1" ? agent : undefined },
    sessions: { flush: () => flushImpl() },
  };
  const agent: DshAgentHandle = {
    ctx,
    session: { id: "session-1", header: { cwd: "/tmp/work" }, snapshotEvents: () => [...events] },
    inbox: {
      nextTurn: pending, nextStep: [],
      remove(id) {
        const index = pending.findIndex(message => message.id === id);
        if (index < 0) return false;
        pending.splice(index, 1);
        append("agent/inbox/spliced", { target: "next-turn", start: index, removedCount: 1, inserted: [], outcome: "canceled" });
        return true;
      },
      prepend(target, message) {
        pending.unshift(message);
        append("agent/inbox/spliced", { target, start: 0, removedCount: 0, inserted: [message] });
      },
    },
    send(message, target, triggerTurn) {
      sent.push({ message, target, triggerTurn });
      pending.push(message);
      append("agent/inbox/spliced", { target, start: pending.length - 1, removedCount: 0, inserted: [message] });
      idle = new Promise(resolve => { finishIdle = resolve; });
    },
    cancel(cause, options) {
      cancellations.push({ cause, options });
      if (!options?.keepInbox) for (const message of [...pending]) agent.inbox!.remove!(message.id);
      if (sent.length) append("turn/end", { turn: 0, reason: { kind: "aborted", reason: cause } });
      finishIdle();
    },
    whenIdle: () => idle,
  };
  const append = (type: string, data: Record<string, unknown>) => {
    const event = { seq: events.length, time: Date.now(), type, data };
    events.push(event);
    emit("session/event", agent.session, event);
  };
  const claim = () => {
    append("turn/start", { turn: 0 });
    const message = pending.shift();
    append("agent/inbox/spliced", { target: "next-turn", start: 0, removedCount: 1, inserted: [], outcome: "claimed" });
    append("user/message", message);
  };
  return {
    ctx, agent, events, sent, append, claim, emit, cancellations,
    finish: (reason: Record<string, unknown> = { kind: "completed" }) => {
      append("turn/end", { turn: 0, reason });
      emit("agent/status", { agent, status: "idle" });
      finishIdle();
    },
    setFlush: (fn: () => Promise<boolean>) => { flushImpl = fn; },
    activeListeners: () => [...listeners].filter(([event]) => !["agent/created", "agent/disposed"].includes(event)).reduce((n, [, set]) => n + set.size, 0),
    async emitSerial(type: string, ...args: any[]) { for (const listener of [...listeners.get(type) ?? []]) await listener(...args); },
    async preStep(messages: any[]) {
      let next: () => Promise<any> = async () => ({ kind: "enter", messages });
      for (const listener of [...listeners.get("agent/pre-step") ?? []].reverse()) {
        const prior = next;
        next = async () => await listener({ agent, messages, signal: new AbortController().signal }, prior);
      }
      return await next();
    },
  };
}

function turnRequest(overrides: Partial<SessionTurnRequest> = {}): SessionTurnRequest {
  return {
    sessionId: "session-1", agentId: "agent-1", loopScopeKey: "scope-1", clientInputId: "input-1",
    messageId: "dsh-input-1", text: "read the task", interrupt: false,
    signal: new AbortController().signal, loopEnv: { LOOP_EXEC_TOKEN_FILE: "/private/agent-1" },
    baseInstructions: "base", developerInstructions: "developer", onTextDelta() {}, ...overrides,
  };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const openRequest = (overrides: Partial<SessionOpenRequest> = {}): SessionOpenRequest => ({
  sessionId: "session-1", mode: "create", agentId: "agent-1", loopScopeKey: "scope-1", workDir: "/tmp/work",
  loopEnv: {}, baseInstructions: "", developerInstructions: "", ...overrides,
});

test("host-only admission configures tools without changing the model, observing text or waking durable Loop input", async () => {
  const fixture = hostFixture();
  let configured: SessionOpenRequest | undefined;
  let disposed = false;
  let flushed = false;
  const statuses: string[] = [];
  const published: DshSessionEvent[] = [];
  fixture.agent.status = "running";
  fixture.setFlush(async () => { flushed = true; return true; });
  const { adapter } = createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async (_agent, request) => { configured = request; return () => { disposed = true; }; } });
  fixture.agent.send({ id: "old-loop-message", role: "user", content: [{ type: "text", text: "persisted" }], source: { kind: LOOP_RUNTIME_SOURCE_KIND } }, "next-turn", false);
  const priorEvents = fixture.events.length;
  await adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true, provider: "explicit-loop-model", onStatus: status => statuses.push(status), onEvent: event => { published.push(event); return 0; } }));
  assert.equal(configured?.provider, "host-default");
  assert.deepEqual(statuses, ["running"], "admission reports an already busy local host");
  assert.equal(fixture.activeListeners(), 2, "reply admission and status metadata only; no text observer");
  assert.equal(fixture.sent.length, 1);
  assert.equal(fixture.events.length, priorEvents);
  assert.equal(flushed, false);
  fixture.append("assistant/message", { message: { content: [{ type: "text", text: "private local answer" }] } });
  fixture.emit("agent/status", { agent: { session: { id: "other" } }, status: "idle" });
  assert.deepEqual(statuses, ["running"]);
  fixture.emit("agent/status", { agent: fixture.agent, status: "idle" });
  fixture.emit("agent/status", { agent: fixture.agent, status: "running" });
  assert.deepEqual(statuses, ["running", "idle", "running"]);
  assert.deepEqual(published, [], "local activity status must not stream local conversation content");
  await assert.rejects(adapter.runTurn(turnRequest()), /exact authorized source-session reply/);
  await adapter.closeSession!("session-1");
  assert.equal(disposed, true);
  assert.equal(fixture.cancellations.length, 0);
  fixture.emit("agent/status", { agent: fixture.agent, status: "idle" });
  assert.deepEqual(statuses, ["running", "idle", "running"], "closed streams stop observing activity");
  await assert.rejects(adapter.openSession(openRequest({ hostSessionOnly: true })), /already running/);
});

test("an explicitly subscribed reply observes only its accepted original-session turn and cancellation preserves private inbox messages", async () => {
  const fixture = hostFixture();
  const published: DshSessionEvent[] = [];
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async () => () => {} });
  const req = openRequest({ mode: "resume", hostSessionOnly: true, onEvent(event) { published.push(event); return published.length; } });
  try {
    await host.adapter.openSession(req);
    // Old inbound-looking content is not authority to stream this private session.
    fixture.agent.send({ id: "foreign", role: "user", content: [{ type: "text", text: "old identity" }], source: { kind: LOOP_RUNTIME_SOURCE_KIND, clientInputId: "foreign", agentId: "old-agent", loopScopeKey: "old-scope" } }, "next-turn", false);
    await host.adapter.runTurn(turnRequest({ sourceSessionReply: { scopeId: "topic-a", subscriptionGeneration: 1 } }));
    fixture.claim(); fixture.append("assistant/message", { message: { content: [{ type: "text", text: "private continuation" }] } }); fixture.finish();
    assert.equal(published.length, 0);
    fixture.claim();
    fixture.append("agent/inbox/spliced", { target: "next-turn", start: 0, removedCount: 0, inserted: [{ id: "next-private", role: "user", content: "not part of the reply", source: { kind: "user" } }] });
    fixture.append("assistant/message", { message: { content: [{ type: "text", text: "exact topic reply" }] } }); fixture.finish();
    await tick();
    assert.equal(published.filter(event => event.type === "user/message").length, 1);
    assert.match(JSON.stringify(published), /exact topic reply/);
    assert.doesNotMatch(JSON.stringify(published), /old identity|private continuation|not part of the reply/);
    const count = published.length;
    fixture.append("turn/start", { turn: 2 }); fixture.append("user/message", { content: "later private", source: { kind: "user" } }); fixture.finish();
    assert.equal(published.length, count);
    await host.adapter.runTurn(turnRequest({ clientInputId: "callback-2", messageId: "callback-message-2", sourceSessionReply: { scopeId: "topic-a", subscriptionGeneration: 1 } }));
    fixture.agent.send({ id: "private-queued", role: "user", content: [{ type: "text", text: "my next question" }], source: { kind: "user" } }, "next-turn", false);
    await host.adapter.disableSourceSessionReplies!("session-1");
    assert.deepEqual(fixture.agent.inbox!.nextTurn.map(message => message.id), ["private-queued"]);
    assert.equal(fixture.cancellations.length, 0, "a remote cancel cannot cancel a private turn");
  } finally { await host.adapter.closeSession!("session-1"); host.dispose(); }
});

test("durably queued source replies revalidate their generation before surfacing and preserve private messages when rejected", async () => {
  const fixture = hostFixture();
  let valid: boolean | { valid: false; retryable: true } | Error = false;
  const validations: unknown[] = [];
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, {
    configureSession: async () => () => {},
    validateSourceSessionReply: async (_request, inputId, reply) => { validations.push({ inputId, reply }); if (valid instanceof Error) throw valid; return valid; },
  });
  try {
    await host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true }));
    const reply = { scopeId: "topic-a", subscriptionGeneration: 7 };
    await host.adapter.runTurn(turnRequest({ sourceSessionReply: reply }));
    const queued = fixture.agent.inbox!.nextTurn[0];
    assert.deepEqual(queued.source.sourceSessionReply, reply, "subscription identity is persisted with the durable input");
    assert.deepEqual(await fixture.preStep([queued]), { kind: "reject" });
    const privateMessage = { id: "private", source: { kind: "user" }, content: "keep this private" };
    assert.deepEqual(await fixture.preStep([queued, privateMessage]), { kind: "enter", messages: [privateMessage] });
    valid = true;
    assert.deepEqual(await fixture.preStep([queued]), { kind: "enter", messages: [queued] });
    assert.deepEqual(validations[0], { inputId: "input-1", reply });
    fixture.agent.inbox!.remove!(queued.id);
    valid = { valid: false, retryable: true };
    assert.deepEqual(await fixture.preStep([queued]), { kind: "reject" });
    assert.equal(fixture.agent.inbox!.nextTurn[0]?.id, queued.id);
    assert.deepEqual(fixture.agent.inbox!.nextTurn[0]?.source.sourceSessionReply, reply);
    assert.equal(fixture.sent.at(-1)?.triggerTurn, false, "temporary authorization transport failure retains one durable input without a plugin retry loop");
    valid = new Error("daemon response lost");
    assert.deepEqual(await fixture.preStep([queued]), { kind: "reject" });
    assert.equal(fixture.agent.inbox!.nextTurn.filter(message => message.id === queued.id).length, 1, "unknown validation failure retains one copy and never executes");
    valid = true;
    fixture.agent.inbox!.remove!(queued.id);
    assert.deepEqual(await fixture.preStep([queued]), { kind: "enter", messages: [queued] }, "a native retry admits the same input only after fresh authorization");
  } finally { await host.adapter.closeSession!("session-1"); host.dispose(); }
});

test("native resumeQueued wakes one exact durable reply only once and fresh rejection prevents model entry", async () => {
  const fixture = hostFixture();
  let valid: boolean | { valid: false; retryable: true } = { valid: false, retryable: true };
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, {
    configureSession: async () => () => {}, validateSourceSessionReply: async () => valid,
  });
  const reply = { scopeId: "topic-a", subscriptionGeneration: 9 };
  try {
    await host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true }));
    await host.adapter.runTurn(turnRequest({ sourceSessionReply: reply }));
    const message = fixture.agent.inbox!.nextTurn[0];
    fixture.agent.inbox!.remove!(message.id);
    assert.deepEqual(await fixture.preStep([message]), { kind: "reject" });
    const before = fixture.sent.length;
    const resume = turnRequest({ resumeQueued: true, sourceSessionReply: reply });
    await Promise.all([host.adapter.runTurn(resume), host.adapter.runTurn(resume)]);
    assert.equal(fixture.sent.length, before + 1);
    assert.equal(fixture.agent.inbox!.nextTurn.filter(item => item.id === message.id).length, 1);
    await assert.rejects(host.adapter.runTurn({ ...resume, sourceSessionReply: { ...reply, subscriptionGeneration: 10 } }), /different subscription/);
    fixture.agent.inbox!.remove!(message.id);
    valid = false;
    assert.deepEqual(await fixture.preStep([message]), { kind: "reject" });
    assert.equal(fixture.agent.inbox!.nextTurn.length, 0, "revoked inputs are not requeued");
    await assert.rejects(host.adapter.runTurn({ ...resume, clientInputId: "missing" }), /missing subscribed/);
  } finally { await host.adapter.closeSession!("session-1"); host.dispose(); }
});

test("revocation cancels only the exact subscribed input and preserves private or other queued replies", async () => {
  const fixture = hostFixture(); const published: DshSessionEvent[] = [];
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async () => () => {} });
  const reply = { scopeId: "topic-a", subscriptionGeneration: 9 }; const identity = { agentId: "agent-1", loopScopeKey: "scope-1" };
  try {
    await host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true, onEvent: event => { published.push(event); return published.length; } }));
    await host.adapter.runTurn(turnRequest({ sourceSessionReply: reply }));
    await host.adapter.runTurn(turnRequest({ clientInputId: "input-other", messageId: "other", sourceSessionReply: reply }));
    fixture.agent.send({ id: "private", role: "user", content: [{ type: "text", text: "private" }], source: { kind: "user" } }, "next-turn", false);
    assert.equal(await host.adapter.cancelSourceSessionInput!("session-1", "input-1", { ...reply, subscriptionGeneration: 8 }, identity), false);
    assert.equal(fixture.agent.inbox!.nextTurn.length, 3, "old-generation cleanup cannot delete the current reply");
    assert.equal(await host.adapter.cancelSourceSessionInput!("session-1", "input-1", reply, identity), false);
    assert.deepEqual(fixture.agent.inbox!.nextTurn.map(item => item.id), ["other", "private"]);
    assert.equal(fixture.cancellations.length, 0);
    fixture.claim();
    const count = published.length;
    assert.equal(await host.adapter.cancelSourceSessionInput!("session-1", "input-other", reply, identity), true);
    assert.equal(fixture.cancellations.length, 1); assert.deepEqual(fixture.cancellations[0].options, { keepInbox: true });
    assert.deepEqual(fixture.agent.inbox!.nextTurn.map(item => item.id), ["private"]);
    fixture.append("assistant/message", { message: { content: [{ type: "text", text: "late revoked output" }] } });
    assert.equal(published.length, count, "revocation immediately stops this input's observer output");
  } finally { await host.adapter.closeSession!("session-1"); host.dispose(); }
});

test("local subagents reuse exactly their parent's Loop authority and release with that parent", async () => {
  const fixture = hostFixture();
  const installed = new Map<string, SessionOpenRequest>();
  const released: string[] = [];
  const attestations: unknown[] = [];
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async (agent, request) => {
    installed.set(agent.session.id, request);
    return () => { installed.delete(agent.session.id); released.push(agent.session.id); };
  }, updateExecutionTurn: async (request, change) => {
    attestations.push({ serverUrl: request.serverUrl, workspaceId: request.workspaceId, ...change });
    return { executionId: "opaque" };
  } });
  const child = (id: string, parentSession: string): DshAgentHandle => ({ ...fixture.agent, session: { id, header: { cwd: "/tmp/child", parentSession, origin: "subagent" } } });
  try {
    await fixture.emitSerial("agent/created", { agent: child("orphan", "unattached-parent") });
    assert.equal(installed.size, 0, "subagents must never independently bootstrap broader Agent authority");
    await host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true,
      serverUrl: "https://loop.example/prefix", workspaceId: "workspace-parent",
      loopScopeKey: "task-only-parent", loopEnv: { LOOP_DSH_MCP_TOKEN: "same-scoped-token", LOOP_EXEC_TOKEN_FILE: "/private/same-parent-exec" },
    }));
    await fixture.emitSerial("agent/created", { agent: child("child", "session-1") });
    await fixture.emitSerial("agent/created", { agent: child("grandchild", "child") });
    for (const id of ["child", "grandchild"]) {
      const request = installed.get(id)!;
      assert.equal(request.loopScopeKey, "task-only-parent");
      assert.deepEqual(request.loopEnv, installed.get("session-1")!.loopEnv);
      assert.equal(request.provider, "host-default");
      assert.equal(request.onEvent, undefined);
      assert.equal(request.onInputSurfaced, undefined);
    }
    assert.deepEqual(installed.get("child")!.executionAncestors, ["session-1"]);
    assert.deepEqual(installed.get("grandchild")!.executionAncestors, ["session-1", "child"]);
    await installed.get("grandchild")!.updateExecutionTurn!({ dshSessionId: "grandchild", parentDshSessionId: "child", turnId: "1", phase: "start" });
    assert.deepEqual(attestations, [{ serverUrl: "https://loop.example/prefix", workspaceId: "workspace-parent", dshSessionId: "grandchild",
      parentDshSessionId: "child", ancestorDshSessionIds: ["session-1", "child"], turnId: "1", phase: "start" }]);
    await host.adapter.closeSession!("session-1");
    assert.equal(installed.size, 0);
    assert.deepEqual(released, ["grandchild", "child", "session-1"]);
    assert.equal(fixture.cancellations.length, 0);
  } finally { host.dispose(); }
});

test("parent detachment joins an unfinished child tool setup and discards its late capability", async () => {
  const fixture = hostFixture();
  let finish!: () => void;
  let childReleased = false;
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async agent => {
    if (agent.session.id === "child") {
      await new Promise<void>(resolve => { finish = resolve; });
      return () => { childReleased = true; };
    }
    return () => {};
  } });
  try {
    await host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true }));
    const creating = fixture.emitSerial("agent/created", { agent: { ...fixture.agent, session: { id: "child", header: { parentSession: "session-1", origin: "subagent" } } } });
    await tick();
    let closed = false;
    const closing = host.adapter.closeSession!("session-1").then(() => { closed = true; });
    await tick();
    assert.equal(closed, false);
    finish();
    await Promise.all([creating, closing]);
    assert.equal(childReleased, true);
  } finally { host.dispose(); }
});

test("reopening a parent restores live descendants with the new authority without another created event", async () => {
  const fixture = hostFixture();
  const live = new Map<string, DshAgentHandle>([["session-1", fixture.agent]]);
  fixture.ctx.agents = { get: id => live.get(id), list: () => [...live.values()].reverse() };
  const installed = new Map<string, SessionOpenRequest>();
  const released: string[] = [];
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async (agent, request) => {
    assert.equal(installed.has(agent.session.id), false, "old scoped services must be released before replacement");
    installed.set(agent.session.id, request);
    return () => { installed.delete(agent.session.id); released.push(agent.session.id); };
  } });
  const child = (id: string, parentSession: string, origin = "subagent"): DshAgentHandle => ({
    ...fixture.agent, session: { id, header: { cwd: `/tmp/${id}`, parentSession, origin } },
  });
  try {
    await host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true,
      loopScopeKey: "old-private-parent", loopEnv: { LOOP_EXEC_TOKEN_FILE: "/private/old-parent" },
    }));
    for (const agent of [child("child", "session-1"), child("grandchild", "child")]) {
      live.set(agent.session.id, agent);
      await fixture.emitSerial("agent/created", { agent });
    }
    live.set("orphan", child("orphan", "unattached-parent"));
    live.set("side", child("side", "session-1", "side"));
    live.set("side-child", child("side-child", "side"));
    await host.adapter.closeSession!("session-1");
    assert.equal(installed.size, 0);
    assert.deepEqual(released, ["grandchild", "child", "session-1"]);
    // No agent/created event is emitted again: all Agents stayed alive in DSH.
    const replacement = openRequest({ mode: "resume", hostSessionOnly: true,
      loopScopeKey: "replacement-private-parent", loopEnv: { LOOP_EXEC_TOKEN_FILE: "/private/new-parent" },
    });
    await host.adapter.openSession(replacement);
    assert.deepEqual([...installed.keys()].sort(), ["child", "grandchild", "session-1"]);
    for (const id of ["child", "grandchild"]) {
      const inherited = installed.get(id)!;
      assert.equal(inherited.loopScopeKey, replacement.loopScopeKey);
      assert.deepEqual(inherited.loopEnv, replacement.loopEnv);
      assert.equal(inherited.workDir, `/tmp/${id}`);
      assert.equal(inherited.hostSessionOnly, true);
      assert.equal(inherited.provider, "host-default");
      assert.equal(inherited.onEvent, undefined);
      assert.equal(inherited.onInputSurfaced, undefined);
    }
    assert.equal(fixture.activeListeners(), 1, "private local sessions gain only a pre-step reply guard, not transcript observers");
    assert.equal(fixture.sent.length, 0);
    assert.equal(fixture.cancellations.length, 0);
    // Native handoff also replaces the same parent's scope while children live.
    await host.adapter.openSession(openRequest({ mode: "resume", loopScopeKey: "native-task-parent",
      loopEnv: { LOOP_EXEC_TOKEN_FILE: "/private/native-parent" },
    }));
    assert.equal(installed.get("grandchild")?.loopScopeKey, "native-task-parent");
    assert.equal(installed.get("grandchild")?.loopEnv.LOOP_EXEC_TOKEN_FILE, "/private/native-parent");
    await host.adapter.closeSession!("session-1");
    assert.equal(installed.size, 0, "parent revocation releases every recovered descendant");
    assert.equal(fixture.activeListeners(), 0);
  } finally { host.dispose(); }
});

test("parent revocation during descendant recovery waits for and disposes late child capabilities", async () => {
  const fixture = hostFixture();
  const child: DshAgentHandle = { ...fixture.agent, session: { id: "child", header: { cwd: "/tmp/child", parentSession: "session-1", origin: "subagent" } } };
  fixture.ctx.agents = { get: id => id === "session-1" ? fixture.agent : id === "child" ? child : undefined,
    list: () => [child, fixture.agent] };
  const installed = new Set<string>();
  let releaseSetup!: () => void;
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async agent => {
    if (agent.session.id === "child") await new Promise<void>(resolve => { releaseSetup = resolve; });
    installed.add(agent.session.id);
    return () => { installed.delete(agent.session.id); };
  } });
  try {
    const opening = host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true }));
    await tick();
    assert.equal(typeof releaseSetup, "function", "existing unannounced descendants are restored from the public registry");
    let closed = false;
    const closing = host.adapter.closeSession!("session-1").then(() => { closed = true; });
    await tick();
    assert.equal(closed, false);
    releaseSetup();
    await assert.rejects(opening, /authorization was released/);
    await closing;
    assert.equal(installed.size, 0);
    assert.equal(fixture.activeListeners(), 0);
    assert.equal(fixture.sent.length, 0);
    assert.equal(fixture.cancellations.length, 0);
  } finally { host.dispose(); }
});

test("a failed descendant recovery removes partially restored capabilities and can retry cleanly", async () => {
  const fixture = hostFixture();
  const children = ["first", "second"].map(id => ({ ...fixture.agent,
    session: { id, header: { parentSession: "session-1", origin: "subagent" } },
  }));
  fixture.ctx.agents = { get: id => id === "session-1" ? fixture.agent : children.find(c => c.session.id === id),
    list: () => [fixture.agent, ...children] };
  const installed = new Set<string>();
  let fail = true;
  const host = createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async agent => {
    if (agent.session.id === "second" && fail) throw new Error("child MCP unavailable");
    installed.add(agent.session.id);
    return () => { installed.delete(agent.session.id); };
  } });
  try {
    await assert.rejects(host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true })), /child MCP unavailable/);
    assert.equal(installed.size, 0);
    fail = false;
    await host.adapter.openSession(openRequest({ mode: "resume", hostSessionOnly: true }));
    assert.deepEqual([...installed].sort(), ["first", "second", "session-1"]);
    await host.adapter.closeSession!("session-1");
    assert.equal(installed.size, 0);
  } finally { host.dispose(); }
});

test("Busy input is durably queued without waiting for the current model turn and survives resume", async () => {
  const fixture = hostFixture();
  const adapter = fixtureAdapter(fixture);
  await adapter.openSession(openRequest());
  await adapter.runTurn(turnRequest());
  fixture.claim();
  let accepted = false;
  await adapter.runTurn(turnRequest({ clientInputId: "input-2", messageId: "dsh-input-2", text: "follow-up", onAccepted: () => { accepted = true; } }));
  assert.equal(accepted, true);
  assert.equal(fixture.sent.length, 2);
  assert.equal((await adapter.getInputStatus!("session-1", "input-2")).status, "queued");
  fixture.finish();
  await adapter.closeSession!("session-1");
  const restarted = fixtureAdapter(fixture);
  await restarted.openSession(openRequest({ mode: "resume" }));
  assert.equal(fixture.sent.length, 3, "the pending durable input is woken on resume");
  assert.equal(fixture.sent[2].message.id, "dsh-input-2");
  assert.equal(fixture.agent.inbox!.nextTurn.length, 1);
  assert.equal((await restarted.getInputStatus!("session-1", "input-2")).status, "queued");
  await restarted.cancelSession!("session-1", false);
  assert.deepEqual((await restarted.getInputStatus!("session-1", "input-2")).outcome, { kind: "canceled" });
  await restarted.closeSession!("session-1");
});
const fixtureAdapter = (fixture: ReturnType<typeof hostFixture>) => createCordisHostAdapter(fixture.ctx, () => undefined, { configureSession: async () => () => {} }).adapter;

test("Cordis adapter waits for durable acceptance, forwards current DSH streams/tools and preserves failure", async () => {
  const fixture = hostFixture();
  const adapter = fixtureAdapter(fixture);
  const forwarded: DshSessionEvent[] = [];
  let accepted = 0;
  let surfaced = 0;
  let releaseFlush = () => {};
  await adapter.openSession(openRequest({ onInputSurfaced: () => surfaced++, onEvent: event => { forwarded.push(event); return forwarded.length - 1; } }));
  fixture.setFlush(() => new Promise(resolve => { releaseFlush = () => resolve(true); }));
  const ambient = process.env.LOOP_EXEC_TOKEN_FILE;
  const running = adapter.runTurn(turnRequest({
    onAccepted: () => accepted++,
  }));
  await tick();
  assert.equal(accepted, 0);
  assert.equal(surfaced, 0);
  assert.equal(fixture.sent.length, 1);
  assert.equal(fixture.sent[0].message.source.kind, LOOP_RUNTIME_SOURCE_KIND);
  assert.equal(fixture.sent[0].message.source.agentId, "agent-1");
  assert.equal(process.env.LOOP_EXEC_TOKEN_FILE, ambient, "one agent must not replace ambient credentials");
  fixture.setFlush(async () => true);
  releaseFlush();
  await tick();
  assert.equal(accepted, 1);
  fixture.claim();
  await tick();
  assert.equal(surfaced, 1);
  fixture.emit("agent/assistant-stream", { agent: fixture.agent, frame: { type: "chunk", chunk: { type: "text-delta", text: "working" } } });
  fixture.append("tool/call", { turn: 0, step: 0, callId: "call-1", name: "loop_exec", arguments: "{}" });
  fixture.append("tool/result", { turn: 0, step: 0, message: { role: "tool", content: [] } });
  const failure = { kind: "error", error: { code: "RATE_LIMIT", message: "model rejected the request", status: 429 } };
  fixture.finish(failure);
  await running;
  assert.equal(forwarded.filter(event => event.type === "assistant/chunk").length, 1);
  assert.equal(forwarded.filter(event => event.type === "tool/call").length, 1);
  assert.deepEqual(forwarded.at(-1)?.data.reason, failure);
  await adapter.closeSession!("session-1");
  assert.equal(fixture.activeListeners(), 0);
  const reopened = createCordisHostAdapter(fixture.ctx, () => undefined).adapter;
  const status = await reopened.getInputStatus!("session-1", "input-1");
  assert.equal(status.status, "terminal");
  assert.deepEqual(status.outcome, { kind: "turn", reason: failure });
});

test("Cordis adapter uses cancel and whenIdle and never sends pre-aborted input", async () => {
  const fixture = hostFixture();
  const adapter = fixtureAdapter(fixture);
  await adapter.openSession(openRequest());
  const preAborted = new AbortController();
  preAborted.abort(new Error("already cancelled"));
  await assert.rejects(adapter.runTurn(turnRequest({ signal: preAborted.signal })), /already cancelled/);
  assert.equal(fixture.sent.length, 0);
  const abort = new AbortController();
  const running = adapter.runTurn(turnRequest({ signal: abort.signal }));
  await tick();
  fixture.claim();
  await adapter.cancelSession!("session-1", true);
  await running;
  assert.equal(fixture.cancellations.length, 1);
  assert.deepEqual(fixture.cancellations[0], { cause: { kind: "user" }, options: { keepInbox: true } });
  await adapter.closeSession!("session-1");
  assert.equal(fixture.activeListeners(), 0);
});

test("Durable input status distinguishes queued, canceled, and unknown messages after adapter restart", async () => {
  const fixture = hostFixture();
  fixture.agent.send({ id: "message-q", role: "user", content: [{ type: "text", text: "queued" }], source: { kind: LOOP_RUNTIME_SOURCE_KIND, clientInputId: "queued-1" } }, "next-turn", false);
  const adapter = createCordisHostAdapter(fixture.ctx, () => undefined).adapter;
  assert.equal((await adapter.getInputStatus!("session-1", "queued-1")).status, "queued");
  fixture.append("agent/inbox/spliced", { target: "next-turn", start: 0, removedCount: 1, inserted: [], outcome: "canceled" });
  assert.deepEqual(await adapter.getInputStatus!("session-1", "queued-1"), {
    status: "terminal", messageId: "message-q", content: "queued", outcome: { kind: "canceled" },
  });
  assert.deepEqual(await adapter.getInputStatus!("session-1", "unknown"), { status: "absent" });
});

test("Durable input replay cancels uncommitted admissions but preserves requeued and committed inputs", async () => {
  for (const boundary of ["request/context", "step/end", "turn/end"]) {
    const fixture = hostFixture();
    const status = () => fixtureAdapter(fixture).getInputStatus!("session-1", "input-1");
    const message = { id: "message-1", role: "user", content: [{ type: "text", text: "hello" }], source: { kind: LOOP_RUNTIME_SOURCE_KIND, clientInputId: "input-1" } };
    const enqueue = () => fixture.append("agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [message] });
    const claim = () => fixture.append("agent/inbox/spliced", { target: "next-turn", start: 0, removedCount: 1, inserted: [] });
    enqueue();
    fixture.append("turn/start", { turn: 0 });
    claim();
    assert.equal((await status()).status, "queued");
    fixture.append(boundary, { turn: 0 });
    assert.deepEqual((await status()).outcome, { kind: "canceled" }, boundary);
    enqueue();
    fixture.append("turn/start", { turn: 1 });
    claim();
    enqueue();
    fixture.append("step/end", { turn: 1 });
    assert.equal((await status()).status, "queued");
    claim();
    fixture.append("user/message", message);
    fixture.append("request/context", { turn: 1 });
    assert.equal((await status()).status, "surfaced");
    fixture.append("turn/end", { turn: 1, reason: { kind: "completed" } });
    assert.deepEqual((await status()).outcome, { kind: "turn", reason: { kind: "completed" } });
  }
});

test("Session open handles public error results, preserves the exact identity, and forwards cwd and current CLI path", async () => {
  const fixture = hostFixture();
  fixture.ctx.agents = { get: () => undefined };
  let exists = false;
  let created: unknown;
  let configured: unknown;
  let disposalCount = 0;
  let binary = "/isolated/bin/loop-1";
  fixture.ctx.get = (name) => name === "sessionController" ? {
    async resolveAgent() { return exists ? { agent: fixture.agent } : { error: { code: "session/not-found", message: "missing" } }; },
    async create(input: unknown) { created = input; exists = true; return { sessionId: "session-1" }; },
  } : undefined;
  const { adapter } = createCordisHostAdapter(fixture.ctx, () => undefined, {
    resolveLoopBinaryPath: () => binary,
    configureSession: async (_agent, request) => { configured = request; return () => { disposalCount++; }; },
  });
  const request = { sessionId: "session-1", mode: "create", agentId: "agent-1", loopScopeKey: "scope-1", workDir: "/tmp/work", loopEnv: {}, baseInstructions: "literal {{braces}}", developerInstructions: "developer" };
  await adapter.openSession(request);
  assert.deepEqual(created, { sessionId: "session-1", cwd: "/tmp/work" });
  assert.equal((configured as { loopBinaryPath: string }).loopBinaryPath, "/isolated/bin/loop-1");
  binary = "/isolated/bin/loop-2";
  await adapter.openSession({ ...request, mode: "resume" });
  assert.equal(disposalCount, 1);
  assert.equal((configured as { loopBinaryPath: string }).loopBinaryPath, "/isolated/bin/loop-2");
  await adapter.closeSession!("session-1");
  assert.equal(disposalCount, 2);
});

test("Session open does not turn writer-held, missing resumes, or changed identity into a new conversation", async () => {
  for (const [code, mode] of [["session/writer-held", "create"], ["session/not-found", "resume"]]) {
    let creates = 0;
    const ctx: CordisLikeContext = { get: () => ({
      resolveAgent: async () => ({ error: { code, message: code } }),
      create: async () => { creates++; return { sessionId: "unexpected" }; },
    }) };
    const { adapter } = createCordisHostAdapter(ctx, () => undefined, { configureSession: async () => () => {} });
    await assert.rejects(adapter.openSession({ sessionId: "original", mode: mode!, agentId: "a", loopScopeKey: "s", loopEnv: {}, baseInstructions: "", developerInstructions: "" }), new RegExp(code!));
    assert.equal(creates, 0);
  }
  const ctx: CordisLikeContext = { get: () => ({
    resolveAgent: async () => ({ error: { code: "session/not-found" } }),
    create: async () => ({ sessionId: "unexpected" }),
  }) };
  const { adapter } = createCordisHostAdapter(ctx, () => undefined, { configureSession: async () => () => {} });
  await assert.rejects(adapter.openSession({ sessionId: "original", mode: "create", agentId: "a", loopScopeKey: "s", loopEnv: {}, baseInstructions: "", developerInstructions: "" }), /different session/);
});
