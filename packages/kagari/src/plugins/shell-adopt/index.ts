/**
 * `kagari-shell-adopt` — turn a session's remote runs into jobs.
 *
 * A `shell` call with `background: true` registers a job in the session that
 * started it. The run itself lives on the target host and survives that
 * session, so the next session must be able to pick it up: without an adoption
 * pass, a run that outlived its session would never produce a completion
 * notice, and `job_output` would never see it.
 *
 * One pass runs per agent, before its first step:
 *
 * - a row still `running` becomes a job that polls `supRead` from offset zero,
 *   so the new job's ring starts with the output the old session saw;
 * - a row already finished but never delivered settles immediately from the
 *   controller's cached streams, which produces the completion notice;
 * A pty run is adopted the same way: its job id is not the run's name, so the
 * mapping is recorded here too, which is what lets `job_input` keep typing into
 * a session that began in an earlier lifetime.
 *
 * - a row owned by nobody is left alone: another session's work is not this
 *   session's business, and neither is an operator's stray run.
 *
 * The pass is idempotent: a run already claimed by a live job of this session
 * is skipped, and replaying never clears a claim.
 * @module plugins/shell-adopt
 */

import type { AgentLike, KagariContext } from "../../types/dsh.ts";
import { formatShortDuration } from "../lib/duration.ts";
import { errorMessage } from "../lib/errors.ts";
import { isMnemonManagedAgent } from "../lib/mnemon.ts";
import { forgetRun, rememberRun } from "../lib/pty-runs.ts";
import { isReviewChild } from "../lib/review-children.ts";
import { BoundedStreamBuffer } from "../lib/stream-buffer.ts";

export const name = "kagari-shell-adopt";

export const inject = ["jobs"];

/** Supervisor states that mean "still running" in the controller's index. */
const LIVE_STATES = new Set(["starting", "running"]);

/** States that mean the run is over. */
const DONE_STATES = new Set(["exited", "killed", "lost"]);

/**
 * Poll window for an adopted run.
 *
 * Long enough that a quiet build costs one round trip per window, short enough
 * that a completion surfaces while the model is still in its turn.
 */
const POLL_WAIT_MS = 15_000;

/**
 * Longest a first step may spend discovering runs.
 *
 * Adoption is bookkeeping, not a prompt prerequisite. A slow controller must
 * not hold a turn; the background pass can finish after the step has started.
 */
const ADOPTION_DEADLINE_MS = 500;

/** A failed or timed-out adoption pass is retried only after this window. */
const RETRY_AFTER_MS = 30_000;

export interface ShellAdoptConfig {
  readonly hostsService?: string;
}

export interface ShellAdoptHandle {
  readonly pass: (agent: AgentLike) => Promise<void>;
}

type StreamName = "stdout" | "stderr";

interface ShelloutStreamPart {
  readonly dataBase64?: string;
  readonly nextOffset: number;
  readonly settled: boolean;
  readonly signal?: string | null;
  readonly timedOut?: boolean;
  readonly exitCode?: number | null;
}

interface ShelloutRunRow {
  readonly id: string;
  readonly host: string;
  readonly command: unknown;
  readonly state: string;
  readonly carrier?: string;
  readonly pty?: boolean;
  readonly owner?: string;
}

interface ShelloutHostsServiceLike {
  listRuns(options: {
    readonly owner: string;
    readonly state: string;
  }): Promise<readonly ShelloutRunRow[]>;
  readRun(options: {
    readonly runId: string;
    readonly stream: StreamName;
    readonly offset: number;
    readonly maxMs: number;
  }): Promise<ShelloutStreamPart>;
  claimRun(options: {
    readonly runId: string;
    readonly owner: string;
    readonly jobRef: string;
  }): Promise<unknown>;
  killRun(runId: string): Promise<unknown> | unknown;
}

interface JobRunOutcome {
  readonly status: "completed" | "killed" | "failed";
  readonly detail: string;
}

