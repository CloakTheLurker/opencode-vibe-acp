// The placeholder a location gets when its Vibe runtime is missing or too old
// (`src/provider/placeholder.ts`), and the reply that model streams.

import assert from "node:assert/strict";
import test from "node:test";

import { VibeLanguageModel } from "../../src/provider/language-model.ts";
import {
  NOT_INSTALLED_MODEL,
  OUTDATED_MODEL,
  forgetRuntimeFailure,
  noteRuntimeFailure,
  placeholderModel,
  placeholderReply,
} from "../../src/provider/placeholder.ts";

/** Every part the stream produced, in order. */
async function parts(modelId: string) {
  const model = new VibeLanguageModel(modelId);
  const { stream } = await model.doStream({ headers: {} } as never);
  const reader = stream.getReader();
  const out: unknown[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
  }
  return out as Array<{ type: string; delta?: string; finishReason?: { unified?: string } }>;
}

test("placeholderModel: nothing without a noted failure", () => {
  forgetRuntimeFailure();
  assert.equal(placeholderModel(), undefined);
});

test("placeholderModel: the missing runtime is one text-only model", () => {
  noteRuntimeFailure({ kind: "missing" });
  const model = placeholderModel();
  assert.deepEqual(model, {
    id: NOT_INSTALLED_MODEL,
    name: "Vibe not installed — read the fix",
    thinking: [],
  });
});

test("placeholderModel: an outdated runtime names the version it found", () => {
  noteRuntimeFailure({ kind: "outdated", version: "3.1.5" });
  const model = placeholderModel();
  assert.equal(model?.id, OUTDATED_MODEL);
  assert.match(model!.name, /3\.1\.5/);
  assert.deepEqual(model?.thinking, []);
});

test("a later missing runtime replaces an outdated note", () => {
  noteRuntimeFailure({ kind: "outdated", version: "3.1.5" });
  noteRuntimeFailure({ kind: "missing" });
  assert.equal(placeholderModel()?.id, NOT_INSTALLED_MODEL);
});

test("placeholderReply: the install command, and nothing for a real model", () => {
  noteRuntimeFailure({ kind: "missing" });
  const reply = placeholderReply(NOT_INSTALLED_MODEL);
  assert.match(reply!, /uv tool install mistral-vibe/);
  assert.match(reply!, /vibe --setup/);
  assert.match(reply!, /VIBE_ACP_BIN/);
  assert.equal(placeholderReply("mistral-large-4-0"), undefined);
});

test("placeholderReply: the upgrade command, naming the found version", () => {
  noteRuntimeFailure({ kind: "outdated", version: "3.1.9" });
  const reply = placeholderReply(OUTDATED_MODEL);
  assert.match(reply!, /reports version 3\.1\.9/);
  assert.match(reply!, /needs 3\.2\.0 or newer/);
  assert.match(reply!, /uv tool upgrade mistral-vibe/);
});

test("placeholderReply: an outdated id with no note still names the floor", () => {
  forgetRuntimeFailure();
  const reply = placeholderReply(OUTDATED_MODEL);
  assert.match(reply!, /below 3\.2\.0/);
});

test("the placeholder answers as one text block and a normal stop", async () => {
  noteRuntimeFailure({ kind: "missing" });
  const out = await parts(NOT_INSTALLED_MODEL);
  assert.deepEqual(
    out.map((part) => part.type),
    ["stream-start", "text-start", "text-delta", "text-end", "finish"],
  );
  assert.match(out[2]!.delta!, /uv tool install mistral-vibe/);
  assert.equal(out[4]!.finishReason?.unified, "stop");
});

test("the outdated placeholder answers through the same path", async () => {
  noteRuntimeFailure({ kind: "outdated", version: "3.0.4" });
  const out = await parts(OUTDATED_MODEL);
  assert.match(out[2]!.delta!, /3\.0\.4/);
  assert.match(out[2]!.delta!, /uv tool upgrade mistral-vibe/);
  forgetRuntimeFailure();
});
