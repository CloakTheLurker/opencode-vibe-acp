# opencode-vibe-acp

An OpenCode plugin for **Mistral Vibe's own agent** over the [Agent Client Protocol](https://agentclientprotocol.com/) (`vibe-acp`). It has two surfaces:

- **A provider** — `vibe`, selectable in the model picker alongside your other providers. Pick a Vibe model and a reasoning-effort variant, and OpenCode drives the conversation through Vibe's own agent as if it were a normal model: one persistent `vibe-acp` session per OpenCode session, Vibe's native permission prompts bridged to OpenCode's own, and a fail-closed gate that refuses the first prompt if the account is not on a Vibe allowance.
- **A `vibe` tool** — delegate one self-contained task to Vibe for a single turn and get its final message plus token counts back as the tool result.

```text
opencode ─┬─ provider (primary turns) ──▶ one vibe-acp per session ──▶ Mistral models
          └─ vibe tool (one-shot) ──────▶ warm pooled vibe-acp ──────▶ Mistral models
```

## Why

From 1 December 2026 Mistral counts usage made through "third-party coding tools or harnesses" against the small monthly **API** allowance instead of the **Vibe** allowance. Sessions served by Mistral's own agent — `vibe-acp` (ACP) and headless `vibe -p` — keep drawing from the Vibe allowance whichever client launches them, according to Mistral support.

According to Mistral support, client identity does not decide billing; what counts is that Vibe is the agent. The provider surface exists so OpenCode can use that agent as a normal model backend; the `vibe` tool is the one-shot form for a self-contained task. Both keep the model calls in Vibe, so they bill to the Vibe allowance.

Keep a monthly balance cross-check anyway: run one sized turn after the metering reset and compare both balances. The provider's stream reports per-turn usage as OpenCode's own (that is the point of a provider); the `vibe` tool reports its tokens in `metadata.usage`, deliberately not as the session's own usage, so a tool call never inflates OpenCode's claimed spend.

## Requirements

- OpenCode v2 with the shared plugin server. The plugin source is TypeScript that OpenCode loads with its own runtime; nothing here spawns `node` itself (the child is `vibe-acp`, a Python script).
- POSIX (macOS or Linux). The process-group kill, the pid-registry orphan sweep (`ps`), and the PATH lookup are POSIX-only; on Windows the plugin still spawns and talks to `vibe-acp`, but orphans are never reaped and kills reach only the direct process.
- Node ≥ 22.18 for `npm test` and type-stripping of the `.ts` sources (older 22.x needs `--experimental-strip-types`).
- Mistral Vibe installed, so `vibe-acp` is on `PATH`:

  ```bash
  uv tool install --python 3.12 mistral-vibe   # NOT 3.14: tree-sitter has no wheel > 3.12
  ```

  On Python newer than 3.12 the install fails building `tree-sitter`; pin with `--python 3.12`.

- Vibe signed in: run `vibe --setup` once, with your Vibe subscription account. The plugin reuses Vibe's own credential store and never reads your key. Do **not** rely on `export MISTRAL_API_KEY`: the plugin deliberately strips `MISTRAL_API_KEY` from the environment before spawning `vibe-acp` (an ambient API key would draw the turn onto the API allowance instead of the Vibe allowance), so an exported key alone will still fail auth. Sign in through Vibe's own store instead.

> **Pin the version.** `vibe-acp` 3.1.x is young and client-side behavior changes fast (client-side tool delegation went inert in 3.1.5). The plugin checks the agent's reported version at startup and refuses anything outside 3.1.x loudly, rather than silently adapting to a protocol drift. Update the check in `src/protocol.ts` when you move versions.

## Install

The plugin is a local directory. Install its one dependency first (the `@opencode/plugin` SDK is resolved from the plugin's own `node_modules`), then point OpenCode at it:

```bash
cd opencode-vibe-acp
npm install
```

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

Config changes to `opencode.jsonc` are picked up by the OpenCode server's plugin watcher; a restart is the reliable way to apply them.

## The `vibe` provider

Selecting `vibe` as a provider makes Vibe's agent a normal model backend. OpenCode discovers the models from the running `vibe-acp` at startup (and re-discovers when the six-hour cache is stale), so the picker shows whatever the installed runtime actually offers — each model with a reasoning-effort variant for every thinking level it advertises. The variant you pick (or the model's strongest advertised level, when you pick none) is what each turn runs at; the approval policy is set the same way through the model's `mode` option.

