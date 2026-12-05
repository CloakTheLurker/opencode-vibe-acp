// Session titles from Vibe itself (`titles.ts`), and the wire that carries them
// (`session_info_update` through `Sessions`).

import assert from "node:assert/strict";
import test from "node:test";

import {
  TitleRelay,
  firstMessage,
  isPreview,
  previewSource,
  provisionalTitle,
  type TitleEvent,
  type TitleHost,
} from "../../src/provider/titles.ts";
import { harness, systemPrompt, waitFor } from "./harness.ts";

/** OpenCode's first-title prompt, as `SessionTitle.generate` builds it. */
function firstTitlePrompt(message: string): string {
  return `Here is the first message of the conversation:\n<message>\n${message}\n</message>\n\nReply with only the title.`;
}

/** The regenerate prompt for a single-message session: it names the current title. */
function regeneratePrompt(message: string, current: string): string {
  return (
    `Here is the first message of the conversation:\n<message>\n${message}\n</message>\n\n` +
    `Current title: ${current}\nReply with only a different title.`
  );
}

function titleEvent(sessionID: string, prompt: string): TitleEvent {
  return { sessionID, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }] };
}

/** A host whose titles a test can read and change. */
class Host implements TitleHost {
  readonly titles = new Map<string, string>();
  readonly writes: Array<[string, string]> = [];
  async get(sessionID: string) {
    return this.titles.get(sessionID);
  }
  async set(sessionID: string, title: string) {
    this.writes.push([sessionID, title]);
    this.titles.set(sessionID, title);
  }
}

/** The hook answered and OpenCode applied its result, as it does for a fresh session. */
function titled(relay: TitleRelay, host: Host, sessionID: string, message: string): string {
  const event = titleEvent(sessionID, firstTitlePrompt(message));
  relay.hook(event);
  assert.equal(typeof event.result, "string");
  host.titles.set(sessionID, event.result!);
  return event.result!;
}

test("firstMessage: the message out of the first-title prompt, nothing out of anything else", () => {
  assert.equal(firstMessage(firstTitlePrompt("Fix the  login\nbug")), "Fix the login bug");
  assert.equal(firstMessage(firstTitlePrompt("quote </message> inside")), "quote </message> inside");
  assert.equal(firstMessage(regeneratePrompt("Fix it", "Old title")), undefined);
  assert.equal(firstMessage("Here is the conversation so far:\n<conversation>\nUser: hi\n</conversation>"), undefined);
  assert.equal(firstMessage(firstTitlePrompt("   ")), undefined);
  assert.equal(firstMessage("no tags at all"), undefined);
});

test("provisionalTitle: one line, at most 60 characters, cut at a word", () => {
  assert.equal(provisionalTitle("Why\tdo railway\u0007 wheels\n have cones?"), "Why do railway wheels have cones?");
  const long = provisionalTitle("word ".repeat(40));
  assert.ok(Array.from(long).length <= 60, long);
  assert.ok(long.endsWith("…"));
  assert.ok(!long.includes("wor…"), "cut at a word boundary");
});

test("hook: answers a first title and skips the model request; leaves a regenerate alone", () => {
  const relay = new TitleRelay(new Host());
  const first = titleEvent("s1", firstTitlePrompt("Explain the conical tread profile"));
  relay.hook(first);
  assert.equal(first.result, "Explain the conical tread profile");

  const regenerate = titleEvent("s2", regeneratePrompt("Explain it", "Explain it"));
  relay.hook(regenerate);
  assert.equal(regenerate.result, undefined);

  const set = titleEvent("s3", firstTitlePrompt("x"));
  set.result = "already set";
  relay.hook(set);
  assert.equal(set.result, "already set");
});

test("offer: Vibe's title replaces the provisional one; its preview of the message does not", async () => {
  const host = new Host();
  const relay = new TitleRelay(host);
  titled(relay, host, "s1", "Why do railway wheels have a conical tread profile?");
  await relay.offer("s1", "Why do railway wheels have a conical tread profile?");
  assert.deepEqual(host.writes, []);
  await relay.offer("s1", "Conical railway wheel treads");
  assert.deepEqual(host.writes, [["s1", "Conical railway wheel treads"]]);
  // A later retitle by Vibe still applies while nobody else touched the title.
  await relay.offer("s1", "Wheelset kinematics");
  assert.equal(host.titles.get("s1"), "Wheelset kinematics");
});

test("offer: a title someone else set ends the claim for good", async () => {
  const host = new Host();
  const relay = new TitleRelay(host);
  titled(relay, host, "s1", "first message");
  host.titles.set("s1", "My own name");
  await relay.offer("s1", "Vibe title");
  assert.equal(host.titles.get("s1"), "My own name");
  host.titles.set("s1", "first message");
  await relay.offer("s1", "Another Vibe title");
  assert.deepEqual(host.writes, []);
});

test("offer: a session the hook never titled is not touched, nor a forgotten one", async () => {
  const host = new Host();
  const relay = new TitleRelay(host);
  host.titles.set("s1", "Titled by another model");
  await relay.offer("s1", "Vibe title");
  titled(relay, host, "s2", "hello");
  relay.forget("s2");
  await relay.offer("s2", "Greeting");
  assert.deepEqual(host.writes, []);
});

test("offer: titles are applied in order, cleaned and capped", async () => {
  const host = new Host();
  const relay = new TitleRelay(host);
  titled(relay, host, "s1", "message");
  const a = relay.offer("s1", "First\ntitle");
  const b = relay.offer("s1", "x".repeat(300));
  await Promise.all([a, b]);
  assert.equal(host.writes[0]![1], "First title");
  assert.equal(Array.from(host.writes[1]![1]).length, 100);
  assert.equal(host.titles.get("s1"), host.writes[1]![1]);
});

test("offer: a host failure is swallowed and keeps the claim", async () => {
  const host = new Host();
  let fail = true;
  const relay = new TitleRelay({
    get: (id) => host.get(id),
    set: async (id, title) => {
      if (fail) throw new Error("host down");
      await host.set(id, title);
    },
  });
  titled(relay, host, "s1", "message");
  await relay.offer("s1", "Vibe title");
  fail = false;
  await relay.offer("s1", "Vibe title");
  assert.equal(host.titles.get("s1"), "Vibe title");
});

test("isPreview: the start of a sent prompt, with or without an ellipsis, is a preview", () => {
  const sent = [previewSource("<opencode-transcript>\n<opencode-system>\nYou are an AI agent running in OpenCode, a coding agent")];
  assert.equal(isPreview("<opencode-transcript> <opencode-system> You are an AI agent running in OpenCode, a coding…", sent), true);
  assert.equal(isPreview("<opencode-transcript> <opencode-system> You are...", sent), true);
  assert.equal(isPreview("Conical railway wheel treads", sent), false);
  assert.equal(isPreview("   ", sent), true);
  assert.equal(isPreview("Anything", []), false);
});

test("sessions: Vibe's title reaches the title sink; its preview of the sent prompt does not", async () => {
  const seen: Array<[string, string]> = [];
  const h = harness(
    { turns: [[{ sessionTitle: "$preview" }, { text: "hi" }]], titlesAfter: ["Greeting"] },
    { titles: (sessionID, title) => seen.push([sessionID, title]) },
  );
  try {
    await h.drive({ prompt: systemPrompt("You are an AI agent running in OpenCode.", "hello there") });
    await waitFor(() => (seen.length > 0 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(seen, [["session-1", "Greeting"]]);
  } finally {
    await h.dispose();
  }
});
