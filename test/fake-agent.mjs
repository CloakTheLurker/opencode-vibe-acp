#!/usr/bin/env node
/**
 * A scriptable ACP agent for the offline test suite.
 *
 * Behaves like `vibe-acp` 3.2.1 on the small surface the plugin speaks:
 * initialize, session/new, session/set_config_option, session/prompt,
 * session/cancel, session/close, plus session/update notifications and
 * session/request_permission requests.
 *
 * Behavior is selected by the first argument:
 *   default          a quick text answer
 *   tool             a turn that runs one "bash" tool call
 *   tool-file        a turn that writes a marker file (the write_file case)
 *   permission       a turn that asks permission first, then answers
 *   permission-park  asks permission, then goes silent past the turn budget
 *   permission-postcancel asks, gets a feedback rejection, and (mid-cancel
 *                    grace) asks permission a SECOND time for the session
 *   slow             a turn that sends updates every 150ms for ~2.4s
 *   coldstart        waits 800ms before answering session/new (cold start)
 *   slowinit         waits 300ms before answering initialize (slow handshake)
 *   silent           receives a prompt and then says nothing (silence timeout)
 *   crash            exits right after receiving a prompt
 *   rpc-error        answers the prompt with a JSON-RPC error
 *   version-mismatch reports agent version 3.3.0 (compat gate)
 *
 * Permission modifiers (comma-separated, second argument):
 *   no-title   the request carries only a toolCallId (the real wire shape)
 *   no-labels  the options carry no required_permissions labels
 *   no-session the request omits sessionId (off-spec; must be refused)
 */
import { writeFileSync } from "node:fs";

