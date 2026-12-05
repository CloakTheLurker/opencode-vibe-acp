// The one model a location gets when its Vibe runtime is missing or too old.
//
// A provider with no models disappears from OpenCode's picker, which looks like
// the plugin is not installed at all. So a failed runtime does not remove the
// provider: it publishes a single model whose reply is the command that fixes
// the install, the same way a normal model's reply is text.
//
// What went wrong is learned at activation (no binary) or by discovery (a
// version below MIN_AGENT_VERSION). The language model is built per request
// from the model id alone, so the finding is kept here, in the module, and read
// when the placeholder answers. Only one runtime per machine can be installed,
// so one note is enough; a successful discovery clears it.

import { MIN_AGENT_VERSION_LABEL } from "../protocol.ts";
import type { CatalogModel } from "./catalog.ts";

/** Published when `vibe-acp` cannot be found at all. */
export const NOT_INSTALLED_MODEL = "vibe-not-installed";
/** Published when `vibe-acp` exists but is older than the floor. */
export const OUTDATED_MODEL = "vibe-outdated";

/** Why the runtime cannot serve a model, as far as this activation knows. */
export type RuntimeFailure = { readonly kind: "missing" } | { readonly kind: "outdated"; readonly version: string };

let failure: RuntimeFailure | undefined;

/** Records what this activation found, before the models are published. */
export function noteRuntimeFailure(next: RuntimeFailure): void {
  failure = next;
}

/** Lets the next activation start from "no known problem". */
export function forgetRuntimeFailure(): void {
  failure = undefined;
}

/**
 * The placeholder model to publish, or `undefined` when no failure was noted.
 * It advertises no thinking levels of its own: nothing but the reply runs.
 */
export function placeholderModel(): CatalogModel | undefined {
  if (failure === undefined) return undefined;
  if (failure.kind === "missing") {
    return { id: NOT_INSTALLED_MODEL, name: "Vibe not installed — read the fix", thinking: [] };
  }
  return { id: OUTDATED_MODEL, name: `Vibe ${failure.version} is too old — read the fix`, thinking: [] };
}

/**
 * The reply a placeholder model gives, or `undefined` for any other model id.
 * It names the exact command for the failure and says nothing was sent to Vibe.
 */
export function placeholderReply(modelId: string): string | undefined {
  if (modelId === NOT_INSTALLED_MODEL) {
    return [
      "Mistral Vibe's agent (`vibe-acp`) was not found, so this model cannot answer and nothing was sent to Vibe.",
      "",
      "Install it with `uv tool install mistral-vibe`, sign in once with `vibe --setup`, then restart OpenCode.",
      "If it is installed somewhere unusual, set `VIBE_ACP_BIN` or the plugin's `command` option to its path.",
    ].join("\n");
  }
  if (modelId === OUTDATED_MODEL) {
    const found = failure?.kind === "outdated" ? failure.version : undefined;
    return [
      `Vibe's runtime reports version ${found ?? "below " + MIN_AGENT_VERSION_LABEL}, and this plugin needs ` +
        `${MIN_AGENT_VERSION_LABEL} or newer. Nothing was sent to Vibe.`,
      "",
      "Upgrade it with `uv tool upgrade mistral-vibe`, then restart OpenCode.",
    ].join("\n");
  }
  return undefined;
}