A few things the provider does that the tool does not:

- **One session, kept alive.** Each OpenCode session gets its own `vibe-acp` session that survives across turns, so Vibe's agent keeps the conversation's context instead of re-reading it every time. On a plugin reload the cached model resolves to the new runtime by a per-activation generation, never to a disposed one.
- **Vibe's asks become OpenCode's.** When Vibe wants to run something it gates, the request is mapped to OpenCode's own permission actions (`shell`, `edit`, `read`, `external_directory`, …) and asserted through OpenCode's policy, which may show OpenCode's normal approval prompt. Only a one-time grant is ever sent back to Vibe — never the permanent, session-scoped or path-scoped option, so a relayed "always" can't rewrite `~/.vibe/config.toml`. What cannot be mapped is refused, not silently allowed.
- **Signed in through Vibe, connected once.** The provider comes with a `vibe` integration whose only sign-in is "Vibe login (vibe --setup)": OpenCode stores no key, the child uses Vibe's own credential store. The first activation connects it for you, so the provider is active and clients show it as connected with its models. If you remove that connection, the provider is off until you connect the Vibe login again; the plugin does not recreate it.
- **OpenCode's tools, for Vibe.** Each Vibe session is opened with a loopback MCP server, `opencode`, that offers the tools OpenCode has registered: your MCP servers (Zotero, …), OpenChamber's tools (`openchamber_render`, `openchamber_knowledge`, …) and other plugins' tools. Not offered: this plugin's own `vibe`/`vibe_budget`, OpenCode's file and shell built-ins (`read`, `write`, `edit`, `patch`, `glob`, `grep`, `shell` — Vibe has its own) and `subagent`. Vibe finds them with its tool search and calls them as `mcp_opencode.<tool>`; the call is shown in the chat under the tool's own name. Every call is checked once by OpenCode's permission system, under the tool's own permission name (or its id), with the tool id as the resource — Vibe's ask when it asks, otherwise before the call runs — and then runs in OpenCode with the session, the assistant message and Vibe's call id, so OpenChamber attaches pages and cards to the right part. The server listens on 127.0.0.1 only, and each session's route needs its own random token in the path and the bearer header. The host's `execute.before`/`execute.after` hooks do not run for bridged calls.
- **Vibe's subagents as child sessions.** When Vibe starts a subagent (`agents.spawn`), the provider creates an OpenCode child session for it — under the session that spawned it, titled `<agent>: <task>`, so OpenChamber lists it with the session's subagents — and gives it the task. That child never reaches Vibe: its turn shows the subagent's work as it lands (reasoning, tool calls with their results, the report) and ends when the subagent does, with no tokens spent. Vibe 3.1.x sends none of this over ACP and will not reopen a child session, so the transcript is read from Vibe's own session store (`$VIBE_HOME/logs/session/unified/<child>`); that format is private, so the reader accepts only `mistral.vibe.unified-session-store/v1` with every chunk matching its checksum, and anything else ends the child with a note instead of a guess. When the child finishes, OpenCode hands its answer back to the parent as a new message; Vibe already has that report, so the provider records it as delivered without prompting Vibe again. A finished child cannot be continued.
- **Fail-closed before the first prompt.** Before a session's first turn, the provider reads the account over ACP and refuses it unless it is on a Vibe allowance with pay-as-you-go off — otherwise the turn would burn the API allowance. There is no escape hatch: the gate runs unconditionally, because the provider has no one to ask mid-turn. (The `vibe` tool's gate honors `VIBE_ALLOWANCE_GATE=0` for scripting.)
- **No turn deadline.** A provider turn is a whole Vibe agent run (a build, a test suite), so it runs until Vibe answers, you press stop, or the child dies — there is no client-side timeout to cut it off while Vibe keeps working. If a previous turn was cut off and Vibe still reports it as running, the provider cancels it and re-sends the same prompt for up to five seconds while Vibe winds it down; that refusal admits nothing, so the retry cannot duplicate your message.
- **Primary turns only.** Title generation, compaction and other utility requests are refused with an error naming the setting to point elsewhere: set `agents.title.model` and `agents.compaction.model` to a non-Vibe model. Vibe keeps its own title and compaction.

