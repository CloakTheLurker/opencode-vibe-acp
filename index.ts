import { Plugin } from "@opencode/plugin";

/** The plugin's setup context (an alias so the deep Parameters<> reads once). */
type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

import { VibeAgentPool, type VibeMode, type VibePermission } from "./src/pool.ts";
import { budgetFacingText, readVibeBudget } from "./src/budget.ts";
import {
  clampTimeoutSeconds,
  modelFacingText,
  runVibeTask,
  VibeAcpError,
  VIBE_MODES,
  VIBE_PERMISSIONS,
} from "./src/vibe.ts";

const DEFAULT_MODE: VibeMode = "smart-approve";
const DEFAULT_PERMISSION: VibePermission = "ask";
const DEFAULT_TIMEOUT_SECONDS = 900;

interface VibeToolInput {
  prompt: string;
  cwd?: string;
  mode?: VibeMode;
  permission?: VibePermission;
  timeoutSeconds?: number;
}

/**
 * The `vibe` tool: delegate a self-contained coding task to Mistral Vibe's own
 * agent over ACP. Vibe runs its own tool loop in the given directory and this
 * returns its final message plus token counts, which are Vibe's, not this
 * session's.
 *
 * Behavior outside `mode` and `permission` is governed by Vibe's own config
 * (`~/.vibe/config.toml`): its tool allowlists, bash rules, `outside_workdir`,
 * trusted folders. See the README for the layering and the deny-isn't-read-only
 * trap.
 */
const TOOL_DESCRIPTION = `Delegate a self-contained coding task to Mistral Vibe's agent (vibe-acp, ACP).
Vibe runs its own agent loop with its own tools in the working directory and returns its final
message, the tool calls it made, the files it touched, and its token counts (billed to the Vibe
allowance, not this session).

The prompt must be self-contained: Vibe cannot see this conversation. State the goal, the files or
directories involved, and what counts as done.

mode: Vibe's approval policy for this run — ask / accept-edits / smart-approve / auto-approve.
It decides which actions Vibe runs without sending a permission request. smart-approve lets a
classifier run calls it judges safe and holds back risky ones; auto-approve is for disposable
environments only.

permission: how Vibe's permission requests are answered — ask (default; shown as a normal
permission prompt: approve once / always / reject), approve (no prompt), deny (refuse every
request). What is approved is the action Vibe named (its tool title, wildcard characters
stripped, so a saved rule cannot match more than the user saw). Two scopes to know: the grant
sent to Vibe is the session-scoped one (never the permanent one that rewrites
~/.vibe/config.toml), while OpenCode's "always" additionally saves the exact action pattern
as a durable project-level allow rule (review or remove it in the permission settings). deny
only refuses requests; it does NOT make the session read-only, because Vibe's own policy may
still act without asking. Use OS-level isolation for hard boundaries. An unanswered prompt is
auto-cancelled after 15 minutes. If a request is rejected WITH a reason (a deny rule, or typed
feedback), the Vibe turn ends and the reason comes back to you as the result (stopReason
"permission_rejected") — take it into account and act on it. A plain rejection only cancels
that one request; Vibe may continue its own way.

Anything not covered by mode/permission (bash allow/deny lists, outside_workdir, trusted folders,
model) comes from ~/.vibe/config.toml.

Returns: the final message plus a structured summary (tool count, files touched, applied mode,
usage, duration), and a stopReason ("end_turn" / "cancelled" / "permission_rejected"). Failures
are not a stopReason: they surface as tool errors with an actionable message.
The final text is capped at 60k characters; a truncation flag is set when it is.`;

const BUDGET_TOOL_DESCRIPTION = `Read the monthly Mistral Vibe Code allowance: the plan name, how much of the allowance is used
(percentage and initial budget), the reset date, and whether pay-as-you-go overflow is on.

Use this when the user asks how much Vibe budget is left, why a vibe run failed with "Vibe budget
exhausted", or whether they should hold work for the next reset. Read-only: one billing lookup, no
tokens spent, no config changes. Vibe's own sign-in is used; nothing is written.`;

