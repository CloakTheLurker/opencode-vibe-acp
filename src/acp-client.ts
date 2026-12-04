import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { contain as containInJob, taskkillTree, type Contain, type Job } from "./containment.ts";

import {
  AGENT_METHODS,
  EXTENSION_METHODS,
  type AcpInitializeResult,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptBlock,
  type AcpPromptResult,
  type AcpSessionNewResult,
  type AcpSessionUpdate,
  type JsonRpcId,
} from "./protocol.ts";

/** A JSON-RPC error returned by the agent, or a transport failure. */
export class AcpError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    this.data = data;
  }
}

export class AcpTimeoutError extends AcpError {
  readonly method: string;
  /** True when the deadline was "no update for N", not an absolute budget. */
  readonly silent: boolean;

  constructor(method: string, timeoutMs: number, silent = false) {
    super(
      silent
        ? `${method} stalled: no update from the agent for ${formatDuration(timeoutMs)}`
        : `${method} did not answer within ${formatDuration(timeoutMs)}`,
    );
    this.name = "AcpTimeoutError";
    this.method = method;
    this.silent = silent;
  }
}

export class AcpAbortError extends AcpError {
  constructor(method: string) {
    super(`${method} cancelled`);
    this.name = "AcpAbortError";
  }
}

/** A frame larger than this is a bug or a runaway agent, not real traffic. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;
/** Control requests (initialize, session/new, set_config_option) are fast; 30s is generous. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** How long an aborted prompt waits for the agent to acknowledge the cancel. */
const DEFAULT_ABORT_GRACE_MS = 5_000;
/** How long dispose waits between SIGTERM and SIGKILL. */
const TERMINATE_GRACE_MS = 2_500;
/**
 * The one budget a teardown shares between its kills and the proof that the tree
 * is gone: a child that has not reported its exit by the end of it is a teardown
 * failure, not a wait that may keep growing.
 */
const TEARDOWN_BUDGET_MS = 10_000;

/** Command to spawn. A blank override means "not set", not "spawn nothing". */
export function resolveCommand(command?: string): string {
  return command?.trim() || "vibe-acp";
}

export type PermissionHandler = (
  request: AcpPermissionRequest,
) => AcpPermissionOutcome | Promise<AcpPermissionOutcome>;

