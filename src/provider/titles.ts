// Session titles for Vibe sessions, without a second model.
//
// OpenCode titles a new session with a model request of kind `title`. Served by
// this provider, that request would start a second Vibe agent session, so it is
// refused (sessions.ts). Vibe titles its own sessions instead: it announces the
// first message as a preview while the first turn runs, and its generated title
// right after that turn ends, both as an ACP `session_info_update`.
//
// So the title comes in two steps:
//   1. OpenCode's `title` hook answers at once with a provisional title cut from
//      the first message; the model request is skipped (`result`).
//   2. When Vibe announces a title, the session is renamed to it, but only while
//      its title is still the last one this relay set. A title the user (or
//      anything else) set in between ends the relay's claim, so nothing they chose
//      is overwritten. OpenCode applies the hook's result under the same rule.
//
// A session whose title model is not Vibe never reaches the hook, so nothing here
// runs for it. A request for a *different* title (a regenerate, which names the
// current title) is left alone and refused as before.

/** The longest provisional title; OpenCode itself caps titles at 100. */
const PROVISIONAL_LIMIT = 60;
/** The longest title taken from Vibe. */
const TITLE_LIMIT = 100;
/** Sessions whose title the relay tracks; the oldest claim goes first. */
const MAX_CLAIMS = 500;

/** Reads and writes OpenCode session titles. */
export interface TitleHost {
  get(sessionID: string): Promise<string | undefined>;
  set(sessionID: string, title: string): Promise<void>;
}

/** The fields of OpenCode's `title` hook event this module reads and writes. */
export interface TitleEvent {
  readonly sessionID: string;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  result?: string;
}

/** Collapses whitespace and drops control characters: a title is one line. */
export function cleanTitle(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Cuts `value` to `limit` characters, at a word boundary when one is near. */
function cut(value: string, limit: number): string {
  const chars = Array.from(value);
  if (chars.length <= limit) return value;
  const head = chars.slice(0, limit - 1).join("");
  const space = head.lastIndexOf(" ");
  return `${(space >= limit / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** The text of every user message in a request, joined. */
function userText(messages: TitleEvent["messages"]): string {
  const texts: string[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") {
      texts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content as ReadonlyArray<{ type?: unknown; text?: unknown }>) {
      if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
    }
  }
  return texts.join("\n");
}

/**
 * The first message out of OpenCode's title prompt
 * (`Here is the first message of the conversation: <message>…</message>`), or
 * `undefined` for any other request: a regenerate names the current title and asks
 * for a different one, which a cut of the first message cannot answer.
 */
export function firstMessage(prompt: string): string | undefined {
  const open = prompt.indexOf("<message>");
  const close = prompt.lastIndexOf("</message>");
  if (open < 0 || close < open) return undefined;
  if (prompt.slice(close).includes("Current title:")) return undefined;
  const message = cleanTitle(prompt.slice(open + "<message>".length, close));
  return message.length > 0 ? message : undefined;
}

/** How much of a sent prompt is kept to recognise Vibe's preview of it. */
const PREVIEW_SOURCE_LIMIT = 2000;

/** What is kept of a prompt sent to Vibe, to recognise its preview later. */
export function previewSource(text: string): string {
  return cleanTitle(text).slice(0, PREVIEW_SOURCE_LIMIT);
}

/**
 * Whether `title` is Vibe's preview of a prompt it was sent: the start of that
 * prompt, maybe cut with an ellipsis. Vibe shows a session's first message as its
 * title until it has generated one, and the message it sees is the plugin's
 * wrapped prompt, not the user's text.
 */
export function isPreview(title: string, sources: ReadonlyArray<string>): boolean {
  const head = cleanTitle(title).replace(/(?:…|\.\.\.)$/, "").trimEnd();
  if (head.length === 0) return true;
  return sources.some((source) => source.startsWith(head));
}

/** A provisional title cut from the first message. */
export function provisionalTitle(message: string): string {
  return cut(cleanTitle(message), PROVISIONAL_LIMIT);
}

interface Claim {
  /** The title the relay last set or handed to OpenCode. */
  title: string;
  /** The first message, cleaned: Vibe's preview of it is not a new title. */
  readonly message: string;
}

export class TitleRelay {
  private readonly claims = new Map<string, Claim>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly host: TitleHost;
  private readonly note: ((event: string, data?: Record<string, unknown>) => void) | undefined;

  constructor(host: TitleHost, note?: (event: string, data?: Record<string, unknown>) => void) {
    this.host = host;
    this.note = note;
  }

  /**
   * OpenCode's `title` hook: answers a first title with a cut of the first message
   * and claims the session for Vibe's own title. Anything else is left untouched.
   */
  hook(event: TitleEvent): void {
    if (event.result !== undefined) return;
    const message = firstMessage(userText(event.messages));
    if (message === undefined) return;
    const title = provisionalTitle(message);
    event.result = title;
    this.note?.("title.provisional", { sessionID: event.sessionID });
    this.claims.delete(event.sessionID);
    this.claims.set(event.sessionID, { title, message });
    while (this.claims.size > MAX_CLAIMS) {
      const oldest = this.claims.keys().next().value;
      if (oldest === undefined) break;
      this.claims.delete(oldest);
    }
  }

  /** A title Vibe announced for an OpenCode session's Vibe session. */
  offer(sessionID: string, raw: string): Promise<void> {
    if (!this.claims.has(sessionID)) {
      this.note?.("title.unclaimed", { sessionID });
      return Promise.resolve();
    }
    const previous = this.queues.get(sessionID) ?? Promise.resolve();
    const next = previous.then(() => this.apply(sessionID, raw));
    const settled = next.catch(() => undefined);
    this.queues.set(sessionID, settled);
    void settled.then(() => {
      if (this.queues.get(sessionID) === settled) this.queues.delete(sessionID);
    });
    return settled;
  }

  /** Drops a session's claim, e.g. when the session is deleted. */
  forget(sessionID: string): void {
    this.claims.delete(sessionID);
  }

  private async apply(sessionID: string, raw: string): Promise<void> {
    const claim = this.claims.get(sessionID);
    if (claim === undefined) return;
    const title = cut(cleanTitle(raw), TITLE_LIMIT);
    if (title.length === 0 || title === claim.title || title === claim.message) return;
    let current: string | undefined;
    try {
      current = await this.host.get(sessionID);
    } catch {
      this.note?.("title.failed", { sessionID, step: "get" });
      return;
    }
    // Someone else titled the session since: it is theirs now.
    if (current !== claim.title) {
      this.claims.delete(sessionID);
      this.note?.("title.released", { sessionID });
      return;
    }
    try {
      await this.host.set(sessionID, title);
    } catch {
      this.note?.("title.failed", { sessionID, step: "set" });
      return;
    }
    claim.title = title;
    this.note?.("title.renamed", { sessionID });
  }
}
