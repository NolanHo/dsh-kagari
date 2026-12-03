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
 */

import { randomUUID } from "node:crypto";
import { formatDuration } from "../lib/duration.js";
import { recordJobWaitTimedOut } from "../lib/turn-wait-state.js";

export const name = "kagari-jobs";

export const inject = ["tools", "jobs", "systemPrompt"];

/** Default wait duration when `wait: true` or `match` omits `timeout_ms`. */
export const DEFAULT_WAIT_MS = 120_000;
/** Floor keeps a typo from becoming a busy loop. */
export const MIN_WAIT_MS = 1_000;
/** Hard cap on any single wait (3 minutes); refused rather than clamped. */
export const MAX_WAIT_MS = 180_000;
/** Max trailing lines allowed when caller passes `tail` to `job_output`. */
export const MAX_TAIL_LINES = 2_000;

/**
 * Validate optional `tail` line limit for `job_output`.
 * @param {unknown} raw
 * @returns {number | undefined}
 */
function resolveTailLines(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_TAIL_LINES) {
    throw new Error(`job_output: "tail" must be an integer within 1-${MAX_TAIL_LINES}`);
  }
  return raw;
}

/**
 * Trim a block of job output to its last `tailLines` lines while preserving
 * an explicit omission header so the model knows earlier lines were skipped.
 * @param {string} text
 * @param {number} tailLines
 * @returns {string}
 */
function applyTailLines(text, tailLines) {
  if (text === "") return text;
  const hasTrailingNewline = text.endsWith("\n");
  const lines = (hasTrailingNewline ? text.slice(0, -1) : text).split("\n");
  if (lines.length <= tailLines) return text;
  const omitted = lines.length - tailLines;
  const kept = lines.slice(-tailLines).join("\n") + (hasTrailingNewline ? "\n" : "");
  return `[... omitted ${omitted} earlier ${omitted === 1 ? "line" : "lines"} ...]\n${kept}`;
}
/** A wait result at or past this job runtime carries an extra timing note. */
export const LONG_JOB_MS = 60_000;
/** Fallback poll interval only when a mock registry has no `events.subscribe`. */
const FALLBACK_TICK_MS = 250;
/** Pattern scanning window so a chatty job cannot grow wait memory unboundedly. */
const SCAN_CHARS = 64_000;
/** Default UTF-8 byte ceiling for inline completion notices. */
const DEFAULT_INLINE_BYTES = 2048;

const encoder = new TextEncoder();

const PUBLIC_JOB_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "label", "status", "startedAt"],
  properties: {
    id: { type: "string" },
    kind: { type: "string" },
    label: { type: "string" },
    status: {
      type: "string",
      enum: ["running", "stopping", "completed", "killed", "failed"],
    },
    detail: { type: "string" },
    startedAt: { type: "integer" },
    finishedAt: { type: "integer" },
  },
};

function publicJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ...(job.detail === undefined ? {} : { detail: job.detail }),
    startedAt: job.startedAt,
    ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
  };
}

function statusLine(job) {
  const detail = job.detail === undefined ? "" : `, ${job.detail}`;
  return `[status: ${job.status}${detail}]`;
}

function keepTailChars(text, max) {
  return text.length <= max ? text : text.slice(text.length - max);
}

function retainTailBytes(text, maxBytes) {
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let start = bytes.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes so we never split a code point.
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start += 1;
  return new TextDecoder().decode(bytes.subarray(start));
}

