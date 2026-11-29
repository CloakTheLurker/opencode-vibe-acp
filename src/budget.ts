import { execFile } from "node:child_process";
import { existsSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { VibeAcpError } from "./vibe.ts";

const execFileAsync = promisify(execFile);

/** The Vibe Code allowance as reported by Mistral's billing API. */
export interface VibeBudget {
  plan?: string;
  paygEnabled?: boolean | null;
  usagePercent?: number;
  initialBudget?: number;
  resetAt?: string;
  budgetPaygEnabled?: boolean | null;
  error?: string;
}

/**
 * Resolve the python interpreter of the installed `mistral-vibe` uv tool.
 *
 * The reader must run inside that venv: it imports `vibe.*` modules and
 * authenticates through Vibe's own credential stack (keyring / OIDC marker).
 * Any other interpreter cannot import the package, and a bare `python3`
 * would be the wrong one.
 *
 * Resolution order:
 *   1. `VIBE_PYTHON` (explicit override),
 *   2. the `vibe-acp` binary on PATH, following symlinks to its venv,
 *   3. the default uv tools location under $HOME.
 */
export function resolveVibePython(command?: string): string | undefined {
  if (process.env.VIBE_PYTHON?.trim()) return process.env.VIBE_PYTHON.trim();

  const candidates: string[] = [];
  const binary = command?.trim() || process.env.VIBE_ACP_BIN?.trim() || "vibe-acp";
  const pathDirs = (process.env.PATH ?? "").split(":");
  for (const dir of pathDirs) {
    if (dir) candidates.push(join(dir, binary));
  }
  candidates.push(
    join(process.env.HOME ?? "", ".local", "share", "uv", "tools", "mistral-vibe", "bin", binary),
  );

  for (const candidate of candidates) {
    let target = candidate;
    try {
      if (existsSync(candidate)) target = readlinkSync(candidate);
    } catch {
      // Not a symlink (or unreadable): the path itself is the target.
    }
    try {
      const python = join(dirname(target), "python");
      if (existsSync(python)) return python;
    } catch {
      // Skip this candidate.
    }
  }
  return undefined;
}

/**
 * Read the monthly Vibe Code allowance from Mistral's billing API through
 * Vibe's own credential stack. Read-only: one HTTP GET pair, no config
 * writes, no tokens in the result.
 */
export async function readVibeBudget(command?: string): Promise<VibeBudget> {
  const here = dirname(fileURLToPath(import.meta.url));
  const script = join(here, "..", "scripts", "vibe-budget.py");
  const python = resolveVibePython(command);
  if (!python) {
    throw new VibeAcpError(
      "vibe_budget: could not find the mistral-vibe python interpreter. Install Vibe " +
        "(`uv tool install --python 3.12 mistral-vibe`) or set VIBE_PYTHON to the " +
        "interpreter of the installed tool.",
    );
  }

  let stdout: string;
  try {
    const result = await execFileAsync(python, [script], {
      timeout: 30_000,
      maxBuffer: 1_048_576,
      encoding: "utf8",
    });
    stdout = result.stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new VibeAcpError(`vibe_budget: billing lookup failed: ${message}`);
  }

  const line = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .pop();
  if (!line) {
    throw new VibeAcpError("vibe_budget: the billing reader returned no output.");
  }
  try {
    const parsed = JSON.parse(line) as VibeBudget;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch {
    throw new VibeAcpError(`vibe_budget: the billing reader returned non-JSON output.`);
  }
}

/**
 * Model-facing text for a budget readout, shaped like the vibe tool's
 * footer: one line per fact, human-readable.
 */
export function budgetFacingText(budget: VibeBudget): string {
  if (budget.error) return `Vibe budget: ${budget.error}`;
  const parts: string[] = [];
  if (budget.plan) parts.push(`plan: ${budget.plan}`);
  if (
    budget.usagePercent !== undefined &&
    budget.initialBudget !== undefined
  ) {
    parts.push(
      `Vibe allowance: ${budget.usagePercent.toFixed(1)}% of ${budget.initialBudget}`,
    );
  }
  if (budget.resetAt) parts.push(`resets: ${budget.resetAt}`);
  const payg = budget.budgetPaygEnabled ?? budget.paygEnabled;
  if (payg !== undefined && payg !== null) {
    parts.push(payg ? "pay-as-you-go: on (overflow bills beyond the allowance)" : "pay-as-you-go: off");
  }
  if (parts.length === 0) return "Vibe budget: no data returned.";
  return parts.join("\n");
}
