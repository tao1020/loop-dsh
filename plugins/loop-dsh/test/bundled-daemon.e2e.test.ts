import { writeDaemonBundle } from "./helpers/daemon-bundle.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ConfigStore, DaemonManager, DaemonUpgradeRequired, loopBinaryFilename, sanitizeDaemonEnv } from "../src/index.js";
import { buildTarGz, buildTarZst } from "./helpers/tar.js";

const binary = process.env.LOOP_HEADLESS_BIN ?? "/tmp/loop-headless";

test("in-place upgrade retires only a verified idle private daemon and concurrent hosts converge", {
  skip: !existsSync(binary) ? `Compiled headless binary not found: ${binary}` : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-upgrade-"));
  const store = new ConfigStore(join(root, "profile with spaces"));
  const profileId = store.machineProfileId(store.read());
  const dir = join(root, "package", "daemon");
  mkdirSync(dir, { recursive: true });
  const entries = [{ name: loopBinaryFilename(), content: readFileSync(binary) }];
  const install = (version: string, bytes: Buffer) => {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(dir, "loop.tar.zst"), bytes);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, artifacts: [{
      platform: process.platform, arch: process.arch, version, archive: "loop.tar.zst", sha256,
    }] }));
    return `loop-dsh:${version}:${sha256}`;
  };
  const options = { configStore: store, bundledDaemonDir: dir };
  const previous = new DaemonManager(options), a = new DaemonManager(options), b = new DaemonManager(options);
  try {
    install("2.1.7", buildTarZst(entries));
    const old = await previous.ensureDaemonRunning();
    const next = buildTarZst([{ ...entries[0]!, mode: 0o700 }]);
    const expectedOwner = install("2.1.8", next);
    await assert.rejects(a.inspectRunningDaemon(), DaemonUpgradeRequired);
    const preserved = () => process.kill(old.receipt.pid, 0);
    preserved();
    const guarded = (patch: Record<string, unknown>) => new DaemonManager({ ...options, fetchImpl: async (input, init) => {
      const res = await fetch(input, init);
      return Response.json({ ...await res.json(), ...patch });
    } });
    await assert.rejects(guarded({ pid: process.pid }).ensureDaemonRunning(), /identity/);
    await assert.rejects(guarded({ attached: true }).upgradeDaemon(), DaemonUpgradeRequired);
    await assert.rejects(guarded({ activeStreams: 1 }).ensureDaemonRunning(), DaemonUpgradeRequired);
    writeFileSync(join(dir, "loop.tar.zst"), "broken update");
    await assert.rejects(a.upgradeDaemon(), /SHA-256 mismatch/);
    preserved();
    writeFileSync(join(dir, "loop.tar.zst"), next);
    // Another host can retire the receipt before the old PID has exited.
    // Hold that window open through the final process check in this isolated profile.
    const receipt = join(previous.resolveConfigDir(), "run", "daemon.json");
    let healthChecks = 0;
    const observer = new DaemonManager({ ...options, startupTimeoutMs: 1, fetchImpl: async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).endsWith("/api/health") && ++healthChecks === 2) renameSync(receipt, receipt + ".held");
      return response;
    } });
    try {
      await assert.rejects(observer.ensureDaemonRunning(), /still shutting down/);
      assert.equal(healthChecks, 2);
      preserved();
    } finally {
      if (existsSync(receipt + ".held")) renameSync(receipt + ".held", receipt);
      await observer.stopOwnedDaemon();
    }
    const [started, upgraded] = await Promise.all([a.ensureDaemonRunning(), b.upgradeDaemon()]);
    assert.equal(upgraded.ok, true);
    assert.equal(started.receipt.ownerId, expectedOwner);
    assert.equal((await b.inspectRunningDaemon())?.receipt.instanceId, started.receipt.instanceId);
    assert.notEqual(started.receipt.pid, old.receipt.pid);
    assert.throws(preserved, /ESRCH/);
    assert.equal(store.machineProfileId(store.read()), profileId);
    install("2.1.7", next);
    await assert.rejects(previous.ensureDaemonRunning(), /different plugin daemon/);
    process.kill(started.receipt.pid, 0);
  } finally {
    await Promise.all([previous.stopOwnedDaemon(), a.stopOwnedDaemon(), b.stopOwnedDaemon()]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("same-version repackaged daemon is retired when idle", {
  skip: !existsSync(binary) ? `Compiled headless binary not found: ${binary}` : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-repackage-"));
  const store = new ConfigStore(join(root, "profile"));
  const dir = join(root, "package", "daemon");
  mkdirSync(dir, { recursive: true });
  const entries = [{ name: loopBinaryFilename(), content: readFileSync(binary) }];
  const install = (bytes: Buffer) => {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(dir, "loop.tar.zst"), bytes);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, artifacts: [{
      platform: process.platform, arch: process.arch, version: "2.1.7", archive: "loop.tar.zst", sha256,
    }] }));
    return `loop-dsh:2.1.7:${sha256}`;
  };
  const options = { configStore: store, bundledDaemonDir: dir };
  const previous = new DaemonManager(options), current = new DaemonManager(options);
  try {
    const originalOwner = install(buildTarZst(entries));
    const old = await previous.ensureDaemonRunning();
    assert.equal(old.receipt.ownerId, originalOwner);
    const repackaged = buildTarZst([{ ...entries[0]!, mode: 0o700 }]);
    const expectedOwner = install(repackaged);
    // Same version but different archive fingerprint is an upgrade, not a
    // "different plugin daemon" hard failure.
    await assert.rejects(current.inspectRunningDaemon(), DaemonUpgradeRequired);
    const started = await current.ensureDaemonRunning();
    assert.equal(started.receipt.ownerId, expectedOwner);
    assert.notEqual(started.receipt.pid, old.receipt.pid);
    assert.throws(() => process.kill(old.receipt.pid, 0), /ESRCH/);
    process.kill(started.receipt.pid, 0);
  } finally {
    await Promise.all([previous.stopOwnedDaemon(), current.stopOwnedDaemon()]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("packaged real Daemon starts from an empty home without binary PATH or downloads and is reused", {
  skip: !existsSync(binary) ? `Compiled headless binary not found: ${binary}` : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-bundled-real-"));
  const bundle = join(root, "package", "daemon");
  mkdirSync(bundle, { recursive: true });
  const archive = buildTarGz([{ name: loopBinaryFilename(), content: readFileSync(binary), mode: 0o755 }]);
  writeFileSync(join(bundle, "loop.tar.gz"), archive);
  writeFileSync(join(bundle, "manifest.json"), JSON.stringify({ schemaVersion: 1, artifacts: [{
    platform: process.platform, arch: process.arch, version: "test-real", archive: "loop.tar.gz",
    sha256: createHash("sha256").update(archive).digest("hex"),
  }] }));
  const store = new ConfigStore(join(root, "plugin"));
  const loopHome = join(root, "loop-home");
  store.configure({ loopConfigDir: loopHome, autoDownloadBinary: false });
  const options = { configStore: store, bundledDaemonDir: bundle, env: { ...process.env, PATH: "", LOOP_BINARY_PATH: undefined },
    fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(String(input));
      assert.ok(url.hostname === "127.0.0.1" || url.hostname === "[::1]", "only local Daemon probes are allowed");
      return fetch(input, init);
    }) as typeof fetch };
  const manager = new DaemonManager(options);
  try {
    const first = await manager.ensureDaemonRunning();
    assert.equal(first.reused, false);
    assert.equal(first.binaryPath, manager.bundledBinaryPath());
    assert.equal(first.receipt.pid, first.spawnedPid);
    assert.equal(first.status.attached, false, "no substitute DSH runtime is attached by provisioning");
    assert.equal(first.status.activeStreams, 0);
    // Even an explicitly configured system binary cannot override the bundle.
    store.configure({ loopBinaryPath: join(root, "missing-cli") });
    const reused = await new DaemonManager(options).ensureDaemonRunning();
    assert.equal(reused.reused, true);
    assert.equal(reused.receipt.instanceId, first.receipt.instanceId);
    assert.equal(reused.receipt.pid, first.receipt.pid);
  } finally {
    await manager.stopOwnedDaemon();
    rmSync(root, { recursive: true, force: true });
  }
});

