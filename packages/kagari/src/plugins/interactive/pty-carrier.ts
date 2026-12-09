/**
 * PTY supervisor and local-pipe carrier mechanics for `kagari-interactive`.
 * @module plugins/interactive/pty-carrier
 */

import type { AgentLike, KagariContext, ToolExecLike } from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import {
  type JobRunOutcome,
  requireService,
  type ShelloutHostsServiceLike,
  type ShelloutStreamPart,
  type ShelloutWatchEvent,
  type StreamName,
  type SubprocessHandleLike,
} from "../lib/host-services.ts";
import { forgetRun, rememberRun, runOf } from "../lib/pty-runs.ts";
import { abortableSleep } from "../lib/runtime-utils.ts";

/** Bytes kept per stream before the ring spills. */
export const RING_BYTES = 1_000_000;
/** Terminate grace before the provider escalates. */
export const GRACE_MS = 5_000;
/** Default supervisor lifetime bound when `shelloutHosts.maxTimeoutMs` is absent. */
export const DEFAULT_SUP_TIMEOUT_MS = 600_000;
/** `bash -lc` is the same shell a `bash` call gets, so quoting behaves alike. */
export const SHELL = "/bin/bash";

export interface RunStreamCacheEntry {
  readonly text: string;
  readonly byteOffset: number;
  readonly baseCharOffset: number;
  readonly decoder: TextDecoder;
}

export interface JobSpawnValue {
  readonly jobId: string;
  readonly cwd: string;
  readonly label: string;
  readonly pty: boolean;
  readonly host?: string;
}

export interface JobInputValue {
  readonly jobId: string;
  readonly written: number;
  readonly closed: boolean;
}

export interface PipeHandleEntry {
  readonly handle: SubprocessHandleLike;
  readonly owner: string;
}

export interface SpawnOnRunOptions {
  readonly pluginName: string;
  readonly command: string;
  readonly cwd: string;
  readonly label: string;
  readonly hosts: ShelloutHostsServiceLike;
  readonly host: string | undefined;
  readonly cols: unknown;
  readonly rows: unknown;
  readonly runCache: Map<string, RunStreamCacheEntry>;
  readonly ownedJobIds: Map<string, string>;
}

/** Control-only input (e.g. Ctrl-C `\u0003`, Ctrl-D `\u0004`) should not get `\n` appended. */
export function isControlOnly(text: string): boolean {
  if (text.length === 0) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) return false;
  }
  return true;
}

/**
 * Refuse a command the admission policy calls forbidden.
 *
 * `held` verdicts are allowed through on purpose: entering an interactive
 * session is the explicit request, and the held policy exists to make the model
 * ask for one.
 */
export function assertAdmissible(
  ctx: KagariContext,
  command: string,
  options?: { readonly remoteHost?: boolean },
): void {
  const admission = ctx.kagariAdmission;
  if (admission === undefined || typeof admission.judge !== "function") return;
  const verdict = admission.judge(command, options);
  if (verdict === undefined || verdict.policy !== "forbidden") return;
  const error = new Error(`job_spawn: forbidden command (${verdict.reason ?? ""})`) as Error & {
    code?: string;
  };
  error.code = "KAGARI_FORBIDDEN";
  throw error;
}

/** Append decoded base64 bytes into the bounded run cache. */
function appendDecoded(
  runCache: Map<string, RunStreamCacheEntry>,
  runId: string,
  stream: StreamName,
  part: ShelloutStreamPart,
): void {
  const key = `${runId}:${stream}`;
  const existing = runCache.get(key) ?? {
    text: "",
    byteOffset: 0,
    baseCharOffset: 0,
    decoder: new TextDecoder(),
  };
  const bytes = Buffer.from(part.dataBase64 ?? "", "base64");
  const decoded =
    existing.decoder.decode(bytes, { stream: part.settled !== true }) +
    (part.settled === true ? existing.decoder.decode() : "");
  const nextByteOffset =
    typeof part.nextOffset === "number" ? part.nextOffset : existing.byteOffset + bytes.length;
  let nextText = existing.text + decoded;
  let baseCharOffset = existing.baseCharOffset;
  if (nextText.length > RING_BYTES) {
    const dropped = nextText.length - RING_BYTES;
    nextText = nextText.slice(dropped);
    baseCharOffset += dropped;
  }
  if (decoded !== "" || nextByteOffset !== existing.byteOffset || !runCache.has(key)) {
    runCache.set(key, {
      text: nextText,
      byteOffset: nextByteOffset,
      baseCharOffset,
      decoder: existing.decoder,
    });
  }
}