interface HostJobsServiceLike {
  start(spec: {
    readonly kind: string;
    readonly label: string;
    readonly owner?: string;
    readonly output: readonly {
      readonly channel: string;
      readonly read: (from: number) => {
        readonly text: string;
        readonly nextOffset: number;
        readonly lossy: boolean;
      };
    }[];
    readonly run: (job: { readonly id?: string; updateProgress(line: string): void }) => {
      readonly cancel: () => void;
      readonly done: Promise<JobRunOutcome>;
    };
  }): string;
}

interface AdoptionState {
  done: boolean;
  failedAt: number;
  inFlight: Promise<void> | undefined;
  deadlineExpired?: boolean;
}

/** Whether a supervisor run row represents a writable PTY run. */
function isPtyRunRow(row: ShelloutRunRow): boolean {
  return row.pty === true || row.carrier === "pty";
}

/** Resolve after `ms`; used only to bound the first-step wait. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Human byte size for the progress line. */
function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** Outcome facts for one finished run. */
function outcome(facts: ShelloutStreamPart): JobRunOutcome {
  if (facts.signal !== null && facts.signal !== undefined) {
    return { status: "killed", detail: `signal ${facts.signal}` };
  }
  if (facts.timedOut === true) {
    return { status: "completed", detail: "timed out on the host" };
  }
  if (facts.exitCode === null || facts.exitCode === undefined) {
    return { status: "failed", detail: "run settled without exit facts" };
  }
  return { status: "completed", detail: `exit code: ${facts.exitCode}` };
}

/** Drain one terminal stream from the controller's durable job bytes into a bounded buffer. */
async function drainTerminalStream(
  hosts: ShelloutHostsServiceLike,
  runId: string,
  stream: StreamName,
  appendPart: (channel: StreamName, part: ShelloutStreamPart) => void,
): Promise<ShelloutStreamPart> {
  let offset = 0;
  let facts: ShelloutStreamPart;
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    facts = await hosts.readRun({ runId, stream, offset, maxMs: 0 });
    appendPart(stream, facts);
    offset = facts.nextOffset;
    if (facts.settled) {
      return facts;
    }
  }
  throw new Error(`adopted run ${runId} did not settle while reading ${stream}`);
}

/**
 * Register one job that carries an adopted run.
 *
 * `seed` replays everything the run produced so far into the new ring, so a
 * model that was not there when the command started still sees its output.
 */