const behavior = process.argv[2] ?? "default";
// Comma-separated modifiers for the permission behaviors, e.g.
// "no-title,no-labels":
//   no-title   the request carries only a toolCallId (the real wire shape,
//              since the ACP library drops null fields)
//   no-labels  the options carry no required_permissions labels, so the only
//              name for the action is the streamed tool title
//   no-session the request omits sessionId (off-spec; must be refused)
const modifiers = new Set((process.argv[3] ?? "").split(",").filter(Boolean));
let nextSession = 1;
let nextPermissionId = 1000;
/** `_account/read` count, for FAKE_ACCOUNT_SEQUENCE. */
let accountReads = 0;
const sessions = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function error(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notifySessionUpdate(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function configOptions(modeValue) {
  return [
    {
      id: "mode",
      name: "Mode",
      type: "select",
      currentValue: modeValue ?? "smart-approve",
      options: [
        { value: "ask", name: "Ask" },
        { value: "accept-edits", name: "Accept edits" },
        { value: "smart-approve", name: "Smart approve" },
        { value: "auto-approve", name: "Auto approve" },
      ],
    },
  ];
}

// The standard permission option set. `no-labels` drops the
// required_permissions labels so the action's only name is the streamed tool
// title (exercising the client's streamed-title fallback at decision time);
// `once-only` drops the session grant so the same pattern is asked twice.
function permissionOptions({ noLabels = false, onceOnly = false } = {}) {
  const options = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  ];
  if (!onceOnly) {
    options.push({
      optionId: "allow_always",
      name: "Allow for remainder of this session",
      kind: "allow_always",
      ...(noLabels ? {} : { _meta: { required_permissions: [{ label: "bash: git status" }] } }),
    });
    options.push({ optionId: "allow_always_permanent", name: "Always allow", kind: "allow_always" });
  }
  options.push({ optionId: "reject_once", name: "Deny", kind: "reject_once" });
  return options;
}

function startTurn(id, sessionId, promptText) {
  const session = sessions.get(sessionId);
  if (!session) {
    error(id, -32602, `unknown session ${sessionId}`);
    return;
  }
  session.activePrompt = id;

  // A cancel that arrived before the turn started (e.g. during the cold start
  // handshake) is honored as cancelled, like the real agent.
  if (session.cancelledBeforeStart) {
    session.cancelledBeforeStart = false;
    session.activePrompt = undefined;
    return result(id, { stopReason: "cancelled" });
  }

  switch (behavior) {
    case "silent":
      // Received the prompt; say nothing from here on.
      return;

    case "crash":
      setTimeout(() => process.exit(1), 30);
      return;

    case "rpc-error":
      setTimeout(() => error(id, -32000, "boom: agent internal error"), 30);
      return;

    default:
      runTurn(id, sessionId, promptText);
  }
}

function runTurn(id, sessionId, promptText) {
  const doFinish = (stopReason = "end_turn") => {
    notifySessionUpdate(sessionId, {
      sessionUpdate: "usage_update",
      used: 410,
      size: 128000,
      _meta: { promptTokens: 300, completionTokens: 110, totalTokens: 410, steps: 2 },
    });
    result(id, {
      stopReason,
      usage: { inputTokens: 300, outputTokens: 110, totalTokens: 410 },
    });
  };

  const say = (text) => {
    for (const word of text.split(" ")) {
      notifySessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `${word} ` },
      });
    }
  };

  const toolCall = (title, kind = "execute", toolCallId) => {
    notifySessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      // A fixed id when given: the permission behaviors name the same tool in
      // their tool_call update and their request_permission, the way the real
      // agent does (the title is streamed before the ask, so the client's
      // streamed-title fallback is live at decision time).
      toolCallId: toolCallId ?? `tc-${nextPermissionId + Math.floor(Math.random() * 10000)}`,
      title,
      kind,
      status: "completed",
    });
  };

  switch (behavior) {
    case "tool": {
      notifySessionUpdate(sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Let me run the check." },
      });
      setTimeout(() => {
        toolCall("bash: pytest -q");
        setTimeout(() => {
          say("All tests passed.");
          setTimeout(() => doFinish(), 20);
        }, 20);
      }, 20);
      return;
    }

    case "tool-file": {
      const target = promptText.match(/marker file at (\S+)/)?.[1];
      setTimeout(() => {
        if (target) {
          try {
            writeFileSync(target, "written by fake vibe\n");
          } catch {
            // The test asserts on the file; a write failure shows up there.
          }
        }
        // A realistic title carries the path, as Vibe's display summaries do.
        toolCall(target ? `write_file: ${target}` : "write_file", "edit");
        setTimeout(() => {
          say("Wrote the marker file.");
          setTimeout(() => doFinish(), 20);
        }, 20);
      }, 20);
      return;
    }

    case "permission": {
      const askId = nextPermissionId++;
      const answer = new Promise((resolve) => {
        pendingPermissions.set(askId, resolve);
      });
      // The real agent sends only a toolCallId here (null fields are dropped
      // on the wire); with the "no-title" modifier the fake matches that, so
      // the bridge must be able to name the action from the option labels.
      const toolCallRef =
        modifiers.has("no-title")
          ? { toolCallId: "tc-perm-1" }
          : { toolCallId: "tc-perm-1", title: "bash: git status" };
      const options = permissionOptions({ noLabels: modifiers.has("no-labels") });
      const params = { sessionId, toolCall: toolCallRef, options };
      if (modifiers.has("no-session")) {
        // Off-spec: ACP makes sessionId required. The client must refuse the
        // request cleanly, and the turn must survive that refusal.
        delete params.sessionId;
      }
      // The real agent publishes the tool (with its title) BEFORE asking
      // permission — the ask is the tool's approval step. Emit the tool_call
      // update first so the client's streamed-title fallback is live at
      // decision time, as it is against the real agent.
      toolCall("bash: git status", "execute", "tc-perm-1");
      send({ jsonrpc: "2.0", id: askId, method: "session/request_permission", params });
      answer.then((outcome) => {
        // The client's result is `{ outcome: { outcome, optionId } }`: the
        // outer field is the ACP response field, the inner is the outcome.
        const inner = outcome?.outcome;
        const allowed = inner?.outcome === "selected";
        const selected = inner?.optionId;
        if (!allowed) {
          // Denied: the turn ends with a message about the refusal.
          say("Denied by the user; stopping.");
          setTimeout(() => doFinish("end_turn"), 20);
          return;
        }
        // Name the option the client selected so tests can assert which grant
        // the bridge picked (session-scoped, never the permanent one).
        say(`Selected ${selected}. Done.`);
        setTimeout(() => doFinish(), 20);
      });
      return;
    }

    case "permission-slow": {
      // Like "permission", but the test delays answering the request (via its
      // ask callback) — the agent goes quiet while the user decides, and the
      // silence window must not kill the turn for it.
      const askId = nextPermissionId++;
      const answer = new Promise((resolve) => {
        pendingPermissions.set(askId, resolve);
      });
      // The real agent publishes the tool before asking permission; emit the
      // tool_call update first, as in the "permission" behavior.
      toolCall("bash: make test", "execute", "tc-perm-1");
      send({
        jsonrpc: "2.0",
        id: askId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-perm-1", title: "bash: make test" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            {
              optionId: "allow_always",
              name: "Allow for remainder of this session",
              kind: "allow_always",
              _meta: { required_permissions: [{ label: "bash: make test" }] },
            },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      answer.then((outcome) => {
        const inner = outcome?.outcome;
        const selected = inner?.optionId;
        if (inner?.outcome !== "selected") {
          say("Denied by the user; stopping.");
          setTimeout(() => doFinish("end_turn"), 20);
          return;
        }
        say(`Selected ${selected}. Done.`);
        setTimeout(() => doFinish(), 20);
      });
      return;
    }

    case "permission-park": {
      // Asks permission, then stays SILENT past the turn budget no matter
      // how long the user takes to decide. The absolute budget must be
      // paused for the decision — the turn may not die on the budget while
      // the user is still looking at the prompt.
      const askId = nextPermissionId++;
      const answer = new Promise((resolve) => {
        pendingPermissions.set(askId, resolve);
      });
      toolCall("bash: make test", "execute", "tc-perm-1");
      send({
        jsonrpc: "2.0",
        id: askId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-perm-1", title: "bash: make test" },
          options: permissionOptions(),
        },
      });
      answer.then((outcome) => {
        const inner = outcome?.outcome;
        if (inner?.outcome !== "selected") {
          say("Denied by the user; stopping.");
          setTimeout(() => doFinish("end_turn"), 20);
          return;
        }
        // Approved: the budget clock restarted when the answer landed, so the
        // turn now has a fresh full budget. Use it, like a long real action.
        // The length is steered from the prompt ("post-approval <ms>") so a
        // test can size the post-approval step against a small turn budget.
        const postMs = Number(promptText.match(/post-approval (\d+)/)?.[1] ?? 2_000);
        setTimeout(() => {
          say("Approved at last. Finished the long step. Done.");
          doFinish();
        }, postMs);
      });
      return;
    }

    case "permission-packturn": {
      // Off-spec but observed in the wild: the agent packs the turn's FINAL
      // prompt response and a fresh request_permission (same session) into a
      // single pipe read. The client must let the run finish (its microtask
      // chain unregisters the session) before handling the packed request —
      // otherwise it opens a real host permission prompt for a run that is
      // one tick from done.
      say("Wrapping up.");
      setTimeout(() => {
        const askId = nextPermissionId++;
        const answer = new Promise((resolve) => {
          pendingPermissions.set(askId, resolve);
        });
        // ONE write: both frames, so they land in a single pipe read.
        const resultLine = JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
        });
        const askLine = JSON.stringify({
          jsonrpc: "2.0",
          id: askId,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "tc-perm-pack", title: "bash: git status" },
            options: permissionOptions(),
          },
        });
        process.stdout.write(`${resultLine}\n${askLine}\n`);
        answer.then(() => {
          // The client answered (cancelled: the run is over). Nothing else to
          // do; the test disposes the pool.
        });
      }, 20);
      return;
    }

    case "permission-postcancel": {
      // After a feedback rejection (which the client answers with "cancelled"
      // and aborts the run), the agent — still within the cancel grace — tries
      // a SECOND action in the same session and asks again. The client must
      // cancel it without opening a fresh host permission prompt for a run
      // that is already dead.
      void (async () => {
        const firstId = nextPermissionId++;
        const first = new Promise((resolve) => {
          pendingPermissions.set(firstId, resolve);
        });
        toolCall("bash: npm test", "execute", `tc-perm-${firstId}`);
        send({
          jsonrpc: "2.0",
          id: firstId,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: `tc-perm-${firstId}`, title: "bash: npm test" },
            options: permissionOptions({ noLabels: true }),
          },
        });
        const answer1 = await first;
        if (answer1?.outcome?.outcome === "selected") {
          // Not the scenario under test (the test rejects with feedback);
          // just finish normally.
          say("Done.");
          setTimeout(() => doFinish(), 20);
          return;
        }
        // Refused (with feedback). Mid-turn, try a different action while the
        // client's session/cancel is still in flight — a second ask for the
        // same session.
        setTimeout(() => {
          const secondId = nextPermissionId++;
          const second = new Promise((resolve) => {
            pendingPermissions.set(secondId, resolve);
          });
          toolCall("bash: git status", "execute", `tc-perm-${secondId}`);
          send({
            jsonrpc: "2.0",
            id: secondId,
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: { toolCallId: `tc-perm-${secondId}`, title: "bash: git status" },
              options: permissionOptions({ noLabels: true }),
            },
          });
          second.then(() => {
            // Both asks cancelled. The client's session/cancel (sent when the
            // feedback rejection aborted the run) ends the turn as cancelled;
            // this is only a safety net in case that did not land.
            say("Stopped after the refusal.");
            setTimeout(() => doFinish("cancelled"), 20);
          });
        }, 30);
      })();
      return;
    }

    case "permission-twice": {
      // Two actions, same pattern. A session-scoped grant on the first answer
      // is remembered per session (as real Vibe does), so the second action
      // runs without a second ask. `allow_once` covers one action only.
      void (async () => {
        const grantedPatterns = new Set();
        const permissionOptions =
          modifiers.has("once-only")
            ? [
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                { optionId: "reject_once", name: "Deny", kind: "reject_once" },
              ]
            : [
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                {
                  optionId: "allow_always",
                  name: "Allow for remainder of this session",
                  kind: "allow_always",
                  _meta: { required_permissions: [{ label: "bash: npm test" }] },
                },
                { optionId: "allow_always_permanent", name: "Always allow", kind: "allow_always" },
                { optionId: "reject_once", name: "Deny", kind: "reject_once" },
              ];

        const askPermission = () =>
          new Promise((resolve) => {
            const askId = nextPermissionId++;
            pendingPermissions.set(askId, resolve);
            send({
              jsonrpc: "2.0",
              id: askId,
              method: "session/request_permission",
              params: {
                sessionId,
                toolCall: { toolCallId: `tc-perm-${askId}`, title: "bash: npm test" },
                options: permissionOptions,
              },
            });
          });

        const first = await askPermission();
        if (first?.outcome?.outcome !== "selected") {
          say("Denied by the user; stopping.");
          setTimeout(() => doFinish("end_turn"), 20);
          return;
        }
        // Remember the grant the way Vibe does: session grants cover the
        // pattern for the rest of the session, allow_once does not.
        if (first.outcome.optionId === "allow_always") grantedPatterns.add("bash: npm test");
        toolCall("bash: npm test");
        say(`First action (selected ${first.outcome.optionId}).`);
        setTimeout(() => {
          if (grantedPatterns.has("bash: npm test")) {
            // No second ask: the session grant covers it.
            toolCall("bash: npm test");
            say("Second action ran without asking again. Done.");
            setTimeout(() => doFinish(), 20);
            return;
          }
          askPermission().then((second) => {
            if (second?.outcome?.outcome !== "selected") {
              say("Second action denied; stopping.");
              setTimeout(() => doFinish("end_turn"), 20);
              return;
            }
            toolCall("bash: npm test");
            say(`Second action (selected ${second.outcome.optionId}). Done.`);
            setTimeout(() => doFinish(), 20);
          });
        }, 20);
      })();
      return;
    }

    case "slow": {
      // One chunk every 150ms for ~2.4s, then the answer. With a 1s silence
      // window this must NOT trigger the silence timeout (the window keeps
      // resetting); with a 300ms window it must.
      let step = 0;
      const tick = () => {
        step += 1;
        notifySessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `chunk ${step} ` },
        });
        if (step < 16) setTimeout(tick, 150);
        else setTimeout(() => doFinish(), 20);
      };
      setTimeout(tick, 150);
      return;
    }

    case "garbage": {
      // Some agents print diagnostics to stdout (log lines, a banner). The
      // client must skip unparsable lines and keep the turn alive; a
      // regression that fails or blocks on them would break the suite.
      process.stdout.write("vibe 3.2.1 starting in /tmp/whatever (debug banner)\n");
      say("Survived the banner.");
      setTimeout(() => doFinish(), 20);
      return;
    }

    case "chatty": {
      // Streams a chunk every 300ms indefinitely. With a short turn budget
      // the ABSOLUTE timer fires while the agent is actively sending — the
      // error must say the budget ran out, not that the agent went silent.
      // The client's session/cancel ends the turn as cancelled, like the
      // real agent.
      let step = 0;
      const tick = () => {
        step += 1;
        notifySessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `chunk ${step} ` },
        });
        setTimeout(tick, 300);
      };
      setTimeout(tick, 300);
      return;
    }

    default: {
      say(`Echo: ${promptText.slice(0, 80)}`);
      setTimeout(() => doFinish(), 20);
    }
  }
}

