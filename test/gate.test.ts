import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { VibeAgentPool, type VibeMode, type VibePermission } from "../src/pool.ts";
import { runVibeTask } from "../src/vibe.ts";
import {
  ALLOWANCE_READ_ATTEMPTS,
  decideAllowance,
  confirmAllowance,
  requireIdentity,
  AllowanceRefused,
  BudgetUnconfirmed,
  type AccountAnswer,
  type AllowanceReads,
  type IdentityAnswer,
} from "../src/provider/gate.ts";

const here = new URL(".", import.meta.url);
const FAKE_AGENT = fileURLToPath(new URL("fake-agent.mjs", here));
const scratch = mkdtempSync(join(tmpdir(), "vibe-gate-"));

// The reference answer: a Vibe subscription sign-in, pay-as-you-go off.
const IDENTITY: IdentityAnswer = { id: "user-1", email: "u@example.com" };
const ACCOUNT: AccountAnswer = {
  status: "ready",
  plan: { kind: "chat", name: "EDU", title: "EDU" },
  apiKey: null,
  budget: { usagePercentage: 42.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false },
};

test.after(() => {
  rmSync(scratch, { recursive: true, force: true });
  delete process.env.FAKE_IDENTITY;
  delete process.env.FAKE_ACCOUNT;
  delete process.env.FAKE_ACCOUNT_SEQUENCE;
  delete process.env.FAKE_ACCOUNT_FAIL;
});

// ---------------------------------------------------------------------------
// The pure checks (no wire, no account needed).
// ---------------------------------------------------------------------------

test("identity: an account with an id passes", () => {
  assert.doesNotThrow(() => requireIdentity(IDENTITY));
  assert.doesNotThrow(() => requireIdentity({ id: "user-1" }));
  // A personal account reports a workspace and organisation; that is not a
  // managed-deployment signal — the plan title is checked in decideAllowance.
  assert.doesNotThrow(() =>
    requireIdentity({ id: "user-1", workspace: { id: "ws", name: "W" }, organization: { id: "org", name: "O" } }),
  );
});

test("identity: missing/empty refuses", () => {
  for (const identity of [{}, { id: "" }, { id: 7 }, undefined as unknown]) {
    assert.throws(
      () => requireIdentity(identity as IdentityAnswer),
      (err: Error) => err instanceof AllowanceRefused && /carries no identity/.test(err.message),
      `expected refusal for ${JSON.stringify(identity)}`,
    );
  }
});

test("allowance: the reference answer passes", () => {
  assert.doesNotThrow(() => decideAllowance(ACCOUNT));
  // No apiKey at all is Vibe's own user token — allowed.
  assert.doesNotThrow(() => decideAllowance({ ...ACCOUNT, apiKey: undefined }));
  // A Vibe-scoped key (what `vibe --setup` stores) — allowed.
  assert.doesNotThrow(() => decideAllowance({ ...ACCOUNT, apiKey: { preview: "msl-…", scope: "vibe" } }));
});

test("allowance: account status refuses", () => {
  for (const status of ["unavailable", "unauthorized", "missing_key", undefined, "weird"]) {
    assert.throws(
      () => decideAllowance({ ...ACCOUNT, status }),
      (err: Error) => err instanceof AllowanceRefused && /account status/.test(err.message),
      `expected refusal for status=${String(status)}`,
    );
  }
});

test("allowance: plan kind refuses api / mistral_code / missing", () => {
  for (const plan of [
    { kind: "api", name: "API" },
    { kind: "mistral_code", name: "Mistral Code" },
    undefined,
    null,
    { name: "no kind" },
  ]) {
    assert.throws(
      () => decideAllowance({ ...ACCOUNT, plan }),
      (err: Error) => err instanceof AllowanceRefused && /plan kind/.test(err.message),
      `expected refusal for plan=${JSON.stringify(plan)}`,
    );
  }
});

test("allowance: the Team plan refuses even with kind chat", () => {
  assert.throws(
    () => decideAllowance({ ...ACCOUNT, plan: { kind: "chat", name: "Team", title: "Team" } }),
    (err: Error) => err instanceof AllowanceRefused && /Team plan/.test(err.message),
  );
});

