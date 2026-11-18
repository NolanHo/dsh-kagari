/**
 * Run commands on a host that cannot run this plane's runner.
 *
 * The runner is a Linux executable; a macOS or Windows host cannot start it, and
 * demanding one would make the tool useless exactly where a person needs it. The
 * direct path keeps the parts a caller depends on — the command's real exit
 * status, stdout and stderr kept apart, a deadline that ends the process — and
 * gives up the parts that need state on the host: nothing is indexed, and a
 * command outliving the connection cannot be adopted.
 */
import { spawn } from "node:child_process";
import type {
  CollectedOutput,
  ShellExecution,
  ShellProcessRead,
  ShellRunResult,
} from "@deepseek-ai/dsh-shell";

import { splitTarget, sshWordsFor, type HostEntry } from "./hosts.js";

/** One direct run. */
export interface DirectRequest {
  /** Command line handed to the shell on the host. */
  readonly command: string;
  /** Working directory on the host. */
  readonly cwd?: string;
  /** Shell on the host; defaults to `bash`. */
  readonly shell?: string;
  /** Deadline in milliseconds. */
  readonly timeoutMs?: number;
  /** Whether the deadline kills the run; `none` arms no deadline. */
  readonly onExpiry?: "kill" | "none";
  /** Bytes written to stdin before it closes. */
  readonly stdin?: string;
  /** Caller cancellation. */
  readonly signal?: AbortSignal;
  /** Receives captured chunks before the run settles; used by the live handle. */
  readonly onChunk?: (stream: "stdout" | "stderr", text: string) => void;
}

/** What a direct run produced. */
export interface DirectResult {
  /** Standard output, as the host sent it. */
  readonly stdout: string;
  /** Standard error, kept apart from stdout. */
  readonly stderr: string;
  /** Remote exit status; `255` also means the ssh connection itself failed. */
  readonly exitCode: number | null;
  /** Signal that ended the local ssh process, if any. */
  readonly signal: string | null;
  /** True when the deadline ended the run. */
  readonly timedOut: boolean;
  /** True when stdout exceeded the retained byte cap. */
  readonly stdoutTruncated: boolean;
  /** True when stderr exceeded the retained byte cap. */
  readonly stderrTruncated: boolean;
}

/** Default deadline, matching the runner path's foreground cap. */
const DEFAULT_TIMEOUT_MS = 120_000;

/** Bytes kept per stream. */
const MAX_STREAM_BYTES = 4 * 1024 * 1024;

/**
 * Quote one word for a POSIX shell.
 * @param word - the word.
 * @returns the word quoted so a shell reproduces it exactly.
 */
function quote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The remote script for one run.
 *
 * `cwd` is applied with `cd` rather than ssh options so the same script works on
 * every shell this path can meet.
 *
 * @param request - what to run.
 * @returns the script handed to the host login shell.
 */
export function directScript(request: DirectRequest): string {
  const shell = request.shell ?? "bash";
  const change = request.cwd === undefined ? "" : `cd ${quote(request.cwd)} || exit 255; `;
  return `${change}exec ${shell} -c ${quote(request.command)}`;
}

/**
 * argv for one direct run.
 * @param entry - target host.
 * @param request - what to run.
 * @returns the program and its arguments.
 */
export function directArgv(
  entry: HostEntry,
  request: DirectRequest,
): { readonly program: string; readonly args: readonly string[] } {
  const words = [
    ...sshWordsFor(entry),
    "--",
    splitTarget(entry.target).destination,
    directScript(request),
  ];
  return { program: words[0]!, args: words.slice(1) };
}

/**
 * Run one command through ssh without a runner on the host.
 * @param entry - target host.
 * @param request - what to run.
 * @returns both streams with the remote exit status.
 * @throws when ssh itself cannot be started.
 */
