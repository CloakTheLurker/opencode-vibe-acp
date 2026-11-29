import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";

import { AcpClient, killGroup } from "./acp-client.ts";
import {
  type AcpInitializeResult,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
  isCompatibleAgentVersion,
} from "./protocol.ts";

/**
 * Vibe approval policies. These are Vibe's own concept (its agent decides which
 * actions run without asking the client); the plugin only passes them through
 * and never interprets them.
 */
export const VIBE_MODES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const;
export type VibeMode = (typeof VIBE_MODES)[number];

export const VIBE_PERMISSIONS = ["deny", "ask", "approve"] as const;
export type VibePermission = (typeof VIBE_PERMISSIONS)[number];

export const CLIENT_NAME = "opencode";
export const PLUGIN_VERSION = "0.1.0";

const DEFAULT_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_MAX_PROCESSES = 2;
const SWEEP_INTERVAL_MS = 60 * 1000;

interface Entry {
  client: AcpClient;
  cwd: string;
  /** Active prompts; 0 means the idle timer may reclaim the process. */
  active: number;
  idleTimer?: NodeJS.Timeout;
  lastUsedAt: number;
  init: AcpInitializeResult;
}

/** Per-session routing for a shared (warm) agent process. */
interface SessionHandlers {
  onUpdate?: (update: AcpSessionUpdate) => void;
  onPermission?: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
}

/** A warm agent plus the handshake result the pool already obtained. */
export interface AcquiredAgent {
  client: AcpClient;
  init: AcpInitializeResult;
  /**
   * Drop this caller's ref. Call exactly once when the turn ends; when the
   * last ref goes and nothing else is running, the idle timer reclaims the
   * process.
   */
  release: () => void;
}

export interface PoolOptions {
  command?: string;
  args?: string[];
  maxProcesses?: number;
  idleMs?: number;
  clientName?: string;
  clientVersion?: string;
  /** Test hook: skip the on-disk pid registry and the startup sweep. */
  ephemeral?: boolean;
}

/**
 * Where the pid registry lives. One file per OpenCode server pid: a server
 * only ever reads and writes its own file, so two servers (or the startup
 * sweep and a concurrent register on the same server) can never clobber each
 * other's rows through a read-modify-write race. A registry entry is proof
 * that a given `vibe-acp` process was spawned by this plugin for a given
 * server, which is what the startup sweep needs to reap orphans without ever
 * touching a process the user started by hand.
 */
export function registryPath(): string {
  const base = process.env.VIBE_ACP_REGISTRY_DIR || join(homedir(), ".local", "share", "opencode-vibe-acp");
  return join(base, `pids.${process.pid}.json`);
}

function registryDir(): string {
  return dirname(registryPath());
}

interface RegistryRecord {
  pid: number;
  serverPid: number;
  cwd: string;
  createdAt: number;
}

