import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

import { VibeAgentPool, registryPath } from "../src/pool.ts";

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

  // (a) a real vibe-acp, if available on PATH; otherwise a stand-in whose
  // command line still matches the vibe detector.
  const vibe = spawn("vibe-acp", [], {
    cwd: scratch,
    stdio: "ignore",
    detached: true,
  });
  await new Promise<void>((r) => vibe.once("spawn", () => r()));
  if (!vibe.pid) {
    t.skip("vibe-acp not spawnable in this environment");
    return;
  }

  // (b) a process whose command line is unmistakably not vibe.
  const other = spawn("sleep", ["120"], { cwd: scratch, stdio: "ignore", detached: true });
  await new Promise<void>((r) => other.once("spawn", () => r()));
  if (!other.pid) {
    vibe.kill("SIGKILL");
    t.skip("could not spawn a stand-in process");
    return;
  }

  const records = {
    [String(vibe.pid)]: { pid: vibe.pid, serverPid: dead, cwd: scratch, createdAt: Date.now() },
    [String(other.pid)]: { pid: other.pid, serverPid: dead, cwd: scratch, createdAt: Date.now() },
  };
  writeFileSync(registryPath(), JSON.stringify(records, null, 2));

  // Constructing the pool runs the startup sweep.
  const pool = new VibeAgentPool({ cwd: scratch });

  await Promise.all([waitExit(vibe, 4000), waitExit(other, 200)]);
  await pool.disposeAll();

  // Give the kills a beat to take effect before asserting.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(alive(vibe.pid), false, "the dead server's vibe-acp was reaped");
  assert.equal(alive(other.pid), true, "a non-vibe process at a stale pid was spared");
  other.kill("SIGKILL");
});
