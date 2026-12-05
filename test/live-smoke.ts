/**
 * Live smoke test against the real `vibe-acp` (pinned 3.2.x).
 *
 * Costs a few minimal Vibe turns, so it is not part of `npm test`. Run it with
 * Vibe signed in (`vibe --setup`) and a trusted working directory:
 *
 *   VIBE_ACP_LIVE_CWD=/path/to/trusted/dir npm run test:live
 *
 * If VIBE_ACP_LIVE_CWD is unset, the test looks for a directory that the user
 * has already trusted in ~/.vibe/trusted_folders.toml and uses a scratch
 * subdir of it.
 *
 * What it checks (the load-bearing facts from the plan's step 2):
 *   1. initialize reports a 3.2.x agent (compat gate passes).
 *   2. a trivial prompt streams and returns non-empty text with usage > 0.
 *   3. a file-writing prompt actually writes the file, reports the tool stage
 *      and the touched path (mode smart-approve + permission approve).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { readFileSync as readConfig } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { VibeAgentPool } from "../src/pool.ts";
import { isCompatibleAgentVersion } from "../src/protocol.ts";
import { runVibeTask, VibeAcpError } from "../src/vibe.ts";

function findTrustedDir(): string | undefined {
  const envDir = process.env.VIBE_ACP_LIVE_CWD?.trim();
  if (envDir) return envDir;
  try {
    const raw = readConfig(join(homedir(), ".vibe", "trusted_folders.toml"), "utf8");
    const match = /trusted\s*=\s*\[([^\]]*)\]/.exec(raw);
    const entries = (match?.[1] ?? "")
      .split(",")
      .map((entry) => entry.trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
    return entries[0];
  } catch {
    return undefined;
  }
}

const trustedRoot = findTrustedDir();
if (!trustedRoot) {
  console.error(
    "live smoke: no trusted Vibe directory found.\n" +
      "Set VIBE_ACP_LIVE_CWD to a directory Vibe trusts, or add one in Vibe first.",
  );
  process.exit(1);
}

const workDir = mkdtempSync(join(trustedRoot, ".vibe-acp-live-"));
const pool = new VibeAgentPool({});
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void>) {
  process.stdout.write(`• ${name} ... `);
  const started = Date.now();
  try {
    await fn();
    console.log(`ok (${Date.now() - started}ms)`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`FAIL\n    ${message.split("\n").join("\n    ")}`);
    failures.push(name);
  }
}

await check("initialize: agent reports a supported version (3.2.0 or newer)", async () => {
  const { client, init } = await pool.acquire(workDir);
  void client;
  const version = init.agentInfo?.version;
  assert.ok(version, "agent version reported");
  assert.equal(isCompatibleAgentVersion(version), true, `expected 3.2.0 or newer, got ${version}`);
  assert.equal(init.protocolVersion, 1, "protocol version 1");
});

await check("trivial prompt: streams, non-empty text, usage > 0", async () => {
  const statuses: string[] = [];
  const result = await runVibeTask({
    pool,
    cwd: workDir,
    prompt:
      "Reply with exactly one short sentence confirming you are running. Do not use any tools.",
    mode: "smart-approve",
    permission: "approve",
    timeoutSeconds: 120,
    onProgress: (p) => statuses.push(p.status),
  });
  assert.ok(result.text.trim().length > 0, "non-empty final text");
  assert.equal(result.cancelled, false);
  assert.ok(result.usage && result.usage.totalTokens > 0, "usage reported");
  assert.ok(statuses.length > 0, "progress streamed");
  assert.ok(
    result.durationMs < 120_000,
    `turn took ${result.durationMs}ms`,
  );
});

await check("file-writing prompt: writes the file, reports tool + path", async () => {
  const marker = join(workDir, "live-marker.txt");
  const statuses: string[] = [];
  const result = await runVibeTask({
    pool,
    cwd: workDir,
    prompt: `Create a file named ${marker} containing the text "live ok". Do nothing else.`,
    mode: "smart-approve",
    permission: "approve",
    timeoutSeconds: 180,
    onProgress: (p) => statuses.push(p.status),
  });
  assert.ok(result.toolCount >= 1, `expected a tool call, got ${result.toolCount}`);
  assert.ok(statuses.some((s) => s.startsWith("running:")), "progress showed a tool stage");
  assert.ok(existsSync(marker), "marker file was written");
  assert.match(readFileSync(marker, "utf8"), /live ok/);
  assert.ok(result.filesTouched.length >= 1, "files touched reported");
});

await pool.disposeAll();
rmSync(workDir, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`\n${failures.length} live check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("\nAll live checks passed.");
