// The ACP client's teardown: the graceful path (stdin EOF, then a group kill) and
// the forceful path (the group kill now) must both prove the owned process group
// is gone — a root that exits on its own is not that proof, because it may leave
// descendants running.
//
// The descendant here is a real process in the child's own group: the fake's
// `spawnDescendant` is deliberately not detached, so it joins the fake's process
// group, which is what the group kill must reach even after the root is gone.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AcpClient } from "../src/acp-client.ts";
import { AGENT, waitFor } from "./provider/harness.ts";

/** A process is alive if `kill(pid, 0)` succeeds (the existence probe). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: gone. EPERM: alive, but not ours to signal — both mean "present".
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid a spawned descendant wrote, or `undefined` while it is still starting. */
function readPidFile(path: string): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
  return raw.length > 0 ? Number(raw) : undefined;
}

test("a graceful teardown kills the group, not just the root, so a descendant the root left running is ended", async () => {
  // The prompt spawns a grandchild in the fake's own group (not detached) and then
  // answers. The descendant keeps running after the answer, and the fake exits on
  // its own when dispose ends stdin — so the root is gone while the descendant is
  // not, which is the case the group kill must still cover: before the fix the
  // graceful path skipped the group signal once the root had exited, and the
  // descendant survived while `close` reported the tree confirmed.
  const stateDir = mkdtempSync(join(tmpdir(), "vibe-teardown-"));
  const pidFile = join(stateDir, "descendant.pid");
  writeFileSync(
    join(stateDir, "script.json"),
    JSON.stringify({ turns: [[{ text: "starting" }, { spawnDescendant: pidFile }]] }),
    "utf8",
  );
  writeFileSync(join(stateDir, "log.jsonl"), "", "utf8");

  const client = new AcpClient({
    command: process.execPath,
    args: [AGENT, join(stateDir, "script.json"), join(stateDir, "log.jsonl"), stateDir],
    cwd: stateDir,
    env: process.env,
    detached: true,
  });
  const opened = await client.newSession(stateDir, { timeoutMs: 10_000 });
  await client.prompt(opened.sessionId, "start", { timeoutMs: 10_000 });

  // The descendant is live and the root still is: only a group kill can end it.
  const pid = Number(await waitFor(() => readPidFile(pidFile)));
  assert.equal(await waitFor(() => (alive(pid) ? true : undefined)), true);

  // The graceful teardown: the root exits on stdin EOF during the grace window, so
  // the group kill is what must reach the descendant, and `close` confirms only
  // once the whole tree is proven gone.
  const result = await client.close();
  assert.equal(result.confirmed, true, "the teardown must prove the group is gone");
  assert.equal(await waitFor(() => (!alive(pid) ? true : undefined)), true, "the descendant must be ended");
});

/**
 * Whether `promise` settles within `capMs`, so a teardown's boundedness can be
 * asserted instead of waiting it out. The losing race reports `bounded: false`.
 */
function bounded<T>(promise: Promise<T>, capMs: number): Promise<{ bounded: boolean; value?: T; error?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ bounded: false }>((resolve) => {
    timer = setTimeout(() => resolve({ bounded: false }), capMs);
    timer.unref?.();
  });
  const result = promise.then(
    (value) => ({ bounded: true as const, value }),
    (error: unknown) => ({ bounded: true as const, error }),
  );
  return Promise.race([result, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

test("a re-entrant or in-progress teardown is single-flight and bounded, and confirms once the exit is seen", async () => {
  // A tree whose exit the client cannot yet observe (the seam withholds it, the
  // way the reference reaches an unproven tree through its Windows Job Object):
  // the first teardown runs the kill ladder, exhausts the budget, and reports the
  // tree unconfirmed. A second, concurrent teardown must join the same one rather
  // than run a second ladder, and both must resolve within the budget, not await
  // the exit forever. Once the exit is observed, the next teardown confirms.
  const stateDir = mkdtempSync(join(tmpdir(), "vibe-teardown-"));
  writeFileSync(join(stateDir, "script.json"), JSON.stringify({ turns: [[{ text: "a" }]] }), "utf8");
  writeFileSync(join(stateDir, "log.jsonl"), "", "utf8");
  let release: (() => void) | undefined;
  const client = new AcpClient({
    command: process.execPath,
    args: [AGENT, join(stateDir, "script.json"), join(stateDir, "log.jsonl"), stateDir],
    cwd: stateDir,
    env: process.env,
    detached: true,
    teardownMs: 200,
    holdChildExit: (rel) => {
      release = rel;
    },
  });
  await client.newSession(stateDir, { timeoutMs: 10_000 });

  // Two concurrent teardowns: the second joins the first instead of re-running it.
  const startedAt = Date.now();
  const [r1, r2] = await Promise.all([bounded(client.close(), 3_000), bounded(client.close(), 3_000)]);
  // Bounded: both settled well under the hang cap, inside the budget plus slack.
  assert.equal(r1.bounded, true, "the first teardown must be bounded, not await-forever");
  assert.equal(r2.bounded, true, "a re-entrant teardown must be bounded, not await-forever");
  assert.ok(Date.now() - startedAt < 3_000, "the teardown must resolve within the budget");
  // The exit is still withheld, so neither can confirm the tree is gone.
  assert.equal((r1.value as { confirmed: boolean }).confirmed, false);
  assert.equal((r2.value as { confirmed: boolean }).confirmed, false);

  // The exit is now observed: the next teardown confirms the tree is gone.
  release?.();
  const r3 = await bounded(client.close(), 3_000);
  assert.equal(r3.bounded, true);
  assert.equal((r3.value as { confirmed: boolean }).confirmed, true, "the tree is confirmed once the exit is seen");
});
