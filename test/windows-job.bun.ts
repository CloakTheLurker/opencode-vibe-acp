// Windows Job Object containment, end to end. Needs Bun (`bun:ffi`) on Windows:
//
//   bun run test/windows-job.bun.ts
//
// It proves what `taskkill /T` cannot: a grandchild whose parent already exited
// (so no parent link reaches it) still dies with the job. Exits non-zero on failure.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpClient } from "../src/acp-client.ts";
import { contain, jobsAvailable } from "../src/containment.ts";

if (process.platform !== "win32") {
  console.log("skip: Windows only");
  process.exit(0);
}
assert.ok(jobsAvailable(), "bun:ffi and kernel32 are available");

/** Node, so the tree is ordinary processes regardless of the runner. */
const NODE = process.env.NODE_EXE ?? "node";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(probe: () => boolean, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return probe();
}

// 1. An orphaned grandchild: the parent starts it, writes its pid, and exits.
{
  const dir = mkdtempSync(join(tmpdir(), "vibe-job-"));
  const pidFile = join(dir, "grandchild.pid");
  const parent = spawn(
    NODE,
    [
      "-e",
      `setTimeout(() => {
        const g = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true, windowsHide: true });
        g.unref();
        require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
        process.exit(0);
      }, 300);`,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  const job = contain(parent.pid);
  assert.ok(job, "the parent was assigned to a job");
  assert.ok(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0), "the grandchild started");
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  assert.ok(await waitFor(() => parent.exitCode !== null), "the parent exited");
  assert.ok(alive(grandchild), "the orphaned grandchild still runs");
  assert.equal(job.active(), 1, "the job still holds the orphan");
  job.terminate();
  assert.ok(await waitFor(() => job.active() === 0), "the job is empty after TerminateJobObject");
  assert.ok(await waitFor(() => !alive(grandchild)), "the orphan is gone");
  job.close();
  console.log("ok - an orphaned grandchild dies with the job");
}

// 2. Closing the handle alone (kill-on-close) ends the tree.
{
  const child = spawn(NODE, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const job = contain(child.pid);
  assert.ok(job);
  job.close();
  assert.ok(await waitFor(() => child.exitCode !== null || child.signalCode !== null), "kill-on-close ended the child");
  console.log("ok - closing the job handle ends the tree");
}

// 3. AcpClient: contained by default on Windows, and close() confirms an empty job.
{
  const dir = mkdtempSync(join(tmpdir(), "vibe-job-client-"));
  const pidFile = join(dir, "grandchild.pid");
  const client = new AcpClient({
    command: NODE,
    args: [
      "-e",
      `const g = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
       require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
       process.stdin.resume();`,
    ],
    cwd: dir,
  });
  assert.equal(client.contained, true, "the client holds its child in a job");
  assert.ok(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0), "the grandchild started");
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  const result = await client.close();
  assert.equal(result.confirmed, true, result.note);
  assert.ok(await waitFor(() => !alive(grandchild)), "the grandchild is gone");
  console.log("ok - AcpClient contains and confirms its tree");
}

console.log("all Windows job checks passed");
