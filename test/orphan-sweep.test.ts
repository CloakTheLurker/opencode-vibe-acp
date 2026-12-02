import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";

import { VibeAgentPool } from "../src/pool.ts";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(here, "fake-agent.mjs");

const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-orphan-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

/** A pid whose owning process has already exited (so it is dead or recycled). */
async function deadPid(): Promise<number> {
  const child = spawn("node", ["-e", "process.exit(0)"], { stdio: "ignore", detached: true });
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    setTimeout(resolve, 500);
  });
  child.unref?.();
  return child.pid ?? 0;
}

/** True when `pid` is still running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function waitExit(child: ChildProcess, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    child.once("exit", () => {
      done = true;
      resolve(true);
    });
    setTimeout(() => resolve(done), ms);
  });
}

/**
 * Drive the startup sweep against a controlled registry: write one row for a
 * process that is (a) a real vibe-acp whose server is dead, and one for (b) a
 * non-vibe process whose server is dead. The sweep must kill (a) and spare (b)
 * — that is the recycled-pid guard.
 */

// The sweep needs `ps`; on Windows it does not run (a Job Object ends with the server).
const NOT_ON_WINDOWS = { skip: process.platform === "win32" ? "the orphan sweep is POSIX-only" : false };

test("orphan sweep: reaps a dead server's vibe-acp, spares a recycled pid", NOT_ON_WINDOWS, async (t) => {
  const regDir = mkdtempSync(join(scratch, "reg-"));
  const savedRegDir = process.env.VIBE_ACP_REGISTRY_DIR;
  process.env.VIBE_ACP_REGISTRY_DIR = regDir;
  t.after(() => {
    if (savedRegDir === undefined) delete process.env.VIBE_ACP_REGISTRY_DIR;
    else process.env.VIBE_ACP_REGISTRY_DIR = savedRegDir;
  });

  const dead = await deadPid();

  // (a) a real vibe-acp, if available on PATH. Spawn can fail asynchronously
  // (ENOENT) — race the error event so the advertised skip path is reachable.
  // t.after is the safety net: the sweep is the thing under test, so if it
  // fails (or the run is interrupted) the detached agent must still be
  // killed, not left orphaned (each is ~200 MB).
  const vibe = spawn("vibe-acp", [], { cwd: scratch, stdio: "ignore", detached: true });
  t.after(() => {
    try {
      vibe.kill("SIGKILL");
    } catch {
      // already dead (the happy path)
    }
  });
  const vibeStarted = await new Promise<boolean>((resolve) => {
    vibe.once("spawn", () => resolve(true));
    vibe.once("error", () => resolve(false));
  });
  if (!vibeStarted || !vibe.pid) {
    t.skip("vibe-acp not spawnable in this environment");
    return;
  }

  // (b) a process whose command line is unmistakably not vibe.
  const other = spawn("sleep", ["120"], { cwd: scratch, stdio: "ignore", detached: true });
  await new Promise<void>((resolve) => {
    other.once("spawn", () => resolve());
    other.once("error", () => resolve());
  });
  if (!other.pid) {
    vibe.kill("SIGKILL");
    t.skip("could not spawn a stand-in process");
    return;
  }

  const records = {
    [String(vibe.pid)]: { pid: vibe.pid, serverPid: dead, cwd: scratch, createdAt: Date.now() },
    [String(other.pid)]: { pid: other.pid, serverPid: dead, cwd: scratch, createdAt: Date.now() },
  };
  // The rows live in the dead server's OWN registry file (one file per
  // server pid; this process's file is managed by its own register/unregister
  // and never swept).
  writeFileSync(
    join(regDir, `pids.${dead}.json`),
    JSON.stringify(records, null, 2),
  );

  // Constructing the pool runs the startup sweep (one tick later; async since
  // it shells out to `ps` per stale row).
  const pool = new VibeAgentPool({});

  await Promise.all([waitExit(vibe, 4000), waitExit(other, 200)]);
  // Awaiting the teardown (not fire-and-forget) is also the regression guard
  // for the round-5 ordering change: the registry row is dropped only AFTER
  // the process is dead, so a crash mid-dispose leaves a reapable record.
  await pool.disposeAll();

  // Give the kills a beat to take effect before asserting.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(alive(vibe.pid), false, "the dead server's vibe-acp was reaped");
  assert.equal(alive(other.pid), true, "a non-vibe process at a stale pid was spared");
  other.kill("SIGKILL");
});