test("two hosts start one packaged daemon while a foreign desktop service remains live", {
  skip: !existsSync(binary) ? `Compiled headless binary not found: ${binary}` : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-coexist-"));
  const foreign = join(root, "desktop"), state = join(root, "dsh");
  const store = new ConfigStore(state);
  const bundle = writeDaemonBundle(root, readFileSync(binary));
  const child = spawn(binary, ["daemon", "--owner-kind", "service"], {
    env: sanitizeDaemonEnv(process.env, foreign), stdio: "ignore",
  });
  const exited = once(child, "exit");
  const options = { configStore: store, bundledDaemonDir: bundle.dir,
    env: { ...process.env, LOOP_CONFIG_DIR: foreign, LOOP_BINARY_PATH: binary } };
  const a = new DaemonManager(options), b = new DaemonManager(options);
  try {
    const file = join(foreign, "run/daemon.json"), end = Date.now() + 20000;
    while (!existsSync(file)) {
      assert.equal(child.exitCode, null); assert.ok(Date.now() < end);
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    const before = readFileSync(file);
    // A bad explicit binary and the ambient Desktop profile are both ignored.
    store.configure({ loopBinaryPath: join(root, "unusable") });
    const [first, second] = await Promise.all([a.ensureDaemonRunning(), b.ensureDaemonRunning()]);
    assert.equal(first.receipt.instanceId, second.receipt.instanceId);
    assert.notEqual(first.receipt.pid, child.pid);
    assert.equal(first.receipt.ownerId, bundle.owner.id);
    assert.deepEqual(readFileSync(a.bundledBinaryPath()), readFileSync(binary));
    assert.deepEqual(readFileSync(file), before);
    const otherBundle = writeDaemonBundle(join(root, "different"), Buffer.from("unusable competing bundle"));
    const conflicting = new DaemonManager({ ...options, bundledDaemonDir: otherBundle.dir });
    await assert.rejects(conflicting.upgradeDaemon(), /different plugin daemon/);
    assert.equal((await a.inspectRunningDaemon())?.receipt.instanceId, first.receipt.instanceId);
    assert.equal(existsSync(conflicting.bundledBinaryPath()), false);
    await Promise.all([a.stopOwnedDaemon(), b.stopOwnedDaemon()]);
    process.kill(child.pid!, 0);
    assert.deepEqual(readFileSync(file), before);
  } finally {
    await Promise.all([a.stopOwnedDaemon(), b.stopOwnedDaemon()]);
    child.kill("SIGTERM"); await exited; rmSync(root, { recursive: true, force: true });
  }
});