const pendingPermissions = new Map();

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    handleMessage(message);
  }
});

function handleMessage(message) {
  const { id, method, params } = message;

  if (method === "initialize") {
    const finish = () =>
      result(id, {
        protocolVersion: 1,
        agentInfo: {
          name: "vibe",
          title: "Mistral Vibe",
          version: behavior === "version-mismatch" ? "3.3.0" : "3.2.1",
        },
        agentCapabilities: { sessionCapabilities: { close: {} } },
        authMethods: [{ id: "env-api-key", name: "MISTRAL_API_KEY" }],
      });
    // "slowinit" delays the handshake, so a pool creation can be observed
    // in flight (e.g. racing a concurrent disposeAll).
    if (behavior === "slowinit") return setTimeout(finish, 300);
    return finish();
  }

  if (method === "session/new") {
    const finish = () => {
      const sessionId = `ses-fake-${nextSession++}`;
      sessions.set(sessionId, { cwd: params?.cwd, mode: "smart-approve" });
      result(id, { sessionId, configOptions: configOptions("smart-approve") });
    };
    if (behavior === "coldstart") return setTimeout(finish, 800);
    return finish();
  }

  if (method === "session/set_config_option") {
    const { sessionId, configId, value } = params ?? {};
    const session = sessions.get(sessionId);
    if (!session) return error(id, -32602, "unknown session");
    if (configId === "mode") session.mode = value;
    return result(id, { configOptions: configOptions(session.mode) });
  }

  if (method === "session/prompt") {
    // Wire marker: the gate tests assert this never appears on a refusal.
    try {
      const session = sessions.get(params?.sessionId);
      if (session?.cwd) writeFileSync(`${session.cwd}/.fake-prompted`, "");
    } catch {
      // marker is best effort
    }
    return startTurn(id, params?.sessionId, (params?.prompt ?? []).map((part) => part?.text ?? "").join(""));
  }

  if (method === "session/cancel") {
    const session = params?.sessionId ? sessions.get(params.sessionId) : undefined;
    if (!session) return;
    if (session.activePrompt !== undefined) {
      const promptId = session.activePrompt;
      session.activePrompt = undefined;
      // A short grace, like the real agent, then a clean cancelled response.
      // "permission-postcancel" holds it longer: the scenario under test is
      // a second permission ask arriving while the prompt is still pending
      // (the session still registered), which only happens if the cancel
      // response has not ended the turn yet.
      const grace = behavior === "permission-postcancel" ? 200 : 30;
      setTimeout(() => result(promptId, { stopReason: "cancelled" }), grace);
    } else {
      // Cancel before the turn started: honor it for the next prompt on this
      // session, like the real agent does.
      session.cancelledBeforeStart = true;
    }
    return;
  }

  if (method === "session/close") {
    sessions.delete(params?.sessionId);
    return result(id, {});
  }

  // Vibe's whoami extension reads (the allowance gate's inputs). The test
  // suite configures them per run through env: FAKE_IDENTITY / FAKE_ACCOUNT
  // are JSON answers; "none" makes the method unknown (an agent without the
  // extension); FAKE_ACCOUNT_FAIL=1 answers a JSON-RPC error instead.
  // FAKE_ACCOUNT_SEQUENCE is a JSON array whose entries answer successive
  // `_account/read` calls (the last one repeats), for the gate's retry tests.
  // Unset answers a signed-in default: the tool's premise is a Vibe
  // subscription account, so the 60 tool tests keep their behavior.
  if (method === "_identity/read") {
    if (process.env.FAKE_IDENTITY === "none") return error(id, -32601, `method not found: ${method}`);
    return result(
      id,
      process.env.FAKE_IDENTITY
        ? JSON.parse(process.env.FAKE_IDENTITY)
        : { id: "fake-user", email: "fake@example.com" },
    );
  }
  if (method === "_account/read") {
    if (process.env.FAKE_ACCOUNT_FAIL === "1") return error(id, -32000, "billing read failed");
    if (process.env.FAKE_ACCOUNT === "none") return error(id, -32601, `method not found: ${method}`);
    if (process.env.FAKE_ACCOUNT_SEQUENCE) {
      const answers = JSON.parse(process.env.FAKE_ACCOUNT_SEQUENCE);
      const answer = answers[Math.min(accountReads, answers.length - 1)];
      accountReads += 1;
      return result(id, answer);
    }
    return result(
      id,
      process.env.FAKE_ACCOUNT
        ? JSON.parse(process.env.FAKE_ACCOUNT)
        : {
            status: "ready",
            plan: { kind: "chat", name: "EDU", title: "EDU" },
            apiKey: null,
            budget: { usagePercentage: 10.0, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false },
          },
    );
  }

  // A response to our own request_permission.
  if (id !== undefined && !method && pendingPermissions.has(id)) {
    const resolve = pendingPermissions.get(id);
    pendingPermissions.delete(id);
    return resolve(message.result);
  }

  if (id !== undefined && !method) {
    return error(id, -32601, `unexpected response to ${id}`);
  }

  if (method) {
    return error(id, -32601, `method ${method} not supported`);
  }
}

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
