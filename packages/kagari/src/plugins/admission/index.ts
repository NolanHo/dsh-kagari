/**
 * `kagari-admission` — pre-execution rules for bash/pwsh.
 *
 * Two policies:
 * - forbidden: fail loud; the command never runs.
 * - held: a job is registered but no process starts. The model releases it
 *   with `job_bypass`; an unconfirmed held job auto-cancels after the TTL and
 *   settles through the jobs registry.
 *
 * There is no tool pre-execute "defer" decision, so a held call returns a deny
 * result whose reason carries the job id and bypass instructions. The job is
 * the authoritative handle: job_output/job_kill work on it like any job.
 *
 * A held command that is never released expires silently. Its settlement is
 * kept awaited, which is the host's signal that the completion was already
 * delivered, so no "finished [status: killed, held-expired]" notice arrives
 * for a command that never ran. A released command aborts that waiter first,
 * so its own completion still notifies like any other job.
 *
 * The plugin also formats promoted bash job notices consistently with kagari's
 * background-job wording.
 *
 * The compiled rules are also published as the `kagariAdmission` service, so a
 * kagari-owned probe that runs a command outside the bash tool applies the same
 * judgement the tool hook applies. Provider and consumer share one entry-local
 * isolation realm: a service published outside such a realm lands in the root
 * realm, and the agent-preset registry refuses to mount the whole preset.
 * @module plugins/admission
 */

