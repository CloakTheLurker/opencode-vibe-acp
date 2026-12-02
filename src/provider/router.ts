// Where a request finds the plugin generation that serves it (ARCHITECTURE §3.8).
//
// OpenCode caches one `LanguageModelV3` per location and reuses it after a plugin
// reload, so a model created by a disposed generation would still call the
// `Sessions` it captured — and every turn on it would be refused as shutting
// down. The `model.request` hook of the live generation writes its id, and this
// map is what that id resolves to.
//
// This is a router, not a shared runtime: each generation still owns its children,
// its permissions and its storage. An entry is per location because every location
// activates its own generation, and the id is the only thing two of them share.
//
// Ported from the MIT-licensed opencode-vibe-agent.

import type { Sessions } from "./sessions.ts";

/**
 * On `globalThis`, not in this module: a reload can load a fresh copy of this
 * module for the new generation while the cached model still holds the old copy.
 * A table per copy would leave the old model looking in a table the new
 * generation never registered in ("no live plugin generation backs this request").
 */
const TABLE = Symbol.for("opencode-vibe-acp.generations");
const generations: Map<string, Sessions> = ((globalThis as Record<symbol, unknown>)[TABLE] ??= new Map()) as Map<
  string,
  Sessions
>;

/** Records the runtime of one activation. A re-registered id belongs to the newest. */
export function register(id: string, sessions: Sessions): void {
  generations.set(id, sessions);
}

/** The runtime a request routes to, when a live generation still owns the id. */
export function resolve(id: string | undefined): Sessions | undefined {
  return id === undefined ? undefined : generations.get(id);
}

/**
 * Forgets one generation's runtime. It deletes only when the stored value is that
 * same object, so a stale finalizer can never remove a newer registration.
 */
export function retire(id: string, sessions: Sessions): void {
  if (generations.get(id) === sessions) generations.delete(id);
}
