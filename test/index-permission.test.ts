// The `vibe` tool's permission bridge on the Effect entry (P2-3).
//
// The tool relays one Vibe ask to `ctx.permission.assert` through
// `askViaPermissionInterruptible`, which forks the assertion as a DETACHED fiber
// the tool tracks. A cancelled call must not leave a live assertion, and — because
// the assertion input carries `save` — must not commit a saved allow-rule afterward.
// These tests drive a controllable fake `assert` (held open on a Deferred) and the
// tool fiber's own cancellation finalizer, so they are fully offline: no agent, no
// host, no network.

import test from "node:test";
import assert from "node:assert/strict";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";

import { askViaPermissionInterruptible } from "../index.ts";

const CONTEXT = { sessionID: "s-1", agent: "build", messageID: "m-1", id: "call-1" };

/** A controllable fake host assertion: held open on a Deferred (interruptible),
 * and a "save" that commits only once the decision is actually answered — the
 * shape of the real host, where an "always" grant is the reply path. */
function makeHoldableAssert() {
  const decision = Deferred.makeUnsafe();
  const state = { started: false, saveRan: false };
  const assertFn = () =>
    Effect.gen(function* () {
      state.started = true;
      yield* Deferred.await(decision); // the pending user decision — interruptible
      state.saveRan = true; // an "always" grant commits only once answered
    });
  return { assertFn, state, resolve: () => Deferred.succeed(decision, undefined) };
}

async function waitFor(probe: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (probe()) return;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("a cancelled tool call interrupts its pending assertion and commits no saved grant", async () => {
  const { assertFn, state } = makeHoldableAssert();
  const fibers = new Set<Fiber.Fiber<void, unknown>>();
  let finalizerRan = false;

  // The tool fiber: exactly the wiring vibeTool.execute uses — a finalizer that
  // interrupts and joins the run's assertions, then the interruptible ask.
  const body = Effect.gen(function* () {
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* Fiber.interruptAll(fibers);
        finalizerRan = true;
      }),
    );
    yield* Effect.promise(() =>
      askViaPermissionInterruptible(
        { permissionEffect: { assert: assertFn } },
        CONTEXT,
        "bash: git push",
        "bash: git push",
        "Vibe wants to act",
        fibers,
      ).then(
        () => "allowed",
        (e) => (e instanceof Error && e.name === "Tool.Error" ? { err: e } : "refused"),
      ),
    );
  });
  const fiber = Effect.runFork(Effect.scoped(body));

  // The assert went pending: the ask forked it and registered it in the set.
  await waitFor(() => fibers.size === 1 && state.started);
  const assertion = [...fibers][0]!;

  // The call is cancelled: the tool fiber is interrupted.
  await Effect.runPromise(Fiber.interrupt(fiber));
  await waitFor(() => finalizerRan, 2_000);
  await waitFor(() => fibers.size === 0, 2_000);

  // (a) the assertion is interrupted and JOINED — it does not outlive the call.
  const assertExit = await Effect.runPromise(Fiber.await(assertion));
  assert.equal(Exit.isSuccess(assertExit), false, "the assertion did not settle as an approval");
  assert.ok(Exit.isFailure(assertExit), "the assertion settled as a failure");
  assert.ok(Cause.hasInterrupts(assertExit.cause), "the assertion was interrupted, not left running");
  assert.ok(finalizerRan, "the tool's cancellation finalizer ran");
  assert.equal(fibers.size, 0, "the run no longer tracks a live assertion");

  // (b) no saved grant committed afterward: the "always" path never ran.
  assert.equal(state.saveRan, false, "a cancelled call commits no saved allow-rule");
});

test("an approved assertion resolves true and commits the grant", async () => {
  const { assertFn, state, resolve } = makeHoldableAssert();
  const fibers = new Set<Fiber.Fiber<void, unknown>>();
  const promise = askViaPermissionInterruptible(
    { permissionEffect: { assert: assertFn } },
    CONTEXT,
    "bash: git push",
    "bash: git push",
    "Vibe wants to act",
    fibers,
  );
  await waitFor(() => fibers.size === 1);
  const assertion = [...fibers][0]!;
  await Effect.runPromise(resolve()); // the user approves (and "always")
  assert.equal(await promise, true, "approval resolves true");
  const exit = await Effect.runPromise(Fiber.await(assertion));
  assert.ok(Exit.isSuccess(exit), "the assertion settled as an approval");
  assert.equal(state.saveRan, true, "the grant committed on approval");
  assert.equal(fibers.size, 0, "the settled assertion is no longer tracked");
});

test("a rejection with feedback rethrows the Tool.Error so the run ends with the reason", async () => {
  const feedback = Object.assign(new Error("no — use staging, not prod"), { name: "Tool.Error" });
  const fibers = new Set<Fiber.Fiber<void, unknown>>();
  const promise = askViaPermissionInterruptible(
    { permissionEffect: { assert: () => Effect.fail(feedback) } },
    CONTEXT,
    "bash: git push",
    "bash: git push",
    "Vibe wants to act",
    fibers,
  );
  await assert.rejects(promise, (error: unknown) => error === feedback, "the reason is rethrown, not swallowed");
  assert.equal(fibers.size, 0, "the settled assertion is no longer tracked");
});

test("a plain rejection (no feedback) resolves false, refusing only this request", async () => {
  const fibers = new Set<Fiber.Fiber<void, unknown>>();
  const promise = askViaPermissionInterruptible(
    { permissionEffect: { assert: () => Effect.fail(new Error("denied by a rule")) } },
    CONTEXT,
    "bash: git push",
    "bash: git push",
    "Vibe wants to act",
    fibers,
  );
  assert.equal(await promise, false, "a plain failure refuses this request (Vibe takes another way)");
  assert.equal(fibers.size, 0, "the settled assertion is no longer tracked");
});
