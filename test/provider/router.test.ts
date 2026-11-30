// The generation router (ARCHITECTURE §3.8): which runtime a request belongs to, and
// that a registration is only ever removed by the generation that owns it.
//
// These cases use the `Sessions` type as an opaque handle — no child is started —
// because the map is what is under test, not the runtime in it.
//
// Ported from the MIT-licensed opencode-vibe-agent.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Sessions } from "../../src/provider/sessions.ts";
import { register, resolve, retire } from "../../src/provider/router.ts";

/** A stand-in for one activation's runtime: the map only compares identities. */
function runtime(): Sessions {
  return {} as Sessions;
}

test("a registered generation resolves to its own runtime", () => {
  const first = runtime();
  register("generation-a", first);
  assert.equal(resolve("generation-a"), first);
  assert.equal(resolve("generation-unknown"), undefined);
  assert.equal(resolve(undefined), undefined);
});

test("a retired generation resolves nowhere", () => {
  const first = runtime();
  register("generation-b", first);
  retire("generation-b", first);
  assert.equal(resolve("generation-b"), undefined);
});

test("a stale finalizer cannot remove a newer registration of the same id", () => {
  const stale = runtime();
  const live = runtime();
  register("generation-c", stale);
  // The location was reloaded before the stale finalizer ran: the id now belongs
  // to another generation, whose runtime must survive it.
  register("generation-c", live);
  retire("generation-c", stale);
  assert.equal(resolve("generation-c"), live);
  retire("generation-c", live);
  assert.equal(resolve("generation-c"), undefined);
});

test("retiring an id that was never registered changes nothing", () => {
  const first = runtime();
  register("generation-d", first);
  retire("generation-never-registered", first);
  assert.equal(resolve("generation-d"), first);
  retire("generation-d", first);
});
