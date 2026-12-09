/**
 * `kagari-jobs` — unified preset-owned job control surface (`job_output`,
 * `job_list`, `job_kill`) and completion-notice delivery.
 *
 * 中文说明：把原先分裂的 `dsh-tool-jobs` + `kagari-job-wait` + `kagari-job-condition`
 * 合并为单一插件，彻底消除游标不同步与重复通知：
 * - `job_output` 兼具「即时增量读」与「事件驱动等待/条件匹配」：
 *   - 默认（无 wait/match）：直接消费未读增量；
 *   - `wait: true` 或提供 `match`（可选 `regex: true`）：基于 `ctx.jobs.events` 与
 *     单次 `ctx.jobs.wait` 事件驱动等待（支持用户 steer 提前返回、job 结算 fail-fast），
 *     返回时原子推进消费游标，后续 `job_output` 不再重复回放；
 *   - 等待窗口固定 1000–180000ms（默认 120000ms），越界显式拒绝而非静默截断。
 * - 同时提供 `job_list`、`job_kill` 与唯一的一份完成通知投递，挂载 controller。
 * @module plugins/jobs
 */

import type { Disposer, KagariContext, ToolExecLike, ToolResultLike } from "../../types/dsh.ts";
import { recordJobWaitTimedOut } from "../lib/turn-wait-state.ts";
import {
  applyTailLines,
  compileMatch,
  DEFAULT_WAIT_MS,
  type JobCallPresentation,
  type JobChunkLike,
  type JobKillValue,
  type JobListFilter,
  type JobListValue,
  type JobOutputValue,
  type JobReadSnapshot,
  jobTimingNote,
  keepTailChars,
  LONG_JOB_MS,
  type MatchPredicate,
  MAX_TAIL_LINES,
  MAX_WAIT_MS,
  MIN_WAIT_MS,
  PUBLIC_JOB_SCHEMA,
  type PublicJob,
  presentJobCall,
  publicJob,
  type RawJobRecord,
  readBody,
  renderJobOutput,
  resolveTailLines,
  resolveTimeout,
  statusLine,
  type TextBlock,
  type WaitBounds,
  type WaitState,
} from "./format.ts";
import {
  type CompletionDeliveryMode,
  createSettlementCoordinator,
  type JobOwnerAgentLike,
  type JobSettlementEventLike,
} from "./settlement.ts";

export {
  compileMatch,
  DEFAULT_WAIT_MS,
  jobTimingNote,
  LONG_JOB_MS,
  MAX_TAIL_LINES,
  MAX_WAIT_MS,
  MIN_WAIT_MS,
  resolveTimeout,
  type MatchPredicate,
  type WaitBounds,
};

export const name = "kagari-jobs";

export const inject = ["tools", "jobs", "systemPrompt"];

/** Fallback poll interval only when a mock registry has no `events.subscribe`. */
const FALLBACK_TICK_MS = 250;
/** Pattern scanning window so a chatty job cannot grow wait memory unboundedly. */
const SCAN_CHARS = 64_000;
/** Default UTF-8 byte ceiling for inline completion notices. */
const DEFAULT_INLINE_BYTES = 2048;

export interface JobsPluginConfig {
  readonly minWaitTimeoutMs?: number;
  readonly maxWaitTimeoutMs?: number;
  readonly waitTimeoutMs?: number;
  readonly completionDelivery?: CompletionDeliveryMode;
  readonly maxConsecutiveWakes?: number;
  readonly inlineOutputBytes?: number;
}

interface JobRingReadAtResult {
  readonly next: number;
  readonly chunks?: readonly JobChunkLike[];
}

