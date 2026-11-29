import { Plugin } from "@opencode/plugin";

import { VibeAgentPool, type VibeMode, type VibePermission } from "./src/pool.ts";
import {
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
permission prompt: approve once / for session / always), approve (no prompt), deny (refuse every
request). deny only refuses requests; it does NOT make the session read-only, because Vibe's own
policy may still act without asking. Use OS-level isolation for hard boundaries.

Anything not covered by mode/permission (bash allow/deny lists, outside_workdir, trusted folders,
model) comes from ~/.vibe/config.toml.

Returns: the final message plus a structured summary (tool count, files touched, applied mode,
usage, duration). The final text is capped at 60k characters; a truncation flag is set when it is.`;

export default Plugin.define({
  id: "vibe",
  async setup(ctx) {
    const opts = ctx.options ?? {};
    const pool = new VibeAgentPool({
      cwd: ctx.location.directory,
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
          const sessionCwd = await resolveSessionCwd(ctx, context.sessionID, input.cwd);
          const mode = (input.mode as VibeMode | undefined) ?? DEFAULT_MODE;
          const permission = (input.permission as VibePermission | undefined) ?? DEFAULT_PERMISSION;
          const timeoutSeconds = clampSeconds(input.timeoutSeconds);

          if (permission === "ask" && context.automation) {
            // Nobody is present in an automation: an "ask" prompt can never be
            // answered, and the run would hang until its timeout. Fail fast
            // with the reason instead.
            throw new Error(
              'vibe: permission "ask" cannot be used in an automation (no one to answer). ' +
                'Use "approve" or "deny" instead.',
            );
          }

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
                ? ({ title, message }) =>
                    askViaPermission(ctx, context, title, message)
                : undefined,
            onProgress: (progress) => {
              // Coalesced upstream: stage changes plus ~1/s.
              void context.progress({ status: progress.status });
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
    });

    // Teardown on unload: kill the warm processes (group kill, so their
    // children go too) and drop this server's registry rows.
    return () => {
      void pool.disposeAll();
    };
  },
});

/**
 * Bridge one Vibe permission request to OpenCode's permission UI.
 *
 * The mapped action is custom (`vibe`) with a pattern over Vibe's tool title,
 * because Vibe's permission model does not line up with OpenCode's
 * `bash`/`edit` rules. Unmatched rules resolve to `ask`, so the prompt UI
 * still works. "Always allow" stores the pattern for this session (OpenCode's
 * session-scoped approval) and never touches `~/.vibe/config.toml`: the
 * corresponding Vibe option selected is the session-scoped grant, never the
 * permanent one.
 */
async function askViaPermission(
  ctx: Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0],
  context: { sessionID: string; agent: string; messageID: string; id: string },
  title: string,
  message: string,
): Promise<boolean> {
  const resource = `vibe: ${title}`;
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
  } catch {
    // Deny rule or user rejection: cancel the Vibe request. A rejection that
    // carries feedback ends the current step; let it propagate, which cancels
    // the turn rather than silently continuing.
    return false;
  }
}

async function resolveSessionCwd(
  ctx: Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0],
  sessionID: string,
  requested: string | undefined,
): Promise<string> {
  const raw = requested?.trim();
  const fallback = await sessionDirectory(ctx, sessionID);
  if (!raw) return fallback;
  // Built-in tools accept a leading @; a custom tool must strip it itself.
  const cleaned = raw.startsWith("@") ? raw.slice(1) : raw;
  // A path that is not absolute resolves against the session directory, the
  // way the user would expect from the tool call.
  return cleaned.startsWith("/") ? cleaned : `${fallback}/${cleaned}`;
}

async function sessionDirectory(
  ctx: Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0],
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

function clampSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) return DEFAULT_TIMEOUT_SECONDS;
  return Math.min(3600, Math.max(5, Math.round(seconds)));
}