function adopt(
  ctx: KagariContext,
  hosts: ShelloutHostsServiceLike,
  owner: string | undefined,
  row: ShelloutRunRow,
): string {
  const jobs = ctx.jobs as unknown as HostJobsServiceLike;
  const streams: Record<StreamName, BoundedStreamBuffer> = {
    stdout: new BoundedStreamBuffer(),
    stderr: new BoundedStreamBuffer(),
  };
  const decoders: Record<StreamName, TextDecoder> = {
    stdout: new TextDecoder(),
    stderr: new TextDecoder(),
  };
  const readStream = (
    from: number,
    channel: StreamName,
  ): { readonly text: string; readonly nextOffset: number; readonly lossy: boolean } =>
    streams[channel].read(from);
  const append = (channel: StreamName, part: ShelloutStreamPart): void => {
    const bytesPart = Buffer.from(part.dataBase64 ?? "", "base64");
    const decoded =
      decoders[channel].decode(bytesPart, { stream: !part.settled }) +
      (part.settled ? decoders[channel].decode() : "");
    streams[channel].append(decoded);
  };

  if (DONE_STATES.has(row.state)) {
    // Already over: settle at once with the controller's durable streams.
    const startedAt = Date.now();
    const jobId = jobs.start({
      kind: "shell",
      label: `adopted ${row.host}: ${String(row.command).slice(0, 60)}`,
      ...(owner === undefined ? {} : { owner }),
      output: [
        { channel: "stdout", read: (from) => readStream(from, "stdout") },
        { channel: "stderr", read: (from) => readStream(from, "stderr") },
      ],
      run: (job) => {
        const done = (async (): Promise<JobRunOutcome> => {
          try {
            const [outFacts] = await Promise.all([
              drainTerminalStream(hosts, row.id, "stdout", append),
              drainTerminalStream(hosts, row.id, "stderr", append),
            ]);
            job.updateProgress(
              `settled ${formatShortDuration(Date.now() - startedAt)} · ${bytes(streams.stdout.totalChars)}`,
            );
            return outcome(outFacts);
          } catch (error) {
            return {
              status: "failed",
              detail: errorMessage(error),
            };
          }
        })();
        return { cancel: () => {}, done };
      },
    });
    return jobId;
  }

  // Still running: keep polling from the first byte this session never saw.
  const isPty = isPtyRunRow(row);
  let registeredJobId: string | undefined;
  let settledOrCancelled = false;
  const forgetIfPty = (): void => {
    settledOrCancelled = true;
    if (isPty && registeredJobId !== undefined) forgetRun(registeredJobId, ctx.jobs);
  };
  const liveJobId = jobs.start({
    kind: "shell",
    label: `adopted ${row.host}: ${String(row.command).slice(0, 60)}`,
    ...(owner === undefined ? {} : { owner }),
    output: [
      { channel: "stdout", read: (from) => readStream(from, "stdout") },
      { channel: "stderr", read: (from) => readStream(from, "stderr") },
    ],
    run: (job) => {
      registeredJobId = job.id;
      let cancelled = false;
      const cancelWait = new AbortController();
      const startedAt = Date.now();
      const MAX_POLL_FAILURES = 20;
      const done = (async (): Promise<JobRunOutcome> => {
        let sinceOut = 0;
        let sinceErr = 0;
        let settledOut = false;
        let settledErr = false;
        let consecutiveFailures = 0;
        for (;;) {
          if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
          let out: ShelloutStreamPart;
          let err: ShelloutStreamPart;
          try {
            [out, err] = await Promise.all([
              hosts.readRun({
                runId: row.id,
                stream: "stdout",
                offset: sinceOut,
                maxMs: POLL_WAIT_MS,
              }),
              hosts.readRun({
                runId: row.id,
                stream: "stderr",
                offset: sinceErr,
                maxMs: POLL_WAIT_MS,
              }),
            ]);
            consecutiveFailures = 0;
          } catch (error) {
            if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
            consecutiveFailures += 1;
            if (consecutiveFailures > MAX_POLL_FAILURES) {
              return {
                status: "failed",
                detail: `adopted run lost after ${MAX_POLL_FAILURES} poll failures: ${errorMessage(error)}`,
              };
            }
            const backoffMs = Math.min(30_000, 1_000 * 2 ** Math.min(consecutiveFailures, 5));
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, backoffMs);
              timer.unref?.();
              cancelWait.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
            continue;
          }
          append("stdout", out);
          append("stderr", err);
          sinceOut = out.nextOffset;
          sinceErr = err.nextOffset;
          settledOut ||= out.settled;
          settledErr ||= err.settled;
          job.updateProgress(
            `adopted, running ${formatShortDuration(Date.now() - startedAt)} · ${bytes(streams.stdout.totalChars + streams.stderr.totalChars)}`,
          );
          if (settledOut && settledErr) {
            return outcome(out.settled ? out : err);
          }
        }
      })().finally(forgetIfPty);
      return {
        cancel: () => {
          cancelled = true;
          cancelWait.abort();
          forgetIfPty();
          try {
            void Promise.resolve(hosts.killRun(row.id)).catch(() => undefined);
          } catch {
            // Best-effort kill during cancellation.
          }
        },
        done,
      };
    },
  });
  registeredJobId ??= liveJobId;
  if (isPty && !settledOrCancelled) {
    rememberRun(liveJobId, row.id, row.host === "local" ? undefined : row.host, ctx.jobs, owner);
  }
  return liveJobId;
}

