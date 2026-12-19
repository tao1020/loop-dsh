import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { publicLoopDshConfig } from "../src/config.js";
import plugin, { ConfigStore, ConnectionUiController, type LoginAndBootstrapOptions, LoopDshService } from "../src/index.js";

test("plugin loads in real Cordis without optional sessionController or profileContext injection", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-cordis-load-"));
  const ctx = new Context();
  try {
    new ConfigStore(join(root, "loop-dsh")).update(config => ({ ...config, enabled: false }));
    ctx.provide("agents", {});
    ctx.provide("sessions", {});
    ctx.provide("systemPrompt", {});
    ctx.provide("profileContext", { home: root });
    await ctx.plugin(plugin as unknown as Parameters<Context["plugin"]>[0], { stateDir: join(root, "loop-dsh") });
    const service = ctx.get("loopDsh") as LoopDshService | undefined;
    assert.ok(service, "plugin must reach ACTIVE and publish its service");
    assert.equal(service.configStore.stateDir, join(root, "loop-dsh"));
    assert.equal(service.runtimeBridge.isConnected, false);
  } finally { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); }
});

test("connection UI refuses non-owner peers and joins repeated sign-in clicks", async () => {
  let attempts = 0;
  let cancelled = false;
  let disconnected = false;
  const service = {
    async getStatus() { return { config: { enabled: true, sessionSyncModes: {} }, daemonRunning: false, daemonReceipt: null, bridgeStatus: null, bridgeConnected: false }; },
    configure() {}, async ensureConnected() {},
    async disconnect() { disconnected = true; },
    async loginAndBootstrap(options: LoginAndBootstrapOptions) {
      attempts++;
      await options.onAuthorizeUrl?.("https://loop.example/oauth/authorize?state=public-state");
      await new Promise((_resolve, reject) => options.signal?.addEventListener("abort", () => { cancelled = true; reject(new Error("cancelled")); }, { once: true }));
    },
  } as unknown as ConstructorParameters<typeof ConnectionUiController>[0];
  const controller = new ConnectionUiController(service);
  const owner = { principal: { kind: "owner" } };
  try {
    const denied = await controller.handle("login", {}, { principal: { kind: "agent" } });
    assert.equal(denied.ok, false);
    assert.equal(attempts, 0);
    const [first, duplicate] = await Promise.all([controller.handle("login", {}, owner), controller.handle("login", {}, owner)]);
    assert.equal(first.ok, true);
    assert.deepEqual(duplicate, first);
    assert.equal(attempts, 1);
    assert.equal((await controller.handle("login", { serverUrl: "https://different.example" }, owner)).ok, false);
    assert.equal((await controller.handle("login-with-token", { accessToken: "private" }, owner)).ok, false);
    assert.equal(attempts, 1);
    const changedServer = await controller.handle("configure", { serverUrl: "https://different.example" }, owner);
    assert.equal(changedServer.ok, false);
    const cancel = await controller.handle("cancel-login", {}, owner);
    assert.equal(cancel.ok, true);
    assert.equal(cancelled, true);
    await controller.handle("disconnect", {}, owner);
    assert.equal(disconnected, true);
    assert.equal((await controller.handle("configure", { serverUrl: 42 }, owner)).ok, false);
  } finally { await controller.dispose(); }
});

test("connection UI surfaces OAuth failures and stops active authorization on unload", async () => {
  const owner = { principal: { kind: "owner" } };
  const service = {
    async getStatus() { return { config: { sessionSyncModes: {} } }; },
    async loginAndBootstrap() { throw new Error("OAuth registration failed (503)"); },
  } as unknown as ConstructorParameters<typeof ConnectionUiController>[0];
  const controller = new ConnectionUiController(service);
  const failed = await controller.handle("login", {}, owner);
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.match(failed.error.message, /503/);
  const state = await controller.handle("status", {}, owner);
  assert.equal(state.ok, true);
  if (state.ok) assert.equal((state.value as { login: { phase: string } }).login.phase, "error");
  await controller.dispose();
  assert.equal((await controller.handle("status", {}, owner)).ok, false);
});

test("native daemon upgrades are owner-only and report connection failures instead of false success", async () => {
  const order: string[] = [];
  let compatible = false;
  const service = {
    async upgradeDaemon() { order.push("native-upgrade"); },
    async ensureConnected() { order.push("reconnect"); if (!compatible) throw new Error("Daemon upgrade is not ready"); },
    async getStatus() { return { config: { sessionSyncModes: {} }, bridgeConnected: compatible }; },
  } as unknown as ConstructorParameters<typeof ConnectionUiController>[0];
  const controller = new ConnectionUiController(service);
  try {
    assert.equal((await controller.handle("upgrade-daemon", {}, { principal: { kind: "agent" } })).ok, false);
    assert.deepEqual(order, []);
    assert.equal((await controller.handle("upgrade-daemon", {}, { principal: { kind: "owner" } })).ok, false);
    compatible = true;
    assert.equal((await controller.handle("upgrade-daemon", {}, { principal: { kind: "owner" } })).ok, true);
    assert.deepEqual(order, ["native-upgrade", "reconnect", "native-upgrade", "reconnect"]);
  } finally { await controller.dispose(); }
});

