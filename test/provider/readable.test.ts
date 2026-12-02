// The provider's stream error: an HTML error page from Mistral's API is shortened
// before OpenCode shows it (src/provider/language-model.ts `readable`).

import assert from "node:assert/strict";
import { test } from "node:test";

import { readable } from "../../src/provider/language-model.ts";

test("a turn error carrying an HTML page is shortened, keeping its name and the original as cause", () => {
  const original = new Error(
    'API error occurred: Status 502 Content-Type "text/html". Body: <!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>…</body></html>',
  );
  original.name = "AcpError";
  const shown = readable(original) as Error;
  assert.equal(
    shown.message,
    'API error occurred: Status 502 with an HTML error page instead of an answer ("502 Bad Gateway"). ' +
      "This is a problem on Mistral's side and is usually brief: send the message again to continue.",
  );
  assert.equal(shown.name, "AcpError");
  assert.equal(shown.cause, original);
});

test("any other turn error reaches OpenCode as the same object", () => {
  const plain = new Error("vibe: the request was cancelled");
  assert.equal(readable(plain), plain);
  assert.equal(readable("text"), "text");
});
