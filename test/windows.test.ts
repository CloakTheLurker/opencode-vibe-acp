// Windows support: the interpreter lookup (testable anywhere) and the tree kill
// without a Job Object (Windows only; the Job Object itself needs Bun, see
// test/windows-job.bun.ts).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AcpClient } from "../src/acp-client.ts";
import { resolveVibePython } from "../src/budget.ts";

// ------------------------------------------------------------ interpreter lookup

function lookup(files: string[], env: NodeJS.ProcessEnv, command?: string): string | undefined {
  const present = new Set(files.map((file) => file.toLowerCase()));
  return resolveVibePython(command, { platform: "win32", env, exists: (path) => present.has(path.toLowerCase()) });
}

test("windows: VIBE_PYTHON wins", () => {
  assert.equal(lookup([], { VIBE_PYTHON: "C:\\py\\python.exe" }), "C:\\py\\python.exe");
});

test("windows: the uv tool venv under %APPDATA% is found", () => {
  const python = "C:\\Users\\u\\AppData\\Roaming\\uv\\data\\tools\\mistral-vibe\\Scripts\\python.exe";
  assert.equal(lookup([python], { APPDATA: "C:\\Users\\u\\AppData\\Roaming", PATH: "C:\\Users\\u\\.local\\bin" }), python);
});

test("windows: UV_TOOL_DIR comes before the default tool directory", () => {
  const custom = "D:\\tools\\mistral-vibe\\Scripts\\python.exe";
  const standard = "C:\\Users\\u\\AppData\\Roaming\\uv\\data\\tools\\mistral-vibe\\Scripts\\python.exe";
  assert.equal(lookup([custom, standard], { UV_TOOL_DIR: "D:\\tools", APPDATA: "C:\\Users\\u\\AppData\\Roaming" }), custom);
});

test("windows: a venv Scripts directory on PATH, or beside an absolute command, is used", () => {
  const scripts = "C:\\venv\\Scripts";
  assert.equal(
    lookup([`${scripts}\\vibe-acp.exe`, `${scripts}\\python.exe`], { PATH: `C:\\Windows;${scripts}` }),
    `${scripts}\\python.exe`,
  );
  assert.equal(lookup(["E:\\v\\Scripts\\python.exe"], {}, "E:\\v\\Scripts\\vibe-acp.exe"), "E:\\v\\Scripts\\python.exe");
});

test("windows: a launcher .exe alone (uv's ~/.local/bin) is not mistaken for a venv", () => {
  assert.equal(lookup(["C:\\Users\\u\\.local\\bin\\vibe-acp.exe"], { PATH: "C:\\Users\\u\\.local\\bin" }), undefined);
});

// ------------------------------------------------------------------- tree kill

/** A stand-in agent that starts a grandchild, writes its pid, and waits on stdin. */
const AGENT = (pidFile: string) => `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
process.stdin.resume();
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(probe: () => boolean, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return probe();
}

test("windows: without a Job Object, closing a child ends its grandchild too (taskkill /T)", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-win-"));
  const pidFile = join(dir, "grandchild.pid");
  const client = new AcpClient({ command: process.execPath, args: ["-e", AGENT(pidFile)], cwd: dir, contain: null });
  assert.ok(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0), "the grandchild started");
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  assert.ok(alive(grandchild));
  assert.equal(client.contained, false);
  const result = await client.close();
  assert.equal(result.confirmed, true);
  assert.ok(await waitFor(() => !alive(grandchild)), "the grandchild is gone");
});