export interface AcpClientOptions {
  /** Binary to run. Defaults to `vibe-acp`. */
  command?: string;
  args?: string[];
  /** Working directory the agent process is spawned in (and sessions default to). */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Per-request timeout when a caller does not pass one. 0 disables. */
  requestTimeoutMs?: number;
  /** How long an aborted request waits for the agent to acknowledge the cancel. */
  abortGraceMs?: number;
  /**
   * The one budget the teardown shares between its kills and the proof that the
   * tree is gone. Defaults to {@link TEARDOWN_BUDGET_MS}; a test may lower it to
   * exercise the path where the tree cannot be confirmed gone within the budget.
   */
  teardownMs?: number;
  /**
   * Spawn the agent in its own process group and detach it from our event loop.
   * A warm pool process must outlive idle periods and a server shutdown; teardown
   * is a group kill, so a crashed server cannot orphan the agent.
   */
  detached?: boolean;
  /**
   * A seam for the teardown tests: when set, the child's exit is withheld until
   * the callback releases it. That simulates a teardown whose tree cannot be
   * confirmed gone within the budget — the state the reference reaches through its
   * Windows Job Object reporting "still running" — on POSIX, where a SIGKILL'd
   * root always reports its exit in time and the path would otherwise be
   * unreachable. Production never sets it.
   */
  holdChildExit?: (release: () => void) => void;
  /**
   * Windows only: how the child's tree is contained. Absent uses a Job Object
   * (`containment.ts`); `null` forces the `taskkill /T` fallback. Tests set it.
   */
  contain?: Contain | null;
  onSessionUpdate?: (sessionId: string, update: AcpSessionUpdate) => void;
  onPermissionRequest?: PermissionHandler;
  onStderr?: (chunk: string) => void;
  /** Called once, on the agent process's exit (or spawn failure). */
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  silenceTimer?: NodeJS.Timeout;
  /** The "no update for N" budget, so a data event can restart the window. */
  silenceBudgetMs?: number;
  /**
   * The absolute deadline's remaining budget. While the request's session has
   * a permission ask pending, the absolute timer is paused (the agent is
   * waiting on the user, not hung); `deadlineMs` keeps the budget honest so
   * the time spent waiting is not charged to it.
   */
  deadlineMs?: number;
  /** When the current absolute timer was armed, so the pause can charge the elapsed slice. */
  timerStartedAt?: number;
  abortGraceTimer?: NodeJS.Timeout;
  cleanup?: () => void;
  /** The ACP session this request belongs to; scopes the silence pause. */
  sessionId?: string;
}
interface RequestOptions {
  signal?: AbortSignal;
  /** Absolute deadline. 0 disables it. */
  timeoutMs?: number;
  /**
   * "No update for N" deadline: any frame from the agent resets it. A prompt
   * must not wait out a full turn budget on a hung agent — silence is the
   * failure that is actually observable mid-turn.
   */
  silenceMs?: number;
  /** Notification sent to the agent when `signal` aborts (e.g. session/cancel). */
  cancelMethod?: string;
  cancelParams?: Record<string, unknown>;
  /** The session this request belongs to (scopes the permission-ask silence pause). */
  sessionId?: string;
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m${rest}s` : `${minutes}m`;
}

function keepTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(text.length - limit);
}

/**
 * Kill a process group (POSIX) or the process itself, swallowing "already gone".
 * A crashed OpenCode server must not be able to leak `vibe-acp` children, so the
 * group is the unit of teardown on platforms that support it.
 */
export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Group gone (already exited, or never formed): fall through to the
      // single process.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already dead.
  }
}

/**
 * Newline-delimited JSON-RPC 2.0 client for one ACP agent on stdio.
 *
 * One instance owns one agent process. Every request settles exactly once:
 * on response, on timeout, on silence, on abort (after a grace window), on
 * agent exit, or on dispose. Nothing here retries; callers decide what a
 * failure means.
 */
export class AcpClient {
  private readonly options: Required<
    Pick<
      AcpClientOptions,
      "command" | "args" | "cwd" | "requestTimeoutMs" | "abortGraceMs" | "detached" | "teardownMs"
    >
  > &
    Omit<AcpClientOptions, "command" | "args" | "cwd" | "requestTimeoutMs" | "abortGraceMs" | "detached" | "teardownMs">;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly exitPromise: Promise<void>;
  private buffer = "";
  private stderrTail = "";
  private nextId = 1;
  private settled = false;
  private disposed = false;
  /** Windows: the Job Object that holds this child's whole tree, when one could be made. */
  private job?: Job;
  private exited = false;
  /** The one teardown of this child; a re-entrant dispose or close joins it. */
  private teardown?: Promise<void>;
  /**
   * How many permission asks per ACP session are being decided right now.
   * While one is, that session's agent turn is quiet by definition (waiting
   * for the user in the host UI), so its silence window must not count that
   * as a hang. Keyed by session on purpose: one shared process serves several
   * sessions, and a user who walks away from one prompt must not pause the
   * hang detector of the other turns running on the same process.
   */
  private readonly permissionAsksBySession = new Map<string, number>();

  constructor(options: AcpClientOptions) {
    this.options = {
      ...options,
      command: resolveCommand(options.command),
      args: options.args ?? [],
      cwd: options.cwd,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      abortGraceMs: options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS,
      detached: options.detached ?? false,
      teardownMs: options.teardownMs ?? TEARDOWN_BUDGET_MS,
    };

    // Vibe's credential stack prefers an ambient MISTRAL_API_KEY over the stored
    // Vibe sign-in, which would move a turn onto the API allowance. The scrub is
    // by name only — what the child then selects is the gate's to judge, never a
    // guarantee. The value is never copied anywhere.
    const baseEnv = this.options.env ?? process.env;
    const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
    delete childEnv.MISTRAL_API_KEY;
    this.child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: this.options.detached && process.platform !== "win32",
      windowsHide: true,
    });
    // Windows has no process groups: the tree goes into a Job Object right after
    // the spawn, before the first stdin byte, so everything the child starts is in it.
    if (process.platform === "win32" && this.options.contain !== null) {
      try {
        this.job = (this.options.contain ?? containInJob)(this.child.pid);
      } catch {
        this.job = undefined;
      }
    }

    // Keep the agent process ref'd: dispose() must be able to wait for the
    // exit to complete teardown deterministically. The OpenCode server is the
    // long-lived process anyway; a crashed server's orphans are reaped by the
    // pid-registry sweep at the next startup. (An unref'd child here would let
    // a plain `node` host exit before dispose finishes, leaving the kill half
    // done.)

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = keepTail(this.stderrTail + chunk, STDERR_TAIL_BYTES);
      this.options.onStderr?.(chunk);
    });

    this.exitPromise = new Promise<void>((resolve) => {
      this.child.once("error", (error: Error) => {
        this.exited = true;
        this.settleAll(
          new AcpError(`could not start "${this.options.command}": ${error.message}`),
        );
        this.options.onExit?.(null, null);
        resolve();
      });
      // A self-inflicted exit (we ended stdin during dispose) is a plugin
      // teardown, not an agent bug: say so, because "retry the call" is the
      // actionable part.
      const reportExit = (code: number | null, signal: NodeJS.Signals | null) => {
        this.exited = true;
        this.settleAll(
          this.disposed
            ? new AcpError(
                "vibe-acp was shut down (idle reclaim, plugin reload, or an earlier failure); retry the call",
              )
            : new AcpError(
                `agent exited before answering (code ${code ?? "null"}, signal ${signal ?? "none"})` +
                  this.describeStderr(),
              ),
        );
        this.options.onExit?.(code, signal);
        resolve();
      };
      if (this.options.holdChildExit) {
        // The teardown seam: the exit is withheld until the holder releases it, so
        // the one teardown that cannot be confirmed gone within its budget can be
        // reached on POSIX, where a SIGKILL'd root would otherwise report its exit
        // in time.
        this.child.once("exit", (code, signal) =>
          this.options.holdChildExit?.(() => reportExit(code, signal)),
        );
      } else {
        this.child.once("exit", (code, signal) => reportExit(code, signal));
      }
    });
  }

  /** The spawned process id, for teardown bookkeeping. */
  get pid(): number | undefined {
    return this.child.pid;
  }

  /** True once the process has exited (or spawn failed). */
  get isExited(): boolean {
    return this.exited;
  }

  /** Errors from the last stderr burst, appended to transport failures. */
  private describeStderr(): string {
    const tail = this.stderrTail.trim();
    return tail ? `: ${keepTail(tail, 600)}` : "";
  }

  /** Current stderr tail, for diagnostics after a failure. */
  getStderr(): string {
    return this.stderrTail;
  }

  async initialize(
    clientInfo: { name: string; title?: string; version: string },
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpInitializeResult> {
    return this.request<AcpInitializeResult>(
      AGENT_METHODS.initialize,
      {
        protocolVersion: 1,
        // No capabilities at all: Vibe 3.2.1 delegates nothing even when `fs` and
        // `terminal` are advertised (verified live),
        // so an empty object is both accurate and the safest answer.
        clientCapabilities: {},
        clientInfo,
      },
      options,
    );
  }

  async newSession(
    cwd: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
    mcpServers: ReadonlyArray<unknown> = [],
  ): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>(
      AGENT_METHODS.newSession,
      { cwd, mcpServers: [...mcpServers] },
      options,
    );
  }

  /**
   * Vibe's whoami extension reads (`_identity/read` / `_account/read`),
   * session-scoped. The account answer is the input of the allowance gate:
   * `status`, `plan.kind`/`plan.title`, `apiKey.scope`, `budget.paygEnabled`
   * (camelCase on the wire — Vibe dumps its models with `by_alias=True`).
   */
  async readIdentity(sessionId: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(EXTENSION_METHODS.readIdentity, { sessionId }, options);
  }

  async readAccount(sessionId: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(EXTENSION_METHODS.readAccount, { sessionId }, options);
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpSessionNewResult["configOptions"] | undefined> {
    const result = await this.request<{ configOptions?: AcpSessionNewResult["configOptions"] }>(
      AGENT_METHODS.setConfigOption,
      // `type` describes the value's shape, not the option kind: ACP defines
      // "boolean" and "id" (id is the default for string values).
      { sessionId, configId, value, type: typeof value === "boolean" ? "boolean" : "id" },
      options,
    );
    return result?.configOptions;
  }

  /**
   * Open a Vibe session and resume its history: the agent replays the saved
   * conversation as `session/update` notifications and answers with its
   * `configOptions` once the replay is done. Long: a big history streams in
   * full, so the default budget is generous and callers may raise it.
   */
  async loadSession(
    sessionId: string,
    cwd: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
    mcpServers: ReadonlyArray<unknown> = [],
  ): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>(
      AGENT_METHODS.loadSession,
      { sessionId, cwd, mcpServers: [...mcpServers] },
      { ...options, timeoutMs: options.timeoutMs ?? 120_000 },
    );
  }

  /**
   * Send one prompt and wait for the turn to finish. An abort sends
   * `session/cancel` and gives the agent `abortGraceMs` to stop cleanly; if it
   * answers with `stopReason: cancelled` the caller sees a normal result.
   * The block array is the provider surface: text plus, when the runtime and
   * the model both accept images, inline base64 image blocks.
   */
  async prompt(
    sessionId: string,
    text: string,
    options: { signal?: AbortSignal; timeoutMs?: number; silenceMs?: number } = {},
  ): Promise<AcpPromptResult> {
    return this.promptBlocks(sessionId, [{ type: "text", text }], options);
  }

  async promptBlocks(
    sessionId: string,
    blocks: AcpPromptBlock[],
    options: { signal?: AbortSignal; timeoutMs?: number; silenceMs?: number } = {},
  ): Promise<AcpPromptResult> {
    return this.request<AcpPromptResult>(
      AGENT_METHODS.prompt,
      { sessionId, prompt: blocks },
      {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        silenceMs: options.silenceMs,
        cancelMethod: AGENT_METHODS.cancel,
        cancelParams: { sessionId },
        sessionId,
      },
    );
  }

  async closeSession(sessionId: string): Promise<void> {
    // Best effort and short: teardown must not wait on an agent that is already
    // wedged, since dispose() can kill it.
    await this.request<unknown>(AGENT_METHODS.closeSession, { sessionId }, { timeoutMs: 5_000 });
  }

  /**
   * Tell the agent to stop the current turn, best effort. Used when a prompt
   * has already settled (timeout, silence) but the agent may still be running
   * the model, so it does not keep spending tokens after the client gave up.
   */
  cancel(sessionId: string): void {
    try {
      this.send({ jsonrpc: "2.0", method: AGENT_METHODS.cancel, params: { sessionId } });
    } catch {
      // Connection is gone; the pending prompt already failed.
    }
  }

  async request<T>(method: string, params: unknown, options: RequestOptions = {}): Promise<T> {
    if (this.settled) {
      throw new AcpError(`cannot send ${method}: connection is closed`);
    }
    if (options.signal?.aborted) {
      throw new AcpAbortError(method);
    }

    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        sessionId: options.sessionId,
      };

      const settle = (fn: () => void) => {
        this.clearPending(id, pending);
        fn();
      };

      // The deadline is the turn budget, not a measure of the agent: while the
      // session's user is deciding a permission ask, the agent is waiting, not
      // hung, so the budget pauses with the silence window. (For a prompt the
      // ask deadline is the same 15 minutes as the default budget — a slow-
      // considered approval must not eat the whole turn.)
      if (timeoutMs > 0) {
        pending.deadlineMs = timeoutMs;
        const asks = options.sessionId ? this.permissionAsksBySession.get(options.sessionId) : 0;
        if (!asks) this.armAbsolute(id, pending);
      }

      if (options.silenceMs && options.silenceMs > 0) {
        pending.silenceBudgetMs = options.silenceMs;
        // Armed while the session is already paused for a permission ask: do
        // not start a live window. The ask's settle re-arms it from "now"; a
        // full window running here would die while the user is still deciding.
        const asks = options.sessionId ? this.permissionAsksBySession.get(options.sessionId) : 0;
        if (!asks) this.armSilence(id, pending);
      }

      if (options.signal) {
        const onAbort = () => {
          if (!options.cancelMethod) {
            settle(() => reject(new AcpAbortError(method)));
            return;
          }
          // After cancellation starts, only the grace window should settle
          // this request: the absolute deadline and the silence timer can no
          // longer win the race, or a cancel would be reported as a hang.
          // Both budgets are dropped too, so a permission ask that settles
          // during the grace cannot re-arm either window.
          if (pending.timer) clearTimeout(pending.timer);
          pending.timer = undefined;
          pending.timerStartedAt = undefined;
          pending.deadlineMs = undefined;
          if (pending.silenceTimer) clearTimeout(pending.silenceTimer);
          pending.silenceTimer = undefined;
          pending.silenceBudgetMs = undefined;
          try {
            this.send({
              jsonrpc: "2.0",
              method: options.cancelMethod,
              params: options.cancelParams,
            });
          } catch (error) {
            settle(() => reject(error as Error));
            return;
          }
          pending.abortGraceTimer = setTimeout(() => {
            settle(() => reject(new AcpAbortError(method)));
          }, this.options.abortGraceMs);
          pending.abortGraceTimer.unref?.();
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanup = () => options.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, pending);
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        settle(() => reject(error as Error));
      }
    });
  }

  /**
   * Kill the child's whole process group now, without the stdin grace. Used when a
   * cancel leaves the child unsettled, or a foreign member in its group.
   */
  terminate(): void {
    this.killTree("SIGKILL");
  }

  /** Whether this child's tree is held in a Windows Job Object. */
  get contained(): boolean {
    return this.job !== undefined;
  }

  /**
   * Ends the child's tree: the process group on POSIX; on Windows the Job Object,
   * or `taskkill /T` when there is none. The root is signalled in every case.
   */
  private killTree(signal: NodeJS.Signals): void {
    if (process.platform === "win32") {
      if (this.job) this.job.terminate();
      else if (signal === "SIGKILL") taskkillTree(this.child.pid);
    }
    killGroup(this.child.pid, signal);
  }

  /**
   * Close the connection and the child's whole tree, and report whether it was
   * confirmed gone. The confirmation is the positive teardown the provider's
   * retirement requires: `dispose` signals the group (which is what kills the
   * descendants the root may have left running) and waits, within a shared budget,
   * for the exit that proves it. A tree whose root has not reported its exit by
   * the end of that budget is a teardown failure the caller keeps rather than
   * assuming the tree is empty. A re-entrant call joins the teardown already in
   * flight, so an unconfirmed one is a bounded failure, never a wait that keeps
   * growing.
   */
  async close(): Promise<{ confirmed: boolean; note?: string }> {
    await this.dispose();
    if (!this.isExited) {
      return {
        confirmed: false,
        note: "the process did not report its exit within the teardown budget",
      };
    }
    const job = this.job;
    if (!job) return { confirmed: true };
    // Windows: the root's exit is not the tree. The job must be empty; until it
    // is, the handle stays open, so kill-on-close still covers what is left.
    const until = Date.now() + this.options.teardownMs;
    for (;;) {
      const active = job.active();
      if (active === 0) {
        job.close();
        this.job = undefined;
        return { confirmed: true };
      }
      if (active === undefined) return { confirmed: false, note: "the job object query failed" };
      if (Date.now() >= until) return { confirmed: false, note: `${active} process(es) still in the job object` };
      job.terminate();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Close the agent process, escalating to a group SIGTERM and then SIGKILL.
   * Idempotent and single-flight: a re-entrant call joins the teardown already
   * running instead of starting a second one, and both the escalation and the
   * final wait share one budget, so the teardown is bounded and an unconfirmed
   * one is a teardown failure rather than a wait that keeps growing.
   *
   * The root is the process that answers, but the GROUP is the unit of ownership:
   * the child is spawned detached, so its pid is its group id and `kill(-pid)`
   * reaches every descendant — including one the root left running when it exited.
   * The group is therefore signalled even when the root already exited on its own
   * during the grace window: an exit of the root alone is not a proof of the tree,
   * and a tree whose root has not reported its exit within the budget is a
   * teardown failure. This is the same contract the reference's teardown uses:
   * signal the group, wait for the exit within a shared budget, and report what
   * that wait proves.
   */
  async dispose(): Promise<void> {
    if (this.teardown) return this.teardown;
    this.teardown = this.doDispose().catch((error) => {
      // A teardown that throws is still a teardown: a re-entrant call must join
      // this outcome, not start a fresh one.
      this.teardown = undefined;
      throw error;
    });
    return this.teardown;
  }

  private async doDispose(): Promise<void> {
    this.disposed = true;
    const startedAt = Date.now();

    try {
      this.child.stdin.end();
    } catch {
      // The pipe may already be gone; the exit path below still applies.
    }

    // The stdin grace: a well-behaved runtime exits on EOF. A root that exits here
    // still leaves its group to be signalled below — the exit is not the proof.
    await this.waitForExit(Math.min(TERMINATE_GRACE_MS, this.budgetLeft(startedAt)));

    if (!this.isExited) {
      this.killTree("SIGTERM");
      await this.waitForExit(this.budgetLeft(startedAt));
    }

    if (!this.isExited) {
      this.killTree("SIGKILL");
      await this.waitForExit(this.budgetLeft(startedAt));
    }

    // The group kill is sent in every case, not only when the root resisted the
    // grace: it is the containment that reaches a descendant the root left
    // running. When the group is already empty (the root was its only member)
    // the signal is a no-op and the exit is the confirmation; otherwise the kill
    // is what makes the exit happen, and the wait below is what proves it.
    this.killTree("SIGKILL");
    const gone = await this.waitForExit(this.budgetLeft(startedAt));
    this.settleAll(
      gone
        ? new AcpError(
            "vibe-acp was shut down (idle reclaim, plugin reload, or an earlier failure); retry the call",
          )
        : new AcpError(
            "vibe-acp's tree could not be confirmed gone within the teardown budget; the child was not reaped, retry the call",
          ),
    );
  }

  /** The teardown's remaining budget: the budget minus what it has already spent. */
  private budgetLeft(startedAt: number): number {
    return Math.max(0, this.options.teardownMs - (Date.now() - startedAt));
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([this.exitPromise.then(() => true), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private send(message: Record<string, unknown>): void {
    if (this.settled || this.disposed) {
      throw new AcpError(`cannot send ${String(message.method ?? "response")}: connection is closed`);
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      throw new AcpError(`write to agent failed: ${(error as Error).message}`);
    }
  }

  private onData(chunk: string): void {
    // Cap BEFORE appending: a single JSON line never contains a newline, so
    // it is never sliced out — checking the residual afterwards would let one
    // runaway line grow the buffer without bound.
    if (this.buffer.length + chunk.length > MAX_FRAME_BYTES) {
      this.buffer = "";
      // Terminal: dispose settles every pending request and kills the
      // process, so the agent cannot keep streaming into a fresh buffer and
      // trip this again in a fail-loop.
      void this.dispose();
      return;
    }

    // Any bytes from the agent are life: restart the silence window of every
    // in-flight request that has one, so a long but chatty turn never looks
    // like a hang. While that session has a permission ask pending the agent
    // is quiet by design (the user is deciding in the host UI), so the window
    // is paused — for that session only, so a stuck ask cannot blind the
    // watchdog of a sibling turn on the same process.
    for (const [id, pending] of this.pending) {
      if (pending.silenceBudgetMs) {
        const asks = pending.sessionId ? this.permissionAsksBySession.get(pending.sessionId) : 0;
        if (!asks) this.armSilence(id, pending);
      }
    }

    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim()) this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  /** (Re)start one request's "no update for N" window. */
  private armSilence(id: JsonRpcId, pending: PendingRequest): void {
    if (pending.silenceTimer) clearTimeout(pending.silenceTimer);
    pending.silenceTimer = setTimeout(() => {
      this.clearPending(id, pending);
      pending.reject(new AcpTimeoutError(pending.method, pending.silenceBudgetMs!, true));
    }, pending.silenceBudgetMs);
    pending.silenceTimer.unref?.();
  }

  /** (Re)start one request's absolute deadline from its remaining budget. */
  private armAbsolute(id: JsonRpcId, pending: PendingRequest): void {
    const remaining = Math.max(1_000, pending.deadlineMs ?? 0);
    pending.deadlineMs = remaining;
    pending.timerStartedAt = Date.now();
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      this.clearPending(id, pending);
      pending.reject(new AcpTimeoutError(pending.method, remaining));
    }, remaining);
    pending.timer.unref?.();
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Agents occasionally print diagnostics on stdout. Ignore unusable lines
      // rather than failing a turn over them.
      return;
    }
    if (!message || typeof message !== "object") return;

    const hasId = "id" in message && message.id !== null && message.id !== undefined;
    const method = typeof message.method === "string" ? message.method : undefined;

    if (method && hasId) {
      // Deferred to the next CHECK phase (a macrotask), not a microtask: the
      // frames of one pipe read are processed in order, and a response frame
      // settles the run's prompt. The run's resume — the promise chains back
      // through the async `request` and `prompt` wrappers and then into the
      // run's `finally` that unregisters the session — is a microtask chain
      // that is several hops deep, so a single microtask of deferral would
      // still run BEFORE it. A macrotask runs only after the whole microtask
      // queue has drained, so a permission request packed in the SAME read is
      // handled after the run has unregistered, and is answered "cancelled"
      // instead of opening a host prompt for a run that is already done.
      const id = message.id as JsonRpcId;
      const method2 = method;
      const params = message.params;
      setImmediate(() => {
        void this.onIncomingRequest(id, method2, params);
      });
      return;
    }
    if (method) {
      this.onNotification(method, message.params);
      return;
    }
    if (hasId) {
      this.onResponse(message.id as JsonRpcId, message);
    }
  }

  private onResponse(id: JsonRpcId, message: Record<string, unknown>): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.clearPending(id, pending);

    const error = message.error as { code?: number; message?: string; data?: unknown } | undefined;
    if (error) {
      pending.reject(new AcpError(error.message ?? `${pending.method} failed`, error.code, error.data));
      return;
    }
    pending.resolve(message.result);
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    const payload = params as { sessionId?: string; update?: AcpSessionUpdate } | undefined;
    if (!payload?.sessionId || !payload.update) return;
    this.options.onSessionUpdate?.(payload.sessionId, payload.update);
  }

  private async onIncomingRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (method !== "session/request_permission") {
      // Elicitation, client fs, terminal, MCP: none advertised, so a
      // well-behaved agent never asks. Refusing keeps a misbehaving one from
      // borrowing this client's authority.
      this.respondError(id, -32601, `${method} is not supported by this client`);
      return;
    }

    let outcome: AcpPermissionOutcome = { outcome: "cancelled" };
    const request = params as AcpPermissionRequest;
    // ACP makes sessionId required (vibe-acp always sends it). A request
    // without one is off-spec: answer an error and do NOT touch the pause
    // counters or timers — with no session to key them on, a sessionless ask
    // could pause every window, never be counted, and re-arm siblings'
    // windows mid-decision when it settles.
    if (!request.sessionId) {
      this.respondError(id, -32602, "session/request_permission without a sessionId");
      return;
    }
    // Pause the silence window of the asking session for the duration of the
    // ask: the agent is quiet by definition for that session while the user
    // decides in the host UI, so that silence must not read as a hang. The
    // absolute budget pauses with it (the agent is waiting on the user, not
    // hung) — see `deadlineMs`. Only that session's windows are touched — the
    // process may be actively running sibling turns whose watchdogs must keep
    // working. The budgets are kept so both windows restart from "now" when
    // the ask settles.
    const asks = this.permissionAsksBySession.get(request.sessionId) ?? 0;
    this.permissionAsksBySession.set(request.sessionId, asks + 1);
    if (asks === 0) {
      for (const [id, pending] of this.pending) {
        if (pending.sessionId !== request.sessionId) continue;
        if (pending.silenceTimer) {
          clearTimeout(pending.silenceTimer);
          pending.silenceTimer = undefined;
        }
        if (pending.timer) {
          // The remaining budget, so the wait is not charged to the turn.
          pending.deadlineMs = Math.max(
            1_000,
            (pending.deadlineMs ?? 0) - (Date.now() - (pending.timerStartedAt ?? Date.now())),
          );
          pending.timerStartedAt = undefined;
          clearTimeout(pending.timer);
          pending.timer = undefined;
        }
      }
    }
    try {
      outcome = (await this.options.onPermissionRequest?.(request)) ?? outcome;
    } catch {
      // A failing policy must cancel, never hang the agent.
      outcome = { outcome: "cancelled" };
    } finally {
      const now = (this.permissionAsksBySession.get(request.sessionId) ?? 1) - 1;
      if (now <= 0) {
        this.permissionAsksBySession.delete(request.sessionId);
        // The session's LAST ask is decided: restart its silence window and
        // absolute deadline from now, so the time the user spent deciding
        // does not count against the agent, but a real hang after the answer
        // is still caught. While another ask of the session is still pending
        // the windows stay paused; that ask's settle re-arms them.
        for (const [id, pending] of this.pending) {
          if (pending.sessionId !== request.sessionId) continue;
          if (pending.silenceBudgetMs) this.armSilence(id, pending);
          if (pending.deadlineMs) this.armAbsolute(id, pending);
        }
      } else {
        this.permissionAsksBySession.set(request.sessionId, now);
      }
    }
    this.respond(id, { outcome });
  }

  private respond(id: JsonRpcId, result: unknown): void {
    try {
      this.send({ jsonrpc: "2.0", id, result });
    } catch {
      // The connection is already gone; the pending request handles the error.
    }
  }

  private respondError(id: JsonRpcId, code: number, message: string): void {
    try {
      this.send({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {
      // Same as respond().
    }
  }

  private clearPending(id: JsonRpcId, pending: PendingRequest): void {
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.silenceTimer) clearTimeout(pending.silenceTimer);
    if (pending.abortGraceTimer) clearTimeout(pending.abortGraceTimer);
    pending.cleanup?.();
    pending.timer = undefined;
    pending.silenceTimer = undefined;
    pending.abortGraceTimer = undefined;
    pending.deadlineMs = undefined;
    pending.timerStartedAt = undefined;
    pending.cleanup = undefined;
  }

  private settleAll(error: Error): void {
    if (this.settled) return;
    this.settled = true;
    const entries = [...this.pending.entries()];
    for (const [id, pending] of entries) {
      this.clearPending(id, pending);
      pending.reject(error);
    }
  }
}
