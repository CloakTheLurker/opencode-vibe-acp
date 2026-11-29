import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { VibeAgentPool, type VibeMode, type VibePermission } from "../src/pool.ts";
import { runVibeTask, VibeAcpError, pathFromTitle, type PermissionAsk } from "../src/vibe.ts";
import { isCompatibleAgentVersion, parseSemver } from "../src/protocol.ts";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(here, "fake-agent.mjs");

const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-test-"));

interface RunOverrides {
  prompt?: string;
  mode?: string;
  permission?: string;
  timeoutSeconds?: number;
  silenceMs?: number;
  ask?: (ask: PermissionAsk) => Promise<boolean>;
  askResult?: boolean;
  signal?: AbortSignal;
  cwd?: string;
}

function makePool(behavior?: string, opts: { cwd?: string; [k: string]: unknown } = {}) {
  const cwd = opts.cwd ?? mkdtempSync(join(scratch, `${behavior ?? "default"}-`));
  const { cwd: _ignore, ...rest } = opts;
  const pool = new VibeAgentPool({
    command: "node",
    args: [FAKE_AGENT, behavior ?? "default"],
    cwd,
    ephemeral: true,
    idleMs: 0,
    maxProcesses: 2,
    ...rest,
  });
  return { pool, cwd };
}

function run(behavior?: string, overrides: RunOverrides & { cwd?: string } = {}) {
  const { cwd, ...rest } = overrides;
  const created = makePool(behavior, { cwd });
  const pool = created.pool;
  const dir = created.cwd;
  const progress: string[] = [];
  const askCalls: PermissionAsk[] = [];
  const promise = runVibeTask({
    pool,
    cwd: dir,
    prompt: rest.prompt ?? "Say hello to the test harness.",
    mode: (rest.mode as VibeMode | undefined) ?? "smart-approve",
    permission: (rest.permission as VibePermission | undefined) ?? "approve",
    timeoutSeconds: rest.timeoutSeconds ?? 30,
    silenceMs: rest.silenceMs,
    onProgress: (p) => progress.push(p.status),
    ask: rest.ask
      ? rest.ask
      : (ask) => {
          askCalls.push(ask);
          return Promise.resolve(rest.askResult ?? true);
        },
    signal: rest.signal,
  });
  return { pool, cwd: dir, progress, askCalls, promise };
}

test.after(() => rmSync(scratch, { recursive: true, force: true }));

test("happy path: trivial prompt, streamed progress, correct final text", async () => {
  const { pool, progress, promise } = run("default");
  const result = await promise;
  assert.match(result.text, /Echo:/);
  assert.ok(result.stopReason === "end_turn");
  assert.equal(result.cancelled, false);
  assert.ok(result.usage && result.usage.totalTokens > 0, "usage reported");
  assert.ok(progress.length > 0, "progress streamed");
  assert.ok(progress.some((s) => s.includes("starting")));
  await pool.disposeAll();
});

test("file-writing prompt: file exists, progress showed the tool stage", async () => {
  const dir = mkdtempSync(join(scratch, "tool-file-"));
  const marker = join(dir, "marker.txt");
  const { pool, progress, promise } = run("tool-file", {
    cwd: dir,
    prompt: `Write the marker file at ${marker} with any content.`,
  });
  const result = await promise;
  assert.ok(result.toolCount >= 1, "at least one tool call");
  assert.ok(progress.some((s) => s.startsWith("running:")), "progress showed a tool stage");
  assert.ok(result.filesTouched.length >= 1, "files touched reported");
  assert.ok(existsSync(marker), "marker file was written");
  await pool.disposeAll();
});

test("cancel mid-turn: no orphan, reported as cancelled", async () => {
  const controller = new AbortController();
  const { pool, promise } = run("slow", { permission: "approve", signal: controller.signal });
  await new Promise((r) => setTimeout(r, 400)); // turn is well underway
  controller.abort();
  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(result.stopReason, "cancelled");
  await pool.disposeAll();
  assert.equal(pool.size, 0, "no warm process left after dispose");
});

test("cancel during cold start: reported as cancelled, not timed out", async () => {
  const controller = new AbortController();
  const { pool, promise } = run("coldstart", { prompt: "cancel me early", signal: controller.signal });
  // Abort right away: session/new is still pending (800ms), so the abort hits
  // the handshake, not the prompt.
  await new Promise((r) => setTimeout(r, 100));
  controller.abort();
  const result = await promise;
  assert.equal(result.cancelled, true, "reported as cancelled");
  assert.ok(!/timeout|stall/i.test(result.stopReason), "not reported as a timeout");
  await pool.disposeAll();
});

test("process killed mid-turn: prompt settles with an error, no hang", async () => {
  const { pool, promise } = run("crash");
  const started = Date.now();
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VibeAcpError);
    assert.match(error.message, /exited before answering/);
    return true;
  });
  assert.ok(Date.now() - started < 10_000, "settled quickly, did not wait out the budget");
  await pool.disposeAll();
});