interface HostJobsServiceLike {
  get(id: string, owner: string | undefined): RawJobRecord;
  list(owner: string | undefined): readonly RawJobRecord[];
  read(id: string, owner: string | undefined): JobReadSnapshot;
  readAt?(id: string, cursor: number, owner: string | undefined): JobRingReadAtResult;
  wait(
    id: string,
    timeoutMs: number,
    owner: string | undefined,
    signal?: AbortSignal,
  ): Promise<unknown>;
  kill(id: string, owner: string | undefined, reason?: unknown): string;
  attachController?(id: string): Disposer | undefined;
  events?: {
    subscribe(
      options: { readonly owners: string },
      listener: (event: JobSettlementEventLike) => void,
    ): Disposer;
  };
}

interface JobsToolRegistrarLike {
  register<TArgs extends Record<string, unknown>, TValue>(definition: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly finalizeContent?: (
      exec: ToolExecLike,
      result: ToolResultLike,
    ) => readonly TextBlock[] | undefined;
    readonly output: {
      readonly schema: Record<string, unknown>;
      readonly render: (args: TArgs, value: TValue) => readonly TextBlock[];
    };
    readonly presentCall?: (args: TArgs) => JobCallPresentation;
    readonly isConcurrencySafe?: () => boolean;
    execute(args: TArgs, exec: ToolExecLike): Promise<TValue>;
  }): unknown;
}

