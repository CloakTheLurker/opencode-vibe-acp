// Find the installed `vibe-acp`. Never downloads anything (ARCHITECTURE §3).
//
// Order: option → VIBE_ACP_PATH → PATH → ~/.t3/tools/mistral-vibe/<newest>/<platform>
// → uv tool dir. Everything is injectable so tests stay on the local filesystem.
//
// The explicit option and `VIBE_ACP_PATH` are the operator's own choice. The
// automatic roots are the known install locations plus the absolute entries of
// the user's `PATH`: PATH lookup trusts the user's PATH like any CLI does, and
// no further provenance check is attempted.
//
// Ported from the MIT-licensed opencode-vibe-agent's `src/runtime/locate.ts`.

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface LocateOptions {
  /** Absolute path from the plugin's own options. */
  readonly binary?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
}

const EXE = process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp";

/**
 * A candidate is only usable if it resolves to a canonical absolute path: an
 * automatic choice must not depend on the working directory or on a link an
 * unprivileged writer can replace.
 */
function canonical(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  try {
    if (!statSync(path).isFile()) return undefined;
    const real = realpathSync(path);
    return isAbsolute(real) ? real : undefined;
  } catch {
    return undefined;
  }
}

function fromPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const separator = platform === "win32" ? ";" : ":";
  for (const directory of pathValue.split(separator)) {
    // A relative PATH entry is resolved against this process's cwd, not the
    // child's: it is never trusted for an automatic choice.
    if (!directory || !isAbsolute(directory)) continue;
    for (const name of platform === "win32" ? [EXE, "vibe-acp"] : ["vibe-acp"]) {
      const candidate = canonical(join(directory, name));
      if (candidate) return candidate;
    }
  }
  return undefined;
}

function fromT3Tools(home: string, platform: NodeJS.Platform): string | undefined {
  const root = join(home, ".t3", "tools", "mistral-vibe");
  if (!existsSync(root)) return undefined;
  const versions = readdirSync(root)
    .filter((entry) => {
      try {
        return statSync(join(root, entry)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort(compareVersionsDescending);
  for (const version of versions) {
    const versionDir = join(root, version);
    const platforms = readdirSync(versionDir).filter((entry) => {
      try {
        return statSync(join(versionDir, entry)).isDirectory();
      } catch {
        return false;
      }
    });
    // Newest install first; the platform directory name is not ours to predict.
    for (const candidatePlatform of platforms) {
      for (const name of platform === "win32" ? [EXE, "vibe-acp"] : ["vibe-acp"]) {
        const candidate = canonical(join(versionDir, candidatePlatform, name));
        if (candidate) return candidate;
      }
    }
  }
  return undefined;
}

function fromUv(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const names = platform === "win32" ? [EXE, "vibe-acp"] : ["vibe-acp"];
  const directories = [
    join(home, ".local", "bin"),
    env.UV_TOOL_BIN_DIR,
    env.UV_TOOL_DIR ? join(env.UV_TOOL_DIR, "mistral-vibe") : undefined,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const directory of directories) {
    if (!isAbsolute(directory)) continue;
    for (const name of names) {
      const candidate = canonical(join(directory, name));
      if (candidate) return candidate;
    }
  }
  return undefined;
}

/** Numeric segments, descending (`3.1.4` sorts above `3.1.10` is not asserted; numeric wins). */
function compareVersionsDescending(a: string, b: string): number {
  const split = (value: string) => value.split(/[.\-+]/).map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  const left = split(a);
  const right = split(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const difference = (right[i] ?? 0) - (left[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return b.localeCompare(a);
}

export function locate(options: LocateOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();

  // An explicit absolute path is the operator's own choice; a relative one is
  // refused because it would resolve against an unrelated working directory.
  if (options.binary) return canonical(options.binary);
  const configured = env.VIBE_ACP_PATH;
  if (configured) return canonical(configured);
  return fromPath(env, platform) ?? fromT3Tools(home, platform) ?? fromUv(home, env, platform);
}