test("orphan sweep: a row registered during the sweep survives it", NOT_ON_WINDOWS, async (t) => {
  // The round-2 registry race, regression-tested: the startup sweep reads the
  // dead server's file, then this server registers its own process while the
  // sweep is still in its `ps` calls. The sweep must delete only the dead
  // rows from the foreign file and leave this server's own file (and its live
  // row) untouched.
  const regDir = mkdtempSync(join(scratch, "reg-2-"));
  const savedRegDir = process.env.VIBE_ACP_REGISTRY_DIR;
  process.env.VIBE_ACP_REGISTRY_DIR = regDir;
  t.after(() => {
    if (savedRegDir === undefined) delete process.env.VIBE_ACP_REGISTRY_DIR;
    else process.env.VIBE_ACP_REGISTRY_DIR = savedRegDir;
  });

  const dead = await deadPid();
  const other = spawn("sleep", ["120"], { cwd: scratch, stdio: "ignore", detached: true });
  await new Promise<void>((resolve) => {
    other.once("spawn", () => resolve());
    other.once("error", () => resolve());
  });
  if (!other.pid) {
    t.skip("could not spawn a stand-in process");
    return;
  }
  t.after(() => {
    try {
      other.kill("SIGKILL");
    } catch {
      // already dead
    }
  });

  // One dead-server row in the foreign file; the sweep will visit it.
  writeFileSync(
    join(regDir, `pids.${dead}.json`),
    JSON.stringify({
      [String(other.pid)]: { pid: other.pid, serverPid: dead, cwd: scratch, createdAt: Date.now() },
    }),
  );

  // Constructing the pool starts the sweep (after the first tick) and, via
  // acquire, registers this server's own process into its own file. A scripted
  // fake agent keeps the spawn light; its command line is irrelevant here
  // (the sweep only ever visits files that already existed at its readdir).
  const pool = new VibeAgentPool({
    command: "node",
    args: [FAKE_AGENT, "default"],
  });
  const acquired = await pool.acquire(scratch);
  const ownPid = acquired.client.pid;
  t.after(async () => {
    // Awaited (not fire-and-forget): with the row dropped only after the
    // process is dead, an unawaited teardown could leave the test's own row
    // behind — which the next startup sweep would then treat as a live
    // server's row (this pid is alive) and keep.
    await pool.disposeAll();
  });
  if (!ownPid) throw new Error("the pool did not spawn a process");

  // Wait for the sweep to finish with the dead server's file (rows removed →
  // file deleted when empty).
  const deadline = Date.now() + 5000;
  while (existsSync(join(regDir, `pids.${dead}.json`)) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(
    !existsSync(join(regDir, `pids.${dead}.json`)),
    "the dead server's rows were removed (file deleted when empty)",
  );

  // This server's own file still carries its live row — the sweep never
  // clobbered a row written during its own run.
  const ownFiles = readdirSync(regDir).filter((name) =>
    new RegExp(`^pids\\.${process.pid}-[0-9a-f]{6}\\.json$`).test(name),
  );
  assert.equal(ownFiles.length, 1, "this server has exactly one registry file");
  const own = JSON.parse(readFileSync(join(regDir, ownFiles[0]!), "utf8"));
  assert.equal(own[String(ownPid)]?.pid, ownPid, "the live row written during the sweep survived");
  acquired.release();
});

test("the startup sweep does not run after the pool is closed", NOT_ON_WINDOWS, async (t) => {
  // A pool that is unloaded before its first event-loop tick must not still
  // act on the shared registry files: pre-fix, the constructor's setTimeout(0)
  // sweep ran anyway — rewriting other servers' files (and, for live dead-row
  // agents, shelling out to `ps` and SIGKILLing) after the plugin had
  // announced it was gone, and delaying the shutdown. The dead-pid row needs
  // no `ps` (both pids are dead), so this is deterministic: disposeAll BEFORE
  // the first tick must leave the foreign row untouched.
  const regDir = mkdtempSync(join(scratch, "reg-3-"));
  const savedRegDir = process.env.VIBE_ACP_REGISTRY_DIR;
  process.env.VIBE_ACP_REGISTRY_DIR = regDir;
  t.after(() => {
    if (savedRegDir === undefined) delete process.env.VIBE_ACP_REGISTRY_DIR;
    else process.env.VIBE_ACP_REGISTRY_DIR = savedRegDir;
  });

  const dead = await deadPid();
  const dead2 = await deadPid();
  writeFileSync(
    join(regDir, `pids.${dead}.json`),
    JSON.stringify({
      [String(dead2)]: { pid: dead2, serverPid: dead, cwd: scratch, createdAt: Date.now() },
    }),
  );

  // Construct (schedules the sweep for the next tick) and unload in the SAME
  // tick: the sweep must see `closed` and bail before it touches the row.
  const pool = new VibeAgentPool({});
  await pool.disposeAll();

  // Let the (now-bailed) sweep's tick fire and a beat more.
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(
    existsSync(join(regDir, `pids.${dead}.json`)),
    "a closed pool left the foreign registry file untouched",
  );
});
