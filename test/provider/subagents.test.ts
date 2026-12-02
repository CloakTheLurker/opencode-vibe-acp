// Vibe subagents mirrored as OpenCode child sessions (src/provider/subagents.ts and
// the session wiring). The child store is written exactly as Vibe 3.1.5 lays it out:
// CURRENT → generations/<g>/manifest.json + projection-state.json → chunks/<sha256>.json,
// each chunk named by the SHA-256 of its canonical JSON.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { STORAGE_MIRROR } from "../../src/provider/config.ts";
import type { Children } from "../../src/provider/sessions.ts";
import {
  STORE_FORMAT,
  canonical,
  events,
  isChildId,
  progress,
  readChild,
  type HistoryEntry,
} from "../../src/provider/subagents.ts";
import { MemoryStorage, conversation, harness, parts, text, toolCalls, toolResults, userPrompt } from "./harness.ts";

const CHILD = "child-cb2968451a041d0ba87112da";

const TASK: HistoryEntry = {
  id: "user-1",
  type: "message",
  role: "user",
  generationStatus: "completed",
  content: [{ type: "text", text: "Read a.txt and report it." }],
};
const THINK: HistoryEntry = { id: "reasoning-1", type: "reasoning", generationStatus: "completed", text: "Let me read it." };
const READ_RUNNING: HistoryEntry = {
  id: "effect-1",
  type: "effect",
  generationStatus: "streaming",
  detail: { kind: "tool", toolName: "file_system.read_file", input: { path: "a.txt" } },
  state: { status: "running" },
};
const READ_DONE: HistoryEntry = {
  ...READ_RUNNING,
  generationStatus: "completed",
  state: { status: "completed", outputText: "", output: { content: [], structured_content: { content: "alpha\n" } } },
};
const REPORT: HistoryEntry = {
  id: "assistant-1",
  type: "message",
  role: "assistant",
  generationStatus: "completed",
  content: [{ type: "text", text: "a.txt contains alpha." }],
};

/** Writes one snapshot of a child into a Vibe home, as Vibe does. */
function writeChild(
  home: string,
  child: string,
  generation: string,
  entries: ReadonlyArray<HistoryEntry>,
  options: { finished: boolean; format?: string; corrupt?: boolean },
): void {
  const dir = join(home, "logs", "session", "unified", child);
  mkdirSync(join(dir, "chunks"), { recursive: true });
  mkdirSync(join(dir, "generations", generation), { recursive: true });
  const body = canonical(entries);
  const sha = createHash("sha256").update(body).digest("hex");
  writeFileSync(join(dir, "chunks", `${sha}.json`), options.corrupt ? body.replace("alpha", "omega") : body);
  writeFileSync(
    join(dir, "generations", generation, "manifest.json"),
    JSON.stringify({
      execution_state: options.finished ? "quiescent" : "running",
      projection_state: { chunks: [sha], path: "projection-state.json" },
    }),
  );
  writeFileSync(
    join(dir, "generations", generation, "projection-state.json"),
    JSON.stringify({
      session_api: {
        turn_outcomes: { [`${child}:turn:1`]: options.finished ? { startedAt: 1, completedAt: 2 } : { startedAt: 1 } },
      },
    }),
  );
  writeFileSync(join(dir, "CURRENT"), JSON.stringify({ generation, store_format: options.format ?? STORE_FORMAT }));
}

function home(): string {
  return mkdtempSync(join(tmpdir(), "vibe-home-"));
}

// --------------------------------------------------------------------- reader

test("readChild: only a subagent id is ever opened", () => {
  assert.ok(isChildId(CHILD));
  for (const bad of ["../x", "child-", "child-a/b", "abc", "child-../../etc"]) {
    assert.equal(isChildId(bad), false, bad);
    assert.equal(readChild(home(), bad).kind, "unreadable");
  }
});

test("readChild: absent until Vibe writes the child; a snapshot once it has", () => {
  const h = home();
  assert.equal(readChild(h, CHILD).kind, "absent");
  writeChild(h, CHILD, "0000000000000009", [TASK, THINK, READ_RUNNING], { finished: false });
  const running = readChild(h, CHILD);
  assert.equal(running.kind, "snapshot");
  assert.equal(running.kind === "snapshot" && running.snapshot.finished, false);
  writeChild(h, CHILD, "0000000000000034", [TASK, THINK, READ_DONE, REPORT], { finished: true });
  const done = readChild(h, CHILD);
  assert.ok(done.kind === "snapshot" && done.snapshot.finished && done.snapshot.generation === "0000000000000034");
  assert.equal(done.kind === "snapshot" && done.snapshot.entries.length, 4);
});

