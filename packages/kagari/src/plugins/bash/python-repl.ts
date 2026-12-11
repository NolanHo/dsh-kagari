/**
 * Persistent per-session Python 3 REPL worker manager for `kagari-bash`.
 *
 * Maintains at most one live Python 3 subprocess per session key, communicating
 * over newline-delimited JSON on a duplicated protocol fd so rogue writes to
 * fd 1 never corrupt framing. Each worker leads its own POSIX process group so
 * timeout/reset/dispose teardown reaps background grandchildren cleanly.
 * @module plugins/bash/python-repl
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { judgeInlineCode } from "dsh-shell-policy";
import { type BashForegroundResult, FOREGROUND_BUDGET_MS } from "./bash-types.ts";
import type { PythonReplConfig } from "./interpreters.ts";

/** Default idle worker TTL (10 minutes). */
export const DEFAULT_PYTHON_REPL_IDLE_TTL_MS = 10 * 60 * 1000;
/** Default maximum captured characters per stream (stdout / stderr) per call. */
export const DEFAULT_PYTHON_REPL_MAX_OUTPUT_CHARS = 256 * 1024;
/** Default grace window after SIGINT before escalating to SIGKILL. */
export const DEFAULT_PYTHON_REPL_INTERRUPT_GRACE_MS = 500;
/** Maximum buffered stderr diagnostic bytes from the worker outside JSON frames. */
const MAX_WORKER_STDERR_BYTES = 16 * 1024;

/**
 * Embedded zero-dependency Python 3 JSON-lines runner.
 *
 * - Duplicates fd 1 for framed JSON replies and redirects fd 1 -> fd 2 so
 *   direct OS-level writes cannot corrupt protocol framing.
 * - Keeps SIGINT ignored outside user code execution (`SIG_IGN`) and enables
 *   `default_int_handler` strictly around `ast.parse`/`exec`/`eval`, so a
 *   timeout interrupt can never crash `readline`, `json.loads`, or reply I/O.
 * - Bounds `stdout`, `stderr`, and `error` strings inside Python.
 */
