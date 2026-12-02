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


// The POSIX interpreter lookup (symlinks into `bin/python`) and the fake
// interpreter (an extension-less shebang script) do not exist on Windows; the
// Windows lookup has its own tests in windows.test.ts.
const POSIX_ONLY = { skip: process.platform === "win32" ? "POSIX interpreter layout" : false };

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

test("resolveVibePython: finds the venv next to a PATH vibe-acp", POSIX_ONLY, () => {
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

test("resolveVibePython: follows a vibe-acp symlink into the tool venv", POSIX_ONLY, () => {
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

test("resolveVibePython: VIBE_PYTHON wins over PATH", POSIX_ONLY, () => {
  const savedOverride = process.env.VIBE_PYTHON;
  process.env.VIBE_PYTHON = "/opt/custom/python3.12";
  try {
    assert.equal(resolveVibePython(), "/opt/custom/python3.12");
  } finally {
    if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
    else process.env.VIBE_PYTHON = savedOverride;
  }
});

test("resolveVibePython: no install, no override -> undefined", POSIX_ONLY, () => {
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

test("readVibeBudget: a missing interpreter fails with the setup hint", POSIX_ONLY, async () => {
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

test("readVibeBudget: parses the reader's JSON line", POSIX_ONLY, async () => {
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

test("readVibeBudget: non-JSON output is a VibeAcpError", POSIX_ONLY, async () => {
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

test("resolveVibePython: a wrapper command falls back to the standard venv", POSIX_ONLY, () => {
  // The plugin's `command` (or VIBE_ACP_BIN) may point at a wrapper without a
  // venv of its own. The interpreter lookup must then fall back to the plain
  // `vibe-acp` install rather than failing.
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const bin = join(scratch, "bin");
    mkdirBin(bin);
    writeFileSync(join(bin, "my-vibe-wrapper"), "#!/usr/bin/env sh\n", { mode: 0o755 });
    const toolBin = join(scratch, "uv-tools", "mistral-vibe", "bin");
    mkdirBin(toolBin);
    writeFileSync(join(toolBin, "vibe-acp"), "#!/usr/bin/env sh\n", { mode: 0o755 });
    writeFileSync(join(toolBin, "python"), "#!/usr/bin/env sh\n", { mode: 0o755 });

    const savedPath = process.env.PATH;
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.PATH = `${bin}:${savedPath ?? ""}`;
    delete process.env.VIBE_PYTHON;
    try {
      // The wrapper is on PATH but has no python next to it; the standard
      // install (found via the default uv tools dir layout is NOT used here,
      // so put it on PATH too).
      process.env.PATH = `${toolBin}:${bin}:${savedPath ?? ""}`;
      assert.equal(resolveVibePython("my-vibe-wrapper"), join(toolBin, "python"));
    } finally {
      process.env.PATH = savedPath;
      if (savedOverride !== undefined) process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("resolveVibePython: follows a multi-hop symlink chain", POSIX_ONLY, () => {
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const toolBin = join(scratch, "uv-tools", "mistral-vibe", "bin");
    mkdirBin(toolBin);
    writeFileSync(join(toolBin, "vibe-acp"), "#!/usr/bin/env sh\n", { mode: 0o755 });
    writeFileSync(join(toolBin, "python"), "#!/usr/bin/env sh\n", { mode: 0o755 });
    // Relative chain: link1 -> link2 -> the real binary.
    const link1 = join(scratch, "link1");
    const link2 = join(scratch, "link2");
    mkdirBin(link1);
    mkdirBin(link2);
    symlinkSync(join(toolBin, "vibe-acp"), join(link2, "vibe-acp"));
    symlinkSync("../link2/vibe-acp", join(link1, "vibe-acp"));

    const savedPath = process.env.PATH;
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.PATH = `${link1}:${savedPath ?? ""}`;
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

test("readVibeBudget: null billing fields do not crash the readout", POSIX_ONLY, async () => {
  // The API can report a partial budget (nulls while provisioning). The
  // parser must drop them as "unknown" and the text must render what remains
  // instead of throwing on null.toFixed().
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const stub = join(scratch, "python");
    writeFileSync(
      stub,
      "#!/usr/bin/env sh\n" +
        "echo '{\"plan\": \"EDU\", \"usagePercent\": null, \"initialBudget\": null}'\n",
      { mode: 0o755 },
    );
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.VIBE_PYTHON = stub;
    try {
      const budget = await readVibeBudget();
      assert.equal(budget.plan, "EDU");
      assert.equal(budget.usagePercent, undefined);
      assert.equal(budget.initialBudget, undefined);
      // The readout renders the plan and does not crash on the nulls.
      const text = budgetFacingText(budget);
      assert.match(text, /plan: EDU/);
      assert.doesNotMatch(text, /Vibe allowance:/);
    } finally {
      if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
      else process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readVibeBudget: an all-null budget degrades to an honest error line", POSIX_ONLY, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const stub = join(scratch, "python");
    writeFileSync(
      stub,
      "#!/usr/bin/env sh\necho '{\"usagePercent\": null, \"initialBudget\": null}'\n",
      { mode: 0o755 },
    );
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.VIBE_PYTHON = stub;
    try {
      const budget = await readVibeBudget();
      assert.match(budget.error ?? "", /no usable budget fields/);
      assert.match(budgetFacingText(budget), /Vibe budget: .*/);
    } finally {
      if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
      else process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readVibeBudget: a crashed interpreter surfaces its stderr", POSIX_ONLY, async () => {
  // A broken venv dies before main() runs: no stdout, traceback on stderr,
  // exit 1. The actionable part of that traceback must land in the error.
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const stub = join(scratch, "python");
    writeFileSync(
      stub,
      "#!/usr/bin/env sh\n" +
        "echo 'Traceback (most recent call last):' >&2\n" +
        "echo \"ImportError: cannot import name 'bootstrap_vibe_home'\" >&2\n" +
        "exit 1\n",
      { mode: 0o755 },
    );
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.VIBE_PYTHON = stub;
    try {
      await assert.rejects(
        () => readVibeBudget(),
        (error: unknown) =>
          error instanceof VibeAcpError &&
          /billing lookup failed/.test(error.message) &&
          /bootstrap_vibe_home/.test(error.message),
      );
    } finally {
      if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
      else process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readVibeBudget: missing payg fields omit the pay-as-you-go line", POSIX_ONLY, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const stub = join(scratch, "python");
    writeFileSync(
      stub,
      "#!/usr/bin/env sh\necho '{\"plan\": \"EDU\", \"usagePercent\": 10, \"initialBudget\": 100}'\n",
      { mode: 0o755 },
    );
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.VIBE_PYTHON = stub;
    try {
      const budget = await readVibeBudget();
      const text = budgetFacingText(budget);
      assert.match(text, /10\.0% of 100/);
      assert.doesNotMatch(text, /pay-as-you-go/);
    } finally {
      if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
      else process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readVibeBudget: a billing API failure line reads through", POSIX_ONLY, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-budget-"));
  try {
    const stub = join(scratch, "python");
    writeFileSync(
      stub,
      "#!/usr/bin/env sh\n" +
        "echo '{\"plan\": \"PRO\", \"error\": \"Failed to read the billing API (ConnectError). Check your network connection to the Mistral platform.\"}'\n",
      { mode: 0o755 },
    );
    const savedOverride = process.env.VIBE_PYTHON;
    process.env.VIBE_PYTHON = stub;
    try {
      const budget = await readVibeBudget();
      assert.match(budget.error ?? "", /Failed to read the billing API/);
      assert.match(budgetFacingText(budget), /Vibe budget: Failed to read/);
    } finally {
      if (savedOverride === undefined) delete process.env.VIBE_PYTHON;
      else process.env.VIBE_PYTHON = savedOverride;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