test("readChild: another store format or a chunk that fails its checksum is unreadable", () => {
  const h = home();
  writeChild(h, CHILD, "0000000000000001", [TASK], { finished: true, format: "mistral.vibe.unified-session-store/v2" });
  const other = readChild(h, CHILD);
  assert.ok(other.kind === "unreadable" && /v2/.test(other.reason));
  const g = home();
  writeChild(g, CHILD, "0000000000000001", [TASK, READ_DONE], { finished: true, corrupt: true });
  const corrupt = readChild(g, CHILD);
  assert.ok(corrupt.kind === "unreadable" && /checksum/.test(corrupt.reason));
});

test("events: the task is passed over, each step is sent once, a call settles once", () => {
  const sent = progress();
  const first = events({ generation: "1", entries: [TASK, THINK, READ_RUNNING], finished: false }, sent);
  assert.deepEqual(
    first.map((event) => event.type),
    ["reasoning", "tool-call"],
  );
  assert.deepEqual(first[1], { type: "tool-call", id: "effect-1", tool: "read_file", input: { path: "a.txt" } });
  const second = events({ generation: "2", entries: [TASK, THINK, READ_DONE, REPORT], finished: true }, sent);
  assert.deepEqual(
    second.map((event) => event.type),
    ["tool-result", "text"],
  );
  assert.deepEqual(second[0], { type: "tool-result", id: "effect-1", tool: "read_file", text: '{"content":"alpha\\n"}', isError: false });
  assert.deepEqual(events({ generation: "2", entries: [TASK, THINK, READ_DONE, REPORT], finished: true }, sent), []);
});

// ------------------------------------------------------------ through a session

interface Created {
  readonly parentSessionID: string;
  readonly directory: string;
  readonly title: string;
  readonly model: string;
  readonly agent: string;
}

function children(): Children & { readonly created: Created[]; readonly prompts: Array<[string, string]> } {
  const created: Created[] = [];
  const prompts: Array<[string, string]> = [];
  return {
    created,
    prompts,
    create: async (input) => {
      created.push(input);
      return `ses_child_${created.length}`;
    },
    prompt: async (sessionID, text) => {
      prompts.push([sessionID, text]);
    },
  };
}

const SPAWN = { spawn: { id: "c1", agent: "generic", task: "Read a.txt and report it.", child: CHILD } };

test("session: a spawned subagent gets a child session, recorded before its task is sent", async () => {
  const kids = children();
  const storage = new MemoryStorage();
  const h = harness({ turns: [[SPAWN, { text: "spawned" }]] }, { children: kids, storage });
  try {
    await h.drive({ prompt: userPrompt("delegate"), model: "test-model", agent: "build" });
    const { waitFor } = await import("./harness.ts");
    await waitFor(() => (kids.prompts.length > 0 ? true : undefined));
    assert.equal(kids.created.length, 1);
    assert.deepEqual(kids.created[0], {
      parentSessionID: "session-1",
      directory: h.cwd,
      title: "generic: Read a.txt and report it.",
      model: "test-model",
      agent: "build",
    });
    assert.deepEqual(kids.prompts, [["ses_child_1", "Read a.txt and report it."]]);
    assert.deepEqual(storage.values.get(STORAGE_MIRROR + "ses_child_1"), { child: CHILD, parent: "session-1" });
  } finally {
    await h.dispose();
  }
});

test("session: a mirror turn streams the subagent's steps as they land, and never prompts Vibe", async () => {
  const h0 = home();
  writeChild(h0, CHILD, "0000000000000009", [TASK, THINK, READ_RUNNING], { finished: false });
  const storage = new MemoryStorage();
  storage.values.set(STORAGE_MIRROR + "ses_child_1", { child: CHILD, parent: "session-1" });
  const h = harness(
    { turns: [] },
    { children: children(), storage, env: { ...process.env, VIBE_HOME: h0 }, mirrorPollMs: 20 },
  );
  try {
    setTimeout(() => writeChild(h0, CHILD, "0000000000000034", [TASK, THINK, READ_DONE, REPORT], { finished: true }), 150);
    const streamed = await h.drive({ sessionID: "ses_child_1", prompt: userPrompt("Read a.txt and report it.") });
    assert.equal(parts(streamed, "reasoning-delta").map((part) => part.delta).join(""), "Let me read it.");
    assert.deepEqual(toolCalls(streamed).map((call) => call.toolName), ["read_file"]);
    assert.equal(toolResults(streamed).length, 1);
    assert.equal(text(streamed), "a.txt contains alpha.");
    // No Vibe child was started for the mirror at all.
    assert.equal(h.entries("recv").length, 0);
    assert.deepEqual(storage.values.get(STORAGE_MIRROR + "ses_child_1"), { child: CHILD, parent: "session-1", done: true });

    // A finished mirror cannot be continued.
    const again = await h.settle({ sessionID: "ses_child_1", prompt: userPrompt("more?") });
    assert.match(String((again.error as Error | undefined)?.message), /cannot be continued/);
  } finally {
    await h.dispose();
  }
});

