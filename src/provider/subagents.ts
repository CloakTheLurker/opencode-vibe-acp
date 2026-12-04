// Vibe subagents, mirrored as OpenCode child sessions.
//
// Vibe shows a subagent over ACP only as an `agents.spawn` call whose `_meta` names
// the child session. In 3.1.5 the call returned at once, a later `self.wait`
// followed, the child's own steps and report never reached the client, and
// `session/load` refused a child ("A subagent Session cannot be resumed
// independently"). 3.2.x still streams none of the child's steps. The transcript
// lives only in Vibe's own session store under `$VIBE_HOME/logs/session/unified/<id>`,
// which this module reads:
//
//   CURRENT                     { generation, store_format, … }
//   generations/<g>/manifest.json   { execution_state, projection_state.chunks, … }
//   generations/<g>/projection-state.json   { session_api.turn_outcomes, … }
//   chunks/<sha256>.json        the public history entries, content-addressed
//
// That is a private format, so the reader is strict about everything it relies on:
// the store format name, a chunk whose canonical JSON does not hash to its name, a
// shape it does not know — any of these and the child is "unreadable", and the
// mirror shows the task alone instead of guessing.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { TurnEvent } from "./convert.ts";
import { TOOL_PREFIX } from "./mcp-server.ts";

/** The one store format this reader understands. */
export const STORE_FORMAT = "mistral.vibe.unified-session-store/v1";

/** A subagent's session id, as Vibe names children; nothing else is ever read. */
const CHILD_ID = /^child-[A-Za-z0-9]{8,64}$/;

/** One public history entry, the fields read here. */
export interface HistoryEntry {
  readonly id: string;
  readonly type: string;
  readonly role?: string;
  readonly generationStatus?: string;
  readonly text?: string;
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  readonly detail?: { readonly kind?: string; readonly toolName?: string; readonly input?: unknown };
  readonly state?: {
    readonly status?: string;
    readonly outputText?: string;
    readonly output?: unknown;
    readonly error?: unknown;
    readonly reason?: unknown;
  };
}

/** One read of a child: its history and whether it is done. */
export interface ChildSnapshot {
  /** The generation read; a new one means the store moved on. */
  readonly generation: string;
  readonly entries: ReadonlyArray<HistoryEntry>;
  /** Idle, with every turn it started completed. */
  readonly finished: boolean;
}

export type ChildRead =
  | { readonly kind: "snapshot"; readonly snapshot: ChildSnapshot }
  /** Nothing there yet: Vibe has not written the child's first snapshot. */
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string };

/** Whether a `_meta.child_session_id` names a child this reader may open. */
export function isChildId(value: unknown): value is string {
  return typeof value === "string" && CHILD_ID.test(value);
}