function readRegistryFile(path: string): Record<string, RegistryRecord> {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    // The file is user-writable; validate every field that later reaches
    // process.kill or ps. A bad row is dropped, never trusted.
    const out: Record<string, RegistryRecord> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const record = value as Partial<RegistryRecord>;
      const pid = typeof record.pid === "number" && Number.isInteger(record.pid) ? record.pid : NaN;
      const serverPid =
        typeof record.serverPid === "number" && Number.isInteger(record.serverPid)
          ? record.serverPid
          : NaN;
      if (pid <= 1 || serverPid <= 1) continue;
      out[key] = {
        pid,
        serverPid,
        cwd: typeof record.cwd === "string" ? record.cwd : "",
        createdAt: Number.isFinite(record.createdAt) ? (record.createdAt as number) : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeRegistryFile(path: string, records: Record<string, RegistryRecord>): void {
  if (Object.keys(records).length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(records, null, 2));
  try {
    // Rename directly over the existing file: atomic on POSIX, and no window
    // in which a concurrent reader sees the file missing. (Deleting first
    // would turn an atomic replace into a delete+create.)
    renameSync(tmp, path);
  } catch {
    rmSync(tmp, { force: true });
  }
}

function readRegistry(): Record<string, RegistryRecord> {
  return readRegistryFile(registryPath());
}

function writeRegistry(records: Record<string, RegistryRecord>): void {
  writeRegistryFile(registryPath(), records);
}

/** Every registry file in the directory, this server's and other servers'. */
function registryFiles(): string[] {
  try {
    const dir = registryDir();
    return readdirSync(dir)
      .filter((name) => /^pids\.\d+\.json$/.test(name))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * True when the process at `pid` still looks like a `vibe-acp` we spawned.
 * A pid can be recycled by the OS for an unrelated process after the agent
 * dies; verifying the command line before killing is what makes reaping a
 * crashed server's orphans safe. Unknown/undecodable answers are "no".
 *
 * Runs in a worker-friendly spawn so a sweep row never blocks the server's
 * event loop; `ps` is POSIX-only, on Windows the check simply fails safe.
 */
function isVibeProcess(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 1) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: boolean) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    const child = spawn("ps", ["-o", "command=", "-p", String(pid)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", () => {
      child.kill("SIGKILL");
      finish(false);
    });
    // A wedged `ps` must not strand the startup sweep: kill it and fail safe.
    const watchdog = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false);
    }, 5_000);
    watchdog.unref?.();
    // 'close' passes (code, signal) — the command line comes from stdout.
    child.on("close", (code) => {
      clearTimeout(watchdog);
      finish(code === 0 && /vibe[\s-]acp|vibe_acp|acp\.entrypoint|mistral_vibe/i.test(out));
    });
  });
}

/**
 * A pool of warm `vibe-acp` processes, one per working directory.
 *
 * A process is 160-280 MB, so the pool is small and LRU: the least recently
 * used one goes when a new cwd needs a process. While any prompt is running
 * (refcount > 0) the idle timer is paused, so one call's cancel or its idle
 * expiry can never kill a sibling call on the same process.
 */
export class VibeAgentPool {
  private readonly entries = new Map<string, Entry>();
  /**
   * Per-ACP-session routing. One process serves many concurrent sessions, so
   * the client-level `onSessionUpdate` / `onPermissionRequest` callbacks must
   * fan out to the handler that owns the session id in flight.
   */
  private readonly sessionHandlers = new Map<string, SessionHandlers>();
  /**
   * In-flight creations per cwd, so concurrent acquires share one spawn. The
   * creation resolves to the entry so each caller can take its own ref.
   */
  private readonly creating = new Map<
    string,
    Promise<{ client: AcpClient; init: AcpInitializeResult; entry: Entry }>
  >();
  private sweepTimer?: NodeJS.Timeout;
  private readonly options: PoolOptions;