Two honest caveats, documented because they bite:

- **Picking a model or a thinking level writes to `~/.vibe/config.toml`.** ACP has no session-scoped model option in Vibe 3.1.x — `mode` is the only one — so changing the model or the effort writes Vibe's shared config and persists for other Vibe clients (the CLI, a different editor). The provider writes the value it needs for the turn, but it cannot avoid touching the file. If your Vibe config is load-bearing, expect the provider to have set the active model and thinking in it. Model *discovery* walks every model the same way to read its thinking levels, so it puts back the model and level it found once the walk is done; discovery alone leaves your Vibe default as it was.
- **Containment is a process-group kill, not a Job Object.** The reference design isolates each child in a Windows Job Object. This plugin runs on POSIX: each child runs in its own process group, so a kill reaches its whole tree, not just the `vibe-acp` root, and the tool's on-disk pid registry additionally reaps children a crashed server left behind at startup (provider children are not registered there). There is no tree guarantee the way a Job Object gives on Windows: we cannot prove a finished turn left nothing running beside `vibe-acp`, so a fenced turn always retires the tree rather than keeping the child. For hard boundaries, use OS-level isolation (a container or a throwaway checkout).

## The `vibe` tool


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
| `permission` | no | `ask` | How Vibe's `request_permission` calls are answered: `ask` (normal OpenCode prompt) / `approve` / `deny`. |
| `timeoutSeconds` | no | 900 | Turn budget (5-3600). |

There is deliberately **no** per-call `model` / `thinking` input: ACP exposes no session-scoped model option, and Vibe's only session option is `mode`. Setting model or thinking goes through Vibe's config mutation, which **persists** to `~/.vibe/config.toml` and would clobber your CLI defaults. Vibe runs on its config default.

The pending call reports what Vibe is doing — `starting vibe-acp`, `thinking`, `replying`, `running: <tool>`, and `… (silent 12s)` when nothing has arrived for a while. The final result is the reply plus a structured summary (tool count, files touched, applied mode, usage, duration); the final text is capped at 60k characters with a `truncated` flag.

### `vibe_budget` — the monthly allowance

A second tool with no inputs: it reads the monthly Vibe Code allowance from Mistral's billing API (plan, percentage used, initial budget, reset date, pay-as-you-go) and returns it as text, e.g.

```text
plan: EDU
Vibe allowance: 100.0% of 127.5
resets: 2026-12-01T00:00:00Z
pay-as-you-go: off
```

Use it to answer "how much Vibe budget is left?" or to explain a `Vibe budget exhausted` error. It is read-only, costs no tokens, and runs the lookup inside Vibe's own venv, so your sign-in is resolved by Vibe's credential stack and never touches this plugin. To point the reader at a specific interpreter (e.g. a wrapper `command` that has no venv of its own), set `VIBE_PYTHON`.

## Permissions: four layers

Behavior outside `mode` and `permission` is governed by Vibe's own config (`~/.vibe/config.toml`): its tool allowlists, bash allow/deny lists, `outside_workdir`, trusted folders.

1. **`mode`** (per call) — Vibe's approval policy. Default `smart-approve`: a classifier runs calls it judges safe and holds back risky ones. `accept-edits` is the fallback if you want deterministic behavior; `auto-approve` is for disposable environments only.
2. **`permission`** (per call) — how Vibe's `request_permission` calls are answered. Default `ask`: each request is bridged to OpenCode's normal permission UI (approve once / always / reject). What is approved is the action Vibe named (its tool title, encoded losslessly and wildcard-free, so two distinct actions never share a saved rule and no saved rule can match more than the user approved). Two scopes to know: the grant sent to **Vibe** is the session-scoped one (never the permanent one, which rewrites `~/.vibe/config.toml`), while OpenCode's "always" additionally saves the exact action pattern as a **durable project-level** allow rule — review or remove it in your permission settings. A **rejection with feedback** (a deny rule, or typing a reason into the prompt) ends the Vibe turn and hands the reason back to the model as the result (`stopReason: "permission_rejected"`); a plain rejection only cancels that one request, and Vibe moves on its own way.
3. **OpenCode permission UI** — approve once / always / reject, live, while the turn runs.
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