test("connection mutations reject overlapping requests from other tabs without blocking login cancellation", async () => {
  const owner = { principal: { kind: "owner" } };
  let releaseConnect!: () => void;
  let releaseDisconnect!: () => void;
  let loginCalls = 0;
  let configured = false;
  const service = {
    async getStatus() { return { config: { sessionSyncModes: {} } }; },
    configure() { configured = true; },
    async ensureConnected() { await new Promise<void>(resolve => { releaseConnect = resolve; }); },
    async disconnect() { await new Promise<void>(resolve => { releaseDisconnect = resolve; }); },
    async loginAndBootstrap(options: LoginAndBootstrapOptions) {
      loginCalls++;
      await options.onAuthorizeUrl?.("https://loop.example/authorize");
      await new Promise<void>((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
    },
  } as unknown as ConstructorParameters<typeof ConnectionUiController>[0];
  const controller = new ConnectionUiController(service);
  try {
    const connecting = controller.handle("connect", {}, owner);
    assert.equal((await controller.handle("configure", { serverUrl: "https://other.example" }, owner)).ok, false);
    assert.equal(configured, false);
    assert.equal((await controller.handle("login", {}, owner)).ok, false);
    assert.equal(loginCalls, 0);
    releaseConnect();
    assert.equal((await connecting).ok, true);

    assert.equal((await controller.handle("login", {}, owner)).ok, true);
    assert.equal((await controller.handle("connect", {}, owner)).ok, false);
    assert.equal((await controller.handle("cancel-login", {}, owner)).ok, true);
    const disconnecting = controller.handle("disconnect", {}, owner);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal((await controller.handle("login", {}, owner)).ok, false);
    assert.equal((await controller.handle("configure", { serverUrl: "https://other.example" }, owner)).ok, false);
    releaseDisconnect();
    assert.equal((await disconnecting).ok, true);
    assert.equal(loginCalls, 1);
  } finally { releaseConnect?.(); releaseDisconnect?.(); await controller.dispose(); }
});

test("a second tab can cancel login while the authorization URL is still being prepared", async () => {
  const owner = { principal: { kind: "owner" } };
  const service = {
    async getStatus() { return { config: { sessionSyncModes: {} } }; },
    async loginAndBootstrap(options: LoginAndBootstrapOptions) {
      await new Promise<void>((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new Error("cancelled before URL")), { once: true }));
    },
  } as unknown as ConstructorParameters<typeof ConnectionUiController>[0];
  const controller = new ConnectionUiController(service);
  try {
    const login = controller.handle("login", {}, owner);
    const cancel = await controller.handle("cancel-login", {}, owner);
    assert.equal(cancel.ok, true);
    assert.equal((await login).ok, false);
    if (cancel.ok) assert.equal((cancel.value as { login: { phase: string } }).login.phase, "cancelled");
  } finally { await controller.dispose(); }
});

test("status redacts page tickets and only the active owner binding may request a handoff", () => {
  const config = {
    schemaVersion: 3 as const, enabled: true, autoDownloadBinary: false, sessionSyncModes: {},
    oauth: { clientId: "client", grantId: "grant", pageUserId: "person", pageSessionTicket: "private-ticket", pageTicketExpiresAt: Date.now() + 120_000, refreshToken: "private-refresh" },
    binding: { serverUrl: "https://loop.example", workspaceId: "work", agentId: "agent", machineId: "machine", machineName: "host", agentName: "assistant", isSuperAgent: false },
  };
  const visible = JSON.stringify(publicLoopDshConfig(config));
  assert.ok(!visible.includes("private-ticket") && !visible.includes("private-refresh"));
  const service = { configStore: { read: () => config } } as unknown as LoopDshService;
  const read = (server: string, grant: string) => LoopDshService.prototype.pageSession.call(service, server, grant);
  assert.throws(() => read("https://other.example", "grant"));
  assert.throws(() => read(config.binding.serverUrl, "old-grant"));
  assert.equal(read(config.binding.serverUrl, "grant").ticket, "private-ticket");
  config.oauth.pageTicketExpiresAt = 0;
  assert.equal(read(config.binding.serverUrl, "grant").ticket, undefined);
  config.enabled = false;
  assert.throws(() => read(config.binding.serverUrl, "grant"));
});

test("token RPC requires the owner, rejects blank and overlapping logins, and returns safe snapshots", async () => {
  const owner = { principal: { kind: "owner" } };
  const accessToken = "loop_at_private-test";
  let calls = 0;
  let release!: () => void;
  let fail = false;
  const service = {
    async getStatus() { return { config: { sessionSyncModes: {} } }; },
    async loginAndBootstrap(options: LoginAndBootstrapOptions) {
      calls++;
      assert.equal(options.accessToken, accessToken);
      assert.equal(options.loopServerUrl, "https://loop.example");
      assert.equal(options.openBrowser, false);
      assert.equal(options.requestPageSession, false);
      if (fail) throw new Error("Rejected " + accessToken);
      await new Promise<void>(resolve => { release = resolve; });
    },
  } as unknown as ConstructorParameters<typeof ConnectionUiController>[0];
  const controller = new ConnectionUiController(service);
  const payload = { serverUrl: "https://loop.example", accessToken: " " + accessToken + " " };
  const status = () => controller.handle("status", {}, owner);
  try {
    const denied = await controller.handle("login-with-token", payload, { principal: { kind: "agent" } });
    assert.ok(!denied.ok && denied.error.code === "loop-dsh/forbidden");
    for (const invalid of [" ", undefined, 123]) {
      assert.equal((await controller.handle("login-with-token", { accessToken: invalid }, owner)).ok, false);
    }
    assert.equal(calls, 0);
    const pending = controller.handle("login-with-token", payload, owner);
    assert.match(JSON.stringify(await status()), /"phase":"connecting"/);
    assert.equal((await controller.handle("login-with-token", payload, owner)).ok, false);
    assert.equal((await controller.handle("login", {}, owner)).ok, false);
    assert.equal(calls, 1);
    release();
    const completed = await pending;
    assert.ok(completed.ok);
    assert.match(JSON.stringify(completed.value), /"phase":"connected"/);
    assert.ok(!JSON.stringify(completed).includes(accessToken));
    fail = true;
    const failed = await controller.handle("login-with-token", payload, owner);
    assert.equal(failed.ok, false);
    assert.ok(!JSON.stringify(failed).includes(accessToken));
    const snapshot = await status();
    assert.ok(snapshot.ok);
    assert.deepEqual((snapshot.value as { login: unknown }).login, { phase: "error", error: "tokenLoginFailed" });
    assert.ok(!JSON.stringify(snapshot).includes(accessToken));
  } finally { release?.(); await controller.dispose(); }
});

test("a pending token login is cancellable from another tab and on disconnect or disposal", async () => {
  const owner = { principal: { kind: "owner" } };
  let disconnected = false;
  const controller = new ConnectionUiController({
    async getStatus() { return { config: { sessionSyncModes: {} } }; },
    async disconnect() { disconnected = true; },
    async loginAndBootstrap(options: LoginAndBootstrapOptions) {
      await new Promise<void>((_resolve, reject) =>
        options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true }));
    },
  } as unknown as ConstructorParameters<typeof ConnectionUiController>[0]);
  for (const action of ["cancel-login", "disconnect", "dispose"]) {
    const pending = controller.handle("login-with-token", { accessToken: "private" }, owner);
    if (action === "dispose") await controller.dispose();
    else assert.ok((await controller.handle(action, {}, owner)).ok);
    const cancelled = await pending;
    assert.ok(cancelled.ok);
    assert.match(JSON.stringify(cancelled.value), /"phase":"cancelled"/);
    assert.equal(disconnected, action !== "cancel-login");
  }
});

