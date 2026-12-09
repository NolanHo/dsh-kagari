/**
 * Remote `host` and local `tmux` supervisor execution for `kagari-bash`.
 * @module plugins/bash/shellout
 */

import { randomUUID } from "node:crypto";

import type { KagariContext, ToolExecLike } from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import { BoundedStreamBuffer } from "../lib/stream-buffer.ts";
import { type ScriptLanguage, withShebang } from "./interpreters.ts";
import { readLocalScript, resolveWorkdir } from "./scratch.ts";

/** Fixed foreground budget. Deliberately not configurable per call. */
export const FOREGROUND_BUDGET_MS = 60_000;
/** Default remote supervisor ceiling when `shelloutHosts.maxTimeoutMs` is absent. */
const DEFAULT_SUP_TIMEOUT_MS = 600_000;

export interface BashArgs {
  readonly command?: unknown;
  readonly code?: unknown;
  readonly language?: unknown;
  readonly script?: unknown;
  readonly args?: unknown;
  readonly description?: unknown;
  readonly workdir?: unknown;
  readonly host?: unknown;
  readonly tmux?: unknown;
  readonly run_in_background?: unknown;
}

export interface CollectedStream {
  readonly text: string;
  readonly truncated: boolean;
  readonly spillPath?: string;
}

export interface BashBackgroundResult {
  readonly kind: "background";
  readonly jobId: string;
  readonly cwd: string;
  readonly host?: string;
  readonly path?: string;
}

export interface BashPromotedResult {
  readonly kind: "promoted";
  readonly cwd: string;
  readonly jobId: string;
  readonly timeoutMs: number;
  readonly output: string;
  readonly host?: string;
  readonly path?: string;
}

export interface BashForegroundResult {
  readonly kind: "foreground";
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly timeoutMs: number;
  readonly stdout: CollectedStream;
  readonly stderr: CollectedStream;
  readonly host?: string;
  readonly path?: string;
}

export type BashResult = BashBackgroundResult | BashPromotedResult | BashForegroundResult;

export interface JobStreamChunk {
  readonly text?: string;
  readonly channel?: string;
}

export interface JobStreamRead {
  readonly text: string;
  readonly nextOffset: number;
  readonly lossy: boolean;
}

export interface JobRunOutcome {
  readonly status: "completed" | "killed" | "failed";
  readonly detail: string;
}

export interface JobHandleLike {
  readonly id: string;
  updateProgress(line: string): void;
}

export interface JobViewLike {
  readonly status: string;
  readonly detail?: string;
}

export interface JobReadResultLike {
  readonly chunks?: readonly (string | JobStreamChunk)[];
}

export interface JobStartSpec {
  readonly kind: string;
  readonly label: string;
  readonly owner?: string;
  readonly toolCall?: { readonly callId?: string; readonly rootCallId?: unknown };
  readonly output: readonly {
    readonly channel: string;
    readonly read: (from: number) => JobStreamRead;
  }[];
  readonly run: (job: JobHandleLike) => {
    readonly cancel: () => void;
    readonly done: Promise<JobRunOutcome>;
  };
}

export interface BashJobsServiceLike {
  start(spec: JobStartSpec): string;
  wait(
    jobId: string,
    timeoutMs: number,
    owner: string | undefined,
    signal?: AbortSignal,
  ): Promise<JobViewLike>;
  read(jobId: string, owner: string | undefined): JobReadResultLike;
  kill?(jobId: string, owner: string | undefined, reason?: string): unknown;
  remove(jobId: string, owner: string | undefined): void;
}

export interface ShellEnvServiceLike {
  collect(exec: ToolExecLike): Record<string, string | undefined>;
}

type StreamName = "stdout" | "stderr";

interface ShelloutStreamPart {
  readonly stream?: StreamName;
  readonly dataBase64?: string;
  readonly nextOffset: number;
  readonly settled?: boolean;
  readonly timedOut?: boolean;
  readonly signal?: string | null;
  readonly exitCode?: number | null;
}

interface ShelloutWatchEvent extends ShelloutStreamPart {
  readonly stream: StreamName;
}

