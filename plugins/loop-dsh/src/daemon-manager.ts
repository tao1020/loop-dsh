import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, posix, resolve } from "node:path";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

import {
  type ConfigStore,
  type LoopDaemonArtifact,
  type LoopDshConfig,
} from "./config.js";
import { extractMember, extractMemberSync, platformFingerprint, validateBundledDaemonManifest } from "./daemon-bundle.js";

export { type BundledDaemonManifest, validateBundledDaemonManifest } from "./daemon-bundle.js";

const execFileAsync = promisify(execFile);

const STRIPPED_ENV_PREFIXES = [
  "LOOP_EXEC_",
  "LOOP_AGENT_",
  "LOOP_MCP_",
  "LOOP_HARNESS_",
];

export interface DaemonReceipt {
  schemaVersion: number;
  desktopApiVersion: number;
  instanceId: string;
  pid: number;
  baseUrl: string;
  controlToken: string;
  ownerId?: string;
  processStartedAt?: string;
}

export interface HostRuntimeBridgeStatus {
  attached: boolean;
  daemonCapabilities?: string[];
  protocolVersion?: number;
  hostVersion?: string;
  dshHome?: string;
  capabilities?: string[];
  activeStreams: number;
  attachedAt?: string;
  localTurnSync?: { pending: number; failed: number; lastError?: string };
  serverConnection?: { serverUrl?: string; workspaceId?: string; state: "connected" | "connecting" | "disconnected" | "revoked" | "unknown" };
}

export const REQUIRED_DAEMON_CAPABILITIES = ["host-session-admission", "durable-local-turns", "local-execution-epochs", "machine-connect-recovery", "source-session-routing", "host-resource-catalog", "host-conversation-mapping", "host-model-selection"] as const;
const supportsHostRuntime = (capabilities: unknown): boolean => Array.isArray(capabilities) &&
  REQUIRED_DAEMON_CAPABILITIES.every(capability => capabilities.includes(capability));

/** A responding daemon must never be mistaken for an absent daemon. */
export class DaemonCompatibilityError extends Error {
  constructor(readonly receipt: DaemonReceipt) {
    super("The bundled Loop Daemon does not support this plugin. Install a matching Loop for DSH package, then reconnect.");
    this.name = "DaemonCompatibilityError";
  }
}

export class DaemonDrainingError extends Error {
  constructor(readonly receipt: DaemonReceipt) {
    super("Loop Daemon is temporarily unavailable or finishing shutdown; waiting for an available instance");
    this.name = "DaemonDrainingError";
  }
}

export class DaemonUpgradeRequired extends DaemonCompatibilityError {
  constructor(receipt: DaemonReceipt, readonly previousChecksum: string) {
    super(receipt);
    this.name = "DaemonUpgradeRequired";
    this.message = "The running Loop for DSH daemon does not match this plugin's bundled build. Close other DSH hosts using this profile to let the plugin update it.";
  }
}

function sameDaemonReceipt(current: DaemonReceipt | null, expected: DaemonReceipt): boolean {
  return current !== null && current.instanceId === expected.instanceId && current.pid === expected.pid &&
    current.processStartedAt === expected.processStartedAt && current.ownerId === expected.ownerId &&
    current.controlToken === expected.controlToken && current.baseUrl === expected.baseUrl;
}

function isReceiptProcessAlive(receipt: DaemonReceipt): boolean {
  try { process.kill(receipt.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export interface EnsureDaemonResult {
  receipt: DaemonReceipt;
  status: HostRuntimeBridgeStatus;
  reused: boolean;
  binaryPath?: string;
  spawnedPid?: number;
}

export interface DaemonOperationOptions {
  signal?: AbortSignal;
  assertCurrent?: () => void;
}

function assertOperationCurrent(options: DaemonOperationOptions): void {
  options.signal?.throwIfAborted();
  options.assertCurrent?.();
}

/** Never send a daemon control token to a hostname, remote address or redirected URL. */
export function normalizeDaemonBaseUrl(raw: string): string {
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "http:" || url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && url.pathname !== "") ||
      !((isIP(host) === 4 && host.startsWith("127.")) || host === "::1")) {
    throw new Error("Daemon receipt must use a numeric loopback HTTP origin");
  }
  return url.origin;
}

export function loopBinaryFilename(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "loop.exe" : "loop";
}

/**
 * Strips agent-session environment variables (such as LOOP_EXEC_BASE_URL and
 * LOOP_EXEC_TOKEN_FILE) so spawned `loop` CLI invocations execute as host-level
 * commands instead of inside an ExecRuntimeSession sandbox.
 */
export function sanitizeDaemonEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  loopConfigDir?: string,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (upper === "LOOP_BINARY_PATH" || (loopConfigDir && upper === "LOOP_CONFIG_DIR") || STRIPPED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      continue;
    }
    clean[key] = value;
  }
  if (loopConfigDir && loopConfigDir.trim() !== "") {
    clean.LOOP_CONFIG_DIR = resolve(loopConfigDir.trim());
  }
  return clean;
}