/** Start one interactive PTY run through the shellout supervisor (local or remote). */
export async function spawnOnRun(
  ctx: KagariContext,
  exec: ToolExecLike & { readonly agent: AgentLike },
  options: SpawnOnRunOptions,
): Promise<JobSpawnValue> {
  const { pluginName, command, cwd, label, hosts, host, cols, rows, runCache, ownedJobIds } =
    options;
  const timeoutMs =
    typeof hosts.maxTimeoutMs === "number" && hosts.maxTimeoutMs > 0
      ? hosts.maxTimeoutMs
      : DEFAULT_SUP_TIMEOUT_MS;
  const shellEnv =
    typeof ctx.get === "function"
      ? (ctx.get("shellEnv") as { collect?(exec: ToolExecLike): unknown } | undefined)
      : undefined;
  const env = host === undefined ? shellEnv?.collect?.(exec) : undefined;
  const startRequest: Record<string, unknown> = {
    command,
    cwd,
    ...(env === undefined ? {} : { env }),
    timeoutMs,
    pty: true,
  };
  const started = (
    host === undefined
      ? await hosts.startLocal?.(startRequest, { owner: exec.agent.id })
      : await hosts.startOn(host, startRequest, { owner: exec.agent.id })
  ) as { readonly runId: string } | undefined;
  if (started === undefined || typeof started.runId !== "string") {
    throw new Error("job_spawn: shellout host service failed to return a run id");
  }
  const runId = started.runId;

  if (
    typeof cols === "number" &&
    typeof rows === "number" &&
    cols > 0 &&
    rows > 0 &&
    typeof hosts.resizeRun === "function"
  ) {
    await hosts
      .resizeRun({ runId, cols: Math.trunc(cols), rows: Math.trunc(rows) })
      .catch(() => undefined);
  }

  const jobs = requireService(ctx.jobs, pluginName, "jobs");
  let registeredJobId: string | undefined;
  const watchAbort = new AbortController();
  const jobId = jobs.start({
    kind: "interactive",
    label,
    owner: exec.agent.id,
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    output: [
      {
        channel: "stdout",
        read: (from) => readRunChunk(runCache, hosts, runId, "stdout", from),
      },
      {
        channel: "stderr",
        read: (from) => readRunChunk(runCache, hosts, runId, "stderr", from),
      },
    ],
    run: (job) => {
      registeredJobId = job.id;
      return {
        cancel: () => {
          watchAbort.abort();
          if (registeredJobId !== undefined) forgetRun(registeredJobId, ctx.jobs);
          runCache.delete(`${runId}:stdout`);
          runCache.delete(`${runId}:stderr`);
          try {
            void Promise.resolve(hosts.killRun?.(runId)).catch(() => undefined);
          } catch {
            // Best-effort kill during cancellation.
          }
        },
        done: waitForRun(runCache, hosts, runId, watchAbort.signal).finally(() => {
          if (registeredJobId !== undefined) forgetRun(registeredJobId, ctx.jobs);
        }),
      };
    },
  });
  registeredJobId ??= jobId;
  rememberRun(jobId, runId, host, ctx.jobs, exec.agent.id);
  ownedJobIds.set(jobId, runId);
  return { jobId, cwd, label, pty: true, ...(host === undefined ? {} : { host }) };
}

