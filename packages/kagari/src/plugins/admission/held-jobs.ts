/**
 * Held-job registration, silent expiry, bypass execution, and notice rendering
 * for `kagari-admission`.
 * @module plugins/admission/held-jobs
 */

import type { AdmissionVerdict } from "dsh-shell-policy";
import type { AgentLike, KagariContext, ToolExecLike } from "../../types/dsh.ts";
import {
  buildInterpreterCommand,
  resolveInterpreter,
  type ScriptLanguage,
} from "../bash/interpreters.ts";
import { materializeScratch, resolveWorkdir } from "../bash/scratch.ts";
import { type BashArgs, prepareShelloutRun } from "../bash/shellout.ts";
import { errorMessage } from "../lib/errors.ts";
import { clearHeldJob, markHeldJob } from "../lib/held-jobs.ts";
import {
  type JobRunOutcome,
  requireService,
  type SandboxPolicyServiceLike,
  type ShellProcessLike,
} from "../lib/host-services.ts";

/** Shortest justification a held release accepts, in characters. */
export const MIN_BYPASS_REASON = 24;
export const DEFAULT_HELD_TTL_MS = 10 * 60 * 1000;
/** Waiter horizon for a held job; the registry settles it long before this. */
const HELD_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
/** Maximum length of an inline-code preview shown on a held job record. */
const INLINE_PREVIEW_LIMIT = 120;

/**
 * Derive the display command for a held job: uses `command` when present, or a
 * bounded single-line preview of inline `code` when holding `bash({ code })`.
 */