export function resolveReceiptPath(configDir: string): string {
  return join(resolve(configDir), "run", "daemon.json");
}

export function readDaemonReceipt(configDir: string): DaemonReceipt | null {
  const receiptPath = resolveReceiptPath(configDir);
  if (!existsSync(receiptPath)) {
    return null;
  }
  try {
    const raw = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
    const baseUrlRaw =
      typeof raw.baseURL === "string"
        ? raw.baseURL
        : typeof raw.baseUrl === "string"
          ? raw.baseUrl
          : typeof raw.base_url === "string" ? raw.base_url : "";
    const controlTokenRaw = raw.controlToken ?? raw.control_token;
    const instanceIdRaw = raw.instanceId ?? raw.instance_id;
    const controlToken = typeof controlTokenRaw === "string" ? controlTokenRaw.trim() : "";
    const instanceId = typeof instanceIdRaw === "string" ? instanceIdRaw.trim() : "";
    const pid = typeof raw.pid === "number" ? raw.pid : 0;
    const schemaVersion = typeof raw.schemaVersion === "number" ? raw.schemaVersion : 1;
    const desktopApiVersion = typeof raw.desktopApiVersion === "number" ? raw.desktopApiVersion : 2;
    if (!baseUrlRaw || !controlToken || !instanceId || !Number.isInteger(pid) || pid <= 0 || schemaVersion !== 1 || desktopApiVersion !== 2) {
      return null;
    }
    const owner = raw.owner as { kind?: string; id?: string; pid?: number; processStartedAt?: string } | undefined;
    return {
      schemaVersion,
      desktopApiVersion,
      instanceId,
      pid,
      ...(owner?.kind === "cli" && owner.pid === pid && typeof owner.id === "string"
        ? { ownerId: owner.id } : {}),
      ...(typeof raw.processStartedAt === "string" && raw.processStartedAt === owner?.processStartedAt
        ? { processStartedAt: raw.processStartedAt } : {}),
      baseUrl: normalizeDaemonBaseUrl(baseUrlRaw),
      controlToken,
    };
  } catch {
    return null;
  }
}

// Old packages have no shutdown RPC for CLI owners. Verify the private executable
// and its exact launch arguments before contacting a previous bundle.
async function matchesPluginProcess(configDir: string, receipt: DaemonReceipt, checksum: string): Promise<boolean> {
  if (!receipt.processStartedAt || !Number.isFinite(Date.parse(receipt.processStartedAt)) || receipt.pid === process.pid) return false;
  const path = join(resolve(configDir), "bin", checksum, loopBinaryFilename());
  const args = `daemon --owner-kind cli --owner-id ${receipt.ownerId}`;
  try {
    if (!lstatSync(path).isFile() || !lstatSync(dirname(path)).isDirectory() ||
        !lstatSync(join(configDir, "bin")).isDirectory()) return false;
    if (process.platform === "linux") {
      const proc = `/proc/${receipt.pid}`;
      return realpathSync(proc + "/exe") === realpathSync(path) &&
        readFileSync(proc + "/cmdline", "utf8") === [path, ...args.split(" "), ""].join("\0");
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/bin/ps", ["-ww", "-p", String(receipt.pid), "-o", "command="], { timeout: 3000 });
      return stdout.trim() === `${path} ${args}`;
    }
    if (process.platform === "win32") {
      const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const { stdout } = await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
        `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter 'ProcessId=${receipt.pid}' | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress`,
      ], { timeout: 5000, windowsHide: true });
      const info = JSON.parse(stdout);
      return info.ExecutablePath?.toLowerCase() === path.toLowerCase() &&
        [`${path} ${args}`, `"${path}" ${args}`].includes(info.CommandLine);
    }
  } catch { /* An exited or unverifiable process cannot be signalled. */ }
  return false;
}