export function apply(ctx: KagariContext, config: JobsPluginConfig = {}): void {
  const minWaitMs =
    typeof config.minWaitTimeoutMs === "number" && config.minWaitTimeoutMs > 0
      ? Math.trunc(config.minWaitTimeoutMs)
      : MIN_WAIT_MS;
  const maxWaitMs =
    typeof config.maxWaitTimeoutMs === "number" && config.maxWaitTimeoutMs > 0
      ? Math.trunc(config.maxWaitTimeoutMs)
      : MAX_WAIT_MS;
  const waitDefaultMs =
    typeof config.waitTimeoutMs === "number" && config.waitTimeoutMs > 0
      ? Math.trunc(config.waitTimeoutMs)
      : Math.min(DEFAULT_WAIT_MS, maxWaitMs);
  if (minWaitMs > maxWaitMs || waitDefaultMs < minWaitMs || waitDefaultMs > maxWaitMs) {
    throw new Error(
      `kagari-jobs: invalid wait bounds (min=${minWaitMs}, default=${waitDefaultMs}, max=${maxWaitMs})`,
    );
  }
  const delivery: CompletionDeliveryMode =
    config.completionDelivery === "quiet" ? "quiet" : "wakeup";
  const wakeBudget = config.maxConsecutiveWakes;
  if (wakeBudget !== undefined && (!Number.isSafeInteger(wakeBudget) || wakeBudget < 1)) {
    throw new Error(`kagari-jobs: maxConsecutiveWakes (${wakeBudget}) must be a positive integer`);
  }
  const inlineBytes =
    typeof config.inlineOutputBytes === "number" && config.inlineOutputBytes >= 0
      ? Math.trunc(config.inlineOutputBytes)
      : DEFAULT_INLINE_BYTES;

  const jobs = ctx.jobs as unknown as HostJobsServiceLike;
  const tools = ctx.tools as unknown as JobsToolRegistrarLike;

  /** Last consumed ring offset per jobId so `match` scans only unread output. */
  const consumedCursors = new Map<string, number>();

  const settlement = createSettlementCoordinator(ctx, jobs, {
    delivery,
    wakeBudget,
    inlineBytes,
    onRemoved: (removedId) => {
      consumedCursors.delete(removedId);
    },
  });

  if (typeof ctx.effect === "function") {
    ctx.effect(
      () => () => {
        consumedCursors.clear();
      },
      "kagari-jobs.consumed-cursors",
    );
  }

  const attach = (): Disposer | undefined => jobs.attachController?.("kagari-jobs");
  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      const dispose = attach();
      return typeof dispose === "function" ? dispose : undefined;
    }, "kagari-jobs.controller");
  } else {
    attach();
  }

  const systemPrompt = ctx.systemPrompt;
  if (systemPrompt !== undefined) {
    const registerPrompt = (): Disposer =>
      systemPrompt.section({
        name: "tool:jobs",
        order:
          typeof systemPrompt.getSectionOrder === "function"
            ? systemPrompt.getSectionOrder("TOOL_JOBS")
            : 1600,
        text: "Track every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job's work. Before giving a final answer, collect every still-relevant job with `job_output` (pass `wait: true` or `match` only when you are genuinely blocked on it), and `job_kill` jobs that stopped mattering.",
      });
    if (typeof ctx.effect === "function") ctx.effect(registerPrompt, "kagari-jobs.section");
    else registerPrompt();
  }

  settlement.attachListeners();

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

  tools.register<Record<string, unknown>, JobOutputValue>({
    name: "job_output",
    // 中文：唯一的后台作业读取与等待工具。默认直接消费未读增量；传 `wait: true` 等作业
    // 结算，传 `match`（可选 `regex: true`）等输出匹配条件且作业提前结算时立即 fail-fast；
    // 可选 `tail` 仅保留本次未读增量的最后 N 行（1-2000），避免刷屏日志撑爆上下文。
    // 每次返回都会原子推进消费游标，避免重复回放；等待窗口 1000-180000ms，越界拒绝。
    description:
      "Read a background job's unread output, or wait for it to finish or match an output pattern. " +
      "Without `wait` or `match`, returns unread output immediately and advances the read cursor. " +
      "Set `wait: true` to block until the job finishes, or pass `match` (with optional `regex: true`) to wait until output matches — a job that settles without matching returns at once (fail-fast). " +
      `Pass \`tail\` (1-${MAX_TAIL_LINES}) to keep only the last N lines of the unread chunk when reading noisy logs. ` +
      "Wait returns atomically consume the unread output so a later `job_output` never replays it. " +
      `When waiting, \`timeout_ms\` defaults to ${waitDefaultMs}ms and must stay within ${minWaitMs}-${maxWaitMs}ms (values outside are refused).`,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "Job id returned by the tool that started the background work.",
        },
        wait: {
          type: "boolean",
          description:
            "Block until the job finishes or `timeout_ms` expires; a timed-out wait leaves the job running. Defaults to false (implied when `match` is set).",
        },
        match: {
          type: "string",
          description:
            "Text to wait for in the job's output (implies waiting). Returns as soon as found, or at once if the job settles without matching.",
        },
        regex: {
          type: "boolean",
          description: "Treat `match` as a regular expression instead of a literal substring.",
        },
        timeout_ms: {
          type: "integer",
          description: `Max wait in milliseconds with \`wait: true\` or \`match\`: defaults to ${waitDefaultMs}ms; must be within ${minWaitMs}-${maxWaitMs}ms.`,
        },
        tail: {
          type: "integer",
          description: `Optional max trailing lines (1-${MAX_TAIL_LINES}) to return from the consumed unread output; earlier lines in the chunk are omitted while the cursor still advances.`,
        },
      },
    },
    finalizeContent: settlement.finalizeJobContent,
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["text", "job"],
        properties: {
          text: { type: "string" },
          job: PUBLIC_JOB_SCHEMA,
          waitState: {
            type: "string",
            enum: ["matched", "settled", "timeout", "steered"],
          },
          elapsedMs: { type: "number" },
        },
      },
      render: (_args, value) => renderJobOutput(value),
    },
    presentCall: (args) => {
      const suffix = typeof args?.match === "string" ? ` (match ${args.match})` : "";
      return presentJobCall(
        `Read output from background job ${String(args.job_id)}${suffix}`,
        "read",
        args.job_id,
      );
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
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
                const live = latest.status === "running" || latest.status === "stopping";
                waitState = live ? "timeout" : "settled";
              }
            } else {
              const latest = jobs.get(id, owner);
              const live = latest.status === "running" || latest.status === "stopping";
              if (live) waitState = "timeout";
            }
            if (waitState === "timeout") {
              const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
              recordJobWaitTimedOut(agents, owner);
            }
          }

          const rawRead = jobs.read(id, owner);
          const rawTotal = rawRead?.job?.output?.total;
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
          } else if (typeof jobs.readAt === "function") {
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
  });

  const DEFAULT_JOB_LIST_LIMIT = 25;
  const MAX_JOB_LIST_LIMIT = 200;

  tools.register<Record<string, unknown>, JobListValue>({
    name: "job_list",
    description:
      "List your background jobs with their ids, kinds, and statuses. Defaults to all active (running/stopping) jobs plus up to 25 most-recent finished jobs to prevent oversized responses; pass `status` or `limit` to filter or expand.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: {
          type: "string",
          enum: ["all", "active", "finished"],
          description:
            'Filter jobs by lifecycle state: "all" (default: all active + recent finished), "active" (running/stopping only), or "finished" (completed/killed/failed).',
        },
        limit: {
          type: "integer",
          description: `Maximum finished jobs to include (default ${DEFAULT_JOB_LIST_LIMIT}, max ${MAX_JOB_LIST_LIMIT}). Active jobs are always included when status is "all" or "active".`,
        },
      },
    },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["jobs", "total", "omittedFinished", "status"],
        properties: {
          jobs: { type: "array", items: PUBLIC_JOB_SCHEMA },
          total: { type: "integer" },
          omittedFinished: { type: "integer" },
          status: { type: "string", enum: ["all", "active", "finished"] },
        },
      },
      render: (_args, value) => {
        if (value.jobs.length === 0) {
          const emptyText =
            value.status === "active"
              ? "(no active background jobs)"
              : value.status === "finished"
                ? "(no finished background jobs)"
                : "(no background jobs)";
          return [{ type: "text", text: emptyText }];
        }
        const lines = value.jobs.map((t) => `${t.id} [${t.kind}] ${t.status} — ${t.label}`);
        if (value.omittedFinished > 0) {
          lines.push(
            `(... ${value.omittedFinished} earlier finished job(s) omitted; total ${value.total}. Pass status: "finished" and a larger limit to inspect more.)`,
          );
        }
        return [{ type: "text", text: lines.join("\n") }];
      },
    },
    async execute(args, exec) {
      const rawStatus = args?.status;
      const status: JobListFilter =
        rawStatus === undefined
          ? "all"
          : rawStatus === "all" || rawStatus === "active" || rawStatus === "finished"
            ? rawStatus
            : (() => {
                throw new Error(
                  `job_list: "status" must be "all", "active", or "finished", got ${String(rawStatus)}`,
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
          throw new Error(
            `job_list: "limit" must be an integer in [1, ${MAX_JOB_LIST_LIMIT}], got ${String(args.limit)}`,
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
    presentCall: () => presentJobCall("List background jobs", "read"),
  });

  tools.register<Record<string, unknown>, JobKillValue>({
    name: "job_kill",
    description: "Request cancellation of a running background job.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "Job id returned by the tool that started the background work.",
        },
        reason: {
          type: "string",
          description: "Optional short reason, recorded in the log and forwarded to the job.",
        },
      },
    },
    finalizeContent: settlement.finalizeJobContent,
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["outcome", "job"],
        properties: {
          outcome: {
            type: "string",
            enum: ["cancellation-requested", "already-finished"],
          },
          job: PUBLIC_JOB_SCHEMA,
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.outcome === "already-finished"
              ? `job ${value.job.id} had already finished ${statusLine(value.job)}`
              : `requested cancellation of job ${value.job.id}`,
        },
      ],
    },
    async execute(args, exec) {
      const id = typeof args?.job_id === "string" ? args.job_id : "";
      if (id === "") throw new Error('job_kill: "job_id" must be a non-empty string');
      const result = jobs.kill(id, exec.agent?.id, args.reason);
      if (result === "requested") settlement.markKilledByModel(id);
      const job = publicJob(jobs.get(id, exec.agent?.id));
      return {
        outcome: result === "already-finished" ? "already-finished" : "cancellation-requested",
        job,
      };
    },
    presentCall: (args) =>
      presentJobCall(`Kill background job ${String(args.job_id)}`, "execute", args.job_id),
  });
}