/** Local pipe-fallback spawn when `shelloutHosts` is absent or disconnected. */
export function spawnLocalPipe(
  ctx: KagariContext,
  pluginName: string,
  exec: ToolExecLike & { readonly agent: AgentLike },
  command: string,
  cwd: string,
  label: string,
  handles: Map<string, PipeHandleEntry>,
): JobSpawnValue {
  const jobs = requireService(ctx.jobs, pluginName, "jobs");
  let started: { readonly handle: SubprocessHandleLike } | undefined;
  const jobId = jobs.start({
    kind: "interactive",
    label,
    owner: exec.agent.id,
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    output: [
      {
        channel: "stdout",
        read: (from) =>
          started === undefined
            ? { text: "", nextOffset: from, lossy: false }
            : started.handle.collected.stdout.readFrom(from),
      },
      {
        channel: "stderr",
        read: (from) =>
          started === undefined
            ? { text: "", nextOffset: from, lossy: false }
            : started.handle.collected.stderr.readFrom(from),
      },
    ],
    run: (job) => {
      const handle = requireService(ctx.subprocess, pluginName, "subprocess").spawn({
        argv: [SHELL, "-lc", command],
        cwd,
        env: process.env,
        graceMs: GRACE_MS,
        stdio: {
          stdin: "pipe",
          stdout: { maxBytes: RING_BYTES, spill: { maxBytes: RING_BYTES * 8 } },
          stderr: { maxBytes: RING_BYTES, spill: { maxBytes: RING_BYTES * 8 } },
        },
      });
      started = { handle };
      if (handle.stdin !== undefined) {
        handles.set(job.id, { handle, owner: exec.agent.id });
      }
      const donePromise = handle.done;
      if (donePromise === undefined) {
        throw new Error("job_spawn: subprocess handle missing done promise");
      }
      return {
        cancel: () => handle.terminate(),
        done: donePromise.then((outcome) => ({
          status: outcome.exitCode === 0 ? "completed" : "failed",
          detail:
            outcome.exitCode === null ? "terminated" : `exit code: ${String(outcome.exitCode)}`,
        })),
      };
    },
  });
  return { jobId, cwd, label, pty: false };
}

/** Write input to either a local pipe handle or a shellout PTY run. */
export async function writeInteractiveInput(
  ctx: KagariContext,
  handles: Map<string, PipeHandleEntry>,
  args: Record<string, unknown>,
  exec: ToolExecLike,
): Promise<JobInputValue> {
  const jobId = typeof args.job_id === "string" ? args.job_id : "";
  if (jobId === "") throw new Error('job_input: "job_id" must be a non-empty string');
  if (exec.agent === undefined) throw new Error("job_input requires a calling agent");
  if (typeof ctx.jobs?.get === "function") {
    // Enforce owner fence unconditionally before branching to local pipe or PTY runs.
    ctx.jobs.get(jobId, exec.agent.id);
  }
  const entry = handles.get(jobId);
  const handle = entry?.handle;
  if (handle === undefined || handle.stdin === undefined) {
    const hosts = ctx.get?.("shelloutHosts") as ShelloutHostsServiceLike | undefined;
    const runRecord = runOf(jobId, ctx.jobs);
    if (hosts !== undefined && runRecord !== undefined) {
      const text = typeof args.text === "string" ? args.text : "";
      const suppressNewline = args.raw === true || isControlOnly(text);
      const withEnter =
        text === "" || text.endsWith("\r") || text.endsWith("\n") || suppressNewline
          ? text
          : `${text}\r`;
      const close = args.close === true || String(args.close) === "true";
      const payload = close ? `${withEnter}\u0004` : withEnter;
      const dataBase64 = Buffer.from(payload, "utf8").toString("base64");
      if (typeof hosts.writeRun !== "function") {
        throw new Error(`job_input: shellout host service does not support writing to ${jobId}`);
      }
      const written = await hosts.writeRun({ runId: runRecord.runId, dataBase64 });
      return { jobId, written, closed: close };
    }
    throw new Error(`job_input: ${jobId} is not an interactive job (no stdin to write)`);
  }
  const text = typeof args.text === "string" ? args.text : "";
  const suppressNewline = args.raw === true || isControlOnly(text);
  const payload = text === "" || text.endsWith("\n") || suppressNewline ? text : `${text}\n`;
  if (payload !== "") handle.stdin.write(payload);
  let closed = false;
  if (args.close === true) {
    handle.stdin.end();
    closed = true;
  }
  if (closed || handle.done === undefined) handles.delete(jobId);
  return { jobId, written: payload.length, closed };
}