export function heldCommandPreview(command: unknown, code: unknown, language?: string): string {
  if (typeof command === "string" && command !== "") return command;
  if (typeof code !== "string" || code.trim() === "") return "";
  const collapsed = code.trim().replace(/\s+/gu, " ");
  const preview =
    collapsed.length > INLINE_PREVIEW_LIMIT
      ? `${collapsed.slice(0, INLINE_PREVIEW_LIMIT - 3)}...`
      : collapsed;
  return typeof language === "string" && language !== "" ? `[${language}] ${preview}` : preview;
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

export interface HeldRecord {
  jobId: string;
  readonly owner: string;
  readonly rule: AdmissionVerdict;
  readonly command: string;
  readonly host?: string;
  readonly workdir?: string;
  readonly tmux?: boolean;
  readonly ttlMs: number;
  readonly gate: Deferred<string>;
  readonly heldByJobs: boolean;
  readonly abortSilence: () => void;
  readonly cancel: (reason?: string) => void;
}

export interface JobBypassValue {
  readonly accepted: boolean;
  readonly jobId: string;
  readonly reason?: string;
  readonly justification?: string;
}

/** Resolve on the first of bypass/cancel/expiry. */
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function heldText(record: HeldRecord): string {
  const targetParts: string[] = [];
  if (record.host !== undefined) targetParts.push(`host=${record.host}`);
  if (record.tmux === true) targetParts.push("tmux=true");
  if (record.workdir !== undefined) targetParts.push(`workdir=${record.workdir}`);
  const lines = [
    `[job ${record.jobId} is held by kagari admission — not executed]`,
    `- matched rule: ${record.rule.id} ("${record.command}")`,
    ...(targetParts.length > 0 ? [`- target: ${targetParts.join(", ")}`] : []),
    `- reason: ${record.rule.reason}`,
    `- to confirm execution: job_bypass({ job_id: "${record.jobId}", reason: "<why this must run as written>" })`,
    `- to cancel: job_kill("${record.jobId}") — or do nothing; held jobs auto-cancel after ${record.ttlMs}ms`,
  ];
  return lines.join("\n");
}

function statusOf(proc: ShellProcessLike): string {
  if (proc.exitCode === null) return `signal ${proc.signal ?? "unknown"}`;
  return `exit code: ${proc.exitCode}`;
}

export function promotedText(value: { readonly jobId: string; readonly output?: string }): string {
  return [
    `[command moved to background job ${value.jobId} before it finished]`,
    `- follow up with job_output("${value.jobId}"); stop with job_kill("${value.jobId}")`,
    "- was a long task intended here? if not, kill it now instead of leaving it running",
    "- services and long-lived watchers belong in tmux/systemd, not the job registry",
    ...(value.output === "" || value.output === undefined ? [] : ["", value.output]),
  ].join("\n");
}

/** Register a held job that awaits `job_bypass` or auto-cancels after `ttlMs`. */
export async function holdCommand(
  ctx: KagariContext,
  pluginName: string,
  exec: ToolExecLike & { readonly agent: AgentLike },
  command: string,
  rule: AdmissionVerdict,
  held: Map<string, HeldRecord>,
  ttlMs: number,
): Promise<HeldRecord> {
  const jobs = requireService(ctx.jobs, pluginName, "jobs");

  const args = (exec.arguments ?? {}) as BashArgs;
  const host = typeof args.host === "string" && args.host !== "" ? args.host : undefined;
  const tmux = args.tmux === true;
  const requestedWorkdir =
    typeof args.workdir === "string" && args.workdir !== "" ? args.workdir : undefined;
  const workingDirectory = ctx.workingDirectory;
  if (workingDirectory === undefined) {
    throw new Error("kagari-admission: workingDirectory service is unavailable");
  }
  const sessionCwd = await workingDirectory.ensure(exec.agent, exec.signal);
  const useShellout = host !== undefined || tmux;

  const shelloutRun = useShellout
    ? await prepareShelloutRun(ctx, args, exec, { sessionCwd, host, tmux })
    : undefined;

  const localWorkdir = useShellout
    ? undefined
    : (resolveWorkdir(requestedWorkdir, sessionCwd) ?? sessionCwd);
  const sandboxPolicy = ctx.get?.("sandboxPolicy") as SandboxPolicyServiceLike | undefined;
  const policy =
    sandboxPolicy === undefined
      ? undefined
      : sandboxPolicy.resolve?.({ session: exec.agent.session });
  const inlineCode =
    !useShellout &&
    typeof args.code === "string" &&
    args.code !== "" &&
    (args.language === "python" || args.language === "node")
      ? { code: args.code, language: args.language as ScriptLanguage }
      : undefined;
  const spec =
    useShellout || inlineCode !== undefined
      ? undefined
      : requireService(ctx.shell, pluginName, "shell").resolve({
          command,
          workdir: localWorkdir,
          dshEnv: requireService(ctx.shellEnv, pluginName, "shellEnv").collect(exec),
          onExpiry: "kill",
          ...(policy === undefined ? {} : { sandboxPolicy: policy }),
        });

  const controller = new AbortController();
  const gate = deferred<string>();
  // Declared before `start` because the quiet waiter is armed once it returns,
  // and the release/expiry/cancel paths abort it so the 7-day waiter never leaks.
  const silence = new AbortController();
  const abortSilence = (): void => {
    if (!silence.signal.aborted) {
      silence.abort();
    }
  };
  const heldByJobs = jobs.supportsHeldJobs === true && typeof jobs.release === "function";
  let proc: ShellProcessLike | undefined;
  let cancelJob: (reason?: string) => void = (reason) => {
    gate.resolve(reason ?? "killed");
    controller.abort();
    shelloutRun?.cancel();
    proc?.kill();
    abortSilence();
    if (record.jobId !== "") {
      held.delete(record.jobId);
      clearHeldJob(ctx.jobs, record.jobId);
    }
  };
  const displayWorkdir = useShellout
    ? (shelloutRun?.cwd ?? requestedWorkdir)
    : requestedWorkdir !== undefined
      ? localWorkdir
      : undefined;
  const label = host !== undefined ? `@${host}: ${command}` : command;
  const record: HeldRecord = {
    jobId: "",
    owner: exec.agent.id,
    rule,
    command,
    ...(host === undefined ? {} : { host }),
    ...(displayWorkdir === undefined ? {} : { workdir: displayWorkdir }),
    ...(tmux ? { tmux: true } : {}),
    ttlMs,
    gate,
    heldByJobs,
    abortSilence,
    cancel: (reason) => cancelJob(reason),
  };
  const jobId = jobs.start({
    kind: "bash",
    label,
    owner: exec.agent.id,
    ...(heldByJobs ? { held: true } : {}),
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    output: [
      {
        channel: "stdout",
        read: (from) =>
          shelloutRun !== undefined
            ? shelloutRun.readStream(from, "stdout")
            : proc === undefined
              ? { text: "", nextOffset: from, lossy: false }
              : proc.observed.stdout.readFrom(from),
      },
      {
        channel: "stderr",
        read: (from) =>
          shelloutRun !== undefined
            ? shelloutRun.readStream(from, "stderr")
            : proc === undefined
              ? { text: "", nextOffset: from, lossy: false }
              : proc.observed.stderr.readFrom(from),
      },
    ],
    run: (job) => {
      // Mark before `ctx.jobs.start` emits `registered` so turn-guard never treats
      // an unexecuted held command as a live background job.
      markHeldJob(ctx.jobs, job.id);
      let execution: Promise<JobRunOutcome> | undefined;
      const execute = (): Promise<JobRunOutcome> => {
        if (execution !== undefined) return execution;
        execution = (async (): Promise<JobRunOutcome> => {
          let settleScratch: (() => void) | undefined;
          try {
            if (shelloutRun !== undefined) {
              const outcome = await shelloutRun.run(job);
              held.delete(job.id);
              clearHeldJob(ctx.jobs, job.id);
              return outcome;
            }
            const localShell = requireService(ctx.shell, pluginName, "shell");
            let effectiveSpec = spec;
            if (inlineCode !== undefined) {
              const scratch = await materializeScratch(ctx, inlineCode, localWorkdir, exec);
              settleScratch = scratch.settle;
              const scriptArgs = Array.isArray(args.args)
                ? args.args.filter((item): item is string => typeof item === "string")
                : [];
              const runCmd = buildInterpreterCommand(
                resolveInterpreter(inlineCode.language),
                scratch.path,
                scriptArgs,
              );
              effectiveSpec = localShell.resolve({
                command: runCmd,
                workdir: localWorkdir,
                dshEnv: requireService(ctx.shellEnv, pluginName, "shellEnv").collect(exec),
                onExpiry: "kill",
                ...(policy === undefined ? {} : { sandboxPolicy: policy }),
              });
            }
            proc = await localShell.execute({ ...effectiveSpec, signal: controller.signal });
            await proc.done;
            held.delete(job.id);
            clearHeldJob(ctx.jobs, job.id);
            return {
              status: proc.status === "killed" ? "killed" : "completed",
              detail: statusOf(proc),
            };
          } catch (error) {
            held.delete(job.id);
            clearHeldJob(ctx.jobs, job.id);
            return {
              status: "failed",
              detail: errorMessage(error),
            };
          } finally {
            settleScratch?.();
          }
        })();
        return execution;
      };
      const done = (async (): Promise<JobRunOutcome> => {
        const verdict = await new Promise<string>((resolve) => {
          const timer = setTimeout(() => resolve("held-expired"), ttlMs);
          timer.unref?.();
          void gate.promise.then((value) => {
            clearTimeout(timer);
            resolve(value);
          });
        });
        if (verdict !== "bypass") {
          held.delete(job.id);
          clearHeldJob(ctx.jobs, job.id);
          abortSilence();
          return { status: "killed", detail: verdict };
        }
        // The model released it: give the notice back before the command runs.
        clearHeldJob(ctx.jobs, job.id);
        abortSilence();
        return await execute();
      })();
      const cancel = (reason?: string): void => {
        gate.resolve(reason ?? "killed");
        controller.abort();
        shelloutRun?.cancel();
        proc?.kill();
        abortSilence();
        held.delete(job.id);
        clearHeldJob(ctx.jobs, job.id);
      };
      cancelJob = cancel;
      return {
        start: execute,
        cancel,
        done,
      };
    },
  });

  // Hold the settlement silent while the command is only held: the deny result
  // already told the model what happened, so a later "expired" notice is noise.
  // Releasing, expiring, cancelling, or disposing aborts this waiter so it
  // never lingers for the 7-day horizon.
  void jobs.wait(jobId, HELD_WAIT_MS, exec.agent.id, silence.signal).catch((error) => {
    if (silence.signal.aborted) return;
    ctx.logger?.warn?.(
      `kagari-admission: held job ${jobId} lost its quiet waiter: ${String(error)}`,
    );
  });

  record.jobId = jobId;
  markHeldJob(ctx.jobs, jobId);
  held.set(jobId, record);
  return record;
}
