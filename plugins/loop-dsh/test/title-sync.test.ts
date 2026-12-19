import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/config.js";
import { LocalTurnSyncClient, type HostSessionBinding } from "../src/local-turn-sync.js";
import type { DaemonReceipt } from "../src/daemon-manager.js";

const receipt: DaemonReceipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "test", pid: process.pid, baseUrl: "http://127.0.0.1:12345", controlToken: "test" };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("late title events coalesce without sending a turn, retain scope ID and honor privacy", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-title-"));
  const configStore = new ConfigStore(root);
  configStore.update(c => ({ ...c, sessionSyncModes: { local: "synced" }, binding: { serverUrl: "https://loop.example", workspaceId: "ws", machineId: "mac", machineName: "Mac", agentId: "agent", agentName: "Agent", ownerMemberId: "owner", isSuperAgent: true } }));
  const listeners = new Map<string, (...args: any[]) => void>();
  const sent: Array<{ title: string; sourceSequence: number; scopeId: string }> = [];
  let binding: HostSessionBinding = { agentId: "agent", dshSessionId: "local", loopScopeKey: "agent:host-session:local", syncMode: "synced", updatedAt: "", scopeId: "thread-stable", conversationOpeningId: "opening" };
  let release: (() => void) | undefined;
  const client = new LocalTurnSyncClient({ configStore, resolveReceipt: () => receipt, fetchImpl: async (url, options) => {
    if (options?.method === "GET") return Response.json({ bindings: [binding] });
    assert.match(String(url), /\/sessions\/title$/);
    const input = JSON.parse(String(options?.body));
    sent.push(input);
    if (sent.length === 1) await new Promise<void>(resolve => { release = resolve; });
    return Response.json({ synced: true });
  } });
  const dispose = client.attachCordisSessionListener({ on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); } }, () => false);
  const title = (value: string, seq: number) => listeners.get("session/event")!({ id: "local" }, { type: "session/title", seq, data: { title: value, source: { kind: "provider" } } });
  try {
    title("Generated", 10);
    for (let i = 0; i < 50 && !release; i++) await wait(5);
    assert.ok(release);
    title("Intermediate", 11); title("Final", 12); release();
    for (let i = 0; i < 150 && sent.length < 2; i++) await wait(10);
    assert.deepEqual(sent.map(x => [x.title,x.sourceSequence,x.scopeId]), [["Generated",10,"thread-stable"],["Final",12,"thread-stable"]]);
    configStore.update(c => ({ ...c, sessionSyncModes: { local: "local_only" } }));
    title("Private", 13); await wait(25); assert.equal(sent.length,2);
    configStore.update(c => ({ ...c, sessionSyncModes: { local: "synced" } }));
    binding = { ...binding, loopScopeKey: "native-inbound", conversationOpeningId: undefined };
    title("Inbound", 14); await wait(25); assert.equal(sent.length,2);
    for (const [idx, openingId] of ["loop:root-msg-1", "loop:", "loop:channel:chn_dsh6"].entries()) {
      binding = {
        agentId: "agent",
        dshSessionId: "local",
        loopScopeKey: "sk1:YWdlbnQ::bG9jYWw:aG9zdA",
        syncMode: "synced",
        updatedAt: "",
        scopeId: "scope-" + idx,
        conversationOpeningId: openingId,
      };
      title("Loop-originated " + idx, 15 + idx);
      await wait(25);
      assert.equal(sent.length, 2, `Loop-originated ${openingId} must not POST /sessions/title`);
      assert.equal(client.lastSyncError, undefined);
    }
    binding = {
      agentId: "agent",
      dshSessionId: "local",
      loopScopeKey: "agent:host-session:local",
      syncMode: "synced",
      syncServerUrl: "https://other.loop.example",
      syncWorkspaceId: "ws",
      syncOwnerMemberId: "owner",
      updatedAt: "",
      scopeId: "thread-other-server",
      conversationOpeningId: "opening-other",
    };
    title("Other server", 20);
    await wait(25);
    assert.equal(sent.length, 2, "sessions bound to another server must not POST /sessions/title");
    assert.equal(client.lastSyncError, undefined);
  } finally { release?.(); dispose(); rmSync(root,{ recursive:true,force:true }); }
});