export default Plugin.define({
  id: "vibe",
  async setup(ctx) {
    const opts = ctx.options ?? {};
    const pool = new VibeAgentPool({
      command: typeof opts.command === "string" ? opts.command : process.env.VIBE_ACP_BIN,
      maxProcesses: typeof opts.maxProcesses === "number" ? opts.maxProcesses : undefined,
      idleMs: typeof opts.idleMs === "number" ? opts.idleMs : undefined,
    });

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "vibe",
        description: TOOL_DESCRIPTION,
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            prompt: {
              type: "string",
              description:
                "The task to hand to Vibe. Be self-contained: Vibe starts with no view of this " +
                "conversation, so state the goal, the files or directories involved, and what " +
                "counts as done.",
            },
            cwd: {
              type: "string",
              description:
                "Working directory for the Vibe session. Defaults to the current session's directory.",
            },
            mode: {
              type: "string",
              enum: [...VIBE_MODES],
              description:
                `Vibe approval policy for the run: ask, accept-edits, smart-approve (default) or ` +
                `auto-approve. Determines which actions generate permission requests at all.`,
            },
            permission: {
              type: "string",
              enum: [...VIBE_PERMISSIONS],
              description:
                `How Vibe's permission requests are answered: ask (default, shown in the normal ` +
                `permission UI), approve (no prompt) or deny (refuse every request — does not make ` +
                `the session read-only).`,
            },
            timeoutSeconds: {
              type: "number",
              minimum: 5,
              maximum: 3600,
              description: `Turn budget in seconds (5-3600, default ${DEFAULT_TIMEOUT_SECONDS}).`,
            },
          },
          required: ["prompt"],
        },
        options: { codemode: true },
        async execute(rawInput, context) {
          const input = rawInput as VibeToolInput;
          if (typeof input?.prompt !== "string" || !input.prompt.trim()) {
            throw new VibeAcpError("vibe: prompt is required and must be a non-empty string.");
          }
          const permission = (input.permission as VibePermission | undefined) ?? DEFAULT_PERMISSION;
          if (permission === "ask" && context.automation) {
            // Nobody is present in an automation: an "ask" prompt can never be
            // answered, and the run would hang until its timeout. Fail fast
            // with the reason instead, before any other work.
            throw new Error(
              'vibe: permission "ask" cannot be used in an automation (no one to answer). ' +
                'Use "approve" or "deny" instead.',
            );
          }
          const sessionCwd = await resolveSessionCwd(ctx, context.sessionID, input.cwd);
          const mode = (input.mode as VibeMode | undefined) ?? DEFAULT_MODE;
          const timeoutSeconds = clampTimeoutSeconds(input.timeoutSeconds);

          const result = await runVibeTask({
            pool,
            cwd: sessionCwd,
            prompt: input.prompt,
            mode,
            permission,
            timeoutSeconds,
            signal: context.signal,
            ask:
              permission === "ask"
                ? ({ title, resourceTitle, message }) =>
                    askViaPermission(ctx, context, title, resourceTitle, message)
                : undefined,
            onProgress: (progress) => {
              // Coalesced upstream: stage changes plus ~1/s. The call may
              // already be interrupted by the time this lands; a late
              // rejection must not surface as an unhandled rejection.
              context.progress({ status: progress.status }).catch(() => undefined);
            },
          });

          return {
            content: [{ type: "text", text: modelFacingText(result) }],
            metadata: {
              complete: true,
              cwd: result.cwd,
              sessionId: result.sessionId,
              stopReason: result.stopReason,
              cancelled: result.cancelled,
              toolCount: result.toolCount,
              toolCalls: result.toolCalls,
              filesTouched: result.filesTouched,
              mode: result.mode,
              usage: result.usage,
              durationMs: result.durationMs,
              truncated: result.truncated,
              agent: result.agent,
            },
          };
        },
      });

      editor.add({
        name: "vibe_budget",
        description: BUDGET_TOOL_DESCRIPTION,
        input: {
          type: "object",
          additionalProperties: false,
          properties: {},
        },
        options: { codemode: true },
        async execute() {
          const budget = await readVibeBudget(
            typeof opts.command === "string" ? opts.command : process.env.VIBE_ACP_BIN,
          );
          return {
            content: [{ type: "text", text: budgetFacingText(budget) }],
            metadata: { complete: true, budget },
          };
        },
      });
    });

    // Teardown on unload: kill the warm processes (group kill, so their
    // children go too) and drop this server's registry rows. Return the
    // promise so a server that awaits cleanups can complete the
    // SIGTERM→SIGKILL ladder deterministically.
    return () => pool.disposeAll();
  },
});