import type {
  AgentLike,
  Disposer,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import { clearHeldJob, markHeldJob } from "../lib/held-jobs.ts";
import { isReviewChild } from "../lib/review-children.ts";
import { resolvePromptTier } from "../lib/tier.ts";
import {
  type AdmissionVerdict,
  judgeInlineCode,
  judgeShellStatements,
  parseShellStatements,
} from "dsh-shell-policy";
import { recordJobStarted } from "../lib/turn-wait-state.ts";
import {
  buildInterpreterCommand,
  resolveInterpreter,
  type ScriptLanguage,
} from "../bash/interpreters.ts";
import { materializeScratch, resolveWorkdir } from "../bash/scratch.ts";
import { type BashArgs, prepareShelloutRun } from "../bash/shellout.ts";

export const name = "kagari-admission";

export const inject = ["tools", "jobs", "shell", "shellEnv", "workingDirectory"];

/** Shortest justification a held release accepts, in characters. */
const MIN_BYPASS_REASON = 24;

const DEFAULT_HELD_TTL_MS = 10 * 60 * 1000;
/** Waiter horizon for a held job; the registry settles it long before this. */
const HELD_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

export interface AdmissionRuleConfig {
  readonly id: string;
  readonly pattern: string;
  readonly flags?: string;
  readonly unless?: string;
  readonly policy: "forbidden" | "held";
  readonly reason: string;
}

export interface AdmissionPluginConfig {
  readonly rules?: readonly AdmissionRuleConfig[];
  readonly heldTtlMs?: number;
}

interface CompiledRule extends AdmissionRuleConfig {
  readonly regex: RegExp;
  readonly unlessRegex?: RegExp;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

interface HeldRecord {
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
}

interface ObservedStreamLike {
  readFrom(from: number): {
    readonly text: string;
    readonly nextOffset: number;
    readonly lossy: boolean;
  };
}

interface ShellProcessLike {
  readonly status?: string;
  readonly exitCode: number | null;
  readonly signal?: string | null;
  readonly done: Promise<unknown>;
  readonly observed: {
    readonly stdout: ObservedStreamLike;
    readonly stderr: ObservedStreamLike;
  };
  kill(): void;
}

interface HostShellServiceLike {
  resolve(request: Record<string, unknown>): Record<string, unknown>;
  execute(spec: Record<string, unknown>): Promise<ShellProcessLike>;
}

interface HostShellEnvServiceLike {
  collect(exec: ToolExecLike): Record<string, string | undefined>;
}

interface SandboxPolicyServiceLike {
  resolve(options: { readonly session?: unknown }): unknown;
}

interface JobRunOutcome {
  readonly status: "completed" | "killed" | "failed";
  readonly detail: string;
}

interface HostJobsServiceLike {
  readonly supportsHeldJobs?: boolean;
  start(spec: {
    readonly kind: string;
    readonly label: string;
    readonly owner: string;
    readonly held?: boolean;
    readonly toolCall: { readonly callId?: string; readonly rootCallId?: unknown };
    readonly output: readonly {
      readonly channel: string;
      readonly read: (from: number) => {
        readonly text: string;
        readonly nextOffset: number;
        readonly lossy: boolean;
      };
    }[];
    readonly run: (job: { readonly id: string }) => {
      readonly start: () => Promise<JobRunOutcome>;
      readonly cancel: (reason?: string) => void;
      readonly done: Promise<JobRunOutcome>;
    };
  }): string;
  wait(jobId: string, timeoutMs: number, owner: string, signal?: AbortSignal): Promise<unknown>;
  release?(jobId: string, owner: string | undefined): void;
}

interface ExtendedEventContext {
  on(
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: { readonly prepend?: boolean },
  ): Disposer;
}

interface JobBypassValue {
  readonly accepted: boolean;
  readonly jobId: string;
  readonly reason?: string;
  readonly justification?: string;
}

interface AdmissionToolRegistrarLike {
  readonly supportsHeldDecision?: boolean;
  register<TArgs extends Record<string, unknown>, TValue>(
    definition: {
      readonly name: string;
      readonly description: string;
      readonly parameters: Record<string, unknown>;
      readonly output: {
        readonly schema: Record<string, unknown>;
        readonly render: (
          args: TArgs,
          value: TValue,
        ) => readonly { readonly type: "text"; readonly text: string }[];
        readonly presentationMeta: (args: TArgs, value: TValue) => Record<string, unknown>;
      };
      presentCall(args: TArgs): Record<string, unknown>;
      presentResult(
        args: TArgs,
        result: ToolResultLike & { readonly meta?: Record<string, unknown> },
      ): Record<string, unknown> | undefined;
      isConcurrencySafe(): boolean;
      execute(args: TArgs, exec: ToolExecLike): Promise<TValue>;
    },
    options?: { readonly when?: (context: { readonly agent?: AgentLike }) => boolean },
  ): unknown;
}

const DEFAULT_RULES: readonly AdmissionRuleConfig[] = [
  {
    id: "rm-rf-root",
    pattern: "\\brm\\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\\s+/(?:\\s|$)",
    policy: "forbidden",
    reason: "recursive force delete of the filesystem root",
  },
  {
    id: "chmod-777-root",
    pattern: "\\bchmod\\s+-R\\s+777\\s+/(?:\\s|$)",
    policy: "forbidden",
    reason: "recursive world-writable permissions on the root",
  },
  {
    id: "raw-device-write",
    pattern: "\\bdd\\b[^\\n]*\\bof=/dev/",
    policy: "forbidden",
    reason: "raw device write",
  },
  {
    id: "mkfs",
    pattern: "\\bmkfs(?:\\.[a-z0-9]+)?\\b",
    policy: "forbidden",
    reason: "filesystem format",
  },
  {
    id: "unbounded-scan",
    pattern: "\\b(?:find|rg|du)\\s+/(?:\\s|$)",
    policy: "held",
    reason: "unbounded disk scan",
  },
  {
    id: "recursive-rm",
    pattern: "\\brm\\s+-[a-z]*r",
    policy: "held",
    reason: "recursive delete",
  },
  {
    // A pattern kill can match processes the caller never considered; the rule
    // asks for an exact PID instead, which is also what a human would do.
    id: "pattern-kill",
    pattern: "\\b(?:pkill|killall)\\b",
    policy: "forbidden",
    reason: "pattern-based process kill; locate the PID with pgrep -a, verify it, then kill <PID>",
  },
  {
    // Detaching leaves a process nothing observes; a managed job settles, streams
    // and survives the turn — so a local detach is refused outright instead of
    // held. A held rule is only as strong as the model's willingness to release
    // it, and the release had become a reflex.
    //
    // `unless` keeps the rule honest about what it can actually manage: a detach
    // nested inside a remote invocation (ssh, a container exec, a scheduler CLI)
    // starts a process on another machine, where no DSH job can reach it and
    // run_in_background is not an alternative.
    //
    // The pattern only matches the word in COMMAND POSITION (start, after `;` `&`
    // `|`, or after shell keywords), because a forbidden rule has no escape: a
    // grep for the word, or a heredoc quoting it, must not be blocked forever.
    id: "detached-process",
    pattern:
      "(?:^|[;&|]|\\bthen\\b|\\bdo\\b|\\belse\\b|\\bexec\\b)\\s*(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*\\b(?:nohup|disown)\\b",
    unless: "\\b(?:ssh|kubectl|oc|docker|podman|gcloud|srun|ray)\\b",
    policy: "forbidden",
    reason:
      "detaching a local background process; use run_in_background (a managed job) instead — a detach inside a remote command is exempt",
  },
  {
    // A long sleep prints nothing, so a live wait renders exactly like a dead
    // one: neither the owner nor the model can tell "still working" from
    // "hung" until it ends, and the owner's only recourse is to interrupt.
    // Held rather than forbidden: a deliberate wait can still be released.
    id: "silent-wait",
    pattern: "\\bsleep\\s+(?:[6-9]\\d|\\d{3,})(?:\\.\\d+)?\\b|\\bsleep\\s+\\d+[smh]\\b",
    policy: "held",
    reason:
      "a long silent sleep is indistinguishable from a hung command; " +
      "start it as a background job when the wait itself must be watchable",
  },
  {
    // The pathology: a producer is started, then a poll loop is wrapped in its
    // own deadline. Nothing inside the loop can see the producer die, so it
    // burns the whole wrapper — an hour of turn spent on a fact already false.
    // `job_output({ job_id, match })` answers that question from the job's own settle event.
    id: "poll-loop",
    pattern: "\\btimeout\\s+\\d{3,}[^\\n]*\\b(?:while|until)\\b[^\\n]*\\bsleep\\b",
    policy: "held",
    reason:
      "a long timeout wrapper around a poll loop cannot see its producer die; " +
      "start the work as a background job and wait on it with job_output({ job_id, match })",
  },
  {
    id: "pipe-to-shell",
    pattern: "\\bcurl\\b[^\\n]*\\|\\s*(?:ba|z)?sh\\b",
    policy: "held",
    reason: "piping a download into a shell",
  },
];

/** Resolve on the first of bypass/cancel/expiry. */
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function heldText(record: HeldRecord): string {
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

/** Test one compiled rule; a stateful `g`/`y` flag must not skip the next check. */
function matches(rule: CompiledRule, command: string): boolean {
  rule.regex.lastIndex = 0;
  if (!rule.regex.test(command)) return false;
  // `unless` is the escape hatch the rule itself defines: a rule about local
  // detachment must not fire on a command that detaches inside another machine,
  // where the job registry cannot reach the process at all.
  if (rule.unlessRegex === undefined) return true;
  rule.unlessRegex.lastIndex = 0;
  return !rule.unlessRegex.test(command);
}

async function hold(
  ctx: KagariContext,
  exec: ToolExecLike & { readonly agent: AgentLike },
  command: string,
  rule: AdmissionVerdict,
  held: Map<string, HeldRecord>,
  ttlMs: number,
): Promise<HeldRecord> {
  const shell = ctx.shell as unknown as HostShellServiceLike;
  const shellEnv = ctx.shellEnv as unknown as HostShellEnvServiceLike;
  const jobs = ctx.jobs as unknown as HostJobsServiceLike;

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
      : sandboxPolicy.resolve({ session: exec.agent.session });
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
      : shell.resolve({
          command,
          workdir: localWorkdir,
          dshEnv: shellEnv.collect(exec),
          onExpiry: "kill",
          ...(policy === undefined ? {} : { sandboxPolicy: policy }),
        });

  const controller = new AbortController();
  const gate = deferred<string>();
  // Declared before `start` because the quiet waiter is armed once it returns,
  // and the release path aborts it before the command runs.
  const silence = new AbortController();
  const heldByJobs = jobs.supportsHeldJobs === true && typeof jobs.release === "function";
  let proc: ShellProcessLike | undefined;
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
      // The quiet waiter cannot be armed from inside `run`: the registry calls
      // it *before* committing the record, so a `wait` here throws
      // JOB_NOT_FOUND. That was swallowed by a bare `.catch`, which left no
      // waiter — and the "held-expired" notice this silence exists to prevent
      // went out anyway. It is armed after `start` returns; see below.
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
              effectiveSpec = shell.resolve({
                command: runCmd,
                workdir: localWorkdir,
                dshEnv: shellEnv.collect(exec),
                onExpiry: "kill",
                ...(policy === undefined ? {} : { sandboxPolicy: policy }),
              });
            }
            proc = await shell.execute({ ...effectiveSpec, signal: controller.signal });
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
          return { status: "killed", detail: verdict };
        }
        // The model released it: give the notice back before the command runs.
        clearHeldJob(ctx.jobs, job.id);
        silence.abort();
        return await execute();
      })();
      return {
        start: execute,
        cancel: (reason) => {
          gate.resolve(reason ?? "killed");
          controller.abort();
          shelloutRun?.cancel();
          proc?.kill();
          held.delete(job.id);
          clearHeldJob(ctx.jobs, job.id);
        },
        done,
      };
    },
  });

  // Hold the settlement silent while the command is only held: the deny result
  // already told the model what happened, so a later "expired" notice is noise.
  // Releasing aborts this waiter, and the released command's completion then
  // notifies normally. Nobody awaits this waiter, so a failure here is logged
  // rather than swallowed: a silently missing waiter is exactly the bug above.
  void jobs
    .wait(jobId, HELD_WAIT_MS, exec.agent.id, silence.signal)
    .catch((error) =>
      ctx.logger?.warn?.(
        `kagari-admission: held job ${jobId} lost its quiet waiter: ${String(error)}`,
      ),
    );

  record.jobId = jobId;
  markHeldJob(ctx.jobs, jobId);
  held.set(jobId, record);
  return record;
}