export async function runDirect(entry: HostEntry, request: DirectRequest): Promise<DirectResult> {
  request.signal?.throwIfAborted();
  const { program, args } = directArgv(entry, request);
  const child = spawn(program, [...args], {
    stdio: [request.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  child.stdin?.on("error", () => {});
  if (request.stdin !== undefined) child.stdin?.end(request.stdin);
  let stdout = "";
  let stderr = "";
  let stdoutTruncated = false;
  let stderrTruncated = false;
  const keep = (current: string, chunk: Buffer, mark: () => void): string => {
    if (current.length >= MAX_STREAM_BYTES) {
      mark();
      return current;
    }
    const next = current + chunk.toString();
    if (next.length <= MAX_STREAM_BYTES) return next;
    mark();
    return next.slice(0, MAX_STREAM_BYTES);
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    stdout = keep(stdout, chunk, () => {
      stdoutTruncated = true;
    });
    request.onChunk?.("stdout", text);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    stderr = keep(stderr, chunk, () => {
      stderrTruncated = true;
    });
    request.onChunk?.("stderr", text);
  });

  let timedOut = false;
  const deadline =
    request.onExpiry === "none"
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const onAbort = (): void => {
    child.kill("SIGTERM");
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  if (request.signal?.aborted === true) onAbort();

  try {
    const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (exitCode, exitSignal) => {
          resolve({ code: exitCode, signal: exitSignal });
        });
      },
    );
    return { stdout, stderr, exitCode: code, signal, timedOut, stdoutTruncated, stderrTruncated };
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    request.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Start a direct run and expose it through the same handle vocabulary as the
 * runner path.
 *
 * The direct path has no state directory and no durable stream files: the handle
 * is live only while this process owns the ssh child. `observed` readers see
 * bytes as they arrive but cannot recover an execution after a connection drop;
 * callers that need adoption or history must use a runner host.
 *
 * @param entry - target host.
 * @param request - what to run.
 * @returns a settled-on-completion execution handle.
 */
export function startDirect(entry: HostEntry, request: DirectRequest): ShellExecution {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (request.signal?.aborted === true) controller.abort();
  else request.signal?.addEventListener("abort", onAbort, { once: true });
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let timedOut = false;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let status: "running" | "completed" | "killed" = "running";
  const consumed = { stdout: 0, stderr: 0 };
  let failure: Error | undefined;
  let result: ShellRunResult | undefined;

  const done = runDirect(entry, {
    ...request,
    signal: controller.signal,
    onChunk: (stream, text) => {
      if (stream === "stdout") {
        if (stdout.length < MAX_STREAM_BYTES) stdout += text;
        if (stdout.length > MAX_STREAM_BYTES) {
          stdout = stdout.slice(0, MAX_STREAM_BYTES);
          stdoutTruncated = true;
        }
      } else {
        if (stderr.length < MAX_STREAM_BYTES) stderr += text;
        if (stderr.length > MAX_STREAM_BYTES) {
          stderr = stderr.slice(0, MAX_STREAM_BYTES);
          stderrTruncated = true;
        }
      }
    },
  })
    .then(
      (finished) => {
        exitCode = finished.exitCode;
        signal = finished.signal as NodeJS.Signals | null;
        timedOut = finished.timedOut;
        stdoutTruncated = finished.stdoutTruncated;
        stderrTruncated = finished.stderrTruncated;
        status = finished.timedOut || finished.signal !== null ? "killed" : "completed";
        result = {
          exitCode,
          signal,
          timedOut,
          aborted: request.signal?.aborted === true,
          timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          stdout: collected(stdout, stdoutTruncated),
          stderr: collected(stderr, stderrTruncated),
        };
      },
      (error: unknown) => {
        failure = error instanceof Error ? error : new Error(String(error));
        stderr = `ssh failed before reporting an outcome: ${failure.message}\n`;
        status = "killed";
      },
    )
    .finally(() => {
      request.signal?.removeEventListener("abort", onAbort);
    });

  const stream = (name: "stdout" | "stderr") => {
    const text = name === "stdout" ? stdout : stderr;
    return {
      readFrom(offset: number) {
        const bytes = Buffer.from(text, "utf8");
        let start = Math.max(0, Math.min(offset, bytes.length));
        while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
        return {
          text: bytes.subarray(start).toString("utf8"),
          nextOffset: bytes.length,
          lossy: name === "stdout" ? stdoutTruncated : stderrTruncated,
        };
      },
    };
  };

  const read = (name: "stdout" | "stderr"): string => {
    const text = name === "stdout" ? stdout : stderr;
    const start = consumed[name];
    consumed[name] = text.length;
    return text.slice(start);
  };

  return {
    get status() {
      return status;
    },
    get exitCode() {
      return exitCode;
    },
    get signal() {
      return signal;
    },
    get done() {
      return done;
    },
    readOutput(): ShellProcessRead {
      const out = read("stdout");
      const err = read("stderr");
      const separator = out.length > 0 && !out.endsWith("\n") ? "\n" : "";
      return {
        delta: out + (err.length > 0 ? `${separator}[stderr]\n${err}` : ""),
        lossy: stdoutTruncated || stderrTruncated,
      };
    },
    get observed() {
      return { stdout: stream("stdout"), stderr: stream("stderr") };
    },
    kill() {
      if (status !== "running") return false;
      controller.abort();
      return true;
    },
    async result() {
      await done;
      if (failure !== undefined) throw failure;
      if (result === undefined) throw new Error("ssh execution did not report an outcome");
      return result;
    },
  };
}

/** One captured stream. */
function collected(text: string, truncated: boolean): CollectedOutput {
  return { text, truncated };
}

/**
 * Ask a host what it is, so the caller can choose a path before running anything.
 * @param entry - target host.
 * @returns `uname -s` and `uname -m`, or undefined when the probe failed.
 */
export async function probePlatform(
  entry: HostEntry,
): Promise<{ readonly os: string; readonly arch: string } | undefined> {
  const result = await runDirect(entry, { command: "uname -s; uname -m", timeoutMs: 20_000 });
  if (result.exitCode !== 0) return undefined;
  const [os, arch] = result.stdout.trim().split("\n");
  return os === undefined || arch === undefined ? undefined : { os: os.trim(), arch: arch.trim() };
}