/** One blocking read from a run, for a job's output reader. */
function readRunChunk(
  runCache: Map<string, RunStreamCacheEntry>,
  hosts: ShelloutHostsServiceLike,
  runId: string,
  stream: StreamName,
  from: number,
): { readonly text: string; readonly nextOffset: number; readonly lossy: boolean } {
  const cached = runCache.get(`${runId}:${stream}`);
  if (cached === undefined) {
    void refreshRun(runCache, hosts, runId, stream).catch(() => {
      // Transient stream refresh failure is retried on the next read poll.
    });
    return { text: "", nextOffset: from, lossy: false };
  }
  const endOffset = cached.baseCharOffset + cached.text.length;
  const lossy = from < cached.baseCharOffset;
  const startIndex = Math.max(0, from - cached.baseCharOffset);
  const text = cached.text.slice(startIndex);
  return { text, nextOffset: endOffset, lossy };
}

/** Pull the next increment into the cache using the real UTF-8 byte offset. */
async function refreshRun(
  runCache: Map<string, RunStreamCacheEntry>,
  hosts: ShelloutHostsServiceLike,
  runId: string,
  stream: StreamName,
): Promise<void> {
  const key = `${runId}:${stream}`;
  const existing = runCache.get(key);
  try {
    const reply = await hosts.readRun({
      runId,
      stream,
      offset: existing?.byteOffset ?? 0,
      maxMs: 0,
    });
    appendDecoded(runCache, runId, stream, reply);
  } catch {
    // A run that is gone has nothing to add; settlement ends the reader.
  }
}

/**
 * Resolve when the run settles, preferring push-style `watchRun` and falling
 * back to `readRun` + `listRuns` for minimal hosts/mocks.
 */
async function waitForRun(
  runCache: Map<string, RunStreamCacheEntry>,
  hosts: ShelloutHostsServiceLike,
  runId: string,
  signal: AbortSignal | undefined,
): Promise<JobRunOutcome> {
  if (typeof hosts.watchRun === "function") {
    const offsets: Record<StreamName, number> = { stdout: 0, stderr: 0 };
    const settled = new Set<StreamName>();
    let finalFacts: ShelloutWatchEvent | undefined;
    let failures = 0;
    for (;;) {
      if (signal?.aborted) return { status: "killed", detail: "cancelled by the caller" };
      try {
        const activeStreams: StreamName[] = (["stdout", "stderr"] as const).filter(
          (stream) => !settled.has(stream),
        );
        for await (const event of hosts.watchRun({
          runId,
          streams: activeStreams,
          offsets,
          maxWaitMs: 15_000,
          signal,
        })) {
          if (signal?.aborted) return { status: "killed", detail: "cancelled by the caller" };
          appendDecoded(runCache, runId, event.stream, event);
          offsets[event.stream] = event.nextOffset;
          if (event.settled) {
            settled.add(event.stream);
            finalFacts ??= event;
          }
          if (settled.size === 2) break;
        }
        failures = 0;
      } catch (error) {
        if (signal?.aborted) return { status: "killed", detail: "cancelled by the caller" };
        failures += 1;
        if (failures > 20) {
          return {
            status: "failed",
            detail: errorMessage(error),
          };
        }
        await abortableSleep(Math.min(30_000, 1_000 * failures), signal);
        continue;
      }
      if (settled.size !== 2) continue;
      if (finalFacts?.signal !== null && finalFacts?.signal !== undefined) {
        return { status: "killed", detail: `signal ${finalFacts.signal}` };
      }
      return {
        status: finalFacts?.exitCode === 0 ? "completed" : "failed",
        detail:
          finalFacts?.exitCode === null || finalFacts?.exitCode === undefined
            ? "terminated"
            : `exit code: ${String(finalFacts.exitCode)}`,
      };
    }
  }

  for (;;) {
    if (signal?.aborted) return { status: "killed", detail: "cancelled by the caller" };
    await Promise.all([
      refreshRun(runCache, hosts, runId, "stdout"),
      refreshRun(runCache, hosts, runId, "stderr"),
    ]);
    const rows = (await hosts.listRuns?.({ state: "all" })) ?? [];
    const row = rows.find((candidate) => candidate.id === runId);
    if (row === undefined || (row.state !== "running" && row.state !== "starting")) {
      return {
        status: row?.state === "exited" || row?.exitCode === 0 ? "completed" : "failed",
        detail: row === undefined ? "run is gone" : `exit code: ${String(row.exitCode)}`,
      };
    }
    await abortableSleep(250, signal);
  }
}
