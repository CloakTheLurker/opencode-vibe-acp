// The child environment must not carry the user's MISTRAL_API_KEY: Vibe's
// credential stack prefers an ambient API key over the stored Vibe sign-in,
// which would move a turn onto the API allowance. The scrub is by name at the
// spawn boundary (AcpClient), so this test reads what the fake child recorded
// of the environment it actually received.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { harness, userPrompt } from "./harness.ts";

test("the child environment drops MISTRAL_API_KEY, keeps the rest", async () => {
  // The harness env sets a synthetic MISTRAL_API_KEY (and the user's own PATH),
  // so what the fake records for those two names is the whole assertion.
  const h = harness({ turns: [[{ text: "ok" }]] });
  try {
    await h.drive({ prompt: userPrompt("hi") });
    const env = JSON.parse(readFileSync(join(h.dir, "child-env.json"), "utf8")) as Record<string, string | null>;
    // null: the fake recorded the name as absent. PATH is always present, so the
    // logging mechanism is live and the null above is meaningful, not a missing file.
    assert.equal(env.PATH, "set");
    assert.equal(env.MISTRAL_API_KEY, null);
  } finally {
    await h.dispose();
  }
});