export async function probeDaemonStatus(
  receipt: DaemonReceipt,
  fetchImpl: typeof fetch = fetch,
): Promise<HostRuntimeBridgeStatus | null> {
  const readStatus = (path: string) => fetchImpl(normalizeDaemonBaseUrl(receipt.baseUrl) + path, {
    method: "GET", redirect: "error",
    headers: { "X-Loop-Control-Token": receipt.controlToken, Accept: "application/json" },
    signal: AbortSignal.timeout(3_000),
  });
  let response: Response;
  try {
    response = await readStatus("/api/local/v1/runtimes/deepseek-harness/status");
  } catch {
    return null;
  }
  if (response.status === 401) {
    // Older daemons can answer unknown /api/local paths with their generic 401.
    // Only an authenticated legacy status response identifies an upgrade candidate.
    const legacy = await readStatus("/api/internal/runtimes/deepseek-harness/status").catch(() => undefined);
    const status = legacy?.ok ? await legacy.json().catch(() => undefined) : undefined;
    if (typeof status?.attached === "boolean" && Number.isInteger(status.activeStreams)) {
      throw new DaemonCompatibilityError(receipt);
    }
  }
  if (response.status === 429 || response.status >= 500) throw new DaemonDrainingError(receipt);
  if (response.status === 404) throw new DaemonCompatibilityError(receipt);
  if (!response.ok) throw new Error(`The running Loop Daemon rejected discovery (HTTP ${response.status}); check its local authorization and reconnect`);
  let status: HostRuntimeBridgeStatus;
  try { status = await response.json() as HostRuntimeBridgeStatus; }
  catch { throw new DaemonCompatibilityError(receipt); }
  if (!status || typeof status.attached !== "boolean" || !Number.isInteger(status.activeStreams) ||
      !supportsHostRuntime(status.daemonCapabilities)) {
    throw new DaemonCompatibilityError(receipt);
  }
  // Native health already exposes the exact instance and shutdown boundary.
  // A runtime/status response can remain available during graceful drain.
  let health: { instanceId?: string; draining?: boolean };
  try {
    const response = await fetchImpl(`${normalizeDaemonBaseUrl(receipt.baseUrl)}/api/health`, {
      method: "GET", redirect: "error",
      headers: { "X-Loop-Control-Token": receipt.controlToken, Accept: "application/json" },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error("Daemon health is unavailable");
    health = await response.json() as typeof health;
  } catch { throw new DaemonDrainingError(receipt); }
  if (!health || (health.instanceId && health.instanceId !== receipt.instanceId)) {
    throw new Error("Loop Daemon identity changed during discovery; reconnect to discover the current instance");
  }
  if (health.draining) throw new DaemonDrainingError(receipt);
  return status;
}

function parseExpectedSha256(raw: string): string {
  const token = raw.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error(`Invalid SHA-256 checksum metadata: "${raw}"`);
  }
  return token;
}

/** Compare native release versions; unknown development labels are never downgraded. */
export function compareDaemonVersions(left: string, right: string): number | null {
  const parse = (value: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i++) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]) ? 1 : -1;
  }
  if (!a[4] || !b[4]) return a[4] === b[4] ? 0 : a[4] ? -1 : 1;
  const ap = a[4].split("."), bp = b[4].split(".");
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    if (ap[i] === bp[i]) continue;
    if (ap[i] === undefined || bp[i] === undefined) return ap[i] === undefined ? -1 : 1;
    const an = /^\d+$/.test(ap[i]!), bn = /^\d+$/.test(bp[i]!);
    if (an && bn) return Number(ap[i]) > Number(bp[i]) ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return ap[i]! > bp[i]! ? 1 : -1;
  }
  return 0;
}

