# opencode-vibe-acp

An OpenCode plugin that delegates self-contained coding tasks to **Mistral Vibe's own agent** over the [Agent Client Protocol](https://agentclientprotocol.com/) (`vibe-acp`). One `vibe` tool. Vibe runs its own agent loop with its own tools in the given directory and returns its final message plus token counts.

```text
opencode (vibe tool) ── warm ACP session ──▶ vibe-acp ──▶ Mistral models
```

## Why

From 1 December 2026 Mistral counts usage made through "third-party coding tools or harnesses" against the small monthly **API** allowance instead of the **Vibe** allowance. Sessions served by Mistral's own agent — `vibe-acp` (ACP) and headless `vibe -p` — keep drawing from the Vibe allowance whichever client launches them (confirmed in writing by Mistral support, 2026-11-25).

OpenCode cannot consume an ACP agent as a model backend, so this plugin does the next best thing: a delegation tool. The model calls still belong to Vibe, and this plugin reports them in the tool result's `metadata.usage` — deliberately **not** as the OpenCode session's own usage, so OpenCode never claims tokens it did not buy.

Client identity is irrelevant to billing per Mistral's confirmation; what counts is that Vibe is the agent. Keep a monthly balance cross-check anyway: run one sized turn after the metering reset and compare both balances. The `metadata.usage` this tool returns supplies the token counts that check needs.

## Requirements

- OpenCode v2 with the shared plugin server.
- Node ≥ 22 on the server's `PATH` (OpenCode runs plugins with its own runtime).
- Mistral Vibe installed, so `vibe-acp` is on `PATH`:

  ```bash
  uv tool install --python 3.12 mistral-vibe   # NOT 3.14: tree-sitter has no wheel > 3.12
  ```

  On Python newer than 3.12 the install fails building `tree-sitter`; pin with `--python 3.12`.

- Vibe signed in: `vibe --setup` once, or `export MISTRAL_API_KEY`. The plugin reuses Vibe's own credential store and never reads your key.

> **Pin the version.** `vibe-acp` 3.1.x is young and client-side behavior changes fast (client-side tool delegation went inert in 3.1.5). The plugin checks the agent's reported version at startup and refuses anything outside 3.1.x loudly, rather than silently adapting to a protocol drift. Update the check in `src/protocol.ts` when you move versions.

## Install

The plugin is a local directory. Point OpenCode at it:

```jsonc
// .opencode/opencode.jsonc  (project) or ~/.config/opencode/opencode.jsonc (global)
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./opencode-vibe-acp"]
}
```

or copy the folder into `.opencode/plugins/vibe-acp/`, which loads automatically. Optional plugin options (object form):

```jsonc
{
  "plugins": [
    {
      "package": "./opencode-vibe-acp",
      "options": {
        "command": "vibe-acp",      // or a full path; also VIBE_ACP_BIN
        "maxProcesses": 2,          // warm processes to keep (each 160-280 MB)
        "idleMs": 1800000           // reclaim a warm process after this idle time
      }
    }
  ]
}
```

Config changes apply live; no restart needed.

## Use

```jsonc
{
  "prompt": "In packages/api, find why the health check times out and fix it. Run the test suite when done.",
  "cwd": "packages/api",
  "mode": "smart-approve",
  "permission": "ask",
  "timeoutSeconds": 900
}
```

| Field | Required | Default | Meaning |
|---|---|---|---|
| `prompt` | yes | — | Self-contained task. Vibe cannot see the OpenCode conversation: state the goal, the files/directories, and what counts as done. |
| `cwd` | no | session dir | Working directory for the Vibe session. Relative paths resolve against the session directory. |
| `mode` | no | `smart-approve` | Vibe's approval policy: `ask` / `accept-edits` / `smart-approve` / `auto-approve`. Determines which actions generate permission requests at all. |
| `permission` | no | `ask` | How Vibe's `request_permission` calls are answered: `ask` (normal OpenChamber prompt) / `approve` / `deny`. |
| `timeoutSeconds` | no | 900 | Turn budget (5-3600). |

There is deliberately **no** per-call `model` / `thinking` input: ACP exposes no session-scoped model option, and Vibe's only session option is `mode`. Setting model or thinking goes through Vibe's config mutation, which **persists** to `~/.vibe/config.toml` and would clobber your CLI defaults. Vibe runs on its config default.

The pending call reports what Vibe is doing — `starting vibe-acp`, `thinking`, `replying`, `running: <tool>`, and `… (silent 12s)` when nothing has arrived for a while. The final result is the reply plus a structured summary (tool count, files touched, applied mode, usage, duration); the final text is capped at 60k characters with a `truncated` flag.

## Permissions: four layers

