/**
 * Pure formatting, byte-budget truncation, validation, and output rendering
 * helpers for `kagari-jobs`.
 * @module plugins/jobs/format
 */

import type { ContentBlockLike, JobReadResultLike, JobRecordLike } from "../../types/dsh.ts";
import { resolveTimeoutMs } from "../lib/config.ts";
import { formatDuration } from "../lib/duration.ts";
import { errorMessage } from "../lib/errors.ts";
import { utf8Bytes } from "../lib/runtime-utils.ts";

/** Default wait duration when `wait: true` or `match` omits `timeout_ms`. */
export const DEFAULT_WAIT_MS = 120_000;
/** Floor keeps a typo from becoming a busy loop. */
export const MIN_WAIT_MS = 1_000;
/** Hard cap on any single wait (3 minutes); refused rather than clamped. */
export const MAX_WAIT_MS = 180_000;
/** Max trailing lines allowed when caller passes `tail` to `job_output`. */
export const MAX_TAIL_LINES = 2_000;
/** A wait result at or past this job runtime carries an extra timing note. */
export const LONG_JOB_MS = 60_000;

export type JobStatus = "running" | "stopping" | "completed" | "killed" | "failed";
export type WaitState = "matched" | "settled" | "timeout" | "steered";
export type JobListFilter = "all" | "active" | "finished";