  constructor(options: PoolOptions) {
    this.options = options;
    if (!options.ephemeral) {
      // Async and after the first tick: the sweep shells out to `ps` per stale
      // row, and a server startup must not stall on it.
      setTimeout(() => void this.sweepOrphansAtStartup(), 0);
    }
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  private get maxProcesses(): number {
    return this.options.maxProcesses ?? DEFAULT_MAX_PROCESSES;
  }

  private get idleMs(): number {
    return this.options.idleMs ?? DEFAULT_IDLE_MS;
  }

  /**
   * Get a warm, initialized agent for `cwd`, creating one if needed. Returns
   * the client plus the handshake result the pool already obtained (so callers
   * do not re-run `initialize`).
   *
   * The caller is given a ref for the duration of its turn: the returned
   * `release` must be called exactly once, when the turn ends (success,
   * failure, or cancel). While a ref is held the idle timer and LRU eviction
   * can never take the process, so one call's end can never kill a sibling
   * call on the same process.
   *
   * Concurrent acquires for the same cold cwd share one in-flight creation
   * instead of each spawning a process.
   */
  async acquire(cwd: string): Promise<AcquiredAgent> {
    this.sweep();
    const key = resolvePath(cwd);
    const existing = this.entries.get(key);
    if (existing && !existing.client.isExited) {
      existing.lastUsedAt = Date.now();
      this.hold(existing);
      return { client: existing.client, init: existing.init, release: () => this.release(key, existing) };
    }
    if (existing) this.remove(key);

    const inFlight = this.creating.get(key);
    if (inFlight) {
      const acquired = await inFlight;
      this.hold(acquired.entry);
      return { client: acquired.client, init: acquired.init, release: () => this.release(key, acquired.entry) };
    }

    const creation = (async (): Promise<{ client: AcpClient; init: AcpInitializeResult; entry: Entry }> => {
      if (this.entries.size >= this.maxProcesses) this.evictLru();

      const client = this.spawn(key);
      let init: AcpInitializeResult;
      try {
        init = await client.initialize({
          name: this.options.clientName ?? CLIENT_NAME,
          title: "OpenCode",
          version: this.options.clientVersion ?? PLUGIN_VERSION,
        });
      } catch (error) {
        // A spawn failure (ENOENT) or a handshake timeout must not leave a
        // half-created process behind.
        this.creating.delete(key);
        await client.dispose();
        throw error;
      }

      // The protocol is young and client-side behavior changes fast (tool
      // delegation went inert in 3.1.5). A version we have not verified is a
      // silent-behavior-change risk, so refuse it loudly instead of guessing.
      const version = init.agentInfo?.version;
      if (!isCompatibleAgentVersion(version)) {
        this.creating.delete(key);
        this.unregister(client.pid);
        await client.dispose();
        this.remove(key);
        throw new Error(
          `vibe-acp version ${version ?? "unknown"} is not supported by this plugin (expected 3.1.x). ` +
            "Pin the plugin's verified version or update its compatibility check.",
        );
      }

      const entry: Entry = {
        client,
        cwd: key,
        active: 0,
        lastUsedAt: Date.now(),
        init,
      };
      this.register(client.pid, key);
      this.entries.set(key, entry);
      this.creating.delete(key);
      return { client, init, entry };
    })();

    this.creating.set(key, creation);
    const created = await creation;
    this.hold(created.entry);
    return {
      client: created.client,
      init: created.init,
      release: () => this.release(key, created.entry),
    };
  }

  private spawn(cwd: string): AcpClient {
    return new AcpClient({
      command: this.options.command,
      args: this.options.args,
      cwd,
      detached: true,
      onSessionUpdate: (sessionId, update) => {
        this.sessionHandlers.get(sessionId)?.onUpdate?.(update);
      },
      onPermissionRequest: (request) => {
        const handler = request.sessionId
          ? this.sessionHandlers.get(request.sessionId)?.onPermission
          : undefined;
        if (!handler) return { outcome: "cancelled" };
        return handler(request);
      },
      onExit: () => {
        // The process is gone; drop its registry row so a later sweep does not
        // try to kill a recycled pid.
        for (const entry of this.entries.values()) {
          if (entry.client.pid && entry.client.isExited) this.unregister(entry.client.pid);
        }
      },
    });
  }

  /** Attach per-session handlers to a session on a shared process. */
  registerSession(sessionId: string, handlers: SessionHandlers): void {
    this.sessionHandlers.set(sessionId, handlers);
  }

  /** Detach per-session handlers; called when the turn ends. */
  unregisterSession(sessionId: string): void {
    this.sessionHandlers.delete(sessionId);
  }

  /** Take one ref for an in-flight turn on this entry. */
  private hold(entry: Entry): void {
    entry.active += 1;
    entry.lastUsedAt = Date.now();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  /**
   * Drop one ref. When the last ref goes and the process is otherwise idle,
   * the idle timer starts; when it fires, the process is torn down.
   */
  private release(key: string, entry: Entry): void {
    if (this.entries.get(key) !== entry) return; // entry already torn down
    entry.active = Math.max(0, entry.active - 1);
    entry.lastUsedAt = Date.now();
    if (entry.active === 0) this.armIdle(key, entry);
  }

  /** Tear down one warm process (and drop its entry), if present. */
  async disposeCwd(cwd: string): Promise<void> {
    const key = resolvePath(cwd);
    const entry = this.entries.get(key);
    if (!entry) return;
    await this.teardown(key, entry);
  }

  /** Tear down every warm process; called on plugin unload. */
  async disposeAll(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const keys = [...this.entries.keys()];
    await Promise.all(keys.map((key) => this.teardown(key, this.entries.get(key)!)));
    this.sessionHandlers.clear();
    // We are unloading; drop our registry file so nothing of ours looks
    // orphaned to the next startup. Other servers' files are not ours to touch.
    if (!this.options.ephemeral) {
      rmSync(registryPath(), { force: true });
    }
  }

  /** Number of warm processes, for diagnostics. */
  get size(): number {
    return this.entries.size;
  }

  private register(pid: number | undefined, cwd: string): void {
    if (!pid || this.options.ephemeral) return;
    const records = readRegistry();
    records[String(pid)] = { pid, serverPid: process.pid, cwd, createdAt: Date.now() };
    writeRegistry(records);
  }

  private unregister(pid: number | undefined): void {
    if (!pid || this.options.ephemeral) return;
    const records = readRegistry();
    if (records[String(pid)]?.serverPid === process.pid) {
      delete records[String(pid)];
      writeRegistry(records);
    }
  }

  private armIdle(key: string, entry: Entry): void {
    if (entry.idleTimer) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      // Only reclaim if nothing started in the meantime and the process is
      // still ours. A new prompt holds a ref before it can race this.
      if (entry.active === 0) void this.teardown(key, entry).catch(() => undefined);
    }, this.idleMs);
    entry.idleTimer.unref?.();
  }

