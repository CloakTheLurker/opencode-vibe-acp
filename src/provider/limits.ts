// The models' context windows and their own image capability, from Vibe's own
// catalogue. (Logic ported from the MIT-licensed opencode-vibe-agent.)
//
// The capability matters because ACP does not answer it per model:
// `initialize` advertises one `promptCapabilities` for the whole runtime, so a
// runtime that takes images says nothing about whether *this* model does. The
// catalogue does, under `capabilities.vision`, and it is believed over the
// runtime.
//
// ACP publishes no window: neither `initialize` nor `session/new` carries one,
// and Vibe's only other size — the one it sends with `usage_update` — is its
// compaction budget, not the model's window. Publishing nothing instead means
// every model keeps OpenCode's default window, so this reads the catalogue
// Vibe itself fetched: `<vibe home>/model_catalog_cache.json`, its
// `max_context_length` per model. It is read, never written, and it stays
// outside the plugin's own storage.
//
// Nothing is inferred. A model the catalogue does not list, or one whose id is
// claimed by several entries with different windows, keeps OpenCode's default
// and is reported as unknown rather than guessed.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * What a model's catalogue entry establishes, when it establishes anything.
 * Both answers come from the same catalogue under the same matching rules, so
 * they are read in one pass, and either one missing means "not established"
 * rather than a guess.
 */
export interface Limits {
  /** The model's own window in tokens, or `undefined` when it is not established. */
  context(modelID: string): number | undefined;
  /**
   * Whether the *model* takes image input, or `undefined` when the catalogue
   * does not say. ACP answers that once for the whole runtime, so the
   * catalogue is the only per-model source there is.
   */
  vision(modelID: string): boolean | undefined;
}

export interface LimitsInput {
  readonly env?: NodeJS.ProcessEnv;
  /** The Vibe home; `VIBE_HOME` and then `~/.vibe`, as the runtime resolves it. */
  readonly home?: string;
  /** Read seam: a test speaks for the file without one existing. */
  readonly read?: (path: string) => string;
}

const NOTHING: Limits = { context: () => undefined, vision: () => undefined };

/**
 * Reads the catalogue once. Every failure — no file, unreadable file, no
 * catalogue in it — means "no limits", never a failed discovery: the provider
 * works without them, it only publishes OpenCode's default window.
 */
export function readLimits(input: LimitsInput = {}): Limits {
  const home = input.home ?? (input.env?.VIBE_HOME || join(homedir(), ".vibe"));
  const read = input.read ?? ((path: string) => readFileSync(path, "utf8"));
  let text: string;
  try {
    text = read(join(home, "model_catalog_cache.json"));
  } catch {
    return NOTHING;
  }
  return parseLimits(text);
}

/** The parsing half of `readLimits`, so the rules are testable without a file. */
export function parseLimits(text: string): Limits {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return NOTHING;
  }
  const entries = catalogEntries(document);
  // An exact id always wins; an alias is only used when exactly one distinct
  // window is claimed for it, so an account that runs both the metered and the
  // free variant of a model is never given the wrong one silently. Two entries
  // claiming the same exact id with different windows are a conflict, not a
  // race for the last one: that id is unknown, and it never falls through to an
  // alias that would answer with a window another entry guessed.
  const byID = new Map<string, number | null>();
  const byAlias = new Map<string, number | null>();
  const visionByID = new Map<string, boolean | null>();
  const visionByAlias = new Map<string, boolean | null>();
  for (const entry of entries) {
    const id = identifier(entry["id"]);
    if (id === undefined) continue;
    // The two facts are independent: an entry can publish one and not the
    // other, and a missing one must not discard the one that is present.
    const window = tokens(entry["max_context_length"]);
    if (window !== undefined) {
      claim(byID, id, window);
      for (const alias of aliases(entry["aliases"])) claim(byAlias, alias, window);
    }
    const vision = flag(entry["capabilities"]);
    if (vision !== undefined) {
      claim(visionByID, id, vision);
      for (const alias of aliases(entry["aliases"])) claim(visionByAlias, alias, vision);
    }
  }
  return {
    context: (modelID) => {
      const exact = byID.get(modelID);
      if (exact !== undefined) return exact ?? undefined;
      return byAlias.get(modelID) ?? undefined;
    },
    vision: (modelID) => {
      const exact = visionByID.get(modelID);
      if (exact !== undefined) return exact ?? undefined;
      return visionByAlias.get(modelID) ?? undefined;
    },
  };
}

/**
 * Records one claim for a key. The first answer stands; a second, different
 * answer makes the key unknown, so a model listed twice is never decided by
 * entry order.
 */
function claim<V>(map: Map<string, V | null>, key: string, value: V): void {
  const previous = map.get(key);
  if (previous === undefined) map.set(key, value);
  else if (previous !== value) map.set(key, null);
}

/** Every `payload.models` array in the cache document, whatever its key. */
function catalogEntries(document: unknown): Array<Record<string, unknown>> {
  if (!document || typeof document !== "object" || Array.isArray(document)) return [];
  const entries: Array<Record<string, unknown>> = [];
  for (const value of Object.values(document as Record<string, unknown>)) {
    const models = (value as { payload?: { models?: unknown } } | undefined)?.payload?.models;
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      if (model && typeof model === "object" && !Array.isArray(model))
        entries.push(model as Record<string, unknown>);
    }
  }
  return entries;
}

function aliases(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((alias): alias is string => typeof alias === "string" && alias.length > 0);
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** `capabilities.vision` from one catalogue entry, when it is a boolean. */
function flag(capabilities: unknown): boolean | undefined {
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return undefined;
  const vision = (capabilities as Record<string, unknown>)["vision"];
  return typeof vision === "boolean" ? vision : undefined;
}
