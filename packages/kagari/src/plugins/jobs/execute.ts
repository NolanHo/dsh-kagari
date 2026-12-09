/**
 * Execution handlers and ring-cursor wait/match logic for `job_output`,
 * `job_list`, and `job_kill`.
 * @module plugins/jobs/execute
 */

import type {
  Disposer,
  HostJobsServiceLike,
  KagariContext,
  ToolExecLike,
} from "../../types/dsh.ts";
import { recordJobWaitTimedOut } from "../lib/turn-wait-state.ts";
import {
  applyTailLines,
  compileMatch,
  type JobKillValue,
  type JobListFilter,
  type JobListValue,
  type JobOutputValue,
  jobTimingNote,
  keepTailChars,
  type PublicJob,
  publicJob,
  readBody,
  resolveTailLines,
  resolveTimeout,
  type WaitState,
} from "./format.ts";
import type { JobOwnerAgentLike, SettlementCoordinator } from "./settlement.ts";

/** Fallback poll interval only when a mock registry has no `events.subscribe`. */
const FALLBACK_TICK_MS = 250;
/** Pattern scanning window so a chatty job cannot grow wait memory unboundedly. */
const SCAN_CHARS = 64_000;
/** Default maximum finished jobs returned by `job_list`. */
export const DEFAULT_JOB_LIST_LIMIT = 25;
/** Hard upper bound on finished jobs returned by `job_list`. */
export const MAX_JOB_LIST_LIMIT = 200;

export interface JobsExecutorOptions {
  readonly ctx: KagariContext;
  readonly jobs: HostJobsServiceLike;
  readonly settlement: SettlementCoordinator;
  readonly consumedCursors: Map<string, number>;
  readonly waitDefaultMs: number;
  readonly minWaitMs: number;
  readonly maxWaitMs: number;
}

export interface JobsExecutor {
  executeJobOutput(args: Record<string, unknown>, exec: ToolExecLike): Promise<JobOutputValue>;
  executeJobList(args: Record<string, unknown>, exec: ToolExecLike): Promise<JobListValue>;
  executeJobKill(args: Record<string, unknown>, exec: ToolExecLike): Promise<JobKillValue>;
}

/**
 * Create the per-plugin job execution coordinator encapsulating per-job
 * serialization locks, ring-cursor scanning, and tool handlers.
 */
