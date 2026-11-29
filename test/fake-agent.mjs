#!/usr/bin/env node
/**
 * A scriptable ACP agent for the offline test suite.
 *
 * Behaves like `vibe-acp` 3.1.5 on the small surface the plugin speaks:
 * initialize, session/new, session/set_config_option, session/prompt,
 * session/cancel, session/close, plus session/update notifications and
 * session/request_permission requests.
 *
 * Behavior is selected by the first argument:
 *   default          a quick text answer
 *   tool             a turn that runs one "bash" tool call
 *   tool-file        a turn that writes a marker file (the write_file case)
 *   permission       a turn that asks permission first, then answers
 *   slow             a turn that sends updates every 150ms for ~2.4s
 *   coldstart        waits 800ms before answering session/new (cold start)
 *   silent           receives a prompt and then says nothing (silence timeout)
 *   crash            exits right after receiving a prompt
 *   rpc-error        answers the prompt with a JSON-RPC error
 *   version-mismatch reports agent version 3.2.0 (compat gate)
 */
import { writeFileSync } from "node:fs";

const behavior = process.argv[2] ?? "default";
// Optional modifier for the permission behavior: "no-title" makes the agent
// send the request with only a toolCallId (the shape the real vibe-acp 3.1.x
// actually produces, since the ACP library drops null fields).
const behaviorModifier = process.argv[3] ?? "";
let nextSession = 1;
let nextPermissionId = 1000;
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

  const toolCall = (title, kind = "execute") => {
    notifySessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: `tc-${nextPermissionId + Math.floor(Math.random() * 10000)}`,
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
        behaviorModifier === "no-title"
          ? { toolCallId: "tc-perm-1" }
          : { toolCallId: "tc-perm-1", title: "bash: git status" };
      const options = [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        {
          optionId: "allow_always",
          name: "Allow for remainder of this session",
          kind: "allow_always",
          _meta: { required_permissions: [{ label: "bash: git status" }] },
        },
        { optionId: "allow_always_permanent", name: "Always allow", kind: "allow_always" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ];
      const params = { sessionId, toolCall: toolCallRef, options };
      if (behaviorModifier === "no-session") {
        // Off-spec: ACP makes sessionId required. The client must refuse the
        // request cleanly, and the turn must survive that refusal.
        delete params.sessionId;
      }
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
        toolCall("bash: git status");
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

    case "permission-twice": {
      // Two actions, same pattern. A session-scoped grant on the first answer
      // is remembered per session (as real Vibe does), so the second action
      // runs without a second ask. `allow_once` covers one action only.
      void (async () => {
        const grantedPatterns = new Set();
        const permissionOptions =
          behaviorModifier === "once-only"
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
      process.stdout.write("vibe 3.1.5 starting in /tmp/whatever (debug banner)\n");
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
    return result(id, {
      protocolVersion: 1,
      agentInfo: {
        name: "vibe",
        title: "Mistral Vibe",
        version: behavior === "version-mismatch" ? "3.2.0" : "3.1.5",
      },
      agentCapabilities: { sessionCapabilities: { close: {} } },
      authMethods: [{ id: "env-api-key", name: "MISTRAL_API_KEY" }],
    });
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
    return startTurn(id, params?.sessionId, (params?.prompt ?? []).map((part) => part?.text ?? "").join(""));
  }

  if (method === "session/cancel") {
    const session = params?.sessionId ? sessions.get(params.sessionId) : undefined;
    if (!session) return;
    if (session.activePrompt !== undefined) {
      const promptId = session.activePrompt;
      session.activePrompt = undefined;
      // A short grace, like the real agent, then a clean cancelled response.
      setTimeout(() => result(promptId, { stopReason: "cancelled" }), 30);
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