export function apply(ctx: KagariContext, config: ShellAdoptConfig = {}): ShellAdoptHandle {
  const hosts = (): ShelloutHostsServiceLike | undefined =>
    ctx.get?.(config.hostsService ?? "shelloutHosts") as ShelloutHostsServiceLike | undefined;
  /** agentId -> run ids this session already took over. */
  const adopted = new Map<string, Set<string>>();

  const pass = async (agent: AgentLike): Promise<void> => {
    const service = hosts();
    if (service === undefined) return;
    const owner = agent.id;
    const seen = adopted.get(owner) ?? new Set<string>();
    adopted.set(owner, seen);
    const rows = await service.listRuns({ owner, state: "all" });
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      if (!LIVE_STATES.has(row.state) && !DONE_STATES.has(row.state)) continue;
      // Only this session's own work is adopted. An unclaimed run belongs to
      // nobody: adopting it would let any session seize an operator's command.
      if (row.owner !== owner) continue;
      const jobId = adopt(ctx, service, owner, row);
      seen.add(row.id);
      try {
        await service.claimRun({ runId: row.id, owner, jobRef: jobId });
      } catch {
        // The claim is bookkeeping; the job already exists either way.
      }
    }
  };

  /** Per-agent adoption state; the pass is a prologue, not a per-step query. */
  const progress = new Map<string, AdoptionState>();

  const attempt = async (agent: AgentLike | undefined): Promise<void> => {
    if (agent === undefined || isMnemonManagedAgent(agent) || isReviewChild(agent.id)) return;
    const owner = agent.id;
    let state = progress.get(owner);
    if (state === undefined) {
      state = { done: false, failedAt: 0, inFlight: undefined };
      progress.set(owner, state);
    }
    if (state.done) return;
    if (state.inFlight !== undefined) {
      // A pass already started is shared. Once its bounded window expires,
      // later steps do not pay that window again while the controller is slow.
      if (state.deadlineExpired === true) return;
      await Promise.race([state.inFlight, delay(ADOPTION_DEADLINE_MS)]);
      if (state.inFlight !== undefined) state.deadlineExpired = true;
      return;
    }
    if (state.failedAt !== 0 && Date.now() - state.failedAt < RETRY_AFTER_MS) return;
    const task = pass(agent);
    state.inFlight = task;
    state.deadlineExpired = false;
    void task
      .then(() => {
        state.done = true;
        state.failedAt = 0;
      })
      .catch(() => {
        state.failedAt = Date.now();
      })
      .finally(() => {
        state.inFlight = undefined;
      });
    await Promise.race([task, delay(ADOPTION_DEADLINE_MS)]);
    if (state.inFlight !== undefined) state.deadlineExpired = true;
  };

  ctx.effect?.(() => {
    const offDisposed = ctx.on?.("agent/disposed", (rawPayload: unknown) => {
      const rec =
        rawPayload !== undefined && rawPayload !== null && typeof rawPayload === "object"
          ? (rawPayload as { readonly agent?: { readonly id?: unknown }; readonly id?: unknown })
          : undefined;
      const disposedId =
        typeof rec?.agent?.id === "string"
          ? rec.agent.id
          : typeof rec?.id === "string"
            ? rec.id
            : undefined;
      if (disposedId !== undefined) {
        adopted.delete(disposedId);
        progress.delete(disposedId);
      }
    });
    return () => {
      offDisposed?.();
      adopted.clear();
      progress.clear();
    };
  }, "kagari-shell-adopt.agent-disposed");

  ctx.effect?.(
    () =>
      ctx.on?.(
        "agent/pre-step",
        async ({ agent }: { readonly agent?: AgentLike }, next: () => unknown) => {
          await attempt(agent).catch(() => {});
          return next();
        },
      ),
    "kagari-shell-adopt.pre-step",
  );

  return { pass };
}