test("session sync state is readable for the composer switch and defaults to local only", async () => {
  const modes = new Map<string, "synced" | "local_only">();
  const controller = new ConnectionUiController({
    getSessionSyncMode(id: string) { return modes.get(id) ?? "local_only"; },
    async setSessionSyncMode(id: string, mode: "synced" | "local_only") { modes.set(id, mode); return null; },
  } as unknown as ConstructorParameters<typeof ConnectionUiController>[0]);
  const owner = { principal: { kind: "owner" } };
  try {
    const initial = await controller.handle("session-sync-state", { dshSessionId: "session-a" }, owner);
    assert.equal(initial.ok, true);
    assert.deepEqual(initial.value, { syncMode: "local_only" });
    const enabled = await controller.handle("session-sync-mode", { dshSessionId: "session-a", syncMode: "synced" }, owner);
    assert.equal(enabled.ok, true);
    const updated = await controller.handle("session-sync-state", { dshSessionId: "session-a" }, owner);
    assert.equal(updated.ok, true);
    assert.deepEqual(updated.value, { syncMode: "synced" });
    assert.equal((await controller.handle("session-sync-state", { dshSessionId: "" }, owner)).ok, false);
    assert.equal((await controller.handle("session-sync-state", { dshSessionId: "session-a" }, { principal: { kind: "agent" } })).ok, false);
  } finally {
    await controller.dispose();
  }
});
