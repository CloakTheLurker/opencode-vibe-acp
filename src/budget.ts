import { execFile } from "node:child_process";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import pathModule, { dirname, isAbsolute, join } from "node:path";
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
 *   2. the configured binary (`command` / `VIBE_ACP_BIN` / `vibe-acp`) on
 *      PATH, following the symlink chain to its venv,
 *   3. if that found nothing (e.g. the configured binary is a wrapper
 *      without a venv of its own): the same search for the plain
 *      `vibe-acp` name,
 *   4. the default uv tools location under $HOME.
 */
export function resolveVibePython(command?: string, options: WindowsLookup = {}): string | undefined {
  const env = options.env ?? process.env;
  if (env.VIBE_PYTHON?.trim()) return env.VIBE_PYTHON.trim();
  if ((options.platform ?? process.platform) === "win32") return resolveWindowsPython(command, env, options.exists ?? existsSync);

  const configured = command?.trim() || process.env.VIBE_ACP_BIN?.trim();
  const names = configured && configured !== "vibe-acp" ? [configured, "vibe-acp"] : ["vibe-acp"];
  for (const binary of names) {
    const found = resolveVibePythonForBinary(binary);
    if (found) return found;
  }
  return undefined;
}

/** What the Windows lookup reads, injectable so it can be tested on any platform. */
export interface WindowsLookup {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
}

/**
 * Windows: `uv` installs a tool as a venv whose interpreter is
 * `<tool dir>\mistral-vibe\Scripts\python.exe`, and puts a launcher `.exe` (not a
 * symlink) on `PATH`, so the interpreter cannot be found by following the
 * launcher. Order: a `python.exe` beside a configured absolute `command`, one
 * beside a `vibe-acp.exe` on `PATH` (a venv's own `Scripts` directory), then the
 * uv tool directories: `UV_TOOL_DIR`, `%APPDATA%\uv\data\tools`, and
 * `~\.local\share\uv\tools`.
 */
function resolveWindowsPython(
  command: string | undefined,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): string | undefined {
  const { win32 } = pathModule;
  const candidates: string[] = [];
  const configured = command?.trim() || env.VIBE_ACP_BIN?.trim();
  if (configured && win32.isAbsolute(configured)) candidates.push(win32.join(win32.dirname(configured), "python.exe"));
  for (const dir of (env.PATH ?? env.Path ?? env.path ?? "").split(";")) {
    if (!dir || !win32.isAbsolute(dir)) continue;
    if (exists(win32.join(dir, "vibe-acp.exe"))) candidates.push(win32.join(dir, "python.exe"));
  }
  const roots = [
    env.UV_TOOL_DIR,
    env.APPDATA ? win32.join(env.APPDATA, "uv", "data", "tools") : undefined,
    env.USERPROFILE ? win32.join(env.USERPROFILE, ".local", "share", "uv", "tools") : undefined,
  ];
  for (const root of roots) {
    if (root && win32.isAbsolute(root)) candidates.push(win32.join(root, "mistral-vibe", "Scripts", "python.exe"));
  }
  return candidates.find((candidate) => exists(candidate));
}

function resolveVibePythonForBinary(binary: string): string | undefined {
  const candidates: string[] = [];
  if (isAbsolute(binary)) {
    // An absolute `command` / VIBE_ACP_BIN: take it as-is. (join(dir, "/x")
    // would discard the dir and produce candidates that never exist.)
    candidates.push(binary);
  } else {
    const pathDirs = (process.env.PATH ?? "").split(":");
    for (const dir of pathDirs) {
      if (dir) candidates.push(join(dir, binary));
    }
    candidates.push(
      join(process.env.HOME ?? "", ".local", "share", "uv", "tools", "mistral-vibe", "bin", binary),
    );
  }

  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      let target: string = candidate;
      // Follow the whole chain, but only while the path is a symlink: a
      // plain script file has no link to chase, and its directory still
      // holds the venv's python.
      let hops = 0;
      for (;;) {
        let next: string;
        try {
          if (!lstatSync(target).isSymbolicLink()) break;
          next = readlinkSync(target);
        } catch {
          break;
        }
        if (!next || hops++ > 16) break;
        target = isAbsolute(next) ? next : join(dirname(target), next);
      }
      if (!isAbsolute(target)) continue;
      const python = join(dirname(target), "python");
      if (existsSync(python)) return python;
    } catch {
      // Unreadable: skip this candidate.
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
  let stderr = "";
  try {
    const result = await execFileAsync(python, [script], {
      timeout: 30_000,
      maxBuffer: 1_048_576,
      encoding: "utf8",
    });
    stdout = result.stdout;
  } catch (error) {
    // A failure here is out-of-script (broken venv, missing import, crash):
    // the Python traceback on stderr is the actionable part, so surface it.
    // It is never a credential — the reader only prints billing numbers.
    const err = error as NodeJS.ErrnoException & { stderr?: string };
    const detail =
      typeof err.stderr === "string" && err.stderr.trim()
        ? `\n--- python stderr ---\n${err.stderr.trim().slice(-600)}`
        : "";
    const message = error instanceof Error ? error.message : String(error);
    throw new VibeAcpError(`vibe_budget: billing lookup failed: ${message}${detail}`);
  }

  const line = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .pop();
  if (!line) {
    const detail = stderr.trim() ? `\n--- python stderr ---\n${stderr.trim().slice(-600)}` : "";
    throw new VibeAcpError(`vibe_budget: the billing reader returned no output.${detail}`);
  }
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    const budget: VibeBudget = {
      plan: typeof parsed.plan === "string" ? parsed.plan : undefined,
      paygEnabled: typeof parsed.paygEnabled === "boolean" ? parsed.paygEnabled : null,
      usagePercent: isFiniteNumber(parsed.usagePercent) ? parsed.usagePercent : undefined,
      initialBudget: isFiniteNumber(parsed.initialBudget) ? parsed.initialBudget : undefined,
      resetAt: typeof parsed.resetAt === "string" ? parsed.resetAt : undefined,
      budgetPaygEnabled:
        typeof parsed.budgetPaygEnabled === "boolean" ? parsed.budgetPaygEnabled : null,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
    // The API can report a partial budget (nulls while provisioning); a
    // null is "unknown", not a number — dropping it keeps the readout honest.
    if (budget.usagePercent === undefined && budget.initialBudget === undefined) {
      if (!budget.error && !budget.plan && !budget.resetAt) {
        budget.error = "The billing API returned no usable budget fields";
      }
    }
    return budget;
  } catch (error) {
    if (error instanceof VibeAcpError) throw error;
    throw new VibeAcpError(`vibe_budget: the billing reader returned non-JSON output.`);
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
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