function parseTarOctal(field: Buffer): number {
  const text = field.toString("ascii").replace(/\0.*$/, "").trim();
  if (text === "") {
    return 0;
  }
  const value = Number.parseInt(text, 8);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid tar header octal value: "${text}"`);
  }
  return value;
}

function decompressDaemonArchive(archiveBytes: Buffer): Buffer {
  if (
    archiveBytes.length >= 4 &&
    archiveBytes[0] === 0x28 &&
    archiveBytes[1] === 0xb5 &&
    archiveBytes[2] === 0x2f &&
    archiveBytes[3] === 0xfd
  ) {
    return zstdDecompressSync(archiveBytes);
  }
  if (archiveBytes.length >= 2 && archiveBytes[0] === 0x1f && archiveBytes[1] === 0x8b) {
    return gunzipSync(archiveBytes);
  }
  throw new Error("Unsupported daemon archive format (expected .tar.zst or .tar.gz)");
}

/**
 * Extracts `loop` (or `loop.exe`) from a `.tar.zst` or `.tar.gz` archive in pure
 * Node.js without shelling out to system `tar`, preventing path traversal and symlink attacks.
 */
export function extractLoopBinaryFromArchive(
  archiveBytes: Buffer,
  expectedBinaryName: string = loopBinaryFilename(),
): Buffer {
  const tarBytes = decompressDaemonArchive(archiveBytes);
  let offset = 0;
  let pendingLongName: string | null = null;
  let pendingPaxPath: string | null = null;

  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    offset += 512;

    if (header.every((byte) => byte === 0)) {
      break;
    }

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const size = parseTarOctal(header.subarray(124, 136));
    const typeFlag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);

    const dataStart = offset;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBytes.length) {
      throw new Error("Truncated tar archive while extracting headless loop binary");
    }
    const payload = tarBytes.subarray(dataStart, dataEnd);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === "L") {
      pendingLongName = payload.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "x") {
      const paxText = payload.toString("utf8");
      for (const line of paxText.split("\n")) {
        const spaceIdx = line.indexOf(" ");
        if (spaceIdx > 0) {
          const kv = line.slice(spaceIdx + 1);
          if (kv.startsWith("path=")) {
            pendingPaxPath = kv.slice("path=".length);
          }
        }
      }
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }

    const entryPath = (
      pendingPaxPath ??
      pendingLongName ??
      (prefix ? `${prefix}/${rawName}` : rawName)
    ).replaceAll("\\", "/");
    pendingLongName = null;
    pendingPaxPath = null;

    const cleanName = posix.normalize(entryPath).replace(/^(\.\/+)+/, "");
    if (cleanName.startsWith("../") || cleanName === "..") {
      throw new Error(`Unsafe relative path in daemon archive: ${entryPath}`);
    }
    const baseName = posix.basename(cleanName);
    if (baseName !== expectedBinaryName) {
      continue;
    }
    if (typeFlag !== "0") {
      throw new Error(`Daemon binary entry "${entryPath}" must be a regular file (got type "${typeFlag}")`);
    }
    return Buffer.from(payload);
  }

  throw new Error(`Archive did not contain expected binary "${expectedBinaryName}"`);
}

/** Backward-compatible alias accepting both `.tar.zst` and `.tar.gz` archives. */
export const extractLoopBinaryFromTarGz = extractLoopBinaryFromArchive;

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) {
    return false;
  }
  try {
    accessSync(
      filePath,
      process.platform === "win32" ? fsConstants.R_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

export function findLoopBinaryOnPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const binName = loopBinaryFilename(platform);
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const segment of pathVar.split(delimiter)) {
    const trimmed = segment.trim();
    if (!trimmed) {
      continue;
    }
    const candidate = join(trimmed, binName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function downloadAndInstallHeadlessBinary(
  artifact: LoopDaemonArtifact,
  configDir: string,
  options: {
    fetchImpl?: typeof fetch;
    platform?: NodeJS.Platform;
    signal?: AbortSignal;
    beforeInstall?: () => void;
  } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const platform = options.platform ?? process.platform;
  const expectedSha256 = parseExpectedSha256(artifact.sha256);
  const response = await fetchImpl(artifact.archiveUrl, {
    method: "GET",
    signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(options.signal ? [options.signal] : [])]),
  });
  if (!response.ok) {
    throw new Error(`Failed to download headless loop archive (${response.status}) from ${artifact.archiveUrl}`);
  }
  const archiveBytes = Buffer.from(await response.arrayBuffer());
  options.signal?.throwIfAborted();
  options.beforeInstall?.();
  return installHeadlessArchive(archiveBytes, expectedSha256, configDir, platform);
}

function readBundledArchive(bundleDir: string, platform: NodeJS.Platform, arch: string) {
  const manifestPath = join(bundleDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    const packagePath = join(dirname(bundleDir), "package.json");
    const requiresBundle = existsSync(packagePath) && JSON.parse(readFileSync(packagePath, "utf8")).loopDaemonBundle === 1;
    if (requiresBundle || existsSync(bundleDir)) throw new Error("Bundled Loop Daemon manifest is missing; reinstall the plugin package");
    return null;
  }
  if (!lstatSync(manifestPath).isFile()) throw new Error("Bundled daemon manifest must be a regular file");
  const manifest = validateBundledDaemonManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
  const artifact = manifest.artifacts.find((entry) => entry.platform === platform && entry.arch === arch);
  if (!artifact) {
    throw new Error(
      `This plugin package has no bundled Loop Daemon for ${platform}/${arch}; install loop-dsh-${platform}-${arch}.tgz or the universal loop-dsh.tgz`,
    );
  }
  const archivePath = join(bundleDir, artifact.archive);
  if (!existsSync(archivePath) || !lstatSync(archivePath).isFile()) throw new Error("Bundled Loop Daemon archive is missing or is not a regular file; reinstall the plugin package");
  const bytes = readFileSync(archivePath);
  verifyArchive(bytes, artifact.sha256);
  return { artifact, bytes };
}

/** Returns null only for development/source packages that carry no daemon bundle. */
export function installBundledHeadlessBinary(
  bundleDir: string,
  configDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const bundle = readBundledArchive(bundleDir, platform, arch);
  if (!bundle) return null;
  const { artifact, bytes } = bundle;
  const binary = artifact.member ? extractMemberSync(bytes, artifact.member)
    : extractLoopBinaryFromArchive(bytes, loopBinaryFilename(platform));
  return installExecutable(binary, configDir, platform, platformFingerprint(artifact));
}

function verifyArchive(archiveBytes: Buffer, checksum: string): void {
  const expectedSha256 = parseExpectedSha256(checksum);
  const actualSha256 = createHash("sha256").update(archiveBytes).digest("hex").toLowerCase();
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `Headless loop binary SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
    );
  }
}

