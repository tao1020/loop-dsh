import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore } from "../src/config.js";
import { type DaemonReceipt } from "../src/daemon-manager.js";
import { LocalTurnSyncClient, type HostSessionBinding } from "../src/local-turn-sync.js";
import { ConnectionUiController } from "../src/connection-ui.js";
import { LoopDshService } from "../src/service.js";
import { type CordisLikeContext, type DshAgentHandle } from "../src/runtime-bridge.js";

const receipt: DaemonReceipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "test", pid: process.pid, baseUrl: "http://127.0.0.1:12345", controlToken: "test-control" };
const binding = (generation: number): HostSessionBinding => ({ agentId: "agent", dshSessionId: "local", loopScopeKey: "agent:host-session:local", syncMode: "synced", updatedAt: "2026-11-29T00:00:00Z", associationGeneration: generation, confirmedSourceSequence: 20,
  association: { kind: "task", taskId: "task-a", target: "task:task-a", scopeId: "scope-a", title: "Example task" } });
function config(root: string) {
  const store = new ConfigStore(root);
  store.update(current => ({ ...current, enabled: true, connectionGeneration: "connection-a", sessionSyncModes: { local: "synced" }, binding: { serverUrl: "https://loop.example", workspaceId: "workspace", machineId: "machine", machineName: "Machine", agentId: "agent", agentName: "Agent", isSuperAgent: true } }));
  return store;
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("canonical project previews normalize omitted empty channel lists without allowing an incomplete binding", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-project-preview-"));
  let association: Record<string, unknown> = { kind: "project", projectId: "project-canonical" };
  let target = "";
  const client = new LocalTurnSyncClient({ configStore: config(root), resolveReceipt: () => receipt,
    fetchImpl: async () => Response.json({ association, target, scopeId: "", title: "No writable channels" }),
  });
  try {
    const preview = await client.resolveSessionAssociation("local", { kind: "project", projectId: "https://loop.example/w/workspace/projects/project-canonical" });
    assert.deepEqual(preview.linkedChannels, []);
    assert.equal(preview.target, ""); assert.equal(preview.scopeId, "");
    target = "#partial-target";
    await assert.rejects(client.resolveSessionAssociation("local", { kind: "project", projectId: "project-canonical" }), /canonical target/);
    target = "";
    association = { kind: "task", taskId: "missing-scope" };
    await assert.rejects(client.resolveSessionAssociation("local", { kind: "task", taskId: "#T1" }), /canonical target/);
    association = { kind: "project", projectId: "project-canonical", channelId: "missing-scope" };
    await assert.rejects(client.resolveSessionAssociation("local", { kind: "project", projectId: "project-canonical", channelId: "missing-scope" }), /canonical target/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("new private uploads retain sequence zero and the observed owner, and never carry an old owner's event into a new binding", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-private-owner-"));
  const store = config(root);
  store.update(current => ({ ...current, binding: { ...current.binding!, ownerMemberId: "owner-a" } }));
  const uploads: Record<string, unknown>[] = [];
  const client = new LocalTurnSyncClient({ configStore: store, resolveReceipt: () => receipt, fetchImpl: async (_url, options) => {
    if (options?.method === "GET") return Response.json({ bindings: [] });
    uploads.push(JSON.parse(String(options?.body))); return Response.json({ synced: true, syncMode: "synced" });
  } });
  try {
    const input = { agentId: "agent", dshSessionId: "local", role: "user" as const, content: "private message", sourceSequence: 0, expectedOwnerMemberId: "owner-a" };
    await client.syncLocalTurn(input);
    assert.equal(uploads[0]?.sourceSequence, 0);
    assert.equal(uploads[0]?.expectedOwnerMemberId, "owner-a");
    assert.equal(uploads[0]?.target, "dm:@owner-a");
    store.update(current => ({ ...current, binding: { ...current.binding!, ownerMemberId: "owner-b" } }));
    assert.equal((await client.syncLocalTurn(input)).synced, false);
    assert.equal(uploads.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("source sequence and association generation are captured before async upload; changing association never retargets queued events", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-source-fence-"));
  const store = config(root);
  const uploads: Record<string, unknown>[] = [];
  let event!: (session: unknown, event: unknown) => void;
  let finishMutation!: () => void;
  const ctx: CordisLikeContext = { on(name, listener) { if (name === "session/event") event = listener; return () => {}; } };
  const client = new LocalTurnSyncClient({ configStore: store, resolveReceipt: () => receipt, fetchImpl: async (url, options) => {
    assert.equal(new Headers(options?.headers).has("Origin"), false);
    if (options?.method === "GET") return Response.json({ bindings: [binding(1)] });
    if (String(url).endsWith("/bindings/association")) {
      await new Promise<void>(resolve => { finishMutation = resolve; });
      return Response.json({ binding: binding(2) });
    }
    uploads.push(JSON.parse(String(options?.body)));
    return Response.json({ synced: true, syncMode: "synced" });
  } });
  const detach = client.attachCordisSessionListener(ctx, () => false);
  const emit = (seq: number, text: string, source = "user") => event({ id: "local" }, { type: "user/message", seq, data: { id: `id-${seq}`, source: { kind: source }, content: text } });
  try {
    await client.listBindings("agent");
    emit(11, "old generation");
    const mutation = client.setSessionAssociation({ dshSessionId: "local", expectedGeneration: 1, confirmedSourceSequence: 11, association: { kind: "task", taskId: "task-a" } });
    await tick();
    emit(12, "during mutation");
    finishMutation(); await mutation;
    emit(21, "new generation");
    await tick(); await tick();
    assert.deepEqual(uploads.map(row => [row.sourceSequence, row.associationGeneration]), [[11, 1], [12, 0], [21, 2]]);
    assert.deepEqual(uploads.map(row => row.clientMessageId), ["id-11", "id-12", "id-21"]);
    emit(22, "Loop inbound", "loop-runtime");
    event({ id: "local" }, { type: "assistant/message", seq: 23, data: { message: { content: "Loop reply" } } });
    store.update(current => ({ ...current, sessionSyncModes: { local: "local_only" } }));
    emit(24, "private only");
    await tick(); assert.equal(uploads.length, 3);
    await assert.rejects(client.setSessionAssociation({ dshSessionId: "local", expectedGeneration: 2, confirmedSourceSequence: 24, association: { kind: "task", taskId: "task-b" } }), /local-only/);
  } finally { detach(); rmSync(root, { recursive: true, force: true }); }
});

test("a stale list response and a changed owner connection cannot restore an old association generation", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-association-race-"));
  const store = config(root);
  let finishList!: () => void;
  let firstList = true;
  let event!: (session: unknown, event: unknown) => void;
  const uploads: Record<string, unknown>[] = [];
  const client = new LocalTurnSyncClient({ configStore: store, resolveReceipt: () => receipt, fetchImpl: async (url, options) => {
    if (options?.method === "GET") {
      if (firstList) { firstList = false; await new Promise<void>(resolve => { finishList = resolve; }); return Response.json({ bindings: [binding(1)] }); }
      return Response.json({ bindings: [binding(2)] });
    }
    if (String(url).endsWith("/bindings/association")) return Response.json({ binding: binding(2) });
    uploads.push(JSON.parse(String(options?.body))); return Response.json({ synced: true, syncMode: "synced" });
  } });
  const detach = client.attachCordisSessionListener({ on(_name, listener) { event = listener; return () => {}; } }, () => false);
  try {
    const stale = client.listBindings("agent"); await tick();
    await client.setSessionAssociation({ dshSessionId: "local", expectedGeneration: 1, confirmedSourceSequence: 20, association: { kind: "task", taskId: "task-a" } });
    finishList(); await stale;
    event({ id: "local" }, { type: "user/message", seq: 21, data: { content: "new", source: { kind: "user" } } }); await tick();
    assert.equal(uploads[0]?.associationGeneration, 2);
    store.update(current => ({ ...current, connectionGeneration: "different-owner-login" }));
    event({ id: "local" }, { type: "user/message", seq: 22, data: { content: "new identity", source: { kind: "user" } } }); await tick();
    assert.equal(uploads[1]?.associationGeneration, 0);
  } finally { detach(); rmSync(root, { recursive: true, force: true }); }
});

test("Settings association is owner-confirmed, derives its watermark from the public session and discards browser identity overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-association-ui-"));
  const store = config(root);
  const ctx: CordisLikeContext = { get: name => name === "sessionTitle" ? { get: () => ({ title: "My current task" }) } : undefined,
    agents: { get: id => id === "local" ? agent : undefined, list: () => [agent] } };
  const agent: DshAgentHandle = { ctx, session: { id: "local", seq: 43, header: { cwd: root, parentSession: "fork-source", origin: "side" } }, send() {}, cancel() {}, async whenIdle() {} };
  const service = new LoopDshService({ stateDir: root, cordisContext: ctx });
  const calls: Record<string, unknown>[] = [];
  const previews: unknown[] = [];
  service.localTurnSync.setSessionAssociation = async input => { calls.push(input); return binding(1); };
  service.localTurnSync.listBindings = async () => [binding(1)];
  service.localTurnSync.resolveSessionAssociation = async (sessionId, selection) => {
    previews.push({ sessionId, selection });
    return { kind: "project", projectId: "project-canonical", title: "Release project", linkedChannels: [{ id: "channel-a", title: "Delivery", target: "#delivery" }] };
  };
  const controller = new ConnectionUiController(service);
  const input = { dshSessionId: "local", expectedGeneration: 0, confirmedSourceSequence: 0, agentId: "other-agent", ownerMemberId: "other-owner", association: { kind: "task", taskId: "task-a", target: "channel:attacker" } };
  try {
    assert.equal((await controller.handle("session-association", { ...input, confirmFutureOnly: true }, { principal: { kind: "agent" } })).ok, false);
    assert.equal((await controller.handle("session-association", input, { principal: { kind: "owner" } })).ok, false);
    assert.equal(calls.length, 0);
    assert.equal((await controller.handle("session-association", { ...input, confirmFutureOnly: true }, { principal: { kind: "owner" } })).ok, true);
    assert.deepEqual(calls, [{ dshSessionId: "local", expectedGeneration: 0, confirmedSourceSequence: 42, association: { kind: "task", taskId: "task-a" } }]);
    assert.equal((await controller.handle("session-association", { ...input, association: { kind: "project", projectId: "project-a" }, confirmFutureOnly: true }, { principal: { kind: "owner" } })).ok, false);
    assert.equal(store.read().binding?.agentId, "agent");
    assert.equal((await service.listLocalSessions())[0]?.title, "My current task", "public title service identifies forks without reading private transcript");
    const preview = await controller.handle("session-association-resolve", { dshSessionId: "local", association: { kind: "project", projectId: "https://loop.example/w/workspace/projects/project-a", target: "untrusted" } }, { principal: { kind: "owner" } });
    assert.equal(preview.ok, true);
    assert.deepEqual(previews, [{ sessionId: "local", selection: { kind: "project", projectId: "https://loop.example/w/workspace/projects/project-a" } }]);
    assert.equal(calls.length, 1, "a project preview with a channel picker is not an association mutation");
  } finally { await controller.dispose(); await service.dispose(); rmSync(root, { recursive: true, force: true }); }
});

test("Settings offers only current local roots and drops a list resolved after the owner changed", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-session-selection-"));
  const store = config(root);
  const ctx: CordisLikeContext = { agents: { list: () => agents } };
  const agents: DshAgentHandle[] = ["local", "native", "foreign", "new"].map(id => ({ ctx,
    session: { id, seq: 1, header: { cwd: root } }, send() {}, cancel() {}, async whenIdle() {} }));
  const service = new LoopDshService({ stateDir: root, cordisContext: ctx });
  const bindings = [binding(1), { ...binding(1), dshSessionId: "native", loopScopeKey: "agent:conv:scope:thread:one" },
    { ...binding(1), agentId: "another-agent", dshSessionId: "foreign", loopScopeKey: "another-agent:host-session:foreign" }];
  service.localTurnSync.listBindings = async () => bindings;
  try {
    assert.deepEqual((await service.listLocalSessions()).map(row => row.dshSessionId), ["local", "new"]);
    let finish!: () => void;
    service.localTurnSync.listBindings = async () => { await new Promise<void>(resolve => { finish = resolve; }); return bindings; };
    const pending = service.listLocalSessions();
    store.update(current => ({ ...current, binding: { ...current.binding!, ownerMemberId: "new-owner" } }));
    finish();
    assert.deepEqual(await pending, [], "a stale settings response cannot select sessions under a different owner");
  } finally { await service.dispose(); rmSync(root, { recursive: true, force: true }); }
});
