/**
 * Remote `host` and local `tmux` supervisor execution for `kagari-bash`.
 * @module plugins/bash/shellout
 */

import { randomUUID } from "node:crypto";

import type { KagariContext, ToolExecLike } from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import {
  type HostJobsServiceLike,
  type HostShellEnvServiceLike,
  type JobHandleLike,
  type JobReadResultLike,
  type JobRunOutcome,
  type JobStartSpec,
  type JobStreamChunk,
  type JobStreamRead,
  type JobViewLike,
  requireService,
  type ShelloutHostsServiceLike,
  type ShelloutStreamPart,
  type StreamName,
} from "../lib/host-services.ts";
import { abortableSleep } from "../lib/runtime-utils.ts";
import { BoundedStreamBuffer } from "../lib/stream-buffer.ts";
import {
  type BashArgs,
  type BashBackgroundResult,
  type BashForegroundResult,
  type BashPromotedResult,
  type BashResult,
  bytes,
  type CollectedStream,
  deltaText,
  elapsed,
  FOREGROUND_BUDGET_MS,
  labelOf,
  type ShelloutRunController,
} from "./bash-types.ts";
import { type ScriptLanguage, withShebang } from "./interpreters.ts";
import { readLocalScript, resolveWorkdir } from "./scratch.ts";

export {
  type BashArgs,
  type BashBackgroundResult,
  type BashForegroundResult,
  type BashPromotedResult,
  type BashResult,
  bytes,
  type CollectedStream,
  deltaText,
  elapsed,
  FOREGROUND_BUDGET_MS,
  labelOf,
  type ShelloutRunController,
};
export type {
  HostJobsServiceLike as BashJobsServiceLike,
  HostShellEnvServiceLike as ShellEnvServiceLike,
  JobHandleLike,
  JobReadResultLike,
  JobRunOutcome,
  JobStartSpec,
  JobStreamChunk,
  JobStreamRead,
  JobViewLike,
  ShelloutHostsServiceLike,
};

/** Default remote supervisor ceiling when `shelloutHosts.maxTimeoutMs` is absent. */
const DEFAULT_SUP_TIMEOUT_MS = 600_000;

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

  const shellEnv = ctx.shellEnv;
  const requestPayload: Record<string, unknown> = {
    runId,
    ...(supCommand === undefined ? {} : { command: supCommand }),
    ...(supScript === undefined ? {} : { script: supScript }),
    ...(args.args === undefined ? {} : { args: args.args }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(host === undefined && shellEnv !== undefined ? { env: shellEnv.collect(exec) } : {}),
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
              offsets[streamName] = part.nextOffset ?? offsets[streamName];
              if (part.settled === true) {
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
  const host = typeof args.host === "string" && args.host !== "" ? args.host : undefined;
  const tmux = args.tmux === true;
  const controller = await prepareShelloutRun(ctx, args, exec, { sessionCwd, host, tmux });
  const owner = exec.agent?.id;
  const jobs = requireService(ctx.jobs, "kagari-bash", "jobs");

  const jobId = jobs.start({
    kind: "bash",
    label: labelOf(args),
    ...(owner === undefined ? {} : { owner }),
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    output: [
      { channel: "stdout", read: (from) => controller.readStream(from, "stdout") },
      { channel: "stderr", read: (from) => controller.readStream(from, "stderr") },
    ],
    run: (job) => ({
      cancel: () => controller.cancel(),
      done: controller.run(job),
    }),
  });

  const extraMeta = {
    ...(host === undefined ? {} : { host }),
    ...(controller.scriptPath === undefined ? {} : { path: controller.scriptPath }),
  };

  if (args.run_in_background === true) {
    return { kind: "background", jobId, cwd: controller.displayCwd, ...extraMeta };
  }

  const stopForegroundJob = async (reason: string): Promise<void> => {
    try {
      jobs.kill?.(jobId, owner, reason);
    } catch {
      // Already settled or mock without kill support.
    }
    controller.cancel();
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
    if (!controller.hasStarted()) {
      await stopForegroundJob("timed out during preparation");
      return {
        kind: "foreground",
        cwd: controller.displayCwd,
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
      cwd: controller.displayCwd,
      jobId,
      timeoutMs: FOREGROUND_BUDGET_MS,
      output: deltaText(read.chunks),
      ...extraMeta,
    };
  }

  jobs.remove(jobId, owner);
  const finalFacts = controller.getFinalFacts();
  if (view.status === "failed" && finalFacts === undefined) {
    throw new Error(`bash: ${view.detail ?? "remote execution failed"}`);
  }
  return {
    kind: "foreground",
    cwd: controller.displayCwd,
    exitCode: finalFacts?.exitCode ?? null,
    signal: finalFacts?.signal ?? null,
    timedOut: finalFacts?.timedOut === true,
    aborted: false,
    timeoutMs: FOREGROUND_BUDGET_MS,
    stdout: {
      text: controller.streams.stdout.text,
      truncated: controller.streams.stdout.truncated,
    },
    stderr: {
      text: controller.streams.stderr.text,
      truncated: controller.streams.stderr.truncated,
    },
    ...extraMeta,
  };
}
