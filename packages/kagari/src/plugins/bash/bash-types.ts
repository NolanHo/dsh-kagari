/**
 * Shared types and display formatters for `kagari-bash` local, remote, and REPL execution.
 * @module plugins/bash/bash-types
 */

import type {
  JobRunOutcome,
  JobStreamChunk,
  JobStreamRead,
  ShelloutStreamPart,
  StreamName,
} from "../lib/host-services.ts";
import { formatBytes } from "../lib/runtime-utils.ts";
import type { BoundedStreamBuffer } from "../lib/stream-buffer.ts";

/** Fixed foreground budget. Deliberately not configurable per call. */
export const FOREGROUND_BUDGET_MS = 60_000;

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
  readonly stateful?: unknown;
  readonly reset?: unknown;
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

/** Human byte size for the progress line. */
export function bytes(value: number): string {
  return formatBytes(value);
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