function retainHeadBytes(text, maxBytes) {
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function fitWithSuffix(content, suffix, maxBytes, omitted) {
  const complete = `${content}${suffix}`;
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete;
  const fixed = `${content.endsWith(omitted.trimStart()) ? "" : omitted}${suffix}`;
  const fixedBytes = encoder.encode(fixed).byteLength;
  if (fixedBytes >= maxBytes) return retainTailBytes(fixed, maxBytes);
  return `${retainTailBytes(content, maxBytes - fixedBytes)}${fixed}`;
}

function boundSummary(text, max = 140) {
  const single = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

function renderModelDelta(chunks, lossy, spillPaths) {
  let out = "";
  let currentChannel = "stdout";
  for (const chunk of chunks ?? []) {
    if (chunk?.channel === "log") continue;
    const text =
      typeof chunk?.text === "string" ? chunk.text : typeof chunk === "string" ? chunk : "";
    if (text === "") continue;
    if (chunk?.channel === "stderr" && currentChannel !== "stderr") {
      if (out.length > 0 && !out.endsWith("\n")) out += "\n";
      out += "[stderr]\n";
      currentChannel = "stderr";
    } else if (chunk?.channel === "stdout" && currentChannel === "stderr") {
      if (out.length > 0 && !out.endsWith("\n")) out += "\n";
      out += "[stdout]\n";
      currentChannel = "stdout";
    }
    out += text;
  }
  if (lossy) {
    const spill =
      Array.isArray(spillPaths) && spillPaths.length > 0
        ? ` (full output: ${spillPaths.join(", ")})`
        : "";
    const prefix = `[earlier output evicted from ring${spill}]\n`;
    out = `${prefix}${out}`;
  }
  return out;
}

function readBody(read) {
  const delta = renderModelDelta(read?.chunks, read?.lossy === true, read?.job?.output?.spillPaths);
  const text =
    read?.result === undefined
      ? delta
      : `${delta}${delta.length > 0 && !delta.endsWith("\n") ? "\n" : ""}${read.result}`;
  return { text, job: publicJob(read.job) };
}

function noticeDetail(job) {
  const text = String(job.label ?? "").trimStart();
  const newline = text.indexOf("\n");
  const label = boundSummary(newline === -1 ? text : `${text.slice(0, newline)}…`, 100);
  return ` (${job.kind}: ${label}) finished ${statusLine(publicJob(job))}`;
}

function completionSummary(job) {
  return boundSummary(`${job.kind} ${job.label} ${statusLine(publicJob(job))}`);
}

function inlineCompletionNotice(job, output, maxBytes) {
  const head = `background job ${job.id}${noticeDetail(job)}`;
  const text =
    output.length === 0
      ? `${head}. No new output.`
      : `${head}. Output:\n${output.replace(/\n$/, "")}`;
  const size = encoder.encode(text).byteLength;
  return size <= maxBytes && size <= (job.outputLimitBytes ?? Infinity) ? text : undefined;
}

function fitCompletionNotice(job) {
  const prefix = `background job ${job.id}`;
  const detail = noticeDetail(job);
  const action = "\nDone; job_output.";
  const complete = `${prefix}${detail}. Read its output with job_output.`;
  const maxBytes = job.outputLimitBytes;
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete;
  const omitted = "\n[notice truncated]";
  const fixed = `${prefix}${omitted}${action}`;
  const fixedBytes = encoder.encode(fixed).byteLength;
  if (fixedBytes <= maxBytes) {
    return fixedBytes === maxBytes
      ? fixed
      : `${prefix}${retainHeadBytes(detail, maxBytes - fixedBytes)}${omitted}${action}`;
  }
  const compact = `${prefix}${action}`;
  if (encoder.encode(compact).byteLength <= maxBytes) return compact;
  const recovery = "background job ended; use job_list for id.";
  if (encoder.encode(recovery).byteLength <= maxBytes) return recovery;
  return retainHeadBytes("job_list", maxBytes);
}

/**
 * Resolve and strictly validate `timeout_ms` for a `job_output` wait/match call.
 * Refuses out-of-range values instead of silently clamping them.
 * @param {unknown} requested - caller-provided timeout_ms.
 * @param {{ defaultMs?: number, minMs?: number, maxMs?: number }} [bounds]
 * @returns {number}
 */
export function resolveTimeout(requested, bounds = {}) {
  const defaultMs = bounds.defaultMs ?? DEFAULT_WAIT_MS;
  const minMs = bounds.minMs ?? MIN_WAIT_MS;
  const maxMs = bounds.maxMs ?? MAX_WAIT_MS;
  if (requested === undefined) return defaultMs;
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    throw new Error(
      `job_output: "timeout_ms" must be a number of milliseconds, got ${String(requested)}`,
    );
  }
  const value = Math.trunc(requested);
  if (value < minMs) {
    throw new Error(
      `job_output: "timeout_ms" ${value} is below the ${minMs}ms floor; pass at least ${minMs}`,
    );
  }
  if (value > maxMs) {
    throw new Error(
      `job_output: "timeout_ms" ${value} exceeds the ${maxMs}ms cap; wait again instead of waiting longer`,
    );
  }
  return value;
}

/**
 * Compile `match` (+ optional `regex`) into a predicate.
 * @param {unknown} match
 * @param {boolean} [regex]
 * @returns {{ test: (text: string) => boolean } | undefined}
 */
export function compileMatch(match, regex = false) {
  if (match === undefined) {
    if (regex) throw new Error('job_output: "regex" requires "match"');
    return undefined;
  }
  if (typeof match !== "string" || match === "") {
    throw new Error('job_output: "match" must be a non-empty string');
  }
  if (!regex) return { test: (text) => text.includes(match) };
  try {
    const compiled = new RegExp(match, "u");
    return { test: (text) => compiled.test(text) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`job_output: invalid regex pattern (${detail})`);
  }
}

/**
 * Runtime timing note appended after a wait when the job has run >= 60s.
 * @param {unknown} job
 * @param {number} [now]
 * @returns {string | undefined}
 */
export function jobTimingNote(job, now = Date.now()) {
  if (job === null || typeof job !== "object" || typeof job.startedAt !== "number") {
    return undefined;
  }
  const end = typeof job.finishedAt === "number" ? job.finishedAt : now;
  const ranMs = end - job.startedAt;
  if (!Number.isFinite(ranMs) || ranMs < LONG_JOB_MS) return undefined;
  return job.finishedAt === undefined
    ? `job running ${formatDuration(ranMs)}`
    : `job ran ${formatDuration(ranMs)}`;
}

function presentJobCall(title, kind, rawInput) {
  return { card: "generic", title, kind, ...(rawInput === undefined ? {} : { rawInput }) };
}

function rawSingleText(content) {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  return content[0]?.type === "text" ? content[0].text : undefined;
}

function boundSingleText(content, maxBytes) {
  const text = rawSingleText(content);
  if (text === undefined) return undefined;
  return [{ type: "text", text: fitWithSuffix(text, "", maxBytes, "\n[result truncated]") }];
}

function visibleOutputLimit(ctx, exec) {
  if (exec.name !== "job_output" && exec.name !== "job_kill") return undefined;
  const jobId = exec.arguments?.job_id;
  if (typeof jobId !== "string" || jobId.length === 0) return undefined;
  try {
    return ctx.jobs.list(exec.agent?.id).find((job) => job.id === jobId)?.outputLimitBytes;
  } catch {
    return undefined;
  }
}

function renderJobOutput(value) {
  const parts = [];
  if (value.waitState === "matched") {
    parts.push(`[matched after ${value.elapsedMs ?? 0}ms]`);
  } else if (value.waitState === "settled") {
    parts.push(`[settled without match after ${value.elapsedMs ?? 0}ms]`);
  } else if (value.waitState === "timeout") {
    parts.push(`[timed out after ${value.elapsedMs ?? 0}ms]`);
  } else if (value.waitState === "steered") {
    parts.push(`[wait interrupted by user steer after ${value.elapsedMs ?? 0}ms]`);
  }
  const body = value.text.length > 0 ? value.text : "(no new output)";
  parts.push(body.replace(/\n$/, ""));
  parts.push(statusLine(value.job));
  return [{ type: "text", text: parts.join("\n") }];
}

export function apply(ctx, config = {}) {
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
  const delivery = config.completionDelivery === "quiet" ? "quiet" : "wakeup";
  const wakeBudget = config.maxConsecutiveWakes;
  if (wakeBudget !== undefined && (!Number.isSafeInteger(wakeBudget) || wakeBudget < 1)) {
    throw new Error(`kagari-jobs: maxConsecutiveWakes (${wakeBudget}) must be a positive integer`);
  }
  const inlineBytes =
    typeof config.inlineOutputBytes === "number" && config.inlineOutputBytes >= 0
      ? Math.trunc(config.inlineOutputBytes)
      : DEFAULT_INLINE_BYTES;

  const spentWakes = new WeakMap();
  const pending = new Map();
  const killedByModel = new Set();
  const releasedReads = new Map();
  const suppressedSettlements = new Map();
  const outputLimits = new WeakMap();

  const beginReleasedRead = (id) => {
    const claim = releasedReads.get(id) ?? { pending: 0 };
    releasedReads.set(id, claim);
    claim.pending += 1;
    return () => {
      claim.pending -= 1;
      if (claim.pending !== 0) return;
      releasedReads.delete(id);
      const deferred = suppressedSettlements.get(id);
      if (deferred === undefined) return;
      suppressedSettlements.delete(id);
      deliverSettlement(deferred);
    };
  };

  const deliverSettlement = (event) => {
    if (event.cause === "teardown" || event.job?.owner === undefined) return;
    const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
    const owner = agents?.get?.(event.job.owner);
    if (owner === undefined) return;
    const held =
      inlineBytes > 0 && (event.job.output?.total ?? 0) <= inlineBytes
        ? readBody(ctx.jobs.read(event.job.id, event.job.owner)).text
        : undefined;
    const inline =
      held === undefined ? undefined : inlineCompletionNotice(event.job, held, inlineBytes);
    const message = {
      role: "user",
      id: randomUUID(),
      content: [{ type: "text", text: inline ?? fitCompletionNotice(event.job) }],
      source: {
        kind: "tool-jobs",
        form: "notice",
        summary: completionSummary(event.job),
      },
    };
    pending.set(event.job.id, {
      owner: event.job.owner,
      messageId: message.id,
      inline: inline !== undefined,
      ...(held === undefined ? {} : { held }),
    });
    if (delivery === "wakeup" && owner.status === "idle") {
      if (wakeBudget === undefined) {
        owner.followup(message);
        return;
      }
      const spent = spentWakes.get(owner) ?? 0;
      if (spent < wakeBudget) {
        spentWakes.set(owner, spent + 1);
        owner.followup(message);
        return;
      }
    }
    owner.inject(message);
  };

  if (typeof ctx.on === "function") {
    if (delivery === "wakeup" && wakeBudget !== undefined) {
      ctx.effect?.(
        () =>
          ctx.on("agent/inbox/claimed", ({ agent, message }) => {
            if (message?.source?.kind === "user") spentWakes.delete(agent);
          }),
        "kagari-jobs.claimed",
      );
    }
    ctx.effect?.(
      () =>
        ctx.on("session/event", (session, event) => {
          if (event?.type !== "user/message" || event?.data?.source?.kind !== "tool-jobs") return;
          for (const [id, notice] of pending) {
            if (notice.messageId !== event.data.id || notice.owner !== session.id) continue;
            if (notice.inline || notice.held === undefined) pending.delete(id);
          }
        }),
      "kagari-jobs.session-event",
    );
    ctx.effect?.(
      () =>
        ctx.on(
          "tools/pre-execute",
          (exec, next) => {
            const maxBytes = visibleOutputLimit(ctx, exec);
            if (maxBytes !== undefined) outputLimits.set(exec, maxBytes);
            return next();
          },
          { prepend: true },
        ),
      "kagari-jobs.pre-execute",
    );
  }

  const finalizeJobContent = (exec, result) => {
    const maxBytes = outputLimits.get(exec) ?? visibleOutputLimit(ctx, exec);
    outputLimits.delete(exec);
    if (maxBytes === undefined) return undefined;
    if (exec.name === "job_output" && !result.isError) {
      const text = rawSingleText(result.content);
      if (text !== undefined && result.value?.job !== undefined) {
        const suffix = `\n${statusLine(result.value.job)}`;
        if (text.endsWith(suffix)) {
          const content = text.slice(0, -suffix.length);
          return [
            {
              type: "text",
              text: fitWithSuffix(content, suffix, maxBytes, "\n[output truncated]"),
            },
          ];
        }
      }
    }
    return boundSingleText(result.content, maxBytes);
  };

  const attach = () => ctx.jobs.attachController?.("kagari-jobs");
  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      const dispose = attach();
      return typeof dispose === "function" ? dispose : undefined;
    }, "kagari-jobs.controller");
  } else {
    attach();
  }

  const registerPrompt = () =>
    ctx.systemPrompt.section({
      name: "tool:jobs",
      order:
        typeof ctx.systemPrompt.getSectionOrder === "function"
          ? ctx.systemPrompt.getSectionOrder("TOOL_JOBS")
          : 1600,
      text: "Track every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job's work. Before giving a final answer, collect every still-relevant job with `job_output` (pass `wait: true` or `match` only when you are genuinely blocked on it), and `job_kill` jobs that stopped mattering.",
    });
  if (typeof ctx.effect === "function") ctx.effect(registerPrompt, "kagari-jobs.section");
  else registerPrompt();

  if (typeof ctx.jobs.events?.subscribe === "function") {
    const subscribe = () =>
      ctx.jobs.events.subscribe({ owners: "scope" }, (event) => {
        if (event.type === "removed") {
          killedByModel.delete(event.job.id);
          pending.delete(event.job.id);
          return;
        }
        if (event.type !== "settled") return;
        if (killedByModel.delete(event.job.id) || event.awaited) return;
        if (releasedReads.has(event.job.id)) {
          suppressedSettlements.set(event.job.id, event);
          return;
        }
        deliverSettlement(event);
      });
    if (typeof ctx.effect === "function") ctx.effect(subscribe, "kagari-jobs.events");
    else subscribe();
  }

  /** Per-job serialization queue so concurrent `job_output` calls on the same id stay ordered while distinct jobs run in parallel. */
  const jobLocks = new Map();
  function withJobLock(id, fn) {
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

  ctx.tools.register({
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
    finalizeContent: finalizeJobContent,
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
        `Read output from background job ${args.job_id}${suffix}`,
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

        const jobs = ctx.jobs;
        const agent = exec.agent;
        const owner = agent?.id;
        const startedAt = Date.now();
        let endReleasedRead;
        let releasedBy;
        let waitState;

        try {
          if (shouldWait) {
            const stopWait = new AbortController();
            const inputAbort = new AbortController();
            let matched = false;
            let scanCursor = 0;
            let seen = "";

            const scanRing = () => {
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

            const checkInput = () => {
              if (
                agent === undefined ||
                !agent.inbox?.nextStep?.some?.((message) => message?.source?.kind === "user")
              ) {
                return;
              }
              if (endReleasedRead === undefined) {
                endReleasedRead = beginReleasedRead(id);
                releasedBy = "user steered";
              }
              inputAbort.abort();
              stopWait.abort();
            };

            const unsubInbox =
              agent === undefined || typeof ctx.on !== "function"
                ? () => {}
                : ctx.on("agent/inbox/inserted", ({ agent: subject }) => {
                    if (subject === agent) checkInput();
                  });

            // Check existing ring + pending user steer before blocking.
            if (scanRing()) {
              matched = true;
            } else {
              checkInput();
            }

            let unsubJobs = () => {};
            let fallbackTimer;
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
                const signals = [stopWait.signal, ...(exec.signal ? [exec.signal] : [])];
                const combined = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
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

            unsubJobs();
            unsubInbox();
            if (fallbackTimer !== undefined) clearInterval(fallbackTimer);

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

          const body = readBody(jobs.read(id, owner));
          if (tailLines !== undefined) {
            body.text = applyTailLines(body.text, tailLines);
          }
          if (releasedBy !== undefined) suppressedSettlements.delete(id);
          const notice = pending.get(id);
          if (notice !== undefined) {
            pending.delete(id);
            const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
            agents?.get?.(notice.owner)?.inbox?.remove?.(notice.messageId);
            body.text = `${notice.held ?? ""}${body.text}`;
          }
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

  ctx.tools.register({
    name: "job_list",
    description:
      "List your background jobs (running and finished) with their ids, kinds, and statuses.",
    parameters: { type: "object", properties: {} },
    isConcurrencySafe: () => true,
    output: {
      schema: { type: "array", items: PUBLIC_JOB_SCHEMA },
      render: (_args, jobsList) => [
        {
          type: "text",
          text:
            jobsList.length === 0
              ? "(no background jobs)"
              : jobsList.map((t) => `${t.id} [${t.kind}] ${t.status} — ${t.label}`).join("\n"),
        },
      ],
    },
    async execute(_args, exec) {
      return ctx.jobs.list(exec.agent?.id).map(publicJob);
    },
    presentCall: () => presentJobCall("List background jobs", "read"),
  });

  ctx.tools.register({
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
    finalizeContent: finalizeJobContent,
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
      const result = ctx.jobs.kill(id, exec.agent?.id, args.reason);
      if (result === "requested") killedByModel.add(id);
      const job = publicJob(ctx.jobs.get(id, exec.agent?.id));
      return {
        outcome: result === "already-finished" ? "already-finished" : "cancellation-requested",
        job,
      };
    },
    presentCall: (args) =>
      presentJobCall(`Kill background job ${args.job_id}`, "execute", args.job_id),
  });
}