const PYTHON_REPL_SCRIPT = [
  "import ast, json, os, signal, sys, traceback",
  "signal.signal(signal.SIGINT, signal.SIG_IGN)",
  "_max_chars = int(sys.argv[1]) if len(sys.argv) > 1 else 262144",
  "_MAX_ERROR_CHARS = 4096",
  "_proto_fd = os.dup(1)",
  "os.dup2(2, 1)",
  '_proto_out = os.fdopen(_proto_fd, "w", buffering=1, encoding="utf-8", errors="replace")',
  "class _BoundedWriter:",
  "    def __init__(self, limit):",
  "        self._limit = limit",
  "        self._parts = []",
  "        self._len = 0",
  "        self.truncated = False",
  "    def write(self, s):",
  "        if not isinstance(s, str):",
  "            s = str(s)",
  "        if not s:",
  "            return 0",
  "        rem = self._limit - self._len",
  "        if rem <= 0:",
  "            self.truncated = True",
  "            return len(s)",
  "        if len(s) > rem:",
  "            self._parts.append(s[:rem])",
  "            self._len += rem",
  "            self.truncated = True",
  "        else:",
  "            self._parts.append(s)",
  "            self._len += len(s)",
  "        return len(s)",
  "    def flush(self):",
  "        pass",
  "    def isatty(self):",
  "        return False",
  "    def getvalue(self):",
  '        return "".join(self._parts)',
  "def _safe_cwd(fallback):",
  "    try:",
  "        return os.getcwd()",
  "    except OSError:",
  '        return fallback if isinstance(fallback, str) else ""',
  '_ns = {"__name__": "__main__", "__builtins__": __builtins__}',
  "while True:",
  "    _raw_line = sys.stdin.readline()",
  "    if not _raw_line:",
  "        break",
  "    _raw_line = _raw_line.strip()",
  "    if not _raw_line:",
  "        continue",
  "    _req = json.loads(_raw_line)",
  '    _rid = _req.get("id", "")',
  '    _code = _req.get("code", "")',
  '    _req_cwd = _req.get("cwd")',
  '    _req_args = _req.get("args")',
  '    _req_env = _req.get("env")',
  "    if isinstance(_req_env, dict):",
  "        for _ek, _ev in _req_env.items():",
  "            if not isinstance(_ek, str):",
  "                continue",
  "            if _ev is None:",
  "                os.environ.pop(_ek, None)",
  "            elif isinstance(_ev, str):",
  "                os.environ[_ek] = _ev",
  "    if isinstance(_req_cwd, str) and _req_cwd:",
  "        try:",
  '            if _safe_cwd("") != _req_cwd:',
  "                os.chdir(_req_cwd)",
  "        except OSError as _exc:",
  "            _emsg = str(_exc)[:_MAX_ERROR_CHARS]",
  '            _proto_out.write(json.dumps({"id": _rid, "ok": False, "cwd": _safe_cwd(_req_cwd), "stdout": "", "stderr": _emsg + "\\n", "stdoutTruncated": False, "stderrTruncated": False, "error": _emsg, "interrupted": False}, ensure_ascii=False) + "\\n")',
  "            _proto_out.flush()",
  "            continue",
  "    if isinstance(_req_args, type([])):",
  '        sys.argv = ["<repl>"] + [str(_a) for _a in _req_args]',
  "    else:",
  '        sys.argv = ["<repl>"]',
  "    _out = _BoundedWriter(_max_chars)",
  "    _err = _BoundedWriter(_max_chars)",
  "    _old_out, _old_err = sys.stdout, sys.stderr",
  "    _ok = True",
  "    _error = None",
  "    _interrupted = False",
  "    try:",
  "        sys.stdout = _out",
  "        sys.stderr = _err",
  "        signal.signal(signal.SIGINT, signal.default_int_handler)",
  '        _tree = ast.parse(_code, "<repl>", "exec")',
  "        if _tree.body and isinstance(_tree.body[-1], ast.Expr):",
  "            _head = ast.Module(body=_tree.body[:-1], type_ignores=[])",
  "            _tail = ast.Expression(body=_tree.body[-1].value)",
  "            if _head.body:",
  '                exec(compile(_head, "<repl>", "exec"), _ns, _ns)',
  '            _val = eval(compile(_tail, "<repl>", "eval"), _ns, _ns)',
  "            if _val is not None:",
  '                _ns["_"] = _val',
  "                _cur = _out.getvalue()",
  '                if _cur and not _cur.endswith("\\n"):',
  '                    _out.write("\\n")',
  '                _out.write(repr(_val) + "\\n")',
  "        else:",
  '            exec(compile(_tree, "<repl>", "exec"), _ns, _ns)',
  "    except KeyboardInterrupt:",
  "        _ok = False",
  "        _interrupted = True",
  '        _error = "KeyboardInterrupt"',
  '        _err.write("KeyboardInterrupt\\n")',
  "    except SystemExit as _se:",
  "        if _se.code is None or _se.code == 0:",
  "            _ok = True",
  "            _error = None",
  "        else:",
  "            _ok = False",
  '            _error = ("SystemExit(" + repr(_se.code) + ")")[:_MAX_ERROR_CHARS]',
  '            _err.write(_error + "\\n")',
  "    except BaseException:",
  "        _ok = False",
  "        _tb = traceback.format_exc()",
  "        _err.write(_tb)",
  "        _tb_lines = [_ln for _ln in _tb.strip().splitlines() if _ln.strip()]",
  '        _error = (_tb_lines[-1] if _tb_lines else "Exception")[:_MAX_ERROR_CHARS]',
  "    finally:",
  "        signal.signal(signal.SIGINT, signal.SIG_IGN)",
  "        sys.stdout = _old_out",
  "        sys.stderr = _old_err",
  '    _proto_out.write(json.dumps({"id": _rid, "ok": _ok, "cwd": _safe_cwd(_req_cwd), "stdout": _out.getvalue(), "stderr": _err.getvalue(), "stdoutTruncated": _out.truncated, "stderrTruncated": _err.truncated, "error": _error, "interrupted": _interrupted}, ensure_ascii=False) + "\\n")',
  "    _proto_out.flush()",
].join("\n");