export interface ShelloutHostsServiceLike {
  readonly maxTimeoutMs?: number;
  entryFor?(host: string): { readonly cwd?: string } | undefined;
  startOn(
    host: string,
    payload: Record<string, unknown>,
    options: { readonly owner?: string; readonly jobRef: string },
  ): Promise<unknown>;
  startLocal?(
    payload: Record<string, unknown>,
    options: { readonly owner?: string; readonly jobRef: string },
  ): Promise<unknown>;
  watchRun?(options: {
    readonly runId: string;
    readonly streams: readonly StreamName[];
    readonly offsets: Record<StreamName, number>;
    readonly maxWaitMs: number;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ShelloutWatchEvent>;
  readRun(options: {
    readonly runId: string;
    readonly stream: StreamName;
    readonly offset: number;
    readonly maxMs: number;
  }): Promise<ShelloutStreamPart>;
  killRun?(runId: string): Promise<unknown> | unknown;
}

export interface ShelloutRunController {
  readonly runId: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly displayCwd: string;
  readonly scriptPath?: string;
  readonly streams: Record<StreamName, BoundedStreamBuffer>;
  readStream(from: number, channel: StreamName): JobStreamRead;
  run(job: {
    readonly id: string;
    updateProgress?: (line: string) => void;
  }): Promise<JobRunOutcome>;
  cancel(): void;
  hasStarted(): boolean;
  getFinalFacts(): ShelloutStreamPart | undefined;
}

/** Abort-aware sleep that cleans up both timer and abort listener immediately on wake/abort. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Prepare a reusable shellout run driver shared by `kagari-bash` and
 * `kagari-admission` (when releasing a held remote/tmux command via `job_bypass`).
 */
export async function prepareShelloutRun(
  ctx: KagariContext,
  args: BashArgs,
  exec: ToolExecLike,
  options: {
    readonly sessionCwd?: string;
    readonly host?: string;
    readonly tmux?: boolean;
  },
): Promise<ShelloutRunController> {
  const { sessionCwd, host, tmux = false } = options;
  const hosts =
    typeof ctx.get === "function"
      ? (ctx.get("shelloutHosts") as ShelloutHostsServiceLike | undefined)
      : undefined;
  if (hosts === undefined) {
    throw new Error(
      `bash: ${host !== undefined ? `host ${host}` : "tmux"} needs the shellout host service (mount dsh-shellout)`,
    );
  }
  const language =
    args.language === "python" || args.language === "node"
      ? (args.language as ScriptLanguage)
      : undefined;

  let supCommand: string | undefined;
  let supScript: string | undefined;
  let scriptPath: string | undefined;
  if (typeof args.command === "string") {
    supCommand = args.command;
  } else if (typeof args.code === "string") {
    supScript = withShebang(args.code, language);
  } else if (typeof args.script === "string") {
    const loaded = await readLocalScript(ctx, args.script, sessionCwd, exec);
    scriptPath = loaded.path;
    supScript = withShebang(loaded.text, language);
  }

  const cwd =
    typeof args.workdir === "string" && args.workdir !== ""
      ? host === undefined
        ? resolveWorkdir(args.workdir, sessionCwd)
        : args.workdir
      : host === undefined
        ? sessionCwd
        : hosts.entryFor?.(host)?.cwd;
  const displayCwd = cwd ?? (host === undefined ? (sessionCwd ?? ".") : "(remote default)");
  const owner = exec.agent?.id;
  const runId = randomUUID();
  const timeoutMs =
    typeof hosts.maxTimeoutMs === "number" && hosts.maxTimeoutMs > 0
      ? hosts.maxTimeoutMs
      : DEFAULT_SUP_TIMEOUT_MS;

  const shellEnv = ctx.shellEnv as unknown as ShellEnvServiceLike;
  const requestPayload: Record<string, unknown> = {
    runId,
    ...(supCommand === undefined ? {} : { command: supCommand }),
    ...(supScript === undefined ? {} : { script: supScript }),
    ...(args.args === undefined ? {} : { args: args.args }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(host === undefined ? { env: shellEnv.collect(exec) } : {}),
    timeoutMs,
    ...(tmux ? { tmux: true } : {}),
  };

  const streams: Record<StreamName, BoundedStreamBuffer> = {
    stdout: new BoundedStreamBuffer(),
    stderr: new BoundedStreamBuffer(),
  };
  const decoders: Record<StreamName, TextDecoder> = {
    stdout: new TextDecoder(),
    stderr: new TextDecoder(),
  };
  let cancelled = false;
  let started = false;
  let finalFacts: ShelloutStreamPart | undefined;
  const watchAbort = new AbortController();

  const decodeChunk = (stream: StreamName, part: ShelloutStreamPart): string => {
    const raw = Buffer.from(part.dataBase64 ?? "", "base64");
    let text = decoders[stream].decode(raw, { stream: !part.settled });
    if (part.settled) text += decoders[stream].decode();
    return text;
  };

  return {
    runId,
    host,
    cwd,
    displayCwd,
    scriptPath,
    streams,
    readStream: (from: number, channel: StreamName): JobStreamRead => streams[channel].read(from),
    hasStarted: () => started,
    getFinalFacts: () => finalFacts,
    cancel: () => {
      cancelled = true;
      watchAbort.abort();
      void Promise.resolve(hosts.killRun?.(runId)).catch(() => undefined);
    },
    run: async (job): Promise<JobRunOutcome> => {
      const startedAt = Date.now();
      try {
        if (host !== undefined) {
          await hosts.startOn(host, requestPayload, {
            ...(owner === undefined ? {} : { owner }),
            jobRef: job.id,
          });
        } else if (typeof hosts.startLocal === "function") {
          await hosts.startLocal(requestPayload, {
            ...(owner === undefined ? {} : { owner }),
            jobRef: job.id,
          });
        } else {
          throw new Error("bash: shellout host service does not support local tmux runs");
        }
        if (cancelled || watchAbort.signal.aborted) {
          void Promise.resolve(hosts.killRun?.(runId)).catch(() => undefined);
          return { status: "killed", detail: "cancelled by the caller" };
        }
        started = true;
      } catch (error) {
        if (cancelled || watchAbort.signal.aborted) {
          return { status: "killed", detail: "cancelled by the caller" };
        }
        return {
          status: "failed",
          detail: errorMessage(error),
        };
      }

      const offsets: Record<StreamName, number> = { stdout: 0, stderr: 0 };
      const settled = new Set<StreamName>();
      let failures = 0;

      for (;;) {
        if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
        try {
          if (typeof hosts.watchRun === "function") {
            const activeStreams: StreamName[] = (["stdout", "stderr"] as const).filter(
              (stream) => !settled.has(stream),
            );
            for await (const event of hosts.watchRun({
              runId,
              streams: activeStreams,
              offsets,
              maxWaitMs: 15_000,
              signal: watchAbort.signal,
            })) {
              if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
              streams[event.stream].append(decodeChunk(event.stream, event));
              offsets[event.stream] = event.nextOffset;
              if (event.settled) {
                settled.add(event.stream);
                finalFacts ??= event;
              }
              const total = streams.stdout.totalChars + streams.stderr.totalChars;
              job.updateProgress?.(`running ${elapsed(Date.now() - startedAt)} · ${bytes(total)}`);
              if (settled.size === 2) break;
            }
          } else {
            const [out, err] = await Promise.all([
              settled.has("stdout")
                ? Promise.resolve(undefined)
                : hosts.readRun({
                    runId,
                    stream: "stdout",
                    offset: offsets.stdout,
                    maxMs: 5_000,
                  }),
              settled.has("stderr")
                ? Promise.resolve(undefined)
                : hosts.readRun({
                    runId,
                    stream: "stderr",
                    offset: offsets.stderr,
                    maxMs: 5_000,
                  }),
            ]);
            const entries: readonly (readonly [StreamName, ShelloutStreamPart | undefined])[] = [
              ["stdout", out],
              ["stderr", err],
            ];
            for (const [streamName, part] of entries) {
              if (part === undefined) continue;
              streams[streamName].append(decodeChunk(streamName, part));
              offsets[streamName] = part.nextOffset;
              if (part.settled) {
                settled.add(streamName);
                finalFacts ??= part;
              }
            }
          }
          failures = 0;
        } catch (error) {
          if (cancelled || watchAbort.signal.aborted) {
            return { status: "killed", detail: "cancelled by the caller" };
          }
          failures += 1;
          if (failures > 20) {
            return {
              status: "failed",
              detail: errorMessage(error),
            };
          }
          const waitMs = Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5));
          await abortableSleep(waitMs, watchAbort.signal);
          continue;
        }
        if (settled.size !== 2) continue;
        if (finalFacts === undefined) {
          return { status: "completed", detail: "exit facts unavailable" };
        }
        if (finalFacts.timedOut) return { status: "completed", detail: "timed out on the host" };
        if (finalFacts.signal !== null && finalFacts.signal !== undefined) {
          return { status: "killed", detail: `signal ${finalFacts.signal}` };
        }
        if (finalFacts.exitCode === null || finalFacts.exitCode === undefined) {
          return { status: "failed", detail: "run settled without exit facts" };
        }
        return { status: "completed", detail: `exit code: ${finalFacts.exitCode}` };
      }
    },
  };
}

/** Human byte size for the progress line. */
export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** Elapsed time as `2m14s` / `41s`. */
export function elapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  if (minutes === 0) return `${total}s`;
  return `${minutes}m${String(total % 60).padStart(2, "0")}s`;
}