test("session: a store this reader does not know ends the mirror with a note, not a guess", async () => {
  const h0 = home();
  writeChild(h0, CHILD, "0000000000000001", [TASK, REPORT], { finished: true, format: "something/v9" });
  const storage = new MemoryStorage();
  storage.values.set(STORAGE_MIRROR + "ses_child_1", { child: CHILD, parent: "session-1" });
  const h = harness({ turns: [] }, { children: children(), storage, env: { ...process.env, VIBE_HOME: h0 }, mirrorPollMs: 20 });
  try {
    const streamed = await h.drive({ sessionID: "ses_child_1", prompt: userPrompt("task") });
    assert.match(text(streamed), /could not be read \(store format something\/v9/);
  } finally {
    await h.dispose();
    rmSync(h0, { recursive: true, force: true });
  }
});

test("session: a store that stops moving ends the mirror with what it holds", async () => {
  const h0 = home();
  writeChild(h0, CHILD, "0000000000000009", [TASK, THINK], { finished: false });
  const storage = new MemoryStorage();
  storage.values.set(STORAGE_MIRROR + "ses_child_1", { child: CHILD, parent: "session-1" });
  const h = harness(
    { turns: [] },
    { children: children(), storage, env: { ...process.env, VIBE_HOME: h0 }, mirrorPollMs: 20, mirrorIdleMs: 200 },
  );
  try {
    const streamed = await h.drive({ sessionID: "ses_child_1", prompt: userPrompt("task") });
    assert.equal(parts(streamed, "reasoning-delta").map((part) => part.delta).join(""), "Let me read it.");
    assert.match(text(streamed), /stopped changing/);
  } finally {
    await h.dispose();
  }
});

test("session: without children, a spawn stays a tool call and nothing is mirrored", async () => {
  const storage = new MemoryStorage();
  const h = harness({ turns: [[SPAWN, { text: "spawned" }]] }, { storage });
  try {
    const streamed = await h.drive({ prompt: userPrompt("delegate") });
    assert.deepEqual(toolCalls(streamed).map((call) => call.toolName), ["agents.spawn"]);
    assert.equal([...storage.values.keys()].some((key) => key.startsWith(STORAGE_MIRROR)), false);
  } finally {
    await h.dispose();
  }
});

// ------------------------------------------------- the hand-back to the parent

/** OpenCode's synthetic message when a child session finishes, as it reaches the parent. */
function handBack(child: string, report: string): string {
  return `<background-result kind="subagent" sessionID="${child}" state="completed" description="generic: task">\n${report}\n</background-result>`;
}

test("session: a mirror child's hand-back is recorded as delivered and nothing is sent to Vibe", async () => {
  const storage = new MemoryStorage();
  storage.values.set(STORAGE_MIRROR + "ses_child_1", { child: CHILD, parent: "session-1", done: true });
  const h = harness({ turns: [[{ text: "first" }], [{ text: "third" }]] }, { children: children(), storage });
  try {
    await h.drive({ prompt: userPrompt("delegate") });
    const absorbed = await h.drive({ prompt: conversation("delegate", handBack("ses_child_1", "a.txt contains alpha.")) });
    assert.equal(text(absorbed), "");
    assert.equal(h.prompts().length, 1, "the hand-back never reaches Vibe");
    assert.ok(h.events.some((event) => event.event === "subagent.absorbed"));

    // The next message is delivered on its own: the hand-back counts as delivered.
    const third = await h.drive({ prompt: conversation("delegate", handBack("ses_child_1", "a.txt contains alpha."), "next") });
    assert.equal(text(third), "third");
    assert.equal(h.prompts().length, 2);
    assert.ok(h.prompts()[1]!.includes("next"));
    assert.ok(!h.prompts()[1]!.includes("background-result"));
  } finally {
    await h.dispose();
  }
});

test("session: a hand-back from another session's child, or beside the user's own words, is sent", async () => {
  const storage = new MemoryStorage();
  storage.values.set(STORAGE_MIRROR + "ses_child_9", { child: CHILD, parent: "session-other", done: true });
  storage.values.set(STORAGE_MIRROR + "ses_child_1", { child: CHILD, parent: "session-1", done: true });
  const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }], [{ text: "third" }]] }, { children: children(), storage });
  try {
    await h.drive({ prompt: userPrompt("delegate") });
    await h.drive({ prompt: conversation("delegate", handBack("ses_child_9", "not ours")) });
    assert.equal(h.prompts().length, 2, "another session's child is not this session's to absorb");
    await h.drive({
      prompt: conversation("delegate", handBack("ses_child_9", "not ours"), handBack("ses_child_1", "ours"), "and also this"),
    });
    assert.equal(h.prompts().length, 3, "words of the user's own are sent, with the hand-back beside them");
  } finally {
    await h.dispose();
  }
});