- One warm `vibe-acp` per working directory, reused across calls while idle (each process is 160-280 MB RSS, so the pool is small and LRU, default cap 2). Each ACP session is closed when its turn ends, so the warm process does not accumulate session history.
- Per-process active-prompt refcount: one call's cancel or idle expiry never kills a sibling call on the same process.
- A prompt settles on process exit or a "no update for N" **silence** timeout (default 120s) — never by waiting out `timeoutSeconds` on a hung agent. The silence window is paused while you are answering a permission prompt (per session, so it cannot blind a sibling turn's hang detector), so a slow decision is not read as a hang. The wait is bounded: after 15 minutes without an answer the request is cancelled and Vibe decides what to do next.
- Each agent runs in its own process group; teardown is a group kill. On plugin unload every warm process is killed.
- A startup sweep reaps `vibe-acp` children left by a crashed OpenCode server, using an on-disk pid registry (`~/.local/share/opencode-vibe-acp/pids.<server-pid>-<run-id>.json`, one file per server instance, so two servers can never clobber each other's rows and a recycled pid cannot adopt a dead server's file). It verifies each recorded pid still looks like a `vibe-acp` before killing, so a recycled pid now owned by an unrelated process is dropped from the registry but spared. A `vibe-acp` you started by hand never appears in that registry and is never touched.
- Cancelling during the ~6.5s cold start, or late in a quiet stretch, reports **cancelled**, not timed out.

## License

MIT, see [LICENSE](LICENSE). Parts are ported from [opencode-vibe-agent](https://github.com/PVLPM/opencode-vibe-agent) (MIT); its notice is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Development

```bash
npm install
npm run typecheck
npm test               # offline, against test/fake-agent.mjs — no tokens spent
npm run test:live      # real vibe-acp: a few minimal turns, spends Vibe allowance
```

The offline suite drives a scripted ACP agent (`test/fake-agent.mjs`) that can misbehave on purpose — unparsable frames, a dying process, a hung prompt, an unknown version, and permission requests in the exact wire shape the real agent produces (including the no-`title` case) — so transport and permission failures are covered without touching Mistral.

`test:live` costs a few turns and needs a trusted Vibe directory:

```bash
VIBE_ACP_LIVE_CWD=/path/to/a/trusted/dir npm run test:live
```

It verifies the three load-bearing facts from the plan: version handshake, streamed trivial turn with usage, and a file-writing turn that actually writes the file.

### Layout

```
index.ts            Plugin entry: registers the vibe + vibe_budget tools, permission bridge, cleanup
src/protocol.ts     ACP surface: methods, payload types, version gate, rejection type
src/acp-client.ts   JSON-RPC client over stdio: spawn, handshake, sessions, cancel, silence, frame cap
src/pool.ts         Warm process pool: LRU, refcount, idle teardown, pid registry, safe orphan sweep
src/vibe.ts         Turn orchestration: streaming, progress, permission policy, result
src/budget.ts       Read the monthly Vibe allowance through Vibe's own billing stack
scripts/vibe-budget.py  One-line JSON reader that runs inside Vibe's venv
test/fake-agent.mjs  Scripted ACP agent for the offline suite (incl. the no-title wire shape)
test/vibe.test.ts    Test matrix + permission-flow + unit checks
test/budget.test.ts  Budget reader + formatter checks (offline, stubbed interpreter)
test/orphan-sweep.test.ts  Reaps a real dead-server vibe-acp, spares a recycled pid
test/live-smoke.ts   Live checks against real vibe-acp
```

## Metering

According to Mistral support, a session served by `vibe-acp` keeps drawing from the Vibe allowance after 1 December 2026, no matter which editor launched it: what counts is that Vibe is the agent, not the ACP client name the editor declares. Headless `vibe -p` counts the same way. Only a tool that calls the models with your Vibe key directly moves to the API allowance.

The classification happens server-side, so keep a cheap monthly cross-check: one sized turn after the reset, compared against both balances. This plugin's `metadata.usage` supplies the token counts that check needs.