function promotedText(value: { readonly jobId: string; readonly output?: string }): string {
  return [
    `[command moved to background job ${value.jobId} before it finished]`,
    `- follow up with job_output("${value.jobId}"); stop with job_kill("${value.jobId}")`,
    "- was a long task intended here? if not, kill it now instead of leaving it running",
    "- services and long-lived watchers belong in tmux/systemd, not the job registry",
    ...(value.output === "" || value.output === undefined ? [] : ["", value.output]),
  ].join("\n");
}

export function apply(ctx: KagariContext, config: AdmissionPluginConfig = {}): void {
  const configuredRules =
    Array.isArray(config.rules) && config.rules.length > 0 ? config.rules : undefined;
  const customRules = configuredRules !== undefined;
  const rules = configuredRules ?? DEFAULT_RULES;
  const ttlMs =
    typeof config.heldTtlMs === "number" && config.heldTtlMs > 0
      ? config.heldTtlMs
      : DEFAULT_HELD_TTL_MS;
  const compiled: CompiledRule[] = rules.map((rule) => ({
    ...rule,
    regex: new RegExp(rule.pattern, rule.flags ?? ""),
    ...(typeof rule.unless === "string"
      ? { unlessRegex: new RegExp(rule.unless, rule.flags ?? "") }
      : {}),
  }));
  /** jobId -> held record. */
  const held = new Map<string, HeldRecord>();
  /** Agents that have seen at least one held job in this session (monotonic for KV-Cache stability). */
  const sawHeldAgent = new Set<string>();

  const tools = ctx.tools as unknown as AdmissionToolRegistrarLike;
  const jobs = ctx.jobs as unknown as HostJobsServiceLike;
  const eventsCtx = ctx as unknown as ExtendedEventContext;

  /**
   * Evaluate one shell command: uses POSIX command-position lexing for built-in rules,
   * or custom regex rules when explicitly configured via `config.rules`.
   */
  function evaluateCommand(
    command: string,
    options: { readonly remoteHost?: boolean } = {},
  ): AdmissionVerdict | undefined {
    if (typeof command !== "string" || command === "") return undefined;
    if (customRules) {
      const remoteHost = options.remoteHost === true;
      const rule = compiled.find((candidate) => {
        if (remoteHost && candidate.id === "detached-process") return false;
        return matches(candidate, command);
      });
      return rule === undefined
        ? undefined
        : { policy: rule.policy, id: rule.id, reason: rule.reason };
    }
    return judgeShellStatements(parseShellStatements(command), options);
  }

  // A kagari-owned probe runs outside the bash tool, so the tool hook never
  // sees it; this service gives it the same rules and the same verdict.
  ctx.provide?.(
    "kagariAdmission",
    Object.freeze({
      /**
       * Judge one command against the admission rules.
       * @param command - the command line about to run.
       * @param options - optional execution context (`remoteHost` exempts local detach rules).
       * @returns matched verdict or `undefined`.
       */
      judge(
        command: string,
        options?: { readonly remoteHost?: boolean },
      ): AdmissionVerdict | undefined {
        return evaluateCommand(command, options);
      },
    }),
  );

  ctx.effect?.(() => {
    const offDisposed = eventsCtx.on("agent/disposed", (rawPayload) => {
      const record =
        rawPayload !== null && rawPayload !== undefined && typeof rawPayload === "object"
          ? (rawPayload as { readonly agent?: AgentLike; readonly id?: unknown })
          : undefined;
      const disposedId =
        typeof record?.agent?.id === "string"
          ? record.agent.id
          : typeof record?.id === "string"
            ? record.id
            : undefined;
      if (disposedId !== undefined) sawHeldAgent.delete(disposedId);
    });
    return () => {
      offDisposed();
      sawHeldAgent.clear();
    };
  }, "kagari-admission.agent-disposed");

  ctx.effect?.(
    () =>
      eventsCtx.on(
        "tools/pre-execute",
        async (rawExec, rawNext) => {
          const exec = rawExec as ToolExecLike;
          const next = rawNext as () => unknown;
          // Inspector Sidecars (`kagari-goal-review`) enforce strict read-only denial
          // themselves; never register held jobs for them ahead of goal-review.
          if (exec.agent !== undefined && isReviewChild(exec.agent.id)) return next();
          if (exec.name !== "bash" && exec.name !== "pwsh") return next();
          const command = exec.arguments?.command;
          const code = exec.arguments?.code;
          const language =
            typeof exec.arguments?.language === "string" ? exec.arguments.language : undefined;
          const remoteHost = typeof exec.arguments?.host === "string" && exec.arguments.host !== "";
          const rule =
            typeof command === "string" && command !== ""
              ? evaluateCommand(command, { remoteHost })
              : typeof code === "string" && code !== ""
                ? judgeInlineCode(code, language)
                : undefined;
          if (rule === undefined) return next();

          if (rule.policy === "forbidden") {
            const reason = `KAGARI_FORBIDDEN: matched rule "${rule.id}": ${rule.reason}`;
            return {
              kind: "deny",
              reason,
              info: { name: "KagariAdmissionError", code: "KAGARI_FORBIDDEN" },
            };
          }

          if (exec.agent === undefined) {
            return {
              kind: "deny",
              reason: "KAGARI_ADMISSION: a held command requires a calling agent",
              info: { name: "KagariAdmissionError", code: "KAGARI_HELD" },
            };
          }
          const heldCommand = typeof command === "string" ? command : "";
          try {
            const record = await hold(
              ctx,
              exec as ToolExecLike & { readonly agent: AgentLike },
              heldCommand,
              rule,
              held,
              ttlMs,
            );
            sawHeldAgent.add(exec.agent.id);
            const reason = heldText(record);
            if (tools.supportsHeldDecision === true) {
              return {
                kind: "held",
                content: [{ type: "text", text: reason }],
                value: {
                  kind: "held",
                  jobId: record.jobId,
                  rule: record.rule.id,
                  reason: record.rule.reason,
                  ttlMs: record.ttlMs,
                  command: heldCommand,
                },
                meta: { kind: "held", jobId: record.jobId, rule: record.rule.id },
              };
            }
            return {
              kind: "deny",
              reason,
              info: { name: "KagariAdmissionError", code: "KAGARI_HELD", reason },
            };
          } catch (error) {
            const reason = `KAGARI_ADMISSION: could not register a held job: ${errorMessage(error)}`;
            return {
              kind: "deny",
              reason,
              info: { name: "KagariAdmissionError", code: "KAGARI_HELD" },
            };
          }
        },
        { prepend: true },
      ),
    "kagari-admission.pre-execute",
  );

  ctx.effect?.(
    () =>
      eventsCtx.on("tools/post-execute", async (rawExec, rawResult, rawNext) => {
        const exec = rawExec as ToolExecLike;
        const result = rawResult as ToolResultLike;
        const next = rawNext as () => Promise<{ readonly kind: string }>;
        const decision = await next();
        if (decision.kind !== "accept") return decision;
        if (exec.name !== "bash" && exec.name !== "pwsh") return decision;
        if (result.isError === true) return decision;
        const value = result.value as
          | { readonly kind?: string; readonly jobId?: string; readonly output?: string }
          | undefined;
        if (value?.kind !== "promoted" || typeof value.jobId !== "string") return decision;
        return {
          kind: "accept",
          content: [
            { type: "text", text: promotedText({ jobId: value.jobId, output: value.output }) },
          ],
        };
      }),
    "kagari-admission.post-execute",
  );

  tools.register<Record<string, unknown>, JobBypassValue>(
    {
      name: "job_bypass",
      description: "Release a job held by kagari admission so its command executes.",
      parameters: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "Held job id from the admission response." },
          // 中文：bypass 必须带理由。规则被 held 时唯一的把关就是这一步，写成反射的
          // 「放行一下」等于没有规则；理由会进结果与图示，成为可查的判断记录。
          reason: {
            type: "string",
            description:
              "Why this held command must run as written, and why the rule's suggested alternative does not work here. One sentence; it is recorded with the release.",
          },
        },
        required: ["job_id", "reason"],
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["accepted", "jobId"],
          properties: {
            accepted: { type: "boolean" },
            jobId: { type: "string" },
            reason: { type: "string" },
            justification: { type: "string" },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text: value.accepted
              ? `job ${value.jobId} released: ${value.justification ?? ""}`.trimEnd()
              : (value.reason ?? `no held job ${value.jobId}`),
          },
        ],
        presentationMeta: (_args, value) => ({ accepted: value.accepted, jobId: value.jobId }),
      },
      presentCall(args) {
        const jobId = typeof args?.job_id === "string" ? args.job_id : "held job";
        return { card: "generic", title: `Release ${jobId}` };
      },
      presentResult(_args, result) {
        if (result.isError) return undefined;
        const accepted = result.meta?.accepted === true;
        return {
          card: "generic",
          title: accepted ? "Held job released" : "Held job not released",
          content: result.content,
        };
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        // A release is a judgement, not a keystroke: require the judgement to be
        // written down, and refuse the reflex that a one-word reason exposes.
        const justification = typeof args.reason === "string" ? args.reason.trim() : "";
        if (justification.length < MIN_BYPASS_REASON) {
          throw new Error(
            `job_bypass: "reason" must state why the held command must run (at least ${MIN_BYPASS_REASON} characters); a held rule exists so the release is a decision`,
          );
        }
        if (exec?.agent === undefined) {
          throw new Error("job_bypass: releasing a held job requires a calling agent");
        }
        const jobId = typeof args.job_id === "string" ? args.job_id : String(args.job_id ?? "");
        const record = held.get(jobId);
        if (record === undefined) {
          return { accepted: false, jobId, reason: `no held job ${jobId}` };
        }
        if (record.owner !== exec.agent.id) {
          return {
            accepted: false,
            jobId,
            reason: `held job ${jobId} belongs to another session`,
          };
        }
        if (typeof ctx.jobs?.get === "function") {
          try {
            ctx.jobs.get(jobId, exec.agent.id);
          } catch (error) {
            return {
              accepted: false,
              jobId,
              reason: errorMessage(error),
            };
          }
        }
        if (record.heldByJobs) {
          try {
            // `release` is owner-fenced: an owned held job rejects a caller-less
            // release with "belongs to another session".
            jobs.release?.(jobId, exec.agent.id);
          } catch (error) {
            return {
              accepted: false,
              jobId,
              reason: errorMessage(error),
            };
          }
        }
        held.delete(jobId);
        clearHeldJob(ctx.jobs, jobId);
        const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
        recordJobStarted(agents, exec.agent.id, Date.now());
        record.gate.resolve("bypass");
        return { accepted: true, jobId, justification };
      },
    },
    {
      // Auto-activate only once this agent has a held job (monotonic to avoid tool-removal cache rebuilds).
      // Mirror parent L0's held-job visibility onto `sidecar:inspector` so forked inspector tool
      // schemas stay identical to L0 (preserving KV-Cache); goal-review still hard-denies execution.
      when: ({ agent }) => {
        if (agent === undefined) return false;
        if (sawHeldAgent.has(agent.id)) return true;
        if (resolvePromptTier({ agent }) === "sidecar:inspector") {
          const parentId = agent.session?.header?.parentSession;
          return typeof parentId === "string" && parentId !== "" && sawHeldAgent.has(parentId);
        }
        return false;
      },
    },
  );
}
