// Bounded, sanitising text for anything that crosses to the user.
//
// Child stderr and error messages can carry a path, a tool argument or a
// credential the child printed, so they are capped, stripped of control
// sequences and redacted before they reach a message the host shows.
// (Design and rules ported from the MIT-licensed opencode-vibe-agent.)

const DEFAULT_LIMIT = 2_000;

/** Long opaque tokens are the shape of a key; short words are not. */
const TOKEN = /[A-Za-z0-9_\-+/=]{32,}/g;
/**
 * A value named as a secret, with its name kept: `bearer abc`, and any
 * identifier that ends in one of these words, so `MISTRAL_API_KEY=…` is
 * caught even though the underscore is not a word boundary.
 */
const BEARER = /\b([A-Za-z0-9_]*(?:bearer|token|key|secret|password))(\s*[:=]\s*|\s+)[^\s,;]+/gi;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Caps and redacts `value`. A limit of zero or less means "the default": an
 * unbounded message is not an option at this boundary.
 */
export function sanitize(value: unknown, limit = DEFAULT_LIMIT): string {
  const size = limit > 0 ? limit : DEFAULT_LIMIT;
  let text: string;
  try {
    text = typeof value === "string" ? value : value instanceof Error ? value.message : String(value);
  } catch {
    text = "unprintable value";
  }
  text = text.replace(CONTROL, "").replace(BEARER, "$1$2[redacted]").replace(TOKEN, "[redacted]");
  return text.length > size ? `${text.slice(0, size)}…` : text;
}

const HTML_START = /<!DOCTYPE html|<html[\s>]/i;
const RETRY = " This is a problem on Mistral's side and is usually brief: send the message again to continue.";

/**
 * An error from Mistral's API that Vibe passed on in a form nobody can read is
 * shortened to one line, and for a 5xx it says what to do. Two forms are known;
 * anything else is returned unchanged:
 *
 * - a whole HTML page: Mistral's API sits behind Cloudflare, and an outage there
 *   answers with an error page. The line keeps what came before the page, its
 *   title and its timestamp.
 * - "Response validation failed …": the API answered with an error object where a
 *   model response belongs, and Mistral's own client inside Vibe failed to read it
 *   as a response. The line keeps the status the error object carries
 *   (`'raw_status_code': 502`).
 */
export function condenseUpstreamError(message: string): string {
  return condenseHtml(message) ?? condenseValidation(message) ?? message;
}

function condenseHtml(message: string): string | undefined {
  const start = message.search(HTML_START);
  if (start < 0) return undefined;
  const before = message
    .slice(0, start)
    .replace(/\s*Body:\s*$/i, "")
    .replace(/\s*Content-Type\s+"[^"]*"\.?\s*$/i, "")
    .trim()
    .replace(/[.:]$/, "");
  const html = message.slice(start);
  const title = plain(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "");
  const time = /\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\b/.exec(html)?.[0];
  const code = Number(/\bStatus (\d{3})\b/i.exec(before)?.[1] ?? /\bError code (\d{3})\b/i.exec(html)?.[1] ?? NaN);
  const what = `${before || "The server answered"} with an HTML error page instead of an answer`;
  const detail = [title ? `"${title}"` : "", time ? `at ${time}` : ""].filter(Boolean).join(" ");
  return `${what}${detail ? ` (${detail})` : ""}.${serverSide(code) ? RETRY : ""}`;
}

function condenseValidation(message: string): string | undefined {
  if (!/\bResponse validation failed\b/i.test(message)) return undefined;
  const status = /['"]raw_status_code['"]\s*:\s*(\d{3})\b/.exec(message)?.[1];
  if (status === undefined) return undefined;
  return `Mistral's API answered with an error (${status}) instead of a model response.${serverSide(Number(status)) ? RETRY : ""}`;
}

function serverSide(code: number): boolean {
  return code >= 500 && code <= 599;
}

/** Text of an HTML fragment: tags dropped, the common entities decoded, spaces collapsed. */
function plain(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** Keeps the tail of a stream so a long-running child cannot grow it. */
export class Tail {
  private text = "";
  private readonly limit: number;

  constructor(limit = 8 * 1024) {
    this.limit = limit;
  }

  push(chunk: string): void {
    this.text += chunk;
    if (this.text.length > this.limit) this.text = this.text.slice(this.text.length - this.limit);
  }

  /** The retained tail, sanitised, or `""` when nothing was written. */
  read(cap = DEFAULT_LIMIT): string {
    const trimmed = this.text.trim();
    return trimmed.length === 0 ? "" : sanitize(trimmed, cap);
  }
}