test("allowance: a non-vibe key scope refuses", () => {
  for (const apiKey of [
    { preview: "msl-…", scope: "workspace" },
    { preview: "msl-…", scope: "mistral_code" },
    { preview: "msl-…" },
  ]) {
    assert.throws(
      () => decideAllowance({ ...ACCOUNT, apiKey }),
      (err: Error) => err instanceof AllowanceRefused && /scope/.test(err.message),
      `expected refusal for apiKey=${JSON.stringify(apiKey)}`,
    );
  }
});

test("allowance: a malformed apiKey refuses — only null or a vibe-scoped key passes", () => {
  // The gate is fail-closed: the credential must be proven to be Vibe's.
  // Absent (null/undefined) is Vibe's own user token; a plain object with
  // scope `vibe` is the key `vibe --setup` stores. Every other shape — a
  // scalar, an array, an object without the right scope — leaves the
  // credential source unknown and refuses. The regression this guards: a
  // truthy scalar used to skip the scope check entirely and pass.
  for (const apiKey of [
    "unexpected",
    7,
    true,
    ["scope"],
    {},
    { scope: null },
    { scope: "workspace" },
  ]) {
    assert.throws(
      () => decideAllowance({ ...ACCOUNT, apiKey } as AccountAnswer),
      (err: Error) => err instanceof AllowanceRefused,
      `expected refusal for apiKey=${JSON.stringify(apiKey)}`,
    );
  }
  // The two accepted shapes still pass: Vibe's user token (absent) and the
  // Vibe-scoped key.
  assert.doesNotThrow(() => decideAllowance({ ...ACCOUNT, apiKey: null }));
  assert.doesNotThrow(() => decideAllowance({ ...ACCOUNT, apiKey: { preview: "msl-…", scope: "vibe" } }));
});

test("allowance: the budget view must exist and say pay-as-you-go is off", () => {
  // Absent or malformed budget: not evidence payg is off.
  for (const budget of [undefined, null, "no" as unknown as AccountAnswer["budget"], 5 as unknown as AccountAnswer["budget"]]) {
    assert.throws(
      () => decideAllowance({ ...ACCOUNT, budget }),
      (err: Error) => err instanceof AllowanceRefused && /could not confirm/.test(err.message),
      `expected refusal for budget=${JSON.stringify(budget)}`,
    );
  }
  // payg on, or the field missing, refuses.
  assert.throws(
    () => decideAllowance({ ...ACCOUNT, budget: { ...ACCOUNT.budget, paygEnabled: true } }),
    (err: Error) => err instanceof AllowanceRefused && /pay-as-you-go is enabled/.test(err.message),
  );
  assert.throws(
    () => decideAllowance({ ...ACCOUNT, budget: { usagePercentage: 1 } }),
    (err: Error) => err instanceof AllowanceRefused && /no pay-as-you-go setting/.test(err.message),
  );
  // The string "false" is not false.
  assert.throws(() =>
    decideAllowance({ ...ACCOUNT, budget: { ...ACCOUNT.budget, paygEnabled: "false" as unknown as boolean } }),
  );
});

// ---------------------------------------------------------------------------
// The I/O wrapper: identity once, then the account — re-read only while the
// budget view is absent, and never allowed to pass on a missing view.
// ---------------------------------------------------------------------------

function stubReads(accounts: AccountAnswer[], identity: unknown = IDENTITY) {
  let accountReads = 0;
  let identityReads = 0;
  const client: AllowanceReads = {
    readIdentity: async () => {
      identityReads += 1;
      return identity as Record<string, unknown>;
    },
    readAccount: async () => {
      const answer = accounts[Math.min(accountReads, accounts.length - 1)]!;
      accountReads += 1;
      return answer as Record<string, unknown>;
    },
  };
  return { client, accountReads: () => accountReads, identityReads: () => identityReads };
}

