import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isIP } from "node:net";

export const DEFAULT_LOOP_SERVER_URL = "https://loop.pingcap.cn";

export type HostSyncMode = "synced" | "local_only";

export interface LoopDaemonArtifact {
  version: string;
  archiveUrl: string;
  sha256: string;
}

export interface LoopOAuthState {
  clientId: string;
  grantId?: string;
  refreshToken?: string;
  pageUserId?: string;
  pageSessionSupported?: boolean;
  /** Short-lived, single-use ticket. Only exposed by the owner-only page-session RPC. */
  pageSessionTicket?: string;
  pageTicketExpiresAt?: number;
  scope?: string;
  resource?: string;
}

export interface LoopDshBinding {
  serverUrl: string;
  workspaceId: string;
  workspaceName?: string;
  workspaceSlug?: string;
  machineId: string;
  machineName: string;
  agentId: string;
  memberId?: string;
  /** Human who granted bootstrap; distinct from the Agent's memberId. */
  ownerMemberId?: string;
  agentName: string;
  displayName?: string;
  isSuperAgent: boolean;
}

export interface LoopDshConfig {
  schemaVersion: 3;
  /** An explicit disconnect persists across host restarts and CLI processes. */
  enabled?: boolean;
  /** Fences pending authorization across CLI processes and host instances. */
  connectionGeneration?: string;
  loopServerUrl?: string;
  loopConfigDir?: string;
  loopBinaryPath?: string;
  autoDownloadBinary: boolean;
  oauth?: LoopOAuthState;
  binding?: LoopDshBinding;
  /** Last successfully connected identity, retained across sign-out without credentials. */
  lastBinding?: LoopDshBinding;
  daemonArtifact?: LoopDaemonArtifact;
  sessionSyncModes: Record<string, HostSyncMode>;
}

export interface ConfigureLoopDshPatch {
  loopServerUrl?: string;
  loopConfigDir?: string;
  loopBinaryPath?: string;
  autoDownloadBinary?: boolean;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    (isIP(normalized) === 4 && normalized.startsWith("127."))
  );
}

/**
 * Validates and normalizes a Loop Server base URL.
 * Allows https:// origins and loopback http:// origins for local development/testing.
 */
export function normalizeLoopServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("loopServerUrl must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid loopServerUrl: ${raw}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("loopServerUrl must not embed credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("loopServerUrl must not include query parameters or fragments");
  }
  if (parsed.protocol === "https:") {
    // Valid production URL.
  } else if (parsed.protocol === "http:") {
    if (!isLoopbackHostname(parsed.hostname)) {
      throw new Error("Insecure http:// loopServerUrl is allowed only for loopback hosts (127.0.0.1, localhost, [::1])");
    }
  } else {
    throw new Error(`Unsupported loopServerUrl protocol: ${parsed.protocol}`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function normalizeSyncMode(mode: string | undefined): HostSyncMode {
  const trimmed = (mode ?? "").trim().toLowerCase();
  if (trimmed === "" || trimmed === "synced") {
    return "synced";
  }
  if (trimmed === "local_only") {
    return "local_only";
  }
  throw new Error(`Unsupported syncMode "${mode}"; expected "synced" or "local_only"`);
}

/** Host-created sessions stay local unless the owner explicitly opts a session in. */
export const DEFAULT_SESSION_SYNC_MODE: HostSyncMode = "local_only";

export function effectiveSessionSyncMode(
  config: Pick<LoopDshConfig, "sessionSyncModes">,
  dshSessionId: string,
): HostSyncMode {
  return config.sessionSyncModes[dshSessionId] ?? DEFAULT_SESSION_SYNC_MODE;
}

export function defaultPluginStateDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (override ?? "").trim() || (env.LOOP_DSH_STATE_DIR ?? "").trim();
  if (explicit) {
    return resolve(explicit);
  }
  const dshHome = env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return join(resolve(dshHome.startsWith("~/") ? join(homedir(), dshHome.slice(2)) : dshHome), "loop-dsh");
}

/** Safe for status output, logs and UI. Tokens remain available only in ConfigStore. */
export function publicLoopDshConfig(config: LoopDshConfig): LoopDshConfig {
  return { ...config, oauth: config.oauth ? { ...config.oauth, refreshToken: undefined, pageSessionTicket: undefined } : undefined };
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      // Best-effort on filesystems without POSIX chmod semantics.
    }
  }
}

export class ConfigStore {
  readonly stateDir: string;
  readonly configPath: string;

