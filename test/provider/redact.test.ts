import assert from "node:assert/strict";
import { test } from "node:test";

import { sanitize, Tail } from "../../src/provider/redact.ts";

test("sanitize: plain text passes through", () => {
  assert.equal(sanitize("hello world"), "hello world");
  assert.equal(sanitize(new Error("boom")), "boom");
  assert.equal(sanitize(42), "42");
});

test("sanitize: caps the message and marks the cut", () => {
  const out = sanitize("word ".repeat(1000)); // 5000 chars, spaces keep it out of the token rule
  assert.equal(out.length, 2_001); // 2000 + ellipsis
  assert.ok(out.endsWith("…"));
  assert.equal(sanitize("short", 0).length, "short".length); // 0 = default limit
});

test("sanitize: bearer-style secrets are redacted, the name kept", () => {
  assert.equal(sanitize("bearer abcdef0123456789"), "bearer [redacted]");
  assert.equal(sanitize("MISTRAL_API_KEY=msl-abcd0123456789abcd0123456789"), "MISTRAL_API_KEY=[redacted]");
  assert.equal(sanitize("password: hunter22"), "password: [redacted]");
});

test("sanitize: long opaque tokens are the shape of a key", () => {
  const key = "a".repeat(32);
  assert.equal(sanitize(`token ${key} end`), "token [redacted] end");
  assert.equal(sanitize("a short value like abc is fine"), "a short value like abc is fine");
});

test("sanitize: control characters are stripped", () => {
  assert.equal(sanitize("a\u0000b\u001fc"), "abc");
});

test("Tail: keeps only the window of the stream, read is sanitised", () => {
  const tail = new Tail(16);
  tail.push("abcdef");
  tail.push("ghijklmnopqrstuvwxyz");
  assert.equal(tail.read(), "klmnopqrstuvwxyz"); // the last 16 characters
  const secretTail = new Tail(64);
  secretTail.push("token [redacted]".length === 0 ? "" : "x".repeat(60) + " MISTRAL_API_KEY=abcd0123456789");
  assert.match(secretTail.read(), /MISTRAL_API_KEY=\[redacted\]/);
  assert.equal(new Tail(16).read(), "");
});
