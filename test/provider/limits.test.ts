import assert from "node:assert/strict";
import { test } from "node:test";

import { parseLimits, readLimits, type LimitsInput } from "../../src/provider/limits.ts";

function doc(models: Array<Record<string, unknown>>): string {
  return JSON.stringify({ account1: { payload: { models } } });
}

const M = (id: string, window: number, vision: boolean, aliases: string[] = []): Record<string, unknown> => ({
  id,
  label: id,
  max_context_length: window,
  capabilities: { vision },
  aliases,
});

test("a plain catalogue answers by exact id", () => {
  const limits = parseLimits(doc([M("a", 1_000_000, true), M("b", 262_144, false)]));
  assert.equal(limits.context("a"), 1_000_000);
  assert.equal(limits.vision("a"), true);
  assert.equal(limits.context("b"), 262_144);
  assert.equal(limits.vision("b"), false);
});

test("aliases answer only when one distinct value claims them", () => {
  const limits = parseLimits(
    doc([
      M("a", 1_000_000, true, ["shared"]),
      M("b", 262_144, false, ["other"]),
    ]),
  );
  assert.equal(limits.context("shared"), 1_000_000);
  assert.equal(limits.vision("other"), false);
  // Two entries claim the same alias with different windows: unknown.
  const conflict = parseLimits(
    doc([
      M("a", 1_000_000, true, ["shared"]),
      M("b", 262_144, false, ["shared"]),
    ]),
  );
  assert.equal(conflict.context("shared"), undefined);
  // The same value twice is not a conflict.
  const repeated = parseLimits(doc([M("a", 1_000_000, true, ["shared"]), M("a2", 1_000_000, true, ["shared"])]));
  assert.equal(repeated.context("shared"), 1_000_000);
});

test("an id claimed twice with different windows is unknown, not last-wins", () => {
  const limits = parseLimits(doc([M("a", 1_000_000, true), M("a", 262_144, true)]));
  assert.equal(limits.context("a"), undefined);
});

test("window and vision are independent facts", () => {
  const limits = parseLimits(
    doc([
      { id: "a", label: "a", max_context_length: 1_000_000, aliases: [] }, // no capabilities
      { id: "b", label: "b", capabilities: { vision: false }, aliases: [] }, // no window
    ]),
  );
  assert.equal(limits.context("a"), 1_000_000);
  assert.equal(limits.vision("a"), undefined);
  assert.equal(limits.context("b"), undefined);
  assert.equal(limits.vision("b"), false);
});

test("malformed documents answer nothing, never a throw", () => {
  for (const text of ["", "not json", "[]", "{}", '{"k": {"payload": {}}}']) {
    const limits = parseLimits(text);
    assert.equal(limits.context("x"), undefined);
    assert.equal(limits.vision("x"), undefined);
  }
});

test("non-positive and non-integer windows are not windows", () => {
  for (const window of [0, -5, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const limits = parseLimits(doc([{ id: "a", label: "a", max_context_length: window, aliases: [] }]));
    assert.equal(limits.context("a"), undefined);
  }
});

test("readLimits: no file means no limits, and the seam speaks for one", () => {
  const missing = readLimits({ home: "/nonexistent/vibe-home-xyz" });
  assert.equal(missing.context("a"), undefined);
  const seam: LimitsInput = {
    read: () => doc([M("a", 1_000_000, true)]),
  };
  assert.equal(readLimits(seam).context("a"), 1_000_000);
});