  daemonDir(config: LoopDshConfig = this.read()): string {
    const root = config.loopConfigDir?.trim();
    // Legacy profiles often persisted ~/.loop from Desktop's environment.
    // An explicitly configured private root keeps its own isolated child.
    const dir = root && resolve(root) !== join(homedir(), ".loop")
      ? join(resolve(root), "dsh-daemon")
      : join(this.stateDir, "daemon");
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("The private DSH daemon directory must not be a symbolic link");
    }
    return dir;
  }

  machineProfileId(config: LoopDshConfig): string {
    const dir = this.daemonDir(config);
    const path = join(dir, "dsh-machine-id");
    if (!existsSync(path)) {
      ensurePrivateDir(dir);
      const temp = join(dir, `.machine-${randomUUID()}.tmp`);
      writeFileSync(temp, randomUUID(), { mode: 0o600, flag: "wx" });
      try {
        // Publish a complete ID exactly once, including across DSH processes.
        linkSync(temp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        unlinkSync(temp);
      }
    }
    const id = readFileSync(path, "utf8").trim();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error("Invalid DSH machine profile ID");
    return id;
  }

  constructor(stateDir?: string, env: NodeJS.ProcessEnv = process.env) {
    this.stateDir = defaultPluginStateDir(stateDir, env);
    this.configPath = join(this.stateDir, "config-v3.json");
  }

  read(): LoopDshConfig {
    // Older DSH processes can still write config.json. Never give them the
    // private Machine binding or let them undo an active v3 authorization.
    const migrated = !existsSync(this.configPath);
    const path = migrated ? join(this.stateDir, "config.json") : this.configPath;
    if (!existsSync(path)) {
      return {
        schemaVersion: 3,
        enabled: true,
        loopServerUrl: DEFAULT_LOOP_SERVER_URL,
        autoDownloadBinary: true,
        sessionSyncModes: {},
      };
    }
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LoopDshConfig>;
    const sessionSyncModes: Record<string, HostSyncMode> = {};
    if (raw.sessionSyncModes && typeof raw.sessionSyncModes === "object") {
      for (const [sessionId, mode] of Object.entries(raw.sessionSyncModes)) {
        if (mode === "synced" || mode === "local_only") {
          sessionSyncModes[sessionId] = mode;
        }
      }
    }
    return {
      schemaVersion: 3,
      enabled: migrated && raw.binding ? false : raw.enabled !== false,
      connectionGeneration: raw.connectionGeneration,
      loopServerUrl: raw.loopServerUrl ? normalizeLoopServerUrl(raw.loopServerUrl) : DEFAULT_LOOP_SERVER_URL,
      loopConfigDir: raw.loopConfigDir?.trim() || undefined,
      autoDownloadBinary: raw.autoDownloadBinary !== false,
      oauth: migrated ? undefined : raw.oauth,
      binding: migrated ? undefined : raw.binding,
      // Historical bootstrap can select Desktop's Machine by hostname even
      // if the plugin's own connection failed. Retain only private identities.
      lastBinding: migrated ? undefined : raw.lastBinding,
      daemonArtifact: raw.daemonArtifact,
      sessionSyncModes,
    };
  }

  write(config: LoopDshConfig): LoopDshConfig {
    ensurePrivateDir(dirname(this.configPath));
    const normalized: LoopDshConfig = {
      schemaVersion: 3,
      enabled: config.enabled !== false,
      connectionGeneration: config.connectionGeneration,
      loopServerUrl: config.loopServerUrl ? normalizeLoopServerUrl(config.loopServerUrl) : DEFAULT_LOOP_SERVER_URL,
      loopConfigDir: config.loopConfigDir?.trim() || undefined,
      autoDownloadBinary: config.autoDownloadBinary !== false,
      oauth: config.oauth,
      binding: config.binding,
      lastBinding: config.lastBinding,
      daemonArtifact: config.daemonArtifact,
      sessionSyncModes: { ...(config.sessionSyncModes ?? {}) },
    };
    const tempPath = `${this.configPath}.${randomUUID()}.tmp`;
    writeFileSync(tempPath, JSON.stringify(normalized, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      try {
        chmodSync(tempPath, 0o600);
      } catch {
        // Ignore non-POSIX FS chmod errors.
      }
    }
    renameSync(tempPath, this.configPath);
    return normalized;
  }

  update(mutator: (current: LoopDshConfig) => LoopDshConfig): LoopDshConfig {
    const current = this.read();
    return this.write(mutator(current));
  }

  configure(patch: ConfigureLoopDshPatch): LoopDshConfig {
    return this.update((current) => {
      const next: LoopDshConfig = { ...current };
      if (patch.loopServerUrl !== undefined) {
        const trimmed = patch.loopServerUrl.trim();
        next.loopServerUrl = trimmed === "" ? DEFAULT_LOOP_SERVER_URL : normalizeLoopServerUrl(trimmed);
      }
      if (patch.loopConfigDir !== undefined) {
        const trimmed = patch.loopConfigDir.trim();
        if (trimmed !== "" && !isAbsolute(trimmed)) {
          throw new Error("loopConfigDir must be an absolute path when set");
        }
        next.loopConfigDir = trimmed === "" ? undefined : trimmed;
      }
      const serverChanged = next.loopServerUrl !== current.loopServerUrl;
      const profileChanged = this.daemonDir(next) !== this.daemonDir(current);
      if (serverChanged || profileChanged) {
        next.connectionGeneration = randomUUID();
        // Credentials can only be reused by the profile that obtained them.
        if (serverChanged || next.binding || next.lastBinding || next.oauth) next.enabled = false;
        next.oauth = undefined;
        next.binding = undefined;
        next.lastBinding = undefined;
        next.daemonArtifact = undefined;
      }
      if (patch.autoDownloadBinary !== undefined) {
        next.autoDownloadBinary = Boolean(patch.autoDownloadBinary);
      }
      return next;
    });
  }
}