/** Reads one child's current snapshot from Vibe's session store. */
export function readChild(home: string, childId: string): ChildRead {
  if (!isChildId(childId)) return { kind: "unreadable", reason: "not a subagent session id" };
  const dir = join(home, "logs", "session", "unified", childId);
  let current: Record<string, unknown>;
  try {
    current = JSON.parse(readFileSync(join(dir, "CURRENT"), "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", reason: "its CURRENT pointer cannot be read" };
  }
  if (current.store_format !== STORE_FORMAT) {
    return { kind: "unreadable", reason: `store format ${String(current.store_format)} is not ${STORE_FORMAT}` };
  }
  const generation = current.generation;
  if (typeof generation !== "string" || !/^\d{1,32}$/.test(generation)) {
    return { kind: "unreadable", reason: "its generation is not a number" };
  }
  try {
    const base = join(dir, "generations", generation);
    const manifest = JSON.parse(readFileSync(join(base, "manifest.json"), "utf8")) as {
      execution_state?: unknown;
      projection_state?: { chunks?: unknown };
    };
    const chunks = manifest.projection_state?.chunks;
    if (!Array.isArray(chunks) || chunks.some((chunk) => typeof chunk !== "string" || !/^[0-9a-f]{64}$/.test(chunk))) {
      return { kind: "unreadable", reason: "its manifest names no history chunks" };
    }
    const entries: HistoryEntry[] = [];
    for (const chunk of chunks as string[]) {
      const value = JSON.parse(readFileSync(join(dir, "chunks", `${chunk}.json`), "utf8")) as unknown;
      if (createHash("sha256").update(canonical(value)).digest("hex") !== chunk) {
        return { kind: "unreadable", reason: "a history chunk does not match its checksum" };
      }
      if (!Array.isArray(value)) return { kind: "unreadable", reason: "a history chunk is not a list" };
      for (const entry of value) {
        if (!entry || typeof entry !== "object" || typeof (entry as HistoryEntry).id !== "string") {
          return { kind: "unreadable", reason: "a history entry has no id" };
        }
        entries.push(entry as HistoryEntry);
      }
    }
    const projection = JSON.parse(readFileSync(join(base, "projection-state.json"), "utf8")) as {
      session_api?: { turn_outcomes?: Record<string, { completedAt?: unknown }> };
    };
    const turns = Object.values(projection.session_api?.turn_outcomes ?? {});
    const finished =
      manifest.execution_state === "quiescent" &&
      turns.length > 0 &&
      turns.every((turn) => typeof turn?.completedAt === "number");
    return { kind: "snapshot", snapshot: { generation, entries, finished } };
  } catch {
    // A generation replaced while it was being read: the next poll reads the new one.
    return { kind: "absent" };
  }
}

/** JSON with sorted keys and no spaces: the form Vibe hashes a chunk in. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
    .join(",")}}`;
}

/** Vibe's tool names, as its ACP surface shows them (`session_updates.py`). */
const TOOL_NAMES: Readonly<Record<string, string>> = {
  "file_system.read_file": "read_file",
  "file_system.write_file": "write_file",
  "file_system.edit": "edit",
  "file_system.bash": "bash",
  "skill.read": "skill",
};

const TERMINAL = new Set(["completed", "failed", "cancelled", "skipped"]);

/** What has been streamed of one child so far. */
export interface Progress {
  /** Text, reasoning and calls already sent, by entry id. */
  readonly sent: Set<string>;
  /** Calls whose result was already sent. */
  readonly settled: Set<string>;
  /** Set once the task (the child's first user message) has been passed over. */
  task: boolean;
}

export function progress(): Progress {
  return { sent: new Set(), settled: new Set(), task: false };
}

/**
 * The stream events a snapshot adds to what was sent: finished text and reasoning
 * once, a call when first seen, its result when it settles. The child's first user
 * message is its task, which the mirror's own prompt already shows.
 */
export function events(snapshot: ChildSnapshot, sent: Progress): TurnEvent[] {
  const out: TurnEvent[] = [];
  for (const entry of snapshot.entries) {
    if (entry.type === "message") {
      if (entry.generationStatus !== "completed" || sent.sent.has(entry.id)) continue;
      const text = (entry.content ?? [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
        .trim();
      sent.sent.add(entry.id);
      if (entry.role === "user") {
        if (!sent.task) {
          sent.task = true;
          continue;
        }
        if (text) out.push({ type: "text", text: `\n\n> ${text.replaceAll("\n", "\n> ")}\n\n` });
        continue;
      }
      if (entry.role === "assistant" && text) out.push({ type: "text", text });
      continue;
    }
    if (entry.type === "reasoning") {
      if (entry.generationStatus !== "completed" || sent.sent.has(entry.id)) continue;
      sent.sent.add(entry.id);
      if (typeof entry.text === "string" && entry.text.trim()) out.push({ type: "reasoning", text: entry.text });
      continue;
    }
    if (entry.type === "effect") {
      const tool = toolName(entry.detail?.toolName);
      if (!sent.sent.has(entry.id)) {
        sent.sent.add(entry.id);
        out.push({ type: "tool-call", id: entry.id, tool, input: entry.detail?.input ?? {} });
      }
      const status = entry.state?.status;
      if (status !== undefined && TERMINAL.has(status) && !sent.settled.has(entry.id)) {
        sent.settled.add(entry.id);
        out.push({ type: "tool-result", id: entry.id, tool, text: effectText(entry), isError: status !== "completed" });
      }
    }
  }
  return out;
}

function toolName(name: unknown): string {
  if (typeof name !== "string" || name.length === 0) return "tool";
  if (name.startsWith(TOOL_PREFIX)) return name.slice(TOOL_PREFIX.length);
  return TOOL_NAMES[name] ?? name;
}

/** An effect's output as text: its own text, else its content, else its structure. */
function effectText(entry: HistoryEntry): string {
  const state = entry.state ?? {};
  if (typeof state.outputText === "string" && state.outputText.trim()) return cap(state.outputText);
  const output = state.output as { content?: unknown; structured_content?: unknown } | undefined;
  const content = Array.isArray(output?.content)
    ? (output.content as Array<{ text?: unknown }>).map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
    : "";
  if (content.trim()) return cap(content);
  if (output?.structured_content !== undefined) return cap(JSON.stringify(output.structured_content));
  const failure = state.error ?? state.reason;
  if (failure !== undefined) return cap(typeof failure === "string" ? failure : JSON.stringify(failure));
  return state.status === "completed" ? "" : `The call ended ${state.status ?? "without a result"}.`;
}

function cap(text: string): string {
  return text.length > 50_000 ? `${text.slice(0, 50_000)}…` : text;
}
