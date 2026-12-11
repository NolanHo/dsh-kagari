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
 *   - 等待窗口固定 1000–600000ms（默认 120000ms），越界显式拒绝而非静默截断。
 * - 同时提供 `job_list`、`job_kill` 与唯一的一份完成通知投递，挂载 controller。
 * @module plugins/jobs
 */

import type { Disposer, KagariContext } from "../../types/dsh.ts";
import { requireService } from "../lib/host-services.ts";
import { registerPtcDeadlineExemption } from "../lib/ptc-exempt.ts";
import { createJobsExecutor, DEFAULT_JOB_LIST_LIMIT, MAX_JOB_LIST_LIMIT } from "./execute.ts";
import {
  compileMatch,
  DEFAULT_WAIT_MS,
  type JobKillValue,
  type JobListValue,
  type JobOutputValue,
  jobTimingNote,
  LONG_JOB_MS,
  type MatchPredicate,
  MAX_TAIL_LINES,
  MAX_WAIT_MS,
  MIN_WAIT_MS,
  PUBLIC_JOB_SCHEMA,
  presentJobCall,
  renderJobOutput,
  resolveTimeout,
  statusLine,
  type WaitBounds,
} from "./format.ts";
import { type CompletionDeliveryMode, createSettlementCoordinator } from "./settlement.ts";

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

  const jobs = requireService(ctx.jobs, name, "jobs");
  const tools = requireService(ctx.tools, name, "tools");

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

  const executor = createJobsExecutor({
    ctx,
    jobs,
    settlement,
    consumedCursors,
    waitDefaultMs,
    minWaitMs,
    maxWaitMs,
  });

  tools.register<Record<string, unknown>, JobOutputValue>({
    name: "job_output",
    // 中文：唯一的后台作业读取与等待工具。默认直接消费未读增量；传 `wait: true` 等作业
    // 结算，传 `match`（可选 `regex: true`）等输出匹配条件且作业提前结算时立即 fail-fast；
    // 可选 `tail` 仅保留本次未读增量的最后 N 行（1-2000），避免刷屏日志撑爆上下文。
    // 每次返回都会原子推进消费游标，避免重复回放；等待窗口 1000-600000ms，越界拒绝。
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
    execute: (args, exec) => executor.executeJobOutput(args, exec),
  });

  registerPtcDeadlineExemption(ctx, "job_output");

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
    execute: (args, exec) => executor.executeJobList(args, exec),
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
    execute: (args, exec) => executor.executeJobKill(args, exec),
    presentCall: (args) =>
      presentJobCall(`Kill background job ${String(args.job_id)}`, "execute", args.job_id),
  });
}
