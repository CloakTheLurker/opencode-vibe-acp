import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EMPTY_USAGE,
  carryCounters,
  contextFromUpdate,
  countsFromResponse,
  countsFromUpdate,
  finishReason,
  lastCallUsage,
  make,
  sameCounts,
} from "../../src/provider/convert.ts";

test("converter: text streams as start/delta/end, reasoning as its own block", () => {
  const convert = make();
  const parts = [
    ...convert({ type: "text", text: "Hel" }),
    ...convert({ type: "text", text: "lo" }),
    ...convert({ type: "reasoning", text: "hmm" }),
    ...convert({ type: "text", text: " again" }),
    ...convert({ type: "finish", reason: "stop", raw: "end_turn" }),
  ];
  const types = parts.map((p) => p.type);
  assert.deepEqual(types, ["text-start", "text-delta", "text-delta", "text-end", "reasoning-start", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-end", "finish"]);
  const finish = parts.at(-1)!;
  assert.equal(finish.type, "finish");
  if (finish.type === "finish") {
    assert.deepEqual(finish.finishReason, { unified: "stop", raw: "end_turn" });
  }
});

test("converter: a tool call is provider-executed, its result terminal", () => {
  const convert = make();
  const call = convert({ type: "tool-call", id: "c1", tool: "bash", input: { command: "ls" } });
  assert.equal(call[0]!.type, "tool-call");
  if (call[0]!.type === "tool-call") {
    assert.equal(call[0]!.providerExecuted, true);
    assert.equal(call[0]!.toolCallId, "c1");
    assert.equal(call[0]!.input, JSON.stringify({ command: "ls" }));
  }
  const result = convert({ type: "tool-result", id: "c1", tool: "bash", text: "ok", isError: false });
  assert.equal(result[0]!.type, "tool-result");
  if (result[0]!.type === "tool-result") {
    assert.equal(result[0]!.result, "ok");
    assert.equal(result[0]!.isError, false);
  }
});

test("converter: nothing is emitted after finish", () => {
  const convert = make();
  convert({ type: "finish", reason: "stop", raw: "end_turn" });
  assert.deepEqual(convert({ type: "text", text: "late" }), []);
});

test("converter: usage travels with the finish", () => {
  const convert = make();
  const usage = lastCallUsage(
    { input: 100, cached: 40, output: 10 },
    { input: 0, cached: 0, output: 0 },
    110,
    { input: 0, cached: 0, output: 0 },
  )!;
  // A single call: the usage event is silent, the finish carries it.
  convert({ type: "usage", usage });
  const parts = convert({ type: "finish", reason: "stop", raw: "end_turn" });
  assert.equal(parts.length, 1);
  const finish = parts[0]!;
  if (finish.type === "finish") {
    assert.equal(finish.usage.inputTokens?.total, 100);
    assert.equal(finish.usage.outputTokens?.total, 10);
  }
});

test("countsFromResponse reads the ACP PromptResponse.usage shape", () => {
  assert.deepEqual(countsFromResponse({ inputTokens: 10, outputTokens: 3, totalTokens: 13 }), { input: 10, output: 3 });
  assert.deepEqual(countsFromResponse({ inputTokens: 10, cachedReadTokens: 4, outputTokens: 3 }), {
    input: 10,
    cached: 4,
    output: 3,
  });
  assert.equal(countsFromResponse(null), undefined);
  assert.equal(countsFromResponse({}), undefined);
});

test("countsFromUpdate reads the usage_update _meta shape", () => {
  assert.deepEqual(countsFromUpdate({ _meta: { promptTokens: 5, completionTokens: 2 } }), { input: 5, output: 2 });
  assert.deepEqual(countsFromUpdate({ _meta: { promptTokens: 5, cachedTokens: 1, completionTokens: 2 } }), {
    input: 5,
    cached: 1,
    output: 2,
  });
  assert.equal(countsFromUpdate({}), undefined);
});

test("contextFromUpdate: used is the newest call, zero means none", () => {
  assert.equal(contextFromUpdate({ used: 28 }), 28);
  assert.equal(contextFromUpdate({ used: 0 }), undefined);
  assert.equal(contextFromUpdate({}), undefined);
});

test("sameCounts and carryCounters keep a counter that did not move", () => {
  assert.equal(sameCounts({ input: 1, output: 2 }, { input: 1, output: 2 }), true);
  assert.equal(sameCounts({ input: 1 }, { input: 2 }), false);
  // An update that omits cached does not drop a carried baseline.
  assert.deepEqual(carryCounters({ input: 9, output: 3 }, { input: 5, cached: 4, output: 1 }), {
    input: 9,
    cached: 4,
    output: 3,
  });
  assert.deepEqual(carryCounters(undefined, { input: 5 }), { input: 5 });
  assert.deepEqual(carryCounters({ output: 2 }, undefined), { output: 2 });
});

test("lastCallUsage: the prompt is the final call's, the output the turn's growth", () => {
  // Baseline zero; one call bracketed by the before/after snapshots, `used` confirming it.
  const usage = lastCallUsage(
    { input: 100, cached: 40, output: 12 },
    { input: 0, cached: 0, output: 0 },
    112,
    { input: 0, cached: 0, output: 0 },
  )!;
  assert.equal(usage.inputTokens.total, 100);
  assert.equal(usage.inputTokens.noCache, 60); // 100 - 40
  assert.equal(usage.inputTokens.cacheRead, 40);
  assert.equal(usage.inputTokens.cacheWrite, undefined);
  assert.equal(usage.outputTokens.total, 12);
});

test("lastCallUsage: output is the delta from the baseline, not the raw count", () => {
  // A session that already counted 5 output; this turn added 7 (12 total).
  const usage = lastCallUsage(
    { input: 100, output: 12 },
    { input: 0, output: 5 },
    112,
    { input: 0, output: 5 },
  )!;
  assert.equal(usage.outputTokens.total, 7);
});

test("lastCallUsage: a bracket that does not reproduce `used` leaves input unknown, output still reported", () => {
  // prompt 100 + output 12 = 112, but `used` says 99: the bracket spans more than
  // one call, so the input side stays unknown rather than being guessed — but the
  // turn's own output is still the fact the host needs.
  const usage = lastCallUsage({ input: 100, output: 12 }, { input: 0, output: 0 }, 99, { input: 0, output: 0 })!;
  assert.equal(usage.inputTokens.total, undefined);
  assert.equal(usage.outputTokens.total, 12);
});

test("lastCallUsage: no `used` means no bracket, so input is unknown", () => {
  const usage = lastCallUsage(
    { input: 100, output: 12 },
    { input: 0, output: 0 },
    undefined,
    { input: 0, output: 0 },
  )!;
  assert.equal(usage.inputTokens.total, undefined);
  assert.equal(usage.outputTokens.total, 12);
});

test("lastCallUsage: a counter below its baseline is a reset, not a negative", () => {
  // Output went from 50 to 10: a reset, so the whole count is this turn's. The
  // bracket fails (100 + 10 != 110), so only the output — which never repeats —
  // is reported, from the reset.
  const usage = lastCallUsage(
    { input: 100, output: 10 },
    { input: 100, output: 50 },
    110,
    { input: 0, output: 50 },
  )!;
  assert.equal(usage.outputTokens.total, 10);
});

test("lastCallUsage: cached above input leaves the split unknown, not clamped", () => {
  // `used` confirms the bracket (69519 + 5), so the input side is reported — but
  // with the cached part larger than it, which Vibe itself refuses to produce: the
  // non-cached split stays unknown instead of being clamped to a zero.
  const usage = lastCallUsage(
    { input: 69_519, cached: 499_712, output: 5 },
    { input: 0, cached: 0, output: 0 },
    69_524,
    { input: 0, cached: 0, output: 0 },
  )!;
  assert.equal(usage.inputTokens.total, 69_519);
  assert.equal(usage.inputTokens.cacheRead, 499_712);
  assert.equal(usage.inputTokens.noCache, undefined); // 499712 > 69519: unknown, not a zero
});

test("finishReason maps Vibe's stopReasons", () => {
  assert.equal(finishReason("end_turn"), "stop");
  assert.equal(finishReason("max_tokens"), "length");
  // A cancel the stream survived is a steering stop, not a failed answer: the
  // next step follows with the steering text.
  assert.equal(finishReason("cancelled"), "stop");
  assert.equal(finishReason(undefined), "other");
});

test("EMPTY_USAGE is all unknowns", () => {
  assert.equal(EMPTY_USAGE.inputTokens.total, undefined);
  assert.equal(EMPTY_USAGE.outputTokens.total, undefined);
});
