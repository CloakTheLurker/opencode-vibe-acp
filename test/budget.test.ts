import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  budgetFacingText,
  readVibeBudget,
  resolveVibePython,
  type VibeBudget,
} from "../src/budget.ts";
import { VibeAcpError } from "../src/vibe.ts";

test("budgetFacingText: formats a full readout", () => {
  const budget: VibeBudget = {
    plan: "EDU",
    paygEnabled: false,
    usagePercent: 100,
    initialBudget: 127.5,
    resetAt: "2026-12-01T00:00:00Z",
    budgetPaygEnabled: false,
  };
  const text = budgetFacingText(budget);
  assert.match(text, /plan: EDU/);
  assert.match(text, /100\.0% of 127\.5/);
  assert.match(text, /resets: 2026-12-01T00:00:00Z/);
  assert.match(text, /pay-as-you-go: off/);
});

test("budgetFacingText: error reads through, no data degrades gracefully", () => {
  assert.match(
    budgetFacingText({ error: "Vibe budget exhausted." }),
    /Vibe budget: Vibe budget exhausted\./,
  );
  assert.match(budgetFacingText({}), /no data returned/);
  const partial = budgetFacingText({ plan: "PRO", usagePercent: 12.5, initialBudget: 250 });
  assert.match(partial, /plan: PRO/);
  assert.match(partial, /12\.5% of 250/);
  assert.doesNotMatch(partial, /resets:/);
});

test("budgetFacingText: partial payg fields still render", () => {
  assert.match(
    budgetFacingText({ paygEnabled: true }),
    /pay-as-you-go: on \(overflow bills beyond the allowance\)/,
  );
});

test("resolveVibePython: finds the venv next to a PATH vibe-acp", () => {
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    // Fake a uv tool install layout: bin/vibe-acp -> (itself), bin/python.
    const bin = join(scratch, "bin");
    mkdirBin(bin);
    writeFileSync(join(bin, "vibe-acp"), "#!/usr/bin/env sh\n", { mode: 0o755 });
    writeFileSync(join(bin, "python"), "#!/usr/bin/env sh\n", { mode: 0o755 });

    const savedPath = process.env.PATH;
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.PATH = `${bin}:${savedPath ?? ""}`;
    delete process.env.VIBE_PYTHON;
    try {
      const python = resolveVibePython();
      assert.equal(python, join(bin, "python"));
    } finally {
      process.env.PATH = savedPath;
      if (savedOverride !== undefined) process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("resolveVibePython: follows a vibe-acp symlink into the tool venv", () => {
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const toolBin = join(scratch, "uv-tools", "mistral-vibe", "bin");
    mkdirBin(toolBin);
    writeFileSync(join(toolBin, "vibe-acp"), "#!/usr/bin/env sh\n", { mode: 0o755 });
    writeFileSync(join(toolBin, "python"), "#!/usr/bin/env sh\n", { mode: 0o755 });
    const linkDir = join(scratch, "links");
    mkdirBin(linkDir);
    symlinkSync(join(toolBin, "vibe-acp"), join(linkDir, "vibe-acp"));

    const savedPath = process.env.PATH;
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.PATH = `${linkDir}:${savedPath ?? ""}`;
    delete process.env.VIBE_PYTHON;
    try {
      assert.equal(resolveVibePython(), join(toolBin, "python"));
    } finally {
      process.env.PATH = savedPath;
      if (savedOverride !== undefined) process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("resolveVibePython: VIBE_PYTHON wins over PATH", () => {
  const savedOverride = process.env.VIBE_PYTHON;
  process.env.VIBE_PYTHON = "/opt/custom/python3.12";
  try {
    assert.equal(resolveVibePython(), "/opt/custom/python3.12");
  } finally {
    if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
    else process.env.VIBE_PYTHON = savedOverride;
  }
});

test("resolveVibePython: no install, no override -> undefined", () => {
  const savedPath = process.env.PATH;
  const savedOverride = process.env.VIBE_PYTHON;
  const savedHome = process.env.HOME;
  process.env.PATH = "/nonexistent-path-for-test";
  delete process.env.VIBE_PYTHON;
  process.env.HOME = join(tmpdir(), "vibe-acp-budget-nohome");
  try {
    assert.equal(resolveVibePython(), undefined);
  } finally {
    process.env.PATH = savedPath;
    if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
    else process.env.VIBE_PYTHON = savedOverride;
    process.env.HOME = savedHome;
  }
});

test("readVibeBudget: a missing interpreter fails with the setup hint", async () => {
  const savedPath = process.env.PATH;
  const savedOverride = process.env.VIBE_PYTHON;
  const savedHome = process.env.HOME;
  process.env.PATH = "/nonexistent-path-for-test";
  delete process.env.VIBE_PYTHON;
  process.env.HOME = join(tmpdir(), "vibe-acp-budget-nohome");
  try {
    await assert.rejects(
      () => readVibeBudget(),
      (error: unknown) =>
        error instanceof VibeAcpError && /uv tool install/.test(error.message),
    );
  } finally {
    process.env.PATH = savedPath;
    if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
    else process.env.VIBE_PYTHON = savedOverride;
    process.env.HOME = savedHome;
  }
});

test("readVibeBudget: parses the reader's JSON line", async () => {
  // Point VIBE_PYTHON at a stub interpreter that emits the documented line.
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const stub = join(scratch, "python");
    writeFileSync(
      stub,
      '#!/usr/bin/env sh\n' +
        'echo "loading vibes"\n' +
        'echo \'{"plan": "EDU", "usagePercent": 42.5, "initialBudget": 127.5, "resetAt": "2026-12-01T00:00:00Z"}\'\n',
      { mode: 0o755 },
    );
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.VIBE_PYTHON = stub;
    try {
      const budget = await readVibeBudget();
      assert.equal(budget.plan, "EDU");
      assert.equal(budget.usagePercent, 42.5);
      assert.equal(budget.initialBudget, 127.5);
      assert.equal(budget.resetAt, "2026-12-01T00:00:00Z");
    } finally {
      if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
      else process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readVibeBudget: non-JSON output is a VibeAcpError", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const stub = join(scratch, "python");
    writeFileSync(stub, "#!/usr/bin/env sh\necho 'Traceback (most recent call last)'\n", {
      mode: 0o755,
    });
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.VIBE_PYTHON = stub;
    try {
      await assert.rejects(
        () => readVibeBudget(),
        (error: unknown) =>
          error instanceof VibeAcpError && /non-JSON/.test(error.message),
      );
    } finally {
      if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
      else process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function mkdirBin(dir: string): void {
  mkdirSync(dir, { recursive: true });
}