export interface PythonReplManagerOptions extends PythonReplConfig {
  readonly interpreterWords?: readonly string[];
}

export interface PythonReplExecuteRequest {
  readonly sessionKey: string;
  readonly code: string;
  readonly cwd: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly reset?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface WorkerReply {
  readonly id: string;
  readonly ok: boolean;
  readonly cwd: string | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly error: string | null;
  readonly interrupted: boolean;
}

interface InFlightCall {
  readonly id: string;
  readonly resolve: (reply: WorkerReply) => void;
  readonly reject: (error: WorkerExitError) => void;
}

interface LivePythonWorker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pid: number | undefined;
  readonly detachedGroup: boolean;
  appliedEnv: Map<string, string>;
  alive: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  lineBuffer: string;
  stderrTail: string;
  frameOverflowMessage: string | undefined;
  inFlight: InFlightCall | undefined;
  readonly exited: Promise<void>;
}

interface ReplSessionSlot {
  worker: LivePythonWorker | undefined;
  queue: Promise<void>;
  pendingCount: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

class WorkerExitError extends Error {
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly stderrTail: string;

  constructor(
    message: string,
    exitCode: number | null,
    exitSignal: NodeJS.Signals | null,
    stderrTail: string,
  ) {
    super(message);
    this.exitCode = exitCode;
    this.exitSignal = exitSignal;
    this.stderrTail = stderrTail;
  }
}

function normalizeEnvOverlay(
  extra: Readonly<Record<string, string | undefined>> | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value === "string") map.set(key, value);
    }
  }
  return map;
}

function mergeEnv(overlay: ReadonlyMap<string, string>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of overlay) {
    merged[key] = value;
  }
  return merged;
}

function computeEnvDelta(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): Record<string, string | null> | undefined {
  const delta: Record<string, string | null> = {};
  let changed = false;
  for (const [key, value] of next) {
    if (previous.get(key) !== value) {
      delta[key] = value;
      changed = true;
    }
  }
  for (const key of previous.keys()) {
    if (!next.has(key)) {
      const inherited = process.env[key];
      delta[key] = typeof inherited === "string" ? inherited : null;
      changed = true;
    }
  }
  return changed ? delta : undefined;
}

function signalWorker(worker: LivePythonWorker, signal: NodeJS.Signals): void {
  if (worker.detachedGroup && typeof worker.pid === "number" && worker.pid > 0) {
    try {
      process.kill(-worker.pid, signal);
      return;
    } catch {
      // Group may have already exited; fall through to direct child kill.
    }
  }
  try {
    worker.child.kill(signal);
  } catch {
    // Process already exited.
  }
}

function parseWorkerReply(line: string): WorkerReply | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.id !== "string" || typeof rec.ok !== "boolean") return undefined;
  return {
    id: rec.id,
    ok: rec.ok,
    cwd: typeof rec.cwd === "string" && rec.cwd !== "" ? rec.cwd : undefined,
    stdout: typeof rec.stdout === "string" ? rec.stdout : "",
    stderr: typeof rec.stderr === "string" ? rec.stderr : "",
    stdoutTruncated: rec.stdoutTruncated === true,
    stderrTruncated: rec.stderrTruncated === true,
    error: typeof rec.error === "string" ? rec.error : null,
    interrupted: rec.interrupted === true,
  };
}

/**
 * Manages persistent per-session Python 3 REPL workers with serialized execution,
 * bounded output capture, SIGINT/SIGKILL process-group cancellation, idle TTL
 * eviction, and deterministic teardown.
 */
export class PythonReplManager {
  readonly #interpreterWords: readonly string[];
  readonly #idleTtlMs: number;
  readonly #maxOutputChars: number;
  readonly #interruptGraceMs: number;
  readonly #maxLineBytes: number;
  readonly #sessions = new Map<string, ReplSessionSlot>();
  #disposed = false;