/** Concatenate queued ring chunks for a partial result. */
export function deltaText(chunks: readonly (string | JobStreamChunk)[] | undefined): string {
  let text = "";
  for (const chunk of chunks ?? []) {
    if (typeof chunk === "string") text += chunk;
    else if (typeof chunk?.text === "string") text += chunk.text;
  }
  return text;
}

/** One-line label for the job roster. */
export function labelOf(args: BashArgs | undefined): string {
  const prefix = typeof args?.host === "string" && args.host !== "" ? `${args.host}: ` : "";
  const description = typeof args?.description === "string" ? args.description.trim() : "";
  if (description !== "") return `${prefix}${description}`.slice(0, 80);
  const raw =
    typeof args?.command === "string"
      ? args.command.replace(/\s+/g, " ").trim()
      : typeof args?.script === "string"
        ? args.script
        : typeof args?.language === "string"
          ? `${args.language} script`
          : "command";
  return `${prefix}${raw}`.slice(0, 80);
}

/**
 * Execute via `shelloutHosts` (remote `host` or local `tmux: true`), registered
 * as a `ctx.jobs` job with the exact same 60s foreground -> promoted discipline.
 */
export async function executeViaShellout(
  ctx: KagariContext,
  args: BashArgs,
  exec: ToolExecLike,
  sessionCwd: string | undefined,
): Promise<BashResult> {
  const hosts =
    typeof ctx.get === "function"
      ? (ctx.get("shelloutHosts") as ShelloutHostsServiceLike | undefined)
      : undefined;
  const host = typeof args.host === "string" && args.host !== "" ? args.host : undefined;
  const tmux = args.tmux === true;
  if (hosts === undefined) {
    throw new Error(
      `bash: ${host !== undefined ? `host ${host}` : "tmux"} needs the shellout host service (mount dsh-shellout)`,
    );
  }

  const language =
    args.language === "python" || args.language === "node"
      ? (args.language as ScriptLanguage)
      : undefined;

  let supCommand: string | undefined;
  let supScript: string | undefined;
  let scriptPath: string | undefined;
  if (typeof args.command === "string") {
    supCommand = args.command;
  } else if (typeof args.code === "string") {
    supScript = withShebang(args.code, language);
  } else if (typeof args.script === "string") {
    const loaded = await readLocalScript(ctx, args.script, sessionCwd, exec);
    scriptPath = loaded.path;
    supScript = withShebang(loaded.text, language);
  }

  const cwd =
    typeof args.workdir === "string" && args.workdir !== ""
      ? host === undefined
        ? resolveWorkdir(args.workdir, sessionCwd)
        : args.workdir
      : host === undefined
        ? sessionCwd
        : hosts.entryFor?.(host)?.cwd;
  const displayCwd = cwd ?? (host === undefined ? (sessionCwd ?? ".") : "(remote default)");
  const owner = exec.agent?.id;
  const runId = randomUUID();
  const timeoutMs =
    typeof hosts.maxTimeoutMs === "number" && hosts.maxTimeoutMs > 0
      ? hosts.maxTimeoutMs
      : DEFAULT_SUP_TIMEOUT_MS;

  const shellEnv = ctx.shellEnv as unknown as ShellEnvServiceLike;
  const jobs = ctx.jobs as unknown as BashJobsServiceLike;

  const requestPayload: Record<string, unknown> = {
    runId,
    ...(supCommand === undefined ? {} : { command: supCommand }),
    ...(supScript === undefined ? {} : { script: supScript }),
    ...(args.args === undefined ? {} : { args: args.args }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(host === undefined ? { env: shellEnv.collect(exec) } : {}),
    timeoutMs,
    ...(tmux ? { tmux: true } : {}),
  };

  const streams: Record<StreamName, BoundedStreamBuffer> = {
    stdout: new BoundedStreamBuffer(),
    stderr: new BoundedStreamBuffer(),
  };
  const decoders: Record<StreamName, TextDecoder> = {
    stdout: new TextDecoder(),
    stderr: new TextDecoder(),
  };
  let cancelled = false;
  let started = false;
  let finalFacts: ShelloutStreamPart | undefined;
  const startedAt = Date.now();

  const readJobStream = (from: number, channel: StreamName): JobStreamRead =>
    streams[channel].read(from);

  const decodeChunk = (stream: StreamName, part: ShelloutStreamPart): string => {
    const raw = Buffer.from(part.dataBase64 ?? "", "base64");
    let text = decoders[stream].decode(raw, { stream: !part.settled });
    if (part.settled) text += decoders[stream].decode();
    return text;
  };

  const watchAbort = new AbortController();
  const jobId = jobs.start({
    kind: "bash",
    label: labelOf(args),
    ...(owner === undefined ? {} : { owner }),
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    output: [
      { channel: "stdout", read: (from) => readJobStream(from, "stdout") },
      { channel: "stderr", read: (from) => readJobStream(from, "stderr") },
    ],
    run: (job) => {
      const done = (async (): Promise<JobRunOutcome> => {
        try {
          if (host !== undefined) {
            await hosts.startOn(host, requestPayload, {
              ...(owner === undefined ? {} : { owner }),
              jobRef: job.id,
            });
          } else if (typeof hosts.startLocal === "function") {
            await hosts.startLocal(requestPayload, {
              ...(owner === undefined ? {} : { owner }),
              jobRef: job.id,
            });
          } else {
            throw new Error("bash: shellout host service does not support local tmux runs");
          }
          if (cancelled || watchAbort.signal.aborted) {
            void Promise.resolve(hosts.killRun?.(runId)).catch(() => undefined);
            return { status: "killed", detail: "cancelled by the caller" };
          }
          started = true;
        } catch (error) {
          if (cancelled || watchAbort.signal.aborted) {
            return { status: "killed", detail: "cancelled by the caller" };
          }
          return {
            status: "failed",
            detail: errorMessage(error),
          };
        }

        const offsets: Record<StreamName, number> = { stdout: 0, stderr: 0 };
        const settled = new Set<StreamName>();
        let failures = 0;

        for (;;) {
          if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
          try {
            if (typeof hosts.watchRun === "function") {
              const activeStreams: StreamName[] = (["stdout", "stderr"] as const).filter(
                (stream) => !settled.has(stream),
              );
              for await (const event of hosts.watchRun({
                runId,
                streams: activeStreams,
                offsets,
                maxWaitMs: 15_000,
                signal: watchAbort.signal,
              })) {
                if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
                streams[event.stream].append(decodeChunk(event.stream, event));
                offsets[event.stream] = event.nextOffset;
                if (event.settled) {
                  settled.add(event.stream);
                  finalFacts ??= event;
                }
                const total = streams.stdout.totalChars + streams.stderr.totalChars;
                job.updateProgress(`running ${elapsed(Date.now() - startedAt)} · ${bytes(total)}`);
                if (settled.size === 2) break;
              }
            } else {
              const [out, err] = await Promise.all([
                settled.has("stdout")
                  ? Promise.resolve(undefined)
                  : hosts.readRun({
                      runId,
                      stream: "stdout",
                      offset: offsets.stdout,
                      maxMs: 5_000,
                    }),
                settled.has("stderr")
                  ? Promise.resolve(undefined)
                  : hosts.readRun({
                      runId,
                      stream: "stderr",
                      offset: offsets.stderr,
                      maxMs: 5_000,
                    }),
              ]);
              const entries: readonly (readonly [StreamName, ShelloutStreamPart | undefined])[] = [
                ["stdout", out],
                ["stderr", err],
              ];
              for (const [streamName, part] of entries) {
                if (part === undefined) continue;
                streams[streamName].append(decodeChunk(streamName, part));
                offsets[streamName] = part.nextOffset;
                if (part.settled) {
                  settled.add(streamName);
                  finalFacts ??= part;
                }
              }
            }
            failures = 0;
          } catch (error) {
            if (cancelled || watchAbort.signal.aborted) {
              return { status: "killed", detail: "cancelled by the caller" };
            }
            failures += 1;
            if (failures > 20) {
              return {
                status: "failed",
                detail: errorMessage(error),
              };
            }
            const waitMs = Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5));
            await abortableSleep(waitMs, watchAbort.signal);
            continue;
          }
          if (settled.size !== 2) continue;
          if (finalFacts === undefined) {
            return { status: "completed", detail: "exit facts unavailable" };
          }
          if (finalFacts.timedOut) return { status: "completed", detail: "timed out on the host" };
          if (finalFacts.signal !== null && finalFacts.signal !== undefined) {
            return { status: "killed", detail: `signal ${finalFacts.signal}` };
          }
          if (finalFacts.exitCode === null || finalFacts.exitCode === undefined) {
            return { status: "failed", detail: "run settled without exit facts" };
          }
          return { status: "completed", detail: `exit code: ${finalFacts.exitCode}` };
        }
      })();
      return {
        cancel: () => {
          cancelled = true;
          watchAbort.abort();
          void Promise.resolve(hosts.killRun?.(runId)).catch(() => undefined);
        },
        done,
      };
    },
  });

  const extraMeta = {
    ...(host === undefined ? {} : { host }),
    ...(scriptPath === undefined ? {} : { path: scriptPath }),
  };

  if (args.run_in_background === true) {
    return { kind: "background", jobId, cwd: displayCwd, ...extraMeta };
  }

  const stopForegroundJob = async (reason: string): Promise<void> => {
    try {
      jobs.kill?.(jobId, owner, reason);
    } catch {
      // Already settled or mock without kill support.
    }
    cancelled = true;
    watchAbort.abort();
    void Promise.resolve(hosts.killRun?.(runId)).catch(() => undefined);
    const settled = await jobs.wait?.(jobId, 1_000, owner).catch(() => undefined);
    if (settled !== undefined && settled.status !== "running" && settled.status !== "stopping") {
      try {
        jobs.remove?.(jobId, owner);
      } catch {
        // Already removed.
      }
    }
  };

  let view: JobViewLike;
  try {
    view = await jobs.wait(jobId, FOREGROUND_BUDGET_MS, owner, exec.signal);
  } catch {
    await stopForegroundJob("tool call aborted");
    throw new Error("bash: the call was aborted; the command was stopped");
  }

  if (view.status === "running" || view.status === "stopping") {
    if (!started) {
      await stopForegroundJob("timed out during preparation");
      return {
        kind: "foreground",
        cwd: displayCwd,
        exitCode: null,
        signal: null,
        timedOut: true,
        aborted: false,
        timeoutMs: FOREGROUND_BUDGET_MS,
        stdout: { text: "", truncated: false },
        stderr: { text: "", truncated: false },
        ...extraMeta,
      };
    }
    const read = jobs.read(jobId, owner);
    return {
      kind: "promoted",
      cwd: displayCwd,
      jobId,
      timeoutMs: FOREGROUND_BUDGET_MS,
      output: deltaText(read.chunks),
      ...extraMeta,
    };
  }

  jobs.remove(jobId, owner);
  if (view.status === "failed" && finalFacts === undefined) {
    throw new Error(`bash: ${view.detail ?? "remote execution failed"}`);
  }
  return {
    kind: "foreground",
    cwd: displayCwd,
    exitCode: finalFacts?.exitCode ?? null,
    signal: finalFacts?.signal ?? null,
    timedOut: finalFacts?.timedOut === true,
    aborted: false,
    timeoutMs: FOREGROUND_BUDGET_MS,
    stdout: { text: streams.stdout.text, truncated: streams.stdout.truncated },
    stderr: { text: streams.stderr.text, truncated: streams.stderr.truncated },
    ...extraMeta,
  };
}
