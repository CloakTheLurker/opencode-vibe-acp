// Which prompts may end a running Vibe turn (ARCHITECTURE §3.1).
//
// The metadata shapes are OpenChamber's and this plugin's own, so the predicate is
// tested with the exact markers they write: a page answer from a parent session, a
// scheduled task, and the user writing with no marker at all.

import assert from "node:assert/strict";
import { test } from "node:test";

import { isAgentPrompt } from "../../src/provider/steering.ts";

test("the user writing is not an agent prompt", () => {
  assert.equal(isAgentPrompt(undefined), false);
  assert.equal(isAgentPrompt(null), false);
  assert.equal(isAgentPrompt({}), false);
  assert.equal(isAgentPrompt({ openchamber: {} }), false);
});

test("a page or secret answer sent by a parent session is an agent prompt", () => {
  assert.equal(isAgentPrompt({ openchamber: { promptedBy: { sessionID: "ses-parent" } } }), true);
});

test("a scheduled task is an agent prompt", () => {
  assert.equal(isAgentPrompt({ schedule: { id: "task-1" } }), true);
});

test("an empty or non-string marker is not an agent prompt", () => {
  assert.equal(isAgentPrompt({ openchamber: { promptedBy: { sessionID: "  " } } }), false);
  assert.equal(isAgentPrompt({ schedule: { id: "" } }), false);
  assert.equal(isAgentPrompt({ openchamber: { promptedBy: { sessionID: 4 } } }), false);
  assert.equal(isAgentPrompt({ schedule: "task-1" }), false);
});