  constructor(options: PythonReplManagerOptions = {}) {
    const words = options.interpreterWords?.filter((w) => w.trim() !== "") ?? [];
    this.#interpreterWords = words.length > 0 ? words : ["python3"];
    this.#idleTtlMs = options.idleTtlMs ?? DEFAULT_PYTHON_REPL_IDLE_TTL_MS;
    this.#maxOutputChars =
      typeof options.maxOutputChars === "number" && options.maxOutputChars > 0
        ? Math.floor(options.maxOutputChars)
        : DEFAULT_PYTHON_REPL_MAX_OUTPUT_CHARS;
    this.#interruptGraceMs =
      typeof options.interruptGraceMs === "number" && options.interruptGraceMs > 0
        ? Math.floor(options.interruptGraceMs)
        : DEFAULT_PYTHON_REPL_INTERRUPT_GRACE_MS;
    // Covers worst-case JSON escaping (\uXXXX = 6x) across both stdout and stderr plus envelope/error.
    this.#maxLineBytes = this.#maxOutputChars * 12 + 65_536;
  }

  /** Number of sessions with a currently live Python worker process. */
  activeSessionCount(): number {
    let count = 0;
    for (const slot of this.#sessions.values()) {
      if (slot.worker?.alive === true) count += 1;
    }
    return count;
  }

  /** PID of the live worker for `sessionKey`, if any. */
  getWorkerPid(sessionKey: string): number | undefined {
    const worker = this.#sessions.get(sessionKey)?.worker;
    return worker?.alive === true ? worker.pid : undefined;
  }

  /**
   * Execute one Python snippet in the persistent worker for `request.sessionKey`.
   * Calls on the same session key serialize strictly so stdout/stderr frames never interleave.
   */
  async execute(request: PythonReplExecuteRequest): Promise<BashForegroundResult> {
    if (this.#disposed) {
      throw new Error("bash: stateful Python REPL manager is disposed");
    }
    const verdict = judgeInlineCode(request.code, "python");
    if (verdict?.policy === "forbidden") {
      const error = new Error(
        `KAGARI_FORBIDDEN: matched rule "${verdict.id}": ${verdict.reason}`,
      ) as Error & { code?: string };
      error.code = "KAGARI_FORBIDDEN";
      throw error;
    }

    const timeoutMs =
      typeof request.timeoutMs === "number" && request.timeoutMs > 0
        ? request.timeoutMs
        : FOREGROUND_BUDGET_MS;

    if (request.signal?.aborted) {
      return {
        kind: "foreground",
        cwd: request.cwd,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
        timeoutMs,
        stdout: { text: "", truncated: false },
        stderr: { text: "", truncated: false },
      };
    }

    let slot = this.#sessions.get(request.sessionKey);
    if (slot === undefined) {
      slot = {
        worker: undefined,
        queue: Promise.resolve(),
        pendingCount: 0,
        idleTimer: undefined,
      };
      this.#sessions.set(request.sessionKey, slot);
    }

    slot.pendingCount += 1;
    this.#clearIdleTimer(slot);

    const previous = slot.queue;
    let releaseQueue: () => void = () => undefined;
    slot.queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await previous;
    try {
      return await this.#runSerialized(slot, request, timeoutMs);
    } finally {
      slot.pendingCount -= 1;
      releaseQueue();
      if (slot.pendingCount === 0) {
        if (!this.#disposed && slot.worker?.alive === true) {
          this.#scheduleIdleEviction(request.sessionKey, slot);
        } else if (slot.worker === undefined || !slot.worker.alive) {
          if (this.#sessions.get(request.sessionKey) === slot) {
            this.#sessions.delete(request.sessionKey);
          }
        }
      }
    }
  }

  /** Kill and remove any live worker (and its process group) for `sessionKey`. */
  async disposeSession(sessionKey: string): Promise<void> {
    const slot = this.#sessions.get(sessionKey);
    if (slot === undefined) return;
    this.#clearIdleTimer(slot);
    if (slot.worker !== undefined) {
      await this.#killWorker(slot, "SIGTERM");
    }
    if (slot.pendingCount === 0 && this.#sessions.get(sessionKey) === slot) {
      this.#sessions.delete(sessionKey);
    }
  }

