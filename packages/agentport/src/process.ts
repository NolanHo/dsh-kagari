import type { Context } from "@deepseek-ai/cordis";
import type { SubprocessHandle } from "@deepseek-ai/dsh-subprocess";
import type { Readable, Writable } from "node:stream";

/** One managed child exposing the streams a product protocol needs. */
export interface ManagedProcess {
  readonly handle: SubprocessHandle;
  readonly stdin: Writable;
  readonly stdout: Readable;
  /**
   * Whatever the child wrote to stderr, in its retained tail.
   *
   * Product CLIs explain their own startup failures there — an unknown
   * `--tools` name, a rejected flag — and the exit code alone says nothing.
   * Reading it after settlement turns `child exited (code 2)` into the reason.
   * @returns the stderr tail; empty when the child wrote nothing.
   */
  stderrTail(): Promise<string>;
}

export const DEFAULT_DISPOSE_GRACE_MS = 3_000;

/**
 * In-memory stderr cap for a managed child. Product CLIs put their startup
 * diagnosis in the last few lines, so a bounded tail is enough and keeps a
 * chatty child from pinning memory.
 */
const STDERR_TAIL_BYTES = 8 * 1024;

/**
 * Start one product process through DSH's subprocess seam. The seam owns
 * credential scrubbing, managed-range termination, and process-tree teardown;
 * the adapter owns only the protocol.
 */
export function spawnManaged(
  ctx: Context,
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
  graceMs = DEFAULT_DISPOSE_GRACE_MS,
): ManagedProcess {
  const handle = ctx.subprocess.spawn({
    argv,
    cwd,
    stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: STDERR_TAIL_BYTES } },
    graceMs: Math.max(1, graceMs),
    env: { ...env },
  });
  if (handle.stdin === undefined || handle.stdout === undefined) {
    handle.terminate();
    throw new Error("agentport: subprocess seam did not provide stdin/stdout pipes");
  }
  const stderrTail = async (): Promise<string> => {
    const reader = handle.collected.stderr;
    if (reader === undefined) return "";
    const read = await Promise.resolve(reader.readFrom(0));
    return read.text.trim();
  };
  return { handle, stdin: handle.stdin, stdout: handle.stdout, stderrTail };
}

/** Terminate and await the full managed range. Idempotent at the seam. */
export async function disposeManaged(process: ManagedProcess): Promise<void> {
  process.handle.terminate();
  await process.handle.waitForExit().catch(() => undefined);
}
