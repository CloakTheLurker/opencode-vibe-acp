import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

import { VibeAgentPool } from "../src/pool.ts";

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
test("orphan sweep: reaps a dead server's vibe-acp, spares a recycled pid", async (t) => {
  const regDir = mkdtempSync(join(scratch, "reg-"));
  process.env.VIBE_ACP_REGISTRY_DIR = regDir;
  t.after(() => delete process.env.VIBE_ACP_REGISTRY_DIR);

  const dead = await deadPid();

  // (a) a real vibe-acp, if available on PATH. Spawn can fail asynchronously
  // (ENOENT) — race the error event so the advertised skip path is reachable.
  const vibe = spawn("vibe-acp", [], { cwd: scratch, stdio: "ignore", detached: true });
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
  await pool.disposeAll();

  // Give the kills a beat to take effect before asserting.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(alive(vibe.pid), false, "the dead server's vibe-acp was reaped");
  assert.equal(alive(other.pid), true, "a non-vibe process at a stale pid was spared");
  other.kill("SIGKILL");
});