test("a loaded durable title recovers after reconnect and waits for the canonical conversation", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-title-recovery-"));
  const configStore = new ConfigStore(root);
  configStore.update(c => ({ ...c, sessionSyncModes: { local: "synced" }, binding: { serverUrl: "https://loop.example", workspaceId: "ws", machineId: "mac", machineName: "Mac", agentId: "agent", agentName: "Agent", ownerMemberId: "owner", isSuperAgent: true } }));
  let ready = false, attempts = 0, sends = 0;
  const client = new LocalTurnSyncClient({ configStore, resolveReceipt: () => receipt, fetchImpl: async (_url, options) => {
    if (options?.method === "GET") return Response.json({ bindings: ready ? [{ agentId: "agent", dshSessionId: "local", scopeId: "thread", conversationOpeningId: "opening", loopScopeKey: "agent:host-session:local" }] : [] });
    attempts++;
    if (attempts === 1) return new Response("temporarily unavailable", { status: 503 });
    assert.equal(JSON.parse(String(options?.body)).sourceSequence, 42); sends++;
    return Response.json({ synced: true });
  }});
  const dispose = client.attachCordisSessionListener({ on: () => () => {}, agents: { list: () => [{ session: { id: "local" } }] } as any, get: () => ({ get: () => ({ title: "Durable optimized title", eventSeq: 42 }) }) }, () => false);
  try {
    await wait(30); assert.equal(attempts, 0);
    ready = true;
    for (let i=0; i<900 && sends===0; i++) await wait(10);
    assert.equal(attempts, 2); assert.equal(sends, 1);
    client.reconcileSessionTitles();
    for (let i=0; i<100 && sends<2; i++) await wait(10);
    assert.equal(sends, 2);
    assert.equal(client.lastSyncError, undefined);
  } finally { dispose(); rmSync(root, { recursive:true, force:true }); }
});

test("terminal 4xx title sync rejections degrade gracefully without poisoning sync or connection status", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-title-4xx-"));
  const configStore = new ConfigStore(root);
  configStore.update(c => ({ ...c, sessionSyncModes: { local: "synced" }, binding: { serverUrl: "https://loop.example", workspaceId: "ws", machineId: "mac", machineName: "Mac", agentId: "agent", agentName: "Agent", ownerMemberId: "owner", isSuperAgent: true } }));
  const listeners = new Map<string, (...args: any[]) => void>();
  const warnings: string[] = [];
  let statusToReturn = 403;
  let posts = 0;
  const binding: HostSessionBinding = {
    agentId: "agent", dshSessionId: "local", loopScopeKey: "agent:host-session:local",
    syncMode: "synced", updatedAt: "", scopeId: "thread-archived", conversationOpeningId: "dsh-msg-1",
  };
  const client = new LocalTurnSyncClient({
    configStore,
    resolveReceipt: () => receipt,
    onError: error => warnings.push(error.message),
    fetchImpl: async (_url, options) => {
      if (options?.method === "GET") return Response.json({ bindings: [binding] });
      posts++;
      return new Response("rejected", { status: statusToReturn });
    },
  });
  const dispose = client.attachCordisSessionListener({ on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); } }, () => false);
  const title = (value: string, seq: number) => listeners.get("session/event")!({ id: "local" }, { type: "session/title", seq, data: { title: value, source: { kind: "provider" } } });
  try {
    for (const [index, status] of ([403, 404, 400] as const).entries()) {
      statusToReturn = status;
      title(`Title ${status}`, index + 1);
      for (let i = 0; i < 100 && posts < index + 1; i++) await wait(5);
      await wait(25);
      assert.equal(posts, index + 1, `HTTP ${status} title rejection must not retry`);
      assert.equal(client.lastSyncError, undefined, `HTTP ${status} title rejection must not set lastSyncError`);
    }
    assert.equal(warnings.length, 3);
    assert.match(warnings[0]!, /HTTP 403/);
    assert.match(warnings[1]!, /HTTP 404/);
    assert.match(warnings[2]!, /HTTP 400/);
  } finally { dispose(); rmSync(root, { recursive: true, force: true }); }
});