  /** Alias for `disposeSession`, clearing the persistent Python namespace. */
  async resetSession(sessionKey: string): Promise<void> {
    await this.disposeSession(sessionKey);
  }

  /** Dispose all live Python workers (and process groups) and clear all idle timers. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    const entries = [...this.#sessions.entries()];
    this.#sessions.clear();
    await Promise.allSettled(
      entries.map(async ([, slot]) => {
        this.#clearIdleTimer(slot);
        if (slot.worker !== undefined) {
          await this.#killWorker(slot, "SIGKILL");
        }
      }),
    );
  }

  async #runSerialized(
    slot: ReplSessionSlot,
    request: PythonReplExecuteRequest,
    timeoutMs: number,
  ): Promise<BashForegroundResult> {
    if (this.#disposed) {
      throw new Error("bash: stateful Python REPL manager is disposed");
    }
    if (request.signal?.aborted) {
      return {
        kind: "foreground",
        cwd: request.cwd,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
        timeoutMs,
        stdout: { text: "", truncated: false },
        stderr: { text: "", truncated: false },
      };
    }

    if (request.reset === true && slot.worker !== undefined) {
      await this.#killWorker(slot, "SIGTERM");
    }

    const nextEnvOverlay = normalizeEnvOverlay(request.env);
    let envDelta: Record<string, string | null> | undefined;
    if (slot.worker === undefined || !slot.worker.alive) {
      slot.worker = this.#spawnWorker(request.cwd, nextEnvOverlay);
    } else {
      envDelta = computeEnvDelta(slot.worker.appliedEnv, nextEnvOverlay);
    }
    const worker = slot.worker;
    worker.stderrTail = "";
    worker.frameOverflowMessage = undefined;
    const callId = randomUUID();

    let timedOut = false;
    let aborted = false;
    let interruptSent = false;
    let escalatedSigkill = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const triggerInterrupt = (reason: "timeout" | "abort"): void => {
      if (reason === "timeout") timedOut = true;
      else aborted = true;
      if (!worker.alive) return;
      interruptSent = true;
      signalWorker(worker, "SIGINT");
      if (graceTimer !== undefined) return;
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (!worker.alive || worker.inFlight?.id !== callId) return;
        escalatedSigkill = true;
        signalWorker(worker, "SIGKILL");
      }, this.#interruptGraceMs);
      graceTimer.unref?.();
    };

    const onAbort = (): void => {
      triggerInterrupt("abort");
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined;
      triggerInterrupt("timeout");
    }, timeoutMs);
    timeoutTimer.unref?.();

    const replyPromise = new Promise<WorkerReply>((resolve, reject) => {
      worker.inFlight = { id: callId, resolve, reject };
    });

    const payload = JSON.stringify({
      id: callId,
      code: request.code,
      cwd: request.cwd,
      ...(request.args === undefined ? {} : { args: request.args }),
      ...(envDelta === undefined ? {} : { env: envDelta }),
    });

    try {
      worker.child.stdin.write(`${payload}\n`);
      if (envDelta !== undefined) worker.appliedEnv = nextEnvOverlay;
      const reply = await replyPromise;
      // If SIGINT was already dispatched right as the reply raced back without
      // reporting `interrupted: true`, recycle the worker before releasing the
      // session queue so Call N+1 can never observe a stale in-flight SIGINT.
      if (interruptSent && !reply.interrupted) {
        await this.#killWorker(slot, "SIGKILL");
      }
      const interrupted = reply.interrupted || timedOut || aborted;
      return {
        kind: "foreground",
        cwd: reply.cwd ?? request.cwd,
        exitCode: interrupted ? null : reply.ok ? 0 : 1,
        signal: interrupted ? "SIGINT" : null,
        timedOut,
        aborted,
        timeoutMs,
        stdout: { text: reply.stdout, truncated: reply.stdoutTruncated },
        stderr: { text: reply.stderr, truncated: reply.stderrTruncated },
      };
    } catch (error) {
      // Worker exited or was force-killed: reap any remaining process-group
      // grandchildren and clear the slot so the next call spawns cleanly.
      await this.#killWorker(slot, "SIGKILL");
      const exitErr = error instanceof WorkerExitError ? error : undefined;
      if (timedOut || aborted) {
        return {
          kind: "foreground",
          cwd: request.cwd,
          exitCode: null,
          signal: escalatedSigkill ? "SIGKILL" : (exitErr?.exitSignal ?? "SIGINT"),
          timedOut,
          aborted,
          timeoutMs,
          stdout: { text: "", truncated: false },
          stderr: {
            text:
              exitErr?.stderrTail !== undefined && exitErr.stderrTail !== ""
                ? exitErr.stderrTail
                : timedOut
                  ? `Python REPL worker killed after ${timeoutMs}ms timeout`
                  : "Python REPL call aborted",
            truncated: false,
          },
        };
      }
      const stderrText =
        exitErr?.stderrTail !== undefined && exitErr.stderrTail !== ""
          ? exitErr.stderrTail
          : error instanceof Error
            ? error.message
            : String(error);
      return {
        kind: "foreground",
        cwd: request.cwd,
        exitCode: exitErr?.exitCode ?? 1,
        signal: exitErr?.exitSignal ?? null,
        timedOut: false,
        aborted: false,
        timeoutMs,
        stdout: { text: "", truncated: false },
        stderr: { text: stderrText, truncated: false },
      };
    } finally {
      if (worker.inFlight?.id === callId) worker.inFlight = undefined;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      request.signal?.removeEventListener("abort", onAbort);
    }
  }

  #spawnWorker(cwd: string, envOverlay: ReadonlyMap<string, string>): LivePythonWorker {
    const [cmd, ...prefixArgs] = this.#interpreterWords;
    if (cmd === undefined) {
      throw new Error("bash: no Python interpreter configured for stateful REPL");
    }
    const detachedGroup = process.platform !== "win32";
    const child = spawn(
      cmd,
      [...prefixArgs, "-u", "-c", PYTHON_REPL_SCRIPT, String(this.#maxOutputChars)],
      {
        cwd,
        env: mergeEnv(envOverlay),
        stdio: ["pipe", "pipe", "pipe"],
        detached: detachedGroup,
      },
    );

    let resolveExit: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const worker: LivePythonWorker = {
      child,
      pid: child.pid,
      detachedGroup,
      appliedEnv: new Map(envOverlay),
      alive: true,
      exitCode: null,
      exitSignal: null,
      lineBuffer: "",
      stderrTail: "",
      frameOverflowMessage: undefined,
      inFlight: undefined,
      exited,
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const handleStdoutChunk = (chunk: string): void => {
      worker.lineBuffer += chunk;
      if (worker.lineBuffer.length > this.#maxLineBytes) {
        worker.lineBuffer = "";
        worker.frameOverflowMessage = `Python REPL response frame exceeded maximum buffer (${this.#maxLineBytes} bytes); worker terminated`;
        signalWorker(worker, "SIGKILL");
        return;
      }
      let newlineIdx = worker.lineBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = worker.lineBuffer.slice(0, newlineIdx).trim();
        worker.lineBuffer = worker.lineBuffer.slice(newlineIdx + 1);
        newlineIdx = worker.lineBuffer.indexOf("\n");
        if (line === "") continue;
        const reply = parseWorkerReply(line);
        if (reply !== undefined && worker.inFlight?.id === reply.id) {
          const pending = worker.inFlight;
          worker.inFlight = undefined;
          pending.resolve(reply);
        }
      }
    };

    const handleStderrChunk = (chunk: string): void => {
      worker.stderrTail += chunk;
      if (worker.stderrTail.length > MAX_WORKER_STDERR_BYTES) {
        worker.stderrTail = worker.stderrTail.slice(-MAX_WORKER_STDERR_BYTES);
      }
    };

    const drainStream = (
      stream: NodeJS.ReadableStream | null | undefined,
      consume: (chunk: string) => void,
    ): void => {
      if (stream === null || stream === undefined) return;
      // Detach the flowing `'data'` listener before calling `.read()` so Node
      // does not deliver the same buffered chunk both via event and return value.
      stream.off("data", consume);
      let next: unknown = stream.read();
      while (next !== null && next !== undefined) {
        const text =
          typeof next === "string" ? next : Buffer.isBuffer(next) ? next.toString("utf8") : "";
        if (text !== "") consume(text);
        next = stream.read();
      }
    };

    child.stdout.on("data", handleStdoutChunk);
    child.stderr.on("data", handleStderrChunk);

    // Avoid unhandled EPIPE if the child exits while stdin is being written.
    child.stdin.on("error", () => undefined);

    const finalizeExit = (
      code: number | null,
      sig: NodeJS.Signals | null,
      spawnErr?: Error,
    ): void => {
      if (!worker.alive) return;
      worker.alive = false;
      worker.exitCode = code;
      worker.exitSignal = sig;
      // Synchronously drain any buffered stdout/stderr bytes before destroying
      // the pipe streams so hard crashes (`os._exit`, C-extension aborts) never
      // lose trailing stderr diagnostics or a final reply frame.
      drainStream(child.stdout, handleStdoutChunk);
      drainStream(child.stderr, handleStderrChunk);
      // Destroy stdio streams so any grandchild inheriting fd 1/2 cannot hold
      // Node's pipe handles open or delay settlement.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      const pending = worker.inFlight;
      worker.inFlight = undefined;
      if (pending !== undefined) {
        const message =
          worker.frameOverflowMessage ??
          (spawnErr !== undefined
            ? `Python REPL failed to start: ${spawnErr.message}`
            : sig !== null
              ? `Python REPL worker terminated by signal ${sig}`
              : `Python REPL worker exited with code ${String(code)}`);
        const diagnostic =
          worker.frameOverflowMessage !== undefined
            ? worker.frameOverflowMessage
            : worker.stderrTail;
        pending.reject(new WorkerExitError(message, code, sig, diagnostic));
      }
      resolveExit();
    };

    child.on("error", (err) => finalizeExit(null, null, err));
    child.on("exit", (code, sig) => finalizeExit(code, sig));
    child.on("close", (code, sig) => finalizeExit(code, sig));

    return worker;
  }

  async #killWorker(slot: ReplSessionSlot, signal: NodeJS.Signals): Promise<void> {
    const worker = slot.worker;
    slot.worker = undefined;
    if (worker === undefined) return;
    if (worker.alive) {
      try {
        worker.child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      signalWorker(worker, signal);
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          worker.exited,
          new Promise<void>((resolve) => {
            forceTimer = setTimeout(() => {
              forceTimer = undefined;
              if (worker.alive) signalWorker(worker, "SIGKILL");
              resolve();
            }, this.#interruptGraceMs);
            forceTimer.unref?.();
          }),
        ]);
      } finally {
        if (forceTimer !== undefined) clearTimeout(forceTimer);
      }
      if (worker.alive) {
        await Promise.race([
          worker.exited,
          new Promise<void>((resolve) => {
            const tail = setTimeout(resolve, 250);
            tail.unref?.();
          }),
        ]);
      }
    }
    // Always send a final SIGKILL to the detached process group so any
    // background grandchildren that survived SIGTERM or outlived the leader
    // are deterministically reaped.
    if (worker.detachedGroup && typeof worker.pid === "number" && worker.pid > 0) {
      try {
        process.kill(-worker.pid, "SIGKILL");
      } catch {
        // Process group already empty.
      }
    }
  }

  #clearIdleTimer(slot: ReplSessionSlot): void {
    if (slot.idleTimer === undefined) return;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
  }

  #scheduleIdleEviction(sessionKey: string, slot: ReplSessionSlot): void {
    if (this.#idleTtlMs <= 0) return;
    this.#clearIdleTimer(slot);
    const timer = setTimeout(() => {
      slot.idleTimer = undefined;
      if (slot.pendingCount > 0) return;
      void this.disposeSession(sessionKey).catch(() => undefined);
    }, this.#idleTtlMs);
    timer.unref?.();
    slot.idleTimer = timer;
  }
}
