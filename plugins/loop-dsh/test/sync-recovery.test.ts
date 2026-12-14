import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/config.js";
import { LocalTurnSyncClient } from "../src/local-turn-sync.js";
import { DaemonDrainingError, DaemonUpgradeRequired, type DaemonReceipt } from "../src/daemon-manager.js";

const receipt: DaemonReceipt = { schemaVersion: 1, desktopApiVersion: 2, instanceId: "test", pid: process.pid, baseUrl: "http://127.0.0.1:12345", controlToken: "test" };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

for (const outage of ["http", "live-unavailable", "upgrade", "absent"] as const) {
test(`a prolonged ${outage} daemon outage retains input order and message IDs, exposes waiting state, and recovers`, async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-sync-recovery-"));
  const configStore = new ConfigStore(root);
  configStore.update(config => ({ ...config, sessionSyncModes: { local: "synced" }, binding: { serverUrl: "https://loop.example", workspaceId: "workspace", machineId: "machine", machineName: "Machine", agentId: "agent", agentName: "Agent", isSuperAgent: true } }));
  let listener!: (...args: unknown[]) => void;
  let unavailable = true;
  const attempts: string[] = [], accepted: string[] = [], errors: Error[] = [];
  let discoveryAttempts = 0;
  const client = new LocalTurnSyncClient({ configStore, resolveReceipt: () => {
    discoveryAttempts++;
    if (unavailable && outage === "live-unavailable") throw new DaemonDrainingError(receipt);
    if (unavailable && outage === "upgrade") throw new DaemonUpgradeRequired(receipt, "a".repeat(64));
    if (unavailable && outage === "absent") return null;
    return receipt;
  }, retryDelaysMs: [2], onError: error => errors.push(error), fetchImpl: async (_url, options) => {
    if (options?.method === "GET") return Response.json({ bindings: [] });
    const { clientMessageId } = JSON.parse(String(options?.body));
    attempts.push(clientMessageId);
    if (unavailable) return Response.json({ error: "temporarily unavailable" }, { status: 503 });
    accepted.push(clientMessageId);
    return Response.json({ synced: false, queued: true, syncMode: "synced" }, { status: 202 });
  } });
  const dispose = client.attachCordisSessionListener({ on: (_event, callback) => { listener = callback; return () => {}; } }, () => false);
  const user = (id: string) => listener({ id: "local" }, { type: "user/message", data: { id, content: id, source: { kind: "user" } } });
  try {
    user("first"); user("second");
    const outageAttempts = () => outage === "http" ? attempts.length : discoveryAttempts;
    for (let i = 0; i < 100 && outageAttempts() < 8; i++) await wait(5);
    assert.ok(outageAttempts() >= 8, "the former six-attempt cutoff must not drop the first message");
    if (outage !== "http") assert.equal(attempts.length, 0, "discovery failures must not upload before recovery");
    assert.ok(attempts.every(id => id === "first"));
    assert.match(client.lastSyncError!, /retry automatically/);
    assert.equal(errors.length, 1, "surface a waiting state without logging every retry");
    unavailable = false;
    for (let i = 0; i < 100 && accepted.length < 2; i++) await wait(5);
    assert.deepEqual(accepted, ["first", "second"]);
    assert.equal(client.lastSyncError, undefined);
    unavailable = true; user("private");
    for (let i = 0; i < 100 && !client.lastSyncError; i++) await wait(5);
    configStore.update(config => ({ ...config, sessionSyncModes: { local: "local_only" } }));
    assert.equal(client.lastSyncError, undefined);
    unavailable = false;
    await wait(20);
    assert.deepEqual(accepted, ["first", "second"], "privacy changes cancel retained retries");
  } finally { dispose(); rmSync(root, { recursive: true, force: true }); }
});
}