  private async teardown(key: string, entry: Entry): Promise<void> {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    this.entries.delete(key);
    this.unregister(entry.client.pid);
    await entry.client.dispose();
  }

  private evictLru(): void {
    let oldest: { key: string; entry: Entry } | undefined;
    for (const [key, entry] of this.entries) {
      if (entry.active > 0) continue; // Never evict a process mid-prompt.
      if (!oldest || entry.lastUsedAt < oldest.entry.lastUsedAt) oldest = { key, entry };
    }
    if (oldest) void this.teardown(oldest.key, oldest.entry).catch(() => undefined);
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
  }

  /**
   * Periodic: drop entries whose process has exited, so the map never holds a
   * dead client. The orphan reaping itself only happens at startup, against
   * the pid registry, so this tick stays cheap and side-effect-free.
   */
  private sweep(): void {
    for (const [key, entry] of [...this.entries]) {
      if (entry.client.isExited) {
        this.remove(key);
        this.unregister(entry.client.pid);
      }
    }
  }

  /**
   * Reap `vibe-acp` processes whose owning OpenCode server crashed or was
   * killed before its cleanup ran.
   *
   * Each server owns one registry file (its own pid in the name), and a
   * server only ever reads/writes that file, so no two servers interleave a
   * read-modify-write on shared rows. This sweep visits the OTHER servers'
   * files. A record is actionable when the owning server is dead, the agent
   * pid is still alive, and the process at that pid still looks like a
   * `vibe-acp` (guarding against a recycled pid now belonging to an unrelated
   * process). Every dead row is deleted from its file right away (with a
   * fresh read per deletion), so a row written after the sweep's initial read
   * — e.g. by a server that started milliseconds earlier — survives. A
   * `vibe-acp` the user started by hand never appears in the registry and is
   * never touched.
   */
  private async sweepOrphansAtStartup(): Promise<void> {
    for (const file of registryFiles()) {
      if (file === registryPath()) continue; // our own file: we manage its lifetime
      const records = readRegistryFile(file);
      for (const [key, record] of Object.entries(records)) {
        if (pidAlive(record.serverPid)) continue; // that server is alive; it owns the row
        // The owning server is gone: the row is garbage, and the agent may
        // have outlived the crash. Only kill it when we can still prove it is
        // one of ours.
        if (pidAlive(record.pid) && (await isVibeProcess(record.pid))) {
          killGroup(record.pid, "SIGKILL");
        }
        deleteRow(file, key);
      }
    }
  }
}

/** Remove one row from one registry file, re-reading first (no whole-file clobber). */
function deleteRow(path: string, key: string): void {
  const records = readRegistryFile(path);
  if (!(key in records)) return;
  delete records[key];
  writeRegistryFile(path, records); // deletes the file when it becomes empty
}