export interface PublicJob {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly status: JobStatus;
  detail?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export interface RawJobOutputMeta {
  readonly total?: number;
  readonly spillPaths?: readonly string[];
}

export interface RawJobRecord {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly status: JobStatus;
  readonly owner?: string;
  readonly detail?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly outputLimitBytes?: number;
  readonly output?: RawJobOutputMeta;
}

export interface JobChunkLike {
  readonly channel?: string;
  readonly text?: string;
}

export interface JobReadSnapshot {
  readonly chunks?: readonly (string | JobChunkLike)[];
  readonly lossy?: boolean;
  readonly result?: string;
  readonly job: RawJobRecord;
}

export interface JobReadBody {
  text: string;
  readonly job: PublicJob;
}

export interface JobOutputValue {
  readonly text: string;
  readonly job: PublicJob;
  readonly waitState?: WaitState;
  readonly elapsedMs?: number;
}

export interface JobKillValue {
  readonly outcome: "cancellation-requested" | "already-finished";
  readonly job: PublicJob;
}

export interface JobListValue {
  readonly jobs: readonly PublicJob[];
  readonly total: number;
  readonly omittedFinished: number;
  readonly status: JobListFilter;
}

export interface MatchPredicate {
  test(text: string): boolean;
}

export interface WaitBounds {
  readonly defaultMs?: number;
  readonly minMs?: number;
  readonly maxMs?: number;
}

export interface TextBlock {
  readonly type: "text";
  readonly text: string;
}

export interface JobCallPresentation {
  readonly card: "generic";
  readonly title: string;
  readonly kind: string;
  readonly rawInput?: unknown;
}

const encoder = new TextEncoder();

export const PUBLIC_JOB_SCHEMA = {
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

/**
 * Validate optional `tail` line limit for `job_output`.
 * @param raw - caller-provided `tail` value.
 * @returns validated integer line count or `undefined`.
 */
export function resolveTailLines(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_TAIL_LINES) {
    throw new Error(`job_output: "tail" must be an integer within 1-${MAX_TAIL_LINES}`);
  }
  return raw;
}

/**
 * Trim a block of job output to its last `tailLines` lines while preserving
 * an explicit omission header so the model knows earlier lines were skipped.
 * @param text - raw unread output text.
 * @param tailLines - maximum trailing lines to retain.
 * @returns original or tail-trimmed output.
 */
export function applyTailLines(text: string, tailLines: number): string {
  if (text === "") return text;
  const hasTrailingNewline = text.endsWith("\n");
  const lines = (hasTrailingNewline ? text.slice(0, -1) : text).split("\n");
  if (lines.length <= tailLines) return text;
  const omitted = lines.length - tailLines;
  const kept = lines.slice(-tailLines).join("\n") + (hasTrailingNewline ? "\n" : "");
  return `[... omitted ${omitted} earlier ${omitted === 1 ? "line" : "lines"} ...]\n${kept}`;
}

export function publicJob(job: JobRecordLike | RawJobRecord): PublicJob {
  const status = (job.status ?? "running") as JobStatus;
  return {
    id: job.id,
    kind: job.kind ?? "job",
    label: job.label ?? "",
    status,
    ...(job.detail === undefined ? {} : { detail: job.detail }),
    startedAt: job.startedAt ?? 0,
    ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
  };
}

export function statusLine(job: Pick<PublicJob, "status" | "detail">): string {
  const detail = job.detail === undefined ? "" : `, ${job.detail}`;
  return `[status: ${job.status}${detail}]`;
}

export function keepTailChars(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

export function retainTailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let start = bytes.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes so we never split a code point.
  while (start < bytes.byteLength && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return new TextDecoder().decode(bytes.subarray(start));
}

export function retainHeadBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

export function fitWithSuffix(
  content: string,
  suffix: string,
  maxBytes: number | undefined,
  omitted: string,
): string {
  const complete = `${content}${suffix}`;
  if (maxBytes === undefined || utf8Bytes(complete) <= maxBytes) return complete;
  const fixed = `${content.endsWith(omitted.trimStart()) ? "" : omitted}${suffix}`;
  const fixedBytes = utf8Bytes(fixed);
  if (fixedBytes >= maxBytes) return retainTailBytes(fixed, maxBytes);
  return `${retainTailBytes(content, maxBytes - fixedBytes)}${fixed}`;
}

export function boundSummary(text: unknown, max = 140): string {
  const raw =
    typeof text === "string"
      ? text
      : typeof text === "number" || typeof text === "boolean"
        ? String(text)
        : "";
  const single = raw.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

export function renderModelDelta(
  chunks: readonly (string | JobChunkLike)[] | undefined,
  lossy: boolean,
  spillPaths: readonly string[] | undefined,
): string {
  let out = "";
  let currentChannel = "stdout";
  for (const chunk of chunks ?? []) {
    const channel = typeof chunk === "string" ? undefined : chunk?.channel;
    if (channel === "log") continue;
    const text =
      typeof chunk === "string" ? chunk : typeof chunk?.text === "string" ? chunk.text : "";
    if (text === "") continue;
    if (channel === "stderr" && currentChannel !== "stderr") {
      if (out.length > 0 && !out.endsWith("\n")) out += "\n";
      out += "[stderr]\n";
      currentChannel = "stderr";
    } else if (channel === "stdout" && currentChannel === "stderr") {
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

export function readBody(read: JobReadResultLike | JobReadSnapshot): JobReadBody {
  const delta = renderModelDelta(read?.chunks, read?.lossy === true, read?.job?.output?.spillPaths);
  const text =
    read?.result === undefined
      ? delta
      : `${delta}${delta.length > 0 && !delta.endsWith("\n") ? "\n" : ""}${read.result}`;
  const jobRecord = read.job;
  if (jobRecord === undefined) {
    throw new Error("kagari-jobs: job read snapshot missing job metadata");
  }
  return { text, job: publicJob(jobRecord) };
}

export function noticeDetail(job: JobRecordLike): string {
  const text = String(job.label ?? "").trimStart();
  const newline = text.indexOf("\n");
  const label = boundSummary(newline === -1 ? text : `${text.slice(0, newline)}…`, 100);
  return ` (${job.kind ?? "job"}: ${label}) finished ${statusLine(publicJob(job))}`;
}

export function completionSummary(job: JobRecordLike): string {
  return boundSummary(`${job.kind ?? "job"} ${job.label ?? ""} ${statusLine(publicJob(job))}`);
}

export function inlineCompletionNotice(
  job: JobRecordLike,
  output: string,
  maxBytes: number,
): string | undefined {
  const head = `background job ${job.id}${noticeDetail(job)}`;
  const text =
    output.length === 0
      ? `${head}. No new output.`
      : `${head}. Output:\n${output.replace(/\n$/, "")}`;
  const size = utf8Bytes(text);
  return size <= maxBytes && size <= (job.outputLimitBytes ?? Infinity) ? text : undefined;
}

export function fitCompletionNotice(job: JobRecordLike): string {
  const prefix = `background job ${job.id}`;
  const detail = noticeDetail(job);
  const action = "\nDone; job_output.";
  const complete = `${prefix}${detail}. Read its output with job_output.`;
  const maxBytes = job.outputLimitBytes;
  if (maxBytes === undefined || utf8Bytes(complete) <= maxBytes) return complete;
  const omitted = "\n[notice truncated]";
  const fixed = `${prefix}${omitted}${action}`;
  const fixedBytes = utf8Bytes(fixed);
  if (fixedBytes <= maxBytes) {
    return fixedBytes === maxBytes
      ? fixed
      : `${prefix}${retainHeadBytes(detail, maxBytes - fixedBytes)}${omitted}${action}`;
  }
  const compact = `${prefix}${action}`;
  if (utf8Bytes(compact) <= maxBytes) return compact;
  const recovery = "background job ended; use job_list for id.";
  if (utf8Bytes(recovery) <= maxBytes) return recovery;
  return retainHeadBytes("job_list", maxBytes);
}

/**
 * Resolve and strictly validate `timeout_ms` for a `job_output` wait/match call.
 * Refuses out-of-range values instead of silently clamping them.
 * @param requested - caller-provided `timeout_ms`.
 * @param bounds - optional default/min/max bounds.
 * @returns validated integer millisecond timeout.
 */
export function resolveTimeout(requested: unknown, bounds: WaitBounds = {}): number {
  const defaultMs = bounds.defaultMs ?? DEFAULT_WAIT_MS;
  const minMs = bounds.minMs ?? MIN_WAIT_MS;
  const maxMs = bounds.maxMs ?? MAX_WAIT_MS;
  try {
    return resolveTimeoutMs(requested, {
      defaultMs,
      minMs,
      maxMs,
      fieldName: '"timeout_ms"',
      toolPrefix: "job_output",
    });
  } catch {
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
    throw new Error(
      `job_output: "timeout_ms" ${value} exceeds the ${maxMs}ms cap; wait again instead of waiting longer`,
    );
  }
}

/**
 * Compile `match` (+ optional `regex`) into a predicate.
 * @param match - literal substring or regex source.
 * @param regex - whether to interpret `match` as a regular expression.
 * @returns compiled predicate or `undefined` when `match` is omitted.
 */
export function compileMatch(match: unknown, regex = false): MatchPredicate | undefined {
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
    throw new Error(`job_output: invalid regex pattern (${errorMessage(error)})`);
  }
}

/**
 * Runtime timing note appended after a wait when the job has run >= 60s.
 * @param job - public or raw job record.
 * @param now - current epoch timestamp in ms.
 * @returns human-readable duration note or `undefined`.
 */
export function jobTimingNote(job: unknown, now = Date.now()): string | undefined {
  if (job === null || typeof job !== "object") return undefined;
  const candidate = job as { readonly startedAt?: unknown; readonly finishedAt?: unknown };
  if (typeof candidate.startedAt !== "number") return undefined;
  const end = typeof candidate.finishedAt === "number" ? candidate.finishedAt : now;
  const ranMs = end - candidate.startedAt;
  if (!Number.isFinite(ranMs) || ranMs < LONG_JOB_MS) return undefined;
  return candidate.finishedAt === undefined
    ? `job running ${formatDuration(ranMs)}`
    : `job ran ${formatDuration(ranMs)}`;
}

export function presentJobCall(
  title: string,
  kind: string,
  rawInput?: unknown,
): JobCallPresentation {
  return { card: "generic", title, kind, ...(rawInput === undefined ? {} : { rawInput }) };
}

export function rawSingleText(
  content: readonly ContentBlockLike[] | undefined,
): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const first = content[0];
  return first?.type === "text" && typeof first.text === "string" ? first.text : undefined;
}

export function boundSingleText(
  content: readonly ContentBlockLike[] | undefined,
  maxBytes: number,
): readonly TextBlock[] | undefined {
  const text = rawSingleText(content);
  if (text === undefined) return undefined;
  return [{ type: "text", text: fitWithSuffix(text, "", maxBytes, "\n[result truncated]") }];
}

export function renderJobOutput(value: JobOutputValue): readonly TextBlock[] {
  const parts: string[] = [];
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
