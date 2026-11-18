/**
 * Direct local execution for foreground shell commands.
 *
 * The runner owns durable background work. A foreground call already has a
 * caller waiting for its result, so persisting a shim/meta/state directory only
 * makes the bash tool depend on the runner's storage. This path runs `bash -c`
 * in the host process and keeps no files on disk: if shellout state or spill
 * storage is broken, a short foreground command can still rescue the session.
 *
 * It is intentionally not adopted after a disconnect and owns no spill file;
 * callers that need those semantics use a background runner job.
 */
import { spawn } from "node:child_process";
import type {
  CollectedOutput,
  ShellExecution,
  ShellProcessRead,
  ShellRunResult,
  ShellExecSpec,
} from "@deepseek-ai/dsh-shell";
import { ENV_OVERRIDES } from "@deepseek-ai/dsh-bash-local";
import { scrubbedParentEnv } from "@deepseek-ai/dsh-subprocess";

/** Local capture budgets are per stream; the runner's config owns stderr. */
export interface LocalDirectBudgets {
  readonly maxOutputBytes: number;
  /** Grace before SIGKILL after a timeout/abort, and before a pipe-drain settle. */
  readonly graceMs: number;
}

/** A bounded byte tail that appends chunks without re-encoding the whole window. */
class Tail {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private cache: string | undefined;
  private truncatedValue = false;

  /** @param cap - maximum retained bytes. */
  constructor(private readonly cap: number) {}

  get truncated(): boolean {
    return this.truncatedValue;
  }

  /** @param chunk - next captured bytes. */
  append(chunk: Buffer): void {
    this.cache = undefined;
    if (this.cap <= 0) {
      this.truncatedValue = true;
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    let excess = this.bytes - this.cap;
    while (excess > 0 && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      if (first.length <= excess) {
        this.chunks.shift();
        this.bytes -= first.length;
        excess -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.bytes -= excess;
        excess = 0;
      }
      this.truncatedValue = true;
    }
  }

  /** Mark a missing tail as loss even when no byte was dropped yet. */
  markTruncated(): void {
    this.truncatedValue = true;
    this.cache = undefined;
  }

  /** @returns decoded retained bytes. */
  text(): string {
    if (this.cache === undefined) this.cache = Buffer.concat(this.chunks, this.bytes).toString();
    return this.cache;
  }
}

/** One direct foreground execution. */
export function startLocalDirect(spec: ShellExecSpec, budgets: LocalDirectBudgets): ShellExecution {
  spec.signal?.throwIfAborted();
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (spec.signal?.aborted === true) controller.abort();
  else spec.signal?.addEventListener("abort", onAbort, { once: true });

  const env: NodeJS.ProcessEnv = {
    ...scrubbedParentEnv(),
    ...ENV_OVERRIDES,
    ...spec.env,
    ...spec.dshEnv,
  };
  const child = spawn("bash", ["-c", spec.command], {
    cwd: spec.workdir,
    env,
    stdio: [spec.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    detached: true,
  });
  child.stdin?.on("error", () => {});
  if (spec.stdin !== undefined) child.stdin?.end(spec.stdin);

  const stdout = new Tail(spec.stdoutMaxBytes);
  const stderr = new Tail(budgets.maxOutputBytes);
  child.stdout?.on("data", (chunk: Buffer) => stdout.append(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderr.append(chunk));

  let killTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  const killGroup = (signal: NodeJS.Signals = "SIGTERM"): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group already ended.
    }
  };
  const terminateGroup = (): void => {
    killGroup("SIGTERM");
    if (killTimer === undefined) {
      killTimer = setTimeout(() => killGroup("SIGKILL"), budgets.graceMs);
      killTimer.unref();
    }
  };
  let timedOut = false;
  const deadline =
    spec.onExpiry === "none"
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          terminateGroup();
        }, spec.timeoutMs);
  const abort = (): void => {
    terminateGroup();
  };
  controller.signal.addEventListener("abort", abort, { once: true });
  if (controller.signal.aborted) abort();

  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let status: "running" | "completed" | "killed" = "running";
  let failure: Error | undefined;
  let result: ShellRunResult | undefined;
  let settled = false;
  const consumed = { stdout: 0, stderr: 0 };
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  }).finally(() => {
    clearTimeout(deadline);
    controller.signal.removeEventListener("abort", abort);
    spec.signal?.removeEventListener("abort", onAbort);
  });

  const settle = (lossy = false): void => {
    if (settled) return;
    settled = true;
    if (lossy) {
      stdout.markTruncated();
      stderr.markTruncated();
    }
    status = signal !== null || timedOut || controller.signal.aborted ? "killed" : "completed";
    result = {
      exitCode,
      signal,
      timedOut,
      aborted: controller.signal.aborted && !timedOut,
      timeoutMs: spec.timeoutMs,
      stdout: collected(stdout),
      stderr: collected(stderr),
    };
    resolveDone();
  };

  child.once("error", (error) => {
    failure = error instanceof Error ? error : new Error(String(error));
    stderr.append(Buffer.from(`bash failed before reporting an outcome: ${failure.message}\n`));
    status = "killed";
    settled = true;
    clearTimeout(killTimer);
    clearTimeout(drainTimer);
    resolveDone();
  });
  child.once("exit", (code, exitSignal) => {
    exitCode = code;
    signal = exitSignal;
    // `exit` is the shell leader, not the whole group. Keep the escalation
    // alive so a TERM-ignoring descendant cannot outlive the call.
    terminateGroup();
    // A descendant outside the group can hold inherited pipes open forever;
    // settle after the same grace rather than blocking the caller.
    drainTimer = setTimeout(() => settle(true), budgets.graceMs);
    drainTimer.unref();
  });
  child.once("close", (code, closeSignal) => {
    clearTimeout(drainTimer);
    if (exitCode === null) exitCode = code;
    if (signal === null) signal = closeSignal;
    settle();
  });

  const readSlice = (name: "stdout" | "stderr", offset: number) => {
    const tail = name === "stdout" ? stdout : stderr;
    const data = Buffer.from(tail.text(), "utf8");
    let start = Math.max(0, Math.min(offset, data.length));
    while (start < data.length && (data[start]! & 0xc0) === 0x80) start += 1;
    return {
      text: data.subarray(start).toString("utf8"),
      nextOffset: data.length,
      lossy: tail.truncated,
    };
  };
  const consume = (name: "stdout" | "stderr"): string => {
    const text = (name === "stdout" ? stdout : stderr).text();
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
      const out = consume("stdout");
      const err = consume("stderr");
      const separator = out.length > 0 && !out.endsWith("\n") ? "\n" : "";
      return {
        delta: out + (err.length > 0 ? `${separator}[stderr]\n${err}` : ""),
        lossy: stdout.truncated || stderr.truncated,
      };
    },
    get observed() {
      return {
        stdout: { readFrom: (offset: number) => readSlice("stdout", offset) },
        stderr: { readFrom: (offset: number) => readSlice("stderr", offset) },
      };
    },
    kill() {
      if (status !== "running") return false;
      controller.abort();
      return true;
    },
    async result() {
      await done;
      if (failure !== undefined) throw failure;
      if (result === undefined) throw new Error("local execution did not report an outcome");
      return result;
    },
  };
}

/** One captured stream. */
function collected(tail: Tail): CollectedOutput {
  return { text: tail.text(), truncated: tail.truncated };
}