Behavior outside `mode` and `permission` is governed by Vibe's own config (`~/.vibe/config.toml`): its tool allowlists, bash allow/deny lists, `outside_workdir`, trusted folders.

1. **`mode`** (per call) — Vibe's approval policy. Default `smart-approve`: a classifier runs calls it judges safe and holds back risky ones. `accept-edits` is the fallback if you want deterministic behavior; `auto-approve` is for disposable environments only.
2. **`permission`** (per call) — how Vibe's `request_permission` calls are answered. Default `ask`: each request is bridged to OpenChamber's normal permission UI (approve once / for session / always). "Always" maps to Vibe's **session-scoped** grant and never the permanent one (which rewrites `~/.vibe/config.toml`).
3. **OpenChamber permission UI** — approve once / for session / always, live, while the turn runs.
4. **`~/.vibe/config.toml`** — persistent, user-managed: per-tool permissions, bash allow/deny lists, `outside_workdir`, trusted folders.

Two honest caveats, documented here because they bite:

- **`permission: "deny"` only refuses requests; it does not make the session read-only.** Vibe 3.1.x runs its own native file/shell tools with no sandbox and no client-side delegation, so OpenCode's sandbox and diff rendering do not apply. What Vibe's `mode` and config allow still happens. For hard boundaries, use OS-level isolation (a container or a throwaway checkout).
- **The permission bridge is lossy.** Mapped Vibe permissions do not line up with OpenCode's `bash`/`edit` rules, so the bridge uses a custom action (`vibe`) with a pattern over Vibe's tool title. Unmatched rules resolve to `ask`, so the prompt UI still works — you just can't pre-approve Vibe actions with existing OpenCode permission rules.

Starter `~/.vibe/config.toml`:

```toml
[tools.bash]
permission = "ask"
allowlist = ["pytest", "npm test", "git status"]
denylist = ["rm -rf"]

outside_workdir = "deny"
```

Tip: point `[utility_models] smart_approve` at a small fast model — each classification is a separate model call.

## Lifecycle

- One warm `vibe-acp` per working directory, reused across calls while idle (each process is 160-280 MB RSS, so the pool is small and LRU, default cap 2).
- Per-process active-prompt refcount: one call's cancel or idle expiry never kills a sibling call on the same process.
- A prompt settles on process exit or a "no update for N" **silence** timeout (default 120s) — never by waiting out `timeoutSeconds` on a hung agent.
- Each agent runs in its own process group; teardown is a group kill. On plugin unload every warm process is killed.
- A startup sweep reaps `vibe-acp` children left by a crashed OpenCode server, using an on-disk pid registry (`~/.local/share/opencode-vibe-acp/pids.json`). A `vibe-acp` you started by hand never appears in that registry and is never touched.
- Cancelling during the ~6.5s cold start reports **cancelled**, not timed out.

## Development

```bash
npm install
npm run typecheck
npm test               # offline, against test/fake-agent.mjs — no tokens spent
npm run test:live      # real vibe-acp: a few minimal turns, spends Vibe allowance
```

The offline suite drives a scripted ACP agent (`test/fake-agent.mjs`) that can misbehave on purpose — unparsable frames, a dying process, a hung prompt, an unknown version, permission requests — so transport failures are covered without touching Mistral.

`test:live` costs a few turns and needs a trusted Vibe directory:

```bash
VIBE_ACP_LIVE_CWD=/path/to/a/trusted/dir npm run test:live
```

It verifies the three load-bearing facts from the plan: version handshake, streamed trivial turn with usage, and a file-writing turn that actually writes the file.

### Layout

```
index.ts          Plugin entry: registers the `vibe` tool, permission bridge, cleanup
src/protocol.ts   ACP surface: methods, payload types, version gate
src/acp-client.ts JSON-RPC client over stdio: spawn, handshake, sessions, cancel, silence
src/pool.ts       Warm process pool: LRU, refcount, idle teardown, pid registry, sweep
src/vibe.ts       Turn orchestration: streaming, progress, permission policy, result
test/fake-agent.mjs  Scripted ACP agent for the offline suite
test/vibe.test.ts    Test matrix (10 cases) + unit checks
test/live-smoke.ts   Live checks against real vibe-acp
```

## Metering

Mistral support confirmed in writing (25 November 2026) that a session served by `vibe-acp` keeps drawing from the Vibe allowance after 1 December 2026, no matter which editor launched it: what counts is that Vibe is the agent, not the ACP client name the editor declares. Headless `vibe -p` counts the same way. Only a tool that calls the models with your Vibe key directly moves to the API allowance.

The classification happens server-side, so keep a cheap monthly cross-check: one sized turn after the reset, compared against both balances. This plugin's `metadata.usage` supplies the token counts that check needs.