/**
 * Bridge one Vibe permission request to OpenCode's permission UI.
 *
 * The mapped action is custom (`vibe`) with a resource built from Vibe's
 * action title, because Vibe's permission model does not line up with
 * OpenCode's `bash`/`edit` rules. The title is agent-controlled and is made
 * LITERAL (wildcard characters stripped, backslashes normalized — the same
 * way OpenCode's matcher reads it) before it becomes the resource: OpenCode's
 * saved allow-rules are pattern-matched, and Vibe's own labels legitimately
 * carry wildcards ("npm test *"). Without this, an attacker-influenced title
 * could save a grant wider than what the user approved. Unmatched rules
 * resolve to `ask`, so the prompt UI still works. "Always" saves that
 * (literal) pattern as a durable project rule on the OpenCode side; the Vibe
 * grant the bridge selects is the session-scoped one, never the permanent
 * variant that rewrites `~/.vibe/config.toml`.
 *
 * A rejection *with feedback* (a deny rule, or the user typing a reason)
 * rejects `assert` with a `Tool.Error`; that is rethrown so the run ends and
 * the model reads the reason. A plain rejection returns false, which cancels
 * this request and lets Vibe take a different approach.
 */
export function vibeResource(title: string): string {
  // Literalize: OpenCode's matcher (Wildcard.match) normalizes backslashes to
  // slashes BEFORE matching, treats `*` (zero or more, incl. `/`) and `?`
  // (exactly one) as whole-value wildcards, and every other character
  // literally. Do the same normalization and strip the wildcards, so a saved
  // rule matches exactly the canonical string the user saw — never a
  // backslash variant, never a wildcard expansion. Vibe's own labels
  // legitimately carry wildcards ("npm test *"); an attacker-influenced title
  // must not be able to save a grant wider than what was approved.
  const literal = title.replaceAll("\\", "/").replace(/[*?]/g, "").trim();
  // A title of pure wildcards (or backslashes) would leave an empty literal;
  // falling back to the raw title would save a match-everything rule, so use
  // a placeholder that matches nothing — such an action is always asked
  // about, never pre-approved.
  return `vibe: ${literal || "(unnamed action)"}`;
}

// Exported for the test suite (a fake ctx exercises the assert contract and
// the Tool.Error rethrow without a live server).
export async function askViaPermission(
  ctx: PluginContext,
  context: { sessionID: string; agent: string; messageID: string; id: string },
  title: string,
  resourceTitle: string | undefined,
  message: string,
): Promise<boolean> {
  // The resource is the FULL action name (decidePermission bounded it at
  // RESOURCE_TITLE_LIMIT), not the display-truncated title: two distinct long
  // actions that share a 240-char display prefix must not become one resource.
  const resource = vibeResource(resourceTitle ?? title);
  try {
    await ctx.permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      source: { type: "tool", messageID: context.messageID, id: context.id },
      action: "vibe",
      resources: [resource],
      save: [resource],
      metadata: { vibe: { title, message } },
    });
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "Tool.Error") {
      // Deny rule or rejection with feedback: the reason must reach the model.
      // Rethrow it; runVibeTask turns it into an aborted turn whose result
      // carries the text.
      throw error;
    }
    // Plain rejection or an infrastructure failure: refuse this action.
    return false;
  }
}

// Exported for the test suite (the branch logic — Windows rejection, `@`
// strip, relative resolution, the session-lookup fallback — is otherwise
// only reachable through a live server).
export async function resolveSessionCwd(
  ctx: PluginContext,
  sessionID: string,
  requested: string | undefined,
): Promise<string> {
  const raw = requested?.trim();
  if (!raw) return sessionDirectory(ctx, sessionID);
  // Built-in tools accept a leading @; a custom tool must strip it itself.
  const cleaned = raw.startsWith("@") ? raw.slice(1) : raw;
  if (/^[A-Za-z]:[\\/]/.test(cleaned)) {
    // A Windows drive path can never exist on POSIX; fail loudly, not with a
    // path the model cannot reason about.
    throw new VibeAcpError(
      `vibe: cwd "${cleaned}" looks like a Windows path; this plugin runs on POSIX. Use an absolute POSIX path or a path relative to the session directory.`,
    );
  }
  // A path that is not absolute resolves against the session directory, the
  // way the user would expect from the tool call.
  if (!cleaned.startsWith("/")) {
    const fallback = await sessionDirectory(ctx, sessionID);
    return `${fallback}/${cleaned}`;
  }
  return cleaned;
}

async function sessionDirectory(
  ctx: PluginContext,
  sessionID: string,
): Promise<string> {
  try {
    const session = (await ctx.session.get({ sessionID })) as {
      location?: { directory?: string };
    } & Record<string, unknown>;
    const directory = session?.location?.directory;
    if (typeof directory === "string" && directory) return directory;
  } catch {
    // Session lookup failed; fall through to the plugin's location.
  }
  return ctx.location.directory;
}
