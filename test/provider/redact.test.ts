import assert from "node:assert/strict";
import { test } from "node:test";

import { condenseUpstreamError, sanitize, Tail } from "../../src/provider/redact.ts";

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

// ------------------------------------------------------------ HTML error pages

/** The error Vibe passed on during a Cloudflare 520 at api.mistral.ai (2026-12-02). */
const CLOUDFLARE_520 = `API error occurred: Status 520 Content-Type "text/html; charset=UTF-8". Body: <!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<!--[if gt IE 8]><!--> <html class="no-js" lang="en-US"> <!--<![endif]-->
<head>
<title>mistral.ai | 520: Web server is returning an unknown error</title>
<meta charset="UTF-8" />
</head>
<body>
<div id="cf-wrapper">
<h1><span class="inline-block">Web server is returning an unknown error</span>
<span class="code-label">Error code 520</span></h1>
<div class="mt-3">2026-12-02 15:15:37 UTC</div>
</div></body></html>`;

test("condenseUpstreamError: a Cloudflare 5xx page becomes one line with its title, time and what to do", () => {
  assert.equal(
    condenseUpstreamError(CLOUDFLARE_520),
    'API error occurred: Status 520 with an HTML error page instead of an answer ' +
      '("mistral.ai | 520: Web server is returning an unknown error" at 2026-12-02 15:15:37 UTC). ' +
      "This is a problem on Mistral's side and is usually brief: send the message again to continue.",
  );
});

test("condenseUpstreamError: a 4xx page gets no retry advice, and a page with no prefix still reads", () => {
  const page = '<html><head><title>403 Forbidden</title></head><body>nope</body></html>';
  assert.equal(
    condenseUpstreamError(`API error occurred: Status 403 Content-Type "text/html". Body: ${page}`),
    'API error occurred: Status 403 with an HTML error page instead of an answer ("403 Forbidden").',
  );
  assert.equal(condenseUpstreamError(page), 'The server answered with an HTML error page instead of an answer ("403 Forbidden").');
});

test("condenseUpstreamError: a message without HTML is unchanged", () => {
  for (const message of ["Vibe budget exhausted.", "agent exited before answering (code 1)", "a < b and <b> in text"]) {
    assert.equal(condenseUpstreamError(message), message);
  }
});

// ------------------------------------------------- unreadable error objects

/** The error Vibe passed on when Mistral's API answered a model call with a 502 error object (2026-12-02). */
const VALIDATION_502 =
  "Response validation failed: 3 validation errors for Unmarshaller body.data.id Field required [type=missing, input_value={'error': {'object': 'err...'raw_status_code': 502}}, input_type=dict] body.data.model Field required [type=missing, input_value={'error': {'object': 'err...'raw_status_code': 502}}, input_type=dict] body.data.choices Field required [type=missing, input_value={'error': {'object': 'err...'raw_status_code': 502}}, input_type=dict]";

test("condenseUpstreamError: an error object Vibe's client could not read becomes its status and what to do", () => {
  assert.equal(
    condenseUpstreamError(VALIDATION_502),
    "Mistral's API answered with an error (502) instead of a model response. " +
      "This is a problem on Mistral's side and is usually brief: send the message again to continue.",
  );
  assert.equal(
    condenseUpstreamError(VALIDATION_502.replaceAll("502", "429")),
    "Mistral's API answered with an error (429) instead of a model response.",
  );
});

test("condenseUpstreamError: a validation error without a status is left as it is", () => {
  const other = "Response validation failed: 1 validation error for Unmarshaller body.data.id Field required [type=missing]";
  assert.equal(condenseUpstreamError(other), other);
});