export function createJobsExecutor(options: JobsExecutorOptions): JobsExecutor {
  const { ctx, jobs, settlement, consumedCursors, waitDefaultMs, minWaitMs, maxWaitMs } = options;

  /** Per-job serialization queue so concurrent `job_output` calls on the same id stay ordered while distinct jobs run in parallel. */
  const jobLocks = new Map<string, Promise<void>>();
  function withJobLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = jobLocks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    jobLocks.set(id, tail);
    void tail.then(() => {
      if (jobLocks.get(id) === tail) jobLocks.delete(id);
    });
    return run;
  }

  function advanceConsumedCursor(
    id: string,
    owner: string | undefined,
    rawTotal: number | undefined,
  ): void {
    if (typeof rawTotal === "number" && Number.isSafeInteger(rawTotal) && rawTotal >= 0) {
      let nextCursor = rawTotal;
      if (typeof jobs.readAt === "function") {
        try {
          const probe = jobs.readAt(id, rawTotal, owner);
          if (
            typeof probe?.next === "number" &&
            Number.isSafeInteger(probe.next) &&
            probe.next >= 0
          ) {
            nextCursor = probe.next;
          }
        } catch {
          // Keep rawTotal if readAt cannot be probed for this job.
        }
      }
      consumedCursors.set(id, nextCursor);
      return;
    }
    if (typeof jobs.readAt === "function") {
      try {
        const probe = jobs.readAt(id, consumedCursors.get(id) ?? 0, owner);
        if (
          typeof probe?.next === "number" &&
          Number.isSafeInteger(probe.next) &&
          probe.next >= 0
        ) {
          consumedCursors.set(id, probe.next);
        }
      } catch {
        // Ignore when readAt is unavailable for this job.
      }
    }
  }

  return {
    async executeJobOutput(
      args: Record<string, unknown>,
      exec: ToolExecLike,
    ): Promise<JobOutputValue> {
      const id = typeof args?.job_id === "string" ? args.job_id : "";
      if (id === "") throw new Error('job_output: "job_id" must be a non-empty string');
      return await withJobLock(id, async () => {
        const tailLines = resolveTailLines(args.tail);
        const matcher = compileMatch(args.match, args.regex === true);
        const shouldWait = args.wait === true || matcher !== undefined;
        if (args.timeout_ms !== undefined && !shouldWait) {
          // Still validate range if caller provided timeout_ms, preventing silent typos.
          resolveTimeout(args.timeout_ms, {
            defaultMs: waitDefaultMs,
            minMs: minWaitMs,
            maxMs: maxWaitMs,
          });
        }
        const timeoutMs = shouldWait
          ? resolveTimeout(args.timeout_ms, {
              defaultMs: waitDefaultMs,
              minMs: minWaitMs,
              maxMs: maxWaitMs,
            })
          : 0;

        const agent = exec.agent as JobOwnerAgentLike | undefined;
        const owner = agent?.id;
        const startedAt = Date.now();
        let endReleasedRead: (() => void) | undefined;
        let releasedBy: string | undefined;
        let waitState: WaitState | undefined;

        try {
          if (shouldWait) {
            const stopWait = new AbortController();
            const inputAbort = new AbortController();
            let matched = false;
            let scanCursor = consumedCursors.get(id) ?? 0;
            let seen = "";

            const scanRing = (): boolean => {
              if (matcher === undefined || typeof jobs.readAt !== "function") return false;
              try {
                const snapshot = jobs.readAt(id, scanCursor, owner);
                scanCursor = snapshot.next;
                const appended = (snapshot.chunks ?? [])
                  .filter((chunk) => chunk?.channel !== "log")
                  .map((chunk) => (typeof chunk?.text === "string" ? chunk.text : ""))
                  .join("");
                if (appended !== "") {
                  seen = keepTailChars(seen + appended, SCAN_CHARS);
                }
                return matcher.test(seen);
              } catch {
                return false;
              }
            };

            const checkInput = (): void => {
              if (
                agent === undefined ||
                !agent.inbox?.nextStep?.some?.((message) => message?.source?.kind === "user")
              ) {
                return;
              }
              if (endReleasedRead === undefined) {
                endReleasedRead = settlement.beginReleasedRead(id);
                releasedBy = "user steered";
              }
              inputAbort.abort();
              stopWait.abort();
            };

            let unsubInbox: Disposer = () => {};
            let unsubJobs: Disposer = () => {};
            let fallbackTimer: ReturnType<typeof setInterval> | undefined;
            try {
              unsubInbox =
                agent === undefined || typeof ctx.on !== "function"
                  ? () => {}
                  : ctx.on("agent/inbox/inserted", (payload: { readonly agent?: unknown }) => {
                      if (payload?.agent === agent) checkInput();
                    });

              // Check existing ring + pending user steer before blocking.
              if (scanRing()) {
                matched = true;
              } else {
                checkInput();
              }

              if (!matched && !inputAbort.signal.aborted) {
                if (matcher !== undefined) {
                  if (typeof jobs.events?.subscribe === "function") {
                    unsubJobs = jobs.events.subscribe({ owners: "scope" }, (event) => {
                      if (matched || stopWait.signal.aborted) return;
                      const eventId = event.type === "output" ? event.id : event.job?.id;
                      if (eventId !== id) return;
                      if (event.type === "output" || event.type === "settled") {
                        if (scanRing()) {
                          matched = true;
                          stopWait.abort();
                        }
                      }
                    });
                  } else {
                    fallbackTimer = setInterval(() => {
                      if (scanRing()) {
                        matched = true;
                        stopWait.abort();
                      }
                    }, FALLBACK_TICK_MS);
                    fallbackTimer.unref?.();
                  }
                }

                // Re-scan once after subscribing so output emitted during setup is never missed.
                if (!matched && scanRing()) {
                  matched = true;
                }

                if (!matched && !inputAbort.signal.aborted) {
                  const combined =
                    exec.signal === undefined
                      ? stopWait.signal
                      : AbortSignal.any([stopWait.signal, exec.signal]);
                  try {
                    await jobs.wait(id, timeoutMs, owner, combined);
                  } catch (error) {
                    if (!stopWait.signal.aborted) throw error;
                    if (exec.signal?.aborted) {
                      const aborted = new Error("wait aborted");
                      aborted.name = "AbortError";
                      throw aborted;
                    }
                  }
                }
              }
            } finally {
              unsubJobs();
              unsubInbox();
              if (fallbackTimer !== undefined) clearInterval(fallbackTimer);
            }

            // Final scan catches output emitted right as the job settled.
            if (!matched && scanRing()) matched = true;

            if (releasedBy !== undefined) {
              waitState = "steered";
            } else if (matcher !== undefined) {
              if (matched) {
                waitState = "matched";
              } else {
                const latest = jobs.get(id, owner);
                const live = latest?.status === "running" || latest?.status === "stopping";
                waitState = live ? "timeout" : "settled";
              }
            } else {
              const latest = jobs.get(id, owner);
              const live = latest?.status === "running" || latest?.status === "stopping";
              if (live) waitState = "timeout";
            }
            if (waitState === "timeout") {
              const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
              recordJobWaitTimedOut(agents, owner);
            }
          }

          const rawRead = jobs.read(id, owner);
          advanceConsumedCursor(id, owner, rawRead?.job?.output?.total);
          const body = readBody(rawRead);
          if (tailLines !== undefined) {
            body.text = applyTailLines(body.text, tailLines);
          }
          if (releasedBy !== undefined) settlement.clearSuppressedSettlement(id);
          settlement.consumePendingNotice(id, body);
          if (
            releasedBy !== undefined &&
            (body.job.status === "running" || body.job.status === "stopping")
          ) {
            body.job.detail =
              body.job.detail === undefined ? releasedBy : `${body.job.detail}; ${releasedBy}`;
          }
          if (shouldWait) {
            const note = jobTimingNote(body.job);
            if (note !== undefined) {
              body.text = `${body.text}${body.text.length > 0 && !body.text.endsWith("\n") ? "\n" : ""}[${note}]`;
            }
          }
          return {
            ...body,
            ...(waitState === undefined ? {} : { waitState }),
            ...(shouldWait ? { elapsedMs: Date.now() - startedAt } : {}),
          };
        } finally {
          endReleasedRead?.();
        }
      });
    },

    async executeJobList(args: Record<string, unknown>, exec: ToolExecLike): Promise<JobListValue> {
      const rawStatus = args?.status;
      const status: JobListFilter =
        rawStatus === undefined
          ? "all"
          : rawStatus === "all" || rawStatus === "active" || rawStatus === "finished"
            ? rawStatus
            : (() => {
                const renderedStatus =
                  typeof rawStatus === "string" ||
                  typeof rawStatus === "number" ||
                  typeof rawStatus === "boolean"
                    ? String(rawStatus)
                    : JSON.stringify(rawStatus);
                throw new Error(
                  `job_list: "status" must be "all", "active", or "finished", got ${renderedStatus}`,
                );
              })();
      let limit = DEFAULT_JOB_LIST_LIMIT;
      if (args?.limit !== undefined) {
        if (
          typeof args.limit !== "number" ||
          !Number.isSafeInteger(args.limit) ||
          args.limit < 1 ||
          args.limit > MAX_JOB_LIST_LIMIT
        ) {
          const renderedLimit =
            typeof args.limit === "string" ||
            typeof args.limit === "number" ||
            typeof args.limit === "boolean"
              ? String(args.limit)
              : JSON.stringify(args.limit);
          throw new Error(
            `job_list: "limit" must be an integer in [1, ${MAX_JOB_LIST_LIMIT}], got ${renderedLimit}`,
          );
        }
        limit = args.limit;
      }
      const all = jobs.list(exec.agent?.id).map(publicJob);
      const isActive = (job: PublicJob): boolean =>
        job.status === "running" || job.status === "stopping";
      const active = all.filter(isActive);
      const finished = all.filter((job) => !isActive(job));
      let selected: PublicJob[];
      let omittedFinished = 0;
      if (status === "active") {
        selected = active;
      } else if (status === "finished") {
        const kept = finished.slice(-limit);
        omittedFinished = Math.max(0, finished.length - kept.length);
        selected = kept;
      } else {
        const keptFinished = finished.slice(-limit);
        omittedFinished = Math.max(0, finished.length - keptFinished.length);
        selected = [...active, ...keptFinished];
      }
      return { jobs: selected, total: all.length, omittedFinished, status };
    },

    async executeJobKill(args: Record<string, unknown>, exec: ToolExecLike): Promise<JobKillValue> {
      const id = typeof args?.job_id === "string" ? args.job_id : "";
      if (id === "") throw new Error('job_kill: "job_id" must be a non-empty string');
      const result = jobs.kill(id, exec.agent?.id, args.reason);
      if (result === "requested") settlement.markKilledByModel(id);
      const rawJob = jobs.get(id, exec.agent?.id);
      if (rawJob === undefined) {
        throw new Error(`job_kill: unknown job "${id}"`);
      }
      const job = publicJob(rawJob);
      return {
        outcome: result === "already-finished" ? "already-finished" : "cancellation-requested",
        job,
      };
    },
  };
}