test("auth not set up (spawn fails): error names the setup step", async () => {
  const pool = new VibeAgentPool({
    command: "/nonexistent/vibe-acp-binary",
    cwd: scratch,
    ephemeral: true,
    idleMs: 0,
  });
  await assert.rejects(
    runVibeTask({
      pool,
      cwd: scratch,
      prompt: "hi",
      timeoutSeconds: 5,
      silenceMs: 2000,
    }),
    (error) => {
      assert.ok(error instanceof VibeAcpError);
      // The message must tell the user how to fix it: install or sign in.
      assert.match(error.message, /vibe-acp is not installed|vibe --setup|MISTRAL_API_KEY/i);
      return true;
    },
  );
  await pool.disposeAll();
});

test("JSON-RPC error mid-turn: clean failure, no crash", async () => {
  const { pool, promise } = run("rpc-error");
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VibeAcpError);
    assert.match(error.message, /boom: agent internal error/);
    return true;
  });
  await pool.disposeAll();
});

test("silence timeout path triggers", async () => {
  const { pool, promise } = run("silent", { silenceMs: 300, timeoutSeconds: 30 });
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VibeAcpError);
    assert.match(error.message, /no update from the agent/i);
    return true;
  });
  await pool.disposeAll();
});

test("two concurrent calls on the same cwd: refcount holds, no cross-kill", async () => {
  const { pool, cwd, promise: slow } = run("slow");
  // Second call on the same warm process while the first is still running.
  // Both are "slow" turns (same agent behavior); the point is they run
  // concurrently on one process without either killing it.
  const fast = runVibeTask({
    pool,
    cwd,
    prompt: "second concurrent call",
    permission: "approve",
    timeoutSeconds: 30,
  });
  const [slowResult, fastResult] = await Promise.all([slow, fast]);
  assert.match(slowResult.text, /chunk 16/);
  assert.match(fastResult.text, /chunk 16/);
  // Two distinct ACP sessions on the same process: the warm pool multiplexes.
  assert.ok(slowResult.sessionId && fastResult.sessionId);
  assert.notEqual(slowResult.sessionId, fastResult.sessionId, "distinct sessions");
  // One shared warm process served both; the first call's end() must not have
  // killed it while the second was mid-prompt.
  assert.equal(pool.size, 1, "one shared warm process remained");
  await pool.disposeAll();
});

test("two concurrent calls on different cwds: two processes, independent", async () => {
  const a = run("default", { prompt: "call A" });
  const b = run("default", { prompt: "call B" });
  const [ra, rb] = await Promise.all([a.promise, b.promise]);
  assert.match(ra.text, /Echo: call A/);
  assert.match(rb.text, /Echo: call B/);
  await a.pool.disposeAll();
  await b.pool.disposeAll();
});

test("permission flow: ask -> prompt -> session grant; permanent never selected", async () => {
  const { pool, askCalls, promise } = run("permission", { permission: "ask" });
  const result = await promise;
  assert.ok(askCalls.length >= 1, "the permission prompt was invoked");
  assert.match(result.text, /Selected allow_always/, "session-scoped grant selected");
  assert.doesNotMatch(result.text, /allow_always_permanent/, "permanent grant never selected");
  await pool.disposeAll();
});

test("version gate: unknown agent version is refused loudly", async () => {
  const { pool, promise } = run("version-mismatch");
  await assert.rejects(promise, /not supported by this plugin/);
  await pool.disposeAll();
});

test("isCompatibleAgentVersion: 3.1.x yes, others no", () => {
  assert.equal(isCompatibleAgentVersion("3.1.5"), true);
  assert.equal(isCompatibleAgentVersion("3.1.9"), true);
  assert.equal(isCompatibleAgentVersion("3.2.0"), false);
  assert.equal(isCompatibleAgentVersion("3.0.4"), false);
  assert.equal(isCompatibleAgentVersion(undefined), false);
  assert.deepEqual(parseSemver("3.1.5"), [3, 1, 5]);
});

test("pathFromTitle: pulls the path out of edit/write titles only", () => {
  assert.equal(pathFromTitle("edit", "Edit src/foo.py"), "src/foo.py");
  assert.equal(pathFromTitle("edit", "Write /abs/path/marker.txt"), "/abs/path/marker.txt");
  assert.equal(pathFromTitle("edit", "write_file: ~/notes/todo.md"), "~/notes/todo.md");
  assert.equal(pathFromTitle("edit", "Replace config.json"), "config.json");
  assert.equal(pathFromTitle("edit", "Edit the main module"), undefined);
  assert.equal(pathFromTitle("execute", "Edit src/foo.py"), undefined, "non-edit kinds ignored");
  assert.equal(pathFromTitle("read", "Open src/foo.py"), undefined, "read kinds ignored");
});