function installHeadlessArchive(bytes: Buffer, checksum: string, configDir: string, platform: NodeJS.Platform): string {
  verifyArchive(bytes, checksum);
  return installExecutable(extractLoopBinaryFromArchive(bytes, loopBinaryFilename(platform)), configDir, platform);
}

function installExecutable(binaryBytes: Buffer, configDir: string, platform: NodeJS.Platform, fingerprint?: string): string {
  const binaryName = loopBinaryFilename(platform);
  const base = join(resolve(configDir), "bin");
  const binDir = fingerprint ? join(base, fingerprint) : base;
  for (const dir of new Set([base, binDir])) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error("Private Loop binary directory must be a directory");
  }
  const targetPath = join(binDir, binaryName);
  // Avoid replacing an identical executable held open by another host on Windows.
  if (existsSync(targetPath) && lstatSync(targetPath).isFile() && isExecutableFile(targetPath) &&
      readFileSync(targetPath).equals(binaryBytes)) return targetPath;
  const tempPath = join(binDir, `.${binaryName}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, binaryBytes, { mode: 0o755 });
    if (platform !== "win32") {
      chmodSync(tempPath, 0o755);
    }
    try {
      renameSync(tempPath, targetPath);
    } catch (error) {
      // Windows may have already mapped the winning concurrent installation.
      if (!existsSync(targetPath) || !lstatSync(targetPath).isFile() || !readFileSync(targetPath).equals(binaryBytes)) throw error;
      unlinkSync(tempPath);
    }
  } catch (err) {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure.
      }
    }
    throw err;
  }
  return targetPath;
}

export interface DaemonManagerOptions {
  configStore: ConfigStore;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  startupTimeoutMs?: number;
  reconnectGraceMs?: number;
  bundledDaemonDir?: string;
}

export class DaemonManager {
  private readonly configStore: ConfigStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly startupTimeoutMs: number;
  private readonly reconnectGraceMs: number;
  private readonly bundledDaemonDir: string;
  private spawnedProcess: ChildProcess | null = null;
  private starting: Promise<EnsureDaemonResult> | null = null;
  private upgrading: Promise<{ ok: true; stdout: string; stderr: string }> | null = null;
  private observedDaemon?: { configDir: string; unavailableSince?: number };

  constructor(options: DaemonManagerOptions) {
    this.configStore = options.configStore;
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.reconnectGraceMs = options.reconnectGraceMs ?? 3_000;
    this.bundledDaemonDir = options.bundledDaemonDir ?? fileURLToPath(new URL("../daemon/", import.meta.url));
  }

  resolveConfigDir(config: LoopDshConfig = this.configStore.read()): string {
    return this.configStore.daemonDir(config);
  }

  private guardOperation(config: LoopDshConfig, options: DaemonOperationOptions) {
    const cancelled = new AbortController();
    const signal = AbortSignal.any([cancelled.signal, ...(options.signal ? [options.signal] : [])]);
    const configDir = this.resolveConfigDir(config);
    const assertCurrent = () => {
      signal.throwIfAborted();
      options.assertCurrent?.();
      const current = this.configStore.read();
      if (current.connectionGeneration !== config.connectionGeneration || current.loopServerUrl !== config.loopServerUrl ||
          current.loopBinaryPath !== config.loopBinaryPath || this.resolveConfigDir(current) !== configDir) {
        throw new Error("Loop connection operation cancelled because its configuration changed");
      }
    };
    const changed = () => { try { assertCurrent(); } catch (error) { cancelled.abort(error); } };
    watchFile(this.configStore.configPath, { persistent: false, interval: 50 }, changed);
    return { signal, assertCurrent, dispose: () => unwatchFile(this.configStore.configPath, changed) };
  }

  async inspectRunningDaemon(
    config: LoopDshConfig = this.configStore.read(),
  ): Promise<{ receipt: DaemonReceipt; status: HostRuntimeBridgeStatus } | null> {
    const configDir = this.resolveConfigDir(config);
    const receipt = readDaemonReceipt(configDir);
    return receipt && this.inspectReceipt(configDir, receipt, true);
  }

  private async inspectReceipt(configDir: string, receipt: DaemonReceipt, retryReplacement: boolean):
    Promise<{ receipt: DaemonReceipt; status: HostRuntimeBridgeStatus } | null> {
    if (receipt.ownerId !== this.bundleOwnerId()) {
      if (!isReceiptProcessAlive(receipt)) return null;
      if (receipt.ownerId?.startsWith("loop-dsh:")) {
        const previous = /^loop-dsh:([^:]+):([0-9a-f]{64})$/.exec(receipt.ownerId);
        if (previous) {
          const comparison = compareDaemonVersions(previous[1]!, this.bundleArtifact().version);
          const repackaged = comparison === 0 && previous[2]! !== platformFingerprint(this.bundleArtifact());
          if (comparison === -1 || repackaged) {
            throw new DaemonUpgradeRequired(receipt, previous[2]!);
          }
        }
        throw new Error("A different plugin daemon is active. Update this DSH host to the same plugin package as the other hosts using this profile.");
      }
      throw new Error("Another process owns the private DSH daemon directory. Select an unused private directory in loop-dsh configure.");
    }
    // Status and health can straddle a native restart. Discard both stale successes
    // and stale failures. Recheck ownership before contacting the replacement.
    const result = await probeDaemonStatus(receipt, this.fetchImpl).then(
      status => ({ status }), (error: unknown) => ({ error }),
    );
    const current = readDaemonReceipt(configDir);
    if (!sameDaemonReceipt(current, receipt)) {
      if (current && retryReplacement) return this.inspectReceipt(configDir, current, false);
      throw new DaemonDrainingError(receipt);
    }
    if ("error" in result) throw result.error;
    const { status } = result;
    if (!status) {
      // Graceful shutdown closes the listener before deleting its receipt.
      // A closed port is not permission to compete with that live owner.
      if (isReceiptProcessAlive(receipt)) throw new DaemonDrainingError(receipt);
      return null;
    }
    this.observedDaemon = { configDir };
    return { receipt, status };
  }

  private bundleArtifact() {
    const manifestPath = join(this.bundledDaemonDir, "manifest.json");
    if (!existsSync(manifestPath)) throw new Error("Bundled Loop Daemon manifest is missing; reinstall the plugin package");
    const manifest = validateBundledDaemonManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
    const artifact = manifest.artifacts.find(item => item.platform === process.platform && item.arch === process.arch);
    if (!artifact) throw new Error(`No bundled Loop Daemon for ${process.platform}/${process.arch}; install the matching plugin package`);
    return artifact;
  }

  private bundleOwnerId(): string {
    const artifact = this.bundleArtifact();
    return `loop-dsh:${artifact.version}:${platformFingerprint(artifact)}`;
  }

  bundledBinaryPath(): string {
    return join(this.resolveConfigDir(), "bin", platformFingerprint(this.bundleArtifact()), loopBinaryFilename());
  }

  async ensureBinary(
    config: LoopDshConfig = this.configStore.read(),
    _artifactHint?: LoopDaemonArtifact,
    operation: DaemonOperationOptions = {},
  ): Promise<string> {
    assertOperationCurrent(operation);
    const configDir = this.resolveConfigDir(config);
    const bundle = readBundledArchive(this.bundledDaemonDir, process.platform, process.arch);
    if (!bundle) throw new Error("Bundled Loop Daemon is missing; reinstall the plugin package");
    const { artifact, bytes } = bundle;
    const binary = artifact.member ? await extractMember(bytes, artifact.member)
      : extractLoopBinaryFromArchive(bytes, loopBinaryFilename());
    assertOperationCurrent(operation);
    return installExecutable(binary, configDir, process.platform, platformFingerprint(artifact));
  }

  async ensureDaemonRunning(artifactHint?: LoopDaemonArtifact, operation: DaemonOperationOptions = {}): Promise<EnsureDaemonResult> {
    // An update owned by this manager controls the restart. Recovery joins it
    // instead of competing for the native daemon's single-instance lock.
    if (this.upgrading) await this.upgrading.catch(() => {});
    assertOperationCurrent(operation);
    if (!this.starting) {
      this.starting = this.startDaemon(artifactHint, operation).finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  private async startDaemon(artifactHint?: LoopDaemonArtifact, options: DaemonOperationOptions = {}): Promise<EnsureDaemonResult> {
    const config = this.configStore.read();
    const operation = this.guardOperation(config, options);
    try {
      operation.assertCurrent();
      let prepared: string | undefined;
      const prepare = async () => {
        prepared ??= await this.ensureBinary(config, artifactHint, operation);
        return prepared;
      };
      const existing = await this.waitForAvailableDaemon(config, operation, prepare);
      operation.assertCurrent();
      if (existing) {
        return {
          receipt: existing.receipt,
          status: existing.status,
          reused: true,
        };
      }

      const binaryPath = await prepare();
      operation.assertCurrent();
      if (binaryPath !== this.bundledBinaryPath()) throw new Error("Loop for DSH changed during startup. Retry with the current plugin.");
      const configDir = this.resolveConfigDir(config);
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const childEnv = sanitizeDaemonEnv(this.env, configDir);

      const child = spawn(binaryPath, ["daemon", "--owner-kind", "cli", "--owner-id", this.bundleOwnerId()], {
        env: childEnv,
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      let spawnError: Error | undefined;
      child.once("error", (error) => { spawnError = error; });
      child.unref();
      this.spawnedProcess = child;

      try {
        const deadline = Date.now() + this.startupTimeoutMs;
        while (Date.now() < deadline) {
          let ready;
          try { ready = await this.inspectRunningDaemon(config); }
          catch (error) { if (!(error instanceof DaemonDrainingError)) throw error; }
          operation.assertCurrent();
          if (ready) {
            return {
              receipt: ready.receipt,
              status: ready.status,
              reused: ready.receipt.pid !== child.pid,
              binaryPath,
              spawnedPid: ready.receipt.pid === child.pid ? child.pid : undefined,
            };
          }
          if (spawnError) {
            throw new Error(`Failed to start loop daemon: ${spawnError.message}`);
          }
          // A concurrent CLI or Desktop launch can win the native profile lock
          // before it publishes its receipt. Both callers wait for that owner.
          await new Promise((resolveTimer) => setTimeout(resolveTimer, 150));
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`loop daemon exited before becoming ready (code ${child.exitCode}, signal ${child.signalCode})`);
        }
        throw new Error(`Timed out after ${this.startupTimeoutMs}ms waiting for loop daemon receipt at ${resolveReceiptPath(configDir)}`);
      } catch (error) {
        await this.stopOwnedDaemon();
        throw error;
      }
    } finally { operation.dispose(); }
  }

  private async retirePreviousDaemon(
    upgrade: DaemonUpgradeRequired, config: LoopDshConfig, operation: DaemonOperationOptions, prepare: () => Promise<string>,
  ): Promise<void> {
    const { receipt, previousChecksum } = upgrade;
    const configDir = this.resolveConfigDir(config);
    const target = this.bundleOwnerId();
    if (!await matchesPluginProcess(configDir, receipt, previousChecksum)) {
      throw new Error("Cannot verify the previous Loop for DSH process. Close the old DSH host and retry the update.");
    }
    assertOperationCurrent(operation);
    const response = await this.fetchImpl(receipt.baseUrl + "/api/internal/control/v2/identity", {
      method: "GET", redirect: "error", headers: { "X-Loop-Control-Token": receipt.controlToken },
      signal: AbortSignal.timeout(3000),
    });
    const identity = response.ok ? await response.json() : null;
    if (!identity || identity.instanceId !== receipt.instanceId || identity.pid !== receipt.pid ||
        identity.processStartedAt !== receipt.processStartedAt || identity.ownerKind !== "cli" ||
        identity.desktopApiVersion !== receipt.desktopApiVersion || identity.baseURL !== receipt.baseUrl) {
      throw new Error("The previous Loop for DSH daemon identity could not be confirmed. Retry the update.");
    }
    if (identity.draining !== false) throw new DaemonDrainingError(receipt);
    // Avoid extracting a large archive on every retry while another host is attached.
    const initial = await probeDaemonStatus(receipt, this.fetchImpl);
    if (!initial) throw new DaemonDrainingError(receipt);
    if (initial.attached || initial.activeStreams !== 0) throw upgrade;
    const binary = await prepare();
    assertOperationCurrent(operation);
    // A host can attach during checksum verification and extraction.
    const status = await probeDaemonStatus(receipt, this.fetchImpl);
    if (!status) throw new DaemonDrainingError(receipt);
    if (status.attached || status.activeStreams !== 0) throw upgrade;
    const matches = await matchesPluginProcess(configDir, receipt, previousChecksum);
    assertOperationCurrent(operation);
    const current = readDaemonReceipt(configDir);
    if (!matches || !sameDaemonReceipt(current, receipt) ||
        this.bundleOwnerId() !== target || binary !== this.bundledBinaryPath()) {
      throw new Error("Loop for DSH changed during the update. Retry with the current plugin.");
    }
    process.kill(receipt.pid, "SIGTERM");
  }

  private async waitForAvailableDaemon(config: LoopDshConfig, operation: DaemonOperationOptions, prepare: () => Promise<string>) {
    const deadline = Date.now() + this.startupTimeoutMs;
    let draining: DaemonReceipt | undefined;
    for (;;) {
      assertOperationCurrent(operation);
      try {
        const existing = await this.inspectRunningDaemon(config);
        assertOperationCurrent(operation);
        if (existing) return existing;
        // Once drain was observed, an unavailable listener alone is not proof
        // that its single-instance owner has exited. Never start its competitor.
        const alive = draining ? isReceiptProcessAlive(draining) : false;
        if (!alive) {
          // A daemon seen alive in this host can be restarting under its native
          // service/updater. Give that owner a short reattachment window before
          // taking over crash recovery. Fresh installations have no such delay.
          const previous = this.observedDaemon;
          if (!previous || previous.configDir !== this.resolveConfigDir(config)) return null;
          previous.unavailableSince ??= performance.now();
          if (performance.now() - previous.unavailableSince >= this.reconnectGraceMs) return null;
        }
      } catch (error) {
        if (error instanceof DaemonUpgradeRequired) {
          if (draining?.instanceId !== error.receipt.instanceId) {
            try {
              await this.retirePreviousDaemon(error, config, operation, prepare);
            } catch (failure) {
              // Another host can remove or replace the receipt before the old
              // PID exits. Wait for that owner and recheck any replacement.
              assertOperationCurrent(operation);
              if (!(failure instanceof DaemonDrainingError) && isReceiptProcessAlive(error.receipt) &&
                  sameDaemonReceipt(readDaemonReceipt(this.resolveConfigDir(config)), error.receipt)) throw failure;
            }
            draining = error.receipt;
          }
        } else if (error instanceof DaemonDrainingError) {
          draining = error.receipt;
        } else throw error;
      }
      if (Date.now() >= deadline) throw new Error("Loop Daemon is still shutting down or unavailable. Its existing process was preserved; reconnect when it becomes ready.");
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }

  async connectMachine(
    params: { serverUrl: string; connectToken: string },
    artifactHint?: LoopDaemonArtifact,
    options: DaemonOperationOptions = {},
  ): Promise<EnsureDaemonResult> {
    if (typeof params.connectToken !== "string" || !params.connectToken.trim()) {
      throw new Error("Machine bootstrap returned an empty connect token");
    }
    const config = this.configStore.read();
    const configDir = this.resolveConfigDir(config);
    const operation = this.guardOperation(config, options);
    try {
      operation.assertCurrent();
      const daemonState = await this.ensureDaemonRunning(artifactHint, operation);
      operation.assertCurrent();
      if (daemonState.status?.daemonCapabilities?.includes("local-http-api")) {
        const response = await this.fetchImpl(
          `${normalizeDaemonBaseUrl(daemonState.receipt.baseUrl)}/api/local/v1/auth/connect`,
          {
            method: "POST",
            redirect: "error",
            headers: {
              "X-Loop-Control-Token": daemonState.receipt.controlToken,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              serverUrl: params.serverUrl,
              connectToken: params.connectToken,
            }),
            signal: AbortSignal.any([
              operation.signal,
              AbortSignal.timeout(30_000),
            ]),
          },
        );
        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `Daemon machine connect failed (HTTP ${response.status})${errText ? `: ${errText}` : ""}`,
          );
        }
        operation.assertCurrent();
        return await this.ensureDaemonRunning(artifactHint, operation);
      }
      const binaryPath = daemonState.binaryPath ?? (await this.ensureBinary(config, artifactHint, operation));
      operation.assertCurrent();
      const childEnv = sanitizeDaemonEnv(this.env, configDir);
      await execFileAsync(
        binaryPath,
        ["connect", "--no-start", "--server-url", params.serverUrl, "--token", params.connectToken],
        { env: childEnv, timeout: 120_000, windowsHide: true, signal: operation.signal },
      );
      operation.assertCurrent();
      // Native connect retains one exchanged credential across a graceful
      // shutdown. If it safely saved the profile after that owner exited,
      // restore the same shared daemon through our existing discovery path.
      return await this.ensureDaemonRunning(artifactHint, operation);
    } catch (error) {
      // execFile's default message includes the entire command, including the one-time token.
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(message.replaceAll(params.connectToken, "[redacted connect token]"));
    } finally { operation.dispose(); }
  }

  async upgradeDaemon(): Promise<{ ok: true; stdout: string; stderr: string }> {
    if (!this.upgrading) this.upgrading = this.runUpgrade().finally(() => { this.upgrading = null; });
    return this.upgrading;
  }

  private async runUpgrade(): Promise<{ ok: true; stdout: string; stderr: string }> {
    await this.ensureDaemonRunning();
    return { ok: true, stdout: "Bundled Loop Daemon is ready.", stderr: "" };
  }

  async stopOwnedDaemon(timeoutMs = 5_000): Promise<void> {
    const child = this.spawnedProcess;
    this.spawnedProcess = null;
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 100));
    }
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}