test("gate: the missing budget refusal is a retryable one", () => {
  assert.throws(
    () => decideAllowance({ ...ACCOUNT, budget: undefined }),
    (err: Error) => err instanceof BudgetUnconfirmed && /could not confirm/.test(err.message),
  );
  // A payg answer is conclusive, so it must not be mistaken for the transient case.
  assert.throws(
    () => decideAllowance({ ...ACCOUNT, budget: { ...ACCOUNT.budget, paygEnabled: true } }),
    (err: Error) => err instanceof AllowanceRefused && !(err instanceof BudgetUnconfirmed),
  );
});

test("gate: a missing budget view is re-read and passes when the next answer has it", async () => {
  const stub = stubReads([{ ...ACCOUNT, budget: null }, ACCOUNT]);
  await assert.doesNotReject(() => confirmAllowance(stub.client, "sess-1"));
  assert.equal(stub.accountReads(), 2);
  assert.equal(stub.identityReads(), 1);
});

test("gate: a budget view that stays missing refuses after the retries", async () => {
  const stub = stubReads([{ ...ACCOUNT, budget: null }]);
  await assert.rejects(
    () => confirmAllowance(stub.client, "sess-1"),
    (err: Error) =>
      err instanceof AllowanceRefused &&
      !(err instanceof BudgetUnconfirmed) &&
      /could not confirm/.test(err.message) &&
      new RegExp(`read ${ALLOWANCE_READ_ATTEMPTS} times`).test(err.message),
  );
  assert.equal(stub.accountReads(), ALLOWANCE_READ_ATTEMPTS);
});

test("gate: a conclusive refusal is not retried", async () => {
  const stub = stubReads([{ ...ACCOUNT, budget: { ...ACCOUNT.budget, paygEnabled: true } }]);
  await assert.rejects(() => confirmAllowance(stub.client, "sess-1"), /pay-as-you-go is enabled/);
  assert.equal(stub.accountReads(), 1);
});

test("gate: a refused identity never reads the account", async () => {
  const stub = stubReads([ACCOUNT], {});
  await assert.rejects(() => confirmAllowance(stub.client, "sess-1"), /carries no identity/);
  assert.equal(stub.identityReads(), 1);
  assert.equal(stub.accountReads(), 0);
});

// ---------------------------------------------------------------------------
// End to end through runVibeTask: the gate runs against the live child and a
// refusal must contain no session/prompt on the wire (the marker file the
// fake agent writes on prompt receipt is the assertion).
// ---------------------------------------------------------------------------

function gateRun<T>(
  env: { identity?: unknown; account?: unknown; accountSequence?: unknown[]; accountFail?: boolean },
  run: (pool: VibeAgentPool, cwd: string) => Promise<T>,
) {
  delete process.env.FAKE_IDENTITY;
  delete process.env.FAKE_ACCOUNT;
  delete process.env.FAKE_ACCOUNT_SEQUENCE;
  delete process.env.FAKE_ACCOUNT_FAIL;
  if (env.identity === "none") process.env.FAKE_IDENTITY = "none";
  else if (env.identity !== undefined) process.env.FAKE_IDENTITY = JSON.stringify(env.identity);
  if (env.account === "none") process.env.FAKE_ACCOUNT = "none";
  else if (env.account !== undefined) process.env.FAKE_ACCOUNT = JSON.stringify(env.account);
  if (env.accountSequence !== undefined) process.env.FAKE_ACCOUNT_SEQUENCE = JSON.stringify(env.accountSequence);
  if (env.accountFail) process.env.FAKE_ACCOUNT_FAIL = "1";

  const cwd = mkdtempSync(join(scratch, "gate-"));
  const pool = new VibeAgentPool({
    command: "node",
    args: [FAKE_AGENT],
    ephemeral: true,
    idleMs: 0,
    maxProcesses: 2,
  });
  const promise = (async () => {
    try {
      return await run(pool, cwd);
    } finally {
      await pool.disposeAll();
    }
  })();
  return { cwd, promise };
}

function runTask(pool: VibeAgentPool, cwd: string, overrides: { permission?: VibePermission } = {}) {
  return runVibeTask({
    pool,
    cwd,
    prompt: "Say hello to the gate harness.",
    mode: "smart-approve" as VibeMode,
    permission: overrides.permission ?? "approve",
    timeoutSeconds: 30,
  });
}

