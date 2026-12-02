// Windows tree containment for one `vibe-acp` child.
//
// On POSIX each child is spawned detached, so its pid is its process group id and
// one group signal reaches every descendant. Windows has no process groups. Killing
// the root there leaves Vibe's Python process and any shell it started running.
//
// The strong form is a Job Object: one per child, created and assigned right after
// the spawn and before the first stdin byte, with
// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Every process the child starts joins the
// job, `TerminateJobObject` ends all of them, and when the handle closes (also when
// the host process dies) Windows ends whatever is left. The handle is created with
// no security attributes, so it is not inherited, and no breakaway flag is set, so
// a member cannot leave the job. The job only counts once a query shows the child
// in it.
//
// A Job Object needs `bun:ffi`, which OpenCode's runtime has and Node does not. Without it
// (or when a parent job refuses a nested one) the weak form is `taskkill /T /F`,
// which kills the tree by parent links: it misses a descendant whose parent already
// exited.
//
// The Job Object code is ported from the MIT-licensed opencode-vibe-agent's
// `src/runtime/job.ts`.

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

/** One job object: the whole tree a child started. */
export interface Job {
  /** Processes currently in the job, or `undefined` when the query failed. */
  active(): number | undefined;
  /** `TerminateJobObject`: every member, including descendants whose parent exited. */
  terminate(): void;
  /** Releases the handle; with kill-on-close this also ends the tree. */
  close(): void;
}

/** Creates the job for one pid, or `undefined` when no job can be proven. */
export type Contain = (pid: number | undefined) => Job | undefined;

/** `JOBOBJECTINFOCLASS` values this module uses. */
const EXTENDED_LIMIT_INFORMATION = 9;
const BASIC_ACCOUNTING_INFORMATION = 1;
/** `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` size, `LimitFlags` at offset 16. */
const EXTENDED_LIMIT_BYTES = 144;
const LIMIT_FLAGS_OFFSET = 16;
const LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
/** `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION` size, `ActiveProcesses` at 40. */
const BASIC_ACCOUNTING_BYTES = 48;
const ACTIVE_PROCESSES_OFFSET = 40;
/** Access rights `AssignProcessToJobObject` needs. */
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;

interface Binding {
  readonly CreateJobObjectW: (attributes: null, name: null) => number;
  readonly SetInformationJobObject: (job: number, info: number, data: ArrayBuffer, size: number) => number;
  readonly AssignProcessToJobObject: (job: number, process: number) => number;
  readonly TerminateJobObject: (job: number, code: number) => number;
  readonly QueryInformationJobObject: (job: number, info: number, data: ArrayBuffer, size: number, returned: null) => number;
  readonly OpenProcess: (access: number, inherit: number, pid: number) => number;
  readonly CloseHandle: (handle: number) => number;
}

let binding: Binding | null | undefined;

/** Loads kernel32 once; `null` means a job object is not available here. */
function kernel32(): Binding | null {
  if (binding !== undefined) return binding;
  if (process.platform !== "win32") {
    binding = null;
    return binding;
  }
  try {
    // Resolved lazily, so a runtime without `bun:ffi` reports "no job" instead of
    // failing to load the plugin.
    const require = createRequire(import.meta.url);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { dlopen, FFIType } = require("bun:ffi") as any;
    const library = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      QueryInformationJobObject: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    binding = library.symbols as Binding;
  } catch {
    binding = null;
  }
  return binding;
}

/** Whether this runtime can create job objects at all (Windows with `bun:ffi`). */
export function jobsAvailable(): boolean {
  return kernel32() !== null;
}

/**
 * Creates a job with `KILL_ON_JOB_CLOSE` and assigns `pid` to it. The job only
 * counts when a query reports at least one process in it, so a silent failure
 * never looks like ownership.
 */
export const contain: Contain = (pid) => {
  const api = kernel32();
  if (api === null || pid === undefined || pid <= 0) return undefined;
  const handle = api.CreateJobObjectW(null, null);
  if (!handle) return undefined;
  const limits = new DataView(new ArrayBuffer(EXTENDED_LIMIT_BYTES));
  limits.setUint32(LIMIT_FLAGS_OFFSET, LIMIT_KILL_ON_JOB_CLOSE, true);
  if (!api.SetInformationJobObject(handle, EXTENDED_LIMIT_INFORMATION, limits.buffer, EXTENDED_LIMIT_BYTES)) {
    api.CloseHandle(handle);
    return undefined;
  }
  const processHandle = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
  if (!processHandle) {
    api.CloseHandle(handle);
    return undefined;
  }
  let assigned = false;
  try {
    assigned = api.AssignProcessToJobObject(handle, processHandle) !== 0;
  } finally {
    api.CloseHandle(processHandle);
  }
  if (!assigned) {
    api.CloseHandle(handle);
    return undefined;
  }
  let closed = false;
  const job: Job = {
    active() {
      if (closed) return 0;
      const counters = new DataView(new ArrayBuffer(BASIC_ACCOUNTING_BYTES));
      const ok = api.QueryInformationJobObject(handle, BASIC_ACCOUNTING_INFORMATION, counters.buffer, BASIC_ACCOUNTING_BYTES, null);
      if (!ok) return undefined;
      return counters.getUint32(ACTIVE_PROCESSES_OFFSET, true);
    },
    terminate() {
      if (closed) return;
      api.TerminateJobObject(handle, 1);
    },
    close() {
      if (closed) return;
      closed = true;
      api.CloseHandle(handle);
    },
  };
  if ((job.active() ?? 0) < 1) {
    job.close();
    return undefined;
  }
  return job;
};

/**
 * The weak form: `taskkill /T /F` ends the process and the descendants it can
 * still reach through parent links. Best effort, bounded, never throws.
 */
export function taskkillTree(pid: number | undefined): void {
  if (!pid || pid <= 0 || process.platform !== "win32") return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
  } catch {
    // Already gone, or taskkill is unavailable: the root kill still runs.
  }
}