test("gate happy path: a Vibe-allowance session runs", async () => {
  const { cwd, promise } = gateRun({ identity: IDENTITY, account: ACCOUNT }, runTask);
  const result = await promise;
  assert.match(result.text, /Echo:/);
  assert.ok(existsSync(join(cwd, ".fake-prompted")), "the prompt reached the agent");
});

test("gate: a budget view missing on the first answer is re-read, then the turn runs", async () => {
  const { cwd, promise } = gateRun(
    { identity: IDENTITY, accountSequence: [{ ...ACCOUNT, budget: null }, ACCOUNT] },
    runTask,
  );
  const result = await promise;
  assert.match(result.text, /Echo:/);
  assert.ok(existsSync(join(cwd, ".fake-prompted")), "the retried gate still let the prompt through");
});

test("gate: a budget view that stays missing refuses after the retries", async () => {
  const { cwd, promise } = gateRun(
    { identity: IDENTITY, accountSequence: [{ ...ACCOUNT, budget: null }] },
    runTask,
  );
  await assert.rejects(promise, (err: Error) => {
    assert.match(err.message, /could not confirm/);
    assert.match(err.message, new RegExp(`read ${ALLOWANCE_READ_ATTEMPTS} times`));
    return true;
  });
  assert.ok(!existsSync(join(cwd, ".fake-prompted")), "no prompt left the client");
});

test("gate: pay-as-you-go on refuses, and nothing is sent", async () => {
  const { cwd, promise } = gateRun(
    { identity: IDENTITY, account: { ...ACCOUNT, budget: { ...ACCOUNT.budget, paygEnabled: true } } },
    runTask,
  );
  await assert.rejects(promise, (err: Error) => {
    assert.match(err.message, /pay-as-you-go is enabled/);
    assert.match(err.message, /Mistral console and retry/);
    return true;
  });
  assert.ok(!existsSync(join(cwd, ".fake-prompted")), "no prompt left the client");
});

test("gate: an api plan refuses with the sign-in fix", async () => {
  const { cwd, promise } = gateRun(
    { identity: IDENTITY, account: { ...ACCOUNT, plan: { kind: "api", name: "API" } } },
    runTask,
  );
  await assert.rejects(promise, /plan kind.*`api`/);
  assert.ok(!existsSync(join(cwd, ".fake-prompted")));
});

test("gate: missing_key refuses (not signed in)", async () => {
  const { cwd, promise } = gateRun(
    { identity: IDENTITY, account: { ...ACCOUNT, status: "missing_key" } },
    runTask,
  );
  await assert.rejects(promise, (err: Error) =>
    /missing_key/.test(err.message) && /vibe --setup/.test(err.message),
  );
  assert.ok(!existsSync(join(cwd, ".fake-prompted")));
});

test("gate: a failed account read refuses (fail closed, not fall through)", async () => {
  const { cwd, promise } = gateRun({ identity: IDENTITY, accountFail: true }, runTask);
  await assert.rejects(promise, (err: Error) =>
    /credential check failed/.test(err.message) && /refused before any inference/.test(err.message),
  );
  assert.ok(!existsSync(join(cwd, ".fake-prompted")));
});

test("gate: an agent without the whoami extension refuses loudly", async () => {
  const { cwd, promise } = gateRun({ identity: "none", account: "none" }, runTask);
  await assert.rejects(promise, (err: Error) =>
    /credential check failed/.test(err.message) && /method not found/.test(err.message),
  );
  assert.ok(!existsSync(join(cwd, ".fake-prompted")));
});

test("gate: the escape hatch (VIBE_ALLOWANCE_GATE=0) skips the check", async () => {
  process.env.VIBE_ALLOWANCE_GATE = "0";
  try {
    const { cwd, promise } = gateRun({}, runTask);
    const result = await promise;
    assert.match(result.text, /Echo:/);
    assert.ok(existsSync(join(cwd, ".fake-prompted")));
  } finally {
    delete process.env.VIBE_ALLOWANCE_GATE;
  }
});
