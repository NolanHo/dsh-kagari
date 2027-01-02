/**
 * `dsh-observation-pack` — KV-cache-safe delayed content-addressed tool
 * output archiver (`24 KiB / 6` default) and `O_NOFOLLOW` `obs_recall` tool.
 *
 * Mountable inside ANY DSH preset's `compaction` isolation realm
 * (`isolate: { compaction: true, toolResultPruner: true }`) — including
 * `standard`, `ptc`, `kagari`, `kagari-ptc`, `kagari-worker-ptc`, or custom
 * presets — as a direct drop-in replacement for `@deepseek-ai/dsh-compaction-tool-result-pruner`
 * and `dsh-session-micro-compact`.
 *
 * Empirical evidence (`docs/HARNESS_DESIGN.md`, Waves 2-13):
 * - Immediate `micro_compact` hurt Non-D5 by `-10.00%` (`p=0.0033`) and dropped
 *   KV-Cache by `-10.6pp`.
 * - Delayed `observation_pack(24 KiB, 6)` lifted Non-D5 by `+8.93%` (`p=0.0141`,
 *   Judge `4:0`) while preserving `96.4%` KV-Cache prefix reuse.
 * @module dsh-observation-pack
 */

import {
  constants,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Schema from "@deepseek-ai/schemastery";

export const name = "dsh-observation-pack";

export const inject = ["tools", "tokenMeter"] as const;

export const DEFAULT_THRESHOLD_BYTES = 24_576;
export const DEFAULT_FULL_SENDS = 6;
export const DEFAULT_HEAD_BYTES = 1_024;
export const DEFAULT_TAIL_BYTES = 1_024;
export const DEFAULT_RECALL_LIMIT_BYTES = 16_384;

const VALID_PACK_ID_RE = /^[a-f0-9]{16,64}$/u;

export interface ObservationPackConfig {
  /** Enable delayed observation packing. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Minimum UTF-8 byte length before a tool output is archived (default: `24576`). */
  readonly thresholdBytes?: number;
  /** Steps to retain the full inline output before folding to pointer (default: `6`). */
  readonly fullSends?: number;
  /** Leading UTF-8 byte budget retained in folded preview (default: `1024`). */
  readonly headBytes?: number;
  /** Trailing UTF-8 byte budget retained in folded preview (default: `1024`). */
  readonly tailBytes?: number;
  /** Optional root directory for content-addressed archives (defaults to OS temp dir). */
  readonly archiveDir?: string;
}

/** Live-editable DSH Web Settings schema when mounted directly in any preset. */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile(),
  thresholdBytes: Schema.number()
    .min(1_024)
    .max(524_288)
    .step(1_024)
    .default(DEFAULT_THRESHOLD_BYTES)
    .volatile(),
  fullSends: Schema.number().min(1).max(30).step(1).default(DEFAULT_FULL_SENDS).volatile(),
  headBytes: Schema.number().min(128).max(16_384).step(128).default(DEFAULT_HEAD_BYTES).volatile(),
  tailBytes: Schema.number().min(128).max(16_384).step(128).default(DEFAULT_TAIL_BYTES).volatile(),
  archiveDir: Schema.string().default("").volatile(),
});

interface ContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

interface ToolExecLike {
  readonly name?: string;
}

interface ToolResultLike {
  readonly content?: readonly ContentBlockLike[];
}

interface SurfaceMessageLike {
  readonly content: readonly ContentBlockLike[];
  readonly toolCallId?: string;
  readonly isError?: boolean;
  readonly meta?: Record<string, unknown>;
  readonly source?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

interface SurfaceEventLike {
  readonly type?: string;
  readonly seq?: number;
  readonly data?: {
    readonly turn?: number;
    readonly step?: number;
    readonly callId?: string;
    readonly name?: string;
    readonly isError?: boolean;
    readonly meta?: Record<string, unknown>;
    readonly message?: SurfaceMessageLike;
    readonly [key: string]: unknown;
  };
}

interface PrunableSessionLike {
  readonly surface?: { readonly nodes?: readonly number[] };
  eventAt(seq: number): SurfaceEventLike | undefined;
  deriveEventMessage?(event: SurfaceEventLike): SurfaceMessageLike;
  append(
    type: string,
    data: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): { readonly seq?: number };
}

interface TokenMeterLike {
  estimateMessage(message: SurfaceMessageLike): number;
}

interface ObservationPackContextLike {
  readonly tools?: {
    register?(definition: Record<string, unknown>): () => void;
  };
  readonly tokenMeter?: TokenMeterLike;
  readonly logger?: {
    debug?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
  };
  get?(service: string): unknown;
  provide?(name: string, value: unknown): (() => void) | void;
  on?(event: string, listener: (...args: never[]) => unknown): () => void;
  effect?(run: () => (() => void) | void, label?: string): unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting code points. */
export function sliceUtf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

/** Take at most the last `maxBytes` UTF-8 bytes without splitting code points. */
export function sliceUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

function extractText(blocks: readonly ContentBlockLike[] | undefined): string {
  if (!Array.isArray(blocks)) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function alreadyFolded(text: string): boolean {
  return text.includes("[observation_pack id=");
}

/** Content-addressed on-disk archive with `O_NOFOLLOW` recall reads. */
export class ObservationPackStore {
  readonly dir: string;

  constructor(archiveDir?: string) {
    const trimmed = typeof archiveDir === "string" ? archiveDir.trim() : "";
    this.dir = trimmed !== "" ? trimmed : join(tmpdir(), "dsh-kagari-obs-packs");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  archive(text: string): { readonly id: string; readonly totalBytes: number } {
    const buf = Buffer.from(text, "utf8");
    const id = createHash("sha256").update(buf).digest("hex").slice(0, 24);
    const filePath = join(this.dir, `${id}.txt`);
    if (!existsSync(filePath)) {
      writeFileSync(filePath, buf, { mode: 0o600 });
    }
    return { id, totalBytes: buf.length };
  }

  recall(
    id: string,
    offsetBytes = 0,
    limitBytes = DEFAULT_RECALL_LIMIT_BYTES,
  ): {
    readonly id: string;
    readonly text: string;
    readonly offset: number;
    readonly nextOffset: number | null;
    readonly totalBytes: number;
  } {
    const normalized = id.trim().toLowerCase();
    if (!VALID_PACK_ID_RE.test(normalized)) {
      throw new Error(`obs_recall: invalid observation pack id "${id}"`);
    }
    const safeOffset = Math.max(0, Math.floor(offsetBytes));
    const safeLimit = Math.max(256, Math.min(262_144, Math.floor(limitBytes)));
    const filePath = join(this.dir, `${normalized}.txt`);

    const flags =
      constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    let fd: number | undefined;
    try {
      fd = openSync(filePath, flags);
      const chunks: Buffer[] = [];
      const scratch = Buffer.allocUnsafe(65_536);
      let totalBytes = 0;
      for (;;) {
        const n = readSync(fd, scratch, 0, scratch.length, null);
        if (n === 0) break;
        chunks.push(Buffer.from(scratch.subarray(0, n)));
        totalBytes += n;
      }
      const full = Buffer.concat(chunks, totalBytes);
      if (safeOffset >= full.length) {
        return {
          id: normalized,
          text: "",
          offset: safeOffset,
          nextOffset: null,
          totalBytes: full.length,
        };
      }
      let start = safeOffset;
      while (start < full.length && ((full[start] ?? 0) & 0xc0) === 0x80) start += 1;
      let end = Math.min(full.length, start + safeLimit);
      while (end > start && end < full.length && ((full[end] ?? 0) & 0xc0) === 0x80) end -= 1;
      const text = full.subarray(start, end).toString("utf8");
      return {
        id: normalized,
        text,
        offset: start,
        nextOffset: end < full.length ? end : null,
        totalBytes: full.length,
      };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

function buildFoldedPointer(
  id: string,
  totalBytes: number,
  text: string,
  headBytes: number,
  tailBytes: number,
): string {
  const head = sliceUtf8Head(text, headBytes);
  const tail = sliceUtf8Tail(text, tailBytes);
  return [
    `[observation_pack id=${id} bytes=${totalBytes} — full output archived losslessly; call obs_recall({ id: "${id}", offset: 0, limit: 16384 }) to inspect any slice]`,
    head,
    `\n... (${Math.max(0, totalBytes - headBytes - tailBytes)} bytes archived in obs_pack ${id}) ...\n`,
    tail,
  ].join("\n");
}

function freezeReplacement(msg: SurfaceMessageLike): SurfaceMessageLike {
  return Object.freeze({
    ...msg,
    content: Object.freeze(msg.content.map((block) => Object.freeze({ ...block }))),
  });
}

function unwrapVolatileValue<T>(value: unknown): T | undefined {
  if (
    value !== null &&
    typeof value === "object" &&
    "get" in value &&
    typeof (value as { readonly get?: unknown }).get === "function"
  ) {
    return (value as { get(): T }).get();
  }
  return value as T | undefined;
}

export function apply(
  ctx: ObservationPackContextLike,
  rawConfig: ObservationPackConfig = {},
): void {
  const readEnabled = () => unwrapVolatileValue<boolean>(rawConfig.enabled) !== false;
  const readThreshold = () => {
    const val = unwrapVolatileValue<number>(rawConfig.thresholdBytes);
    return typeof val === "number" && val >= 1_024 ? Math.floor(val) : DEFAULT_THRESHOLD_BYTES;
  };
  const readFullSends = () => {
    const val = unwrapVolatileValue<number>(rawConfig.fullSends);
    return typeof val === "number" && val >= 1 ? Math.floor(val) : DEFAULT_FULL_SENDS;
  };
  const readHeadBytes = () => {
    const val = unwrapVolatileValue<number>(rawConfig.headBytes);
    return typeof val === "number" && val >= 128 ? Math.floor(val) : DEFAULT_HEAD_BYTES;
  };
  const readTailBytes = () => {
    const val = unwrapVolatileValue<number>(rawConfig.tailBytes);
    return typeof val === "number" && val >= 128 ? Math.floor(val) : DEFAULT_TAIL_BYTES;
  };

  const store = new ObservationPackStore(unwrapVolatileValue<string>(rawConfig.archiveDir));
  const tokenMeter = (ctx.get?.("tokenMeter") ?? ctx.tokenMeter) as TokenMeterLike | undefined;

  const pruneContent = (
    content: readonly ContentBlockLike[],
    limits?: {
      readonly thresholdChars?: number;
      readonly headChars?: number;
      readonly tailChars?: number;
    },
  ): readonly ContentBlockLike[] | null => {
    const raw = extractText(content);
    if (raw === "" || alreadyFolded(raw)) return null;
    const minBytes = limits?.thresholdChars ?? readThreshold();
    const totalBytes = Buffer.byteLength(raw, "utf8");
    if (totalBytes < minBytes) return null;
    const { id } = store.archive(raw);
    const h = limits?.headChars ?? readHeadBytes();
    const t = limits?.tailChars ?? readTailBytes();
    const folded = buildFoldedPointer(id, totalBytes, raw, h, t);
    if (Buffer.byteLength(folded, "utf8") >= totalBytes) return null;
    return [{ type: "text", text: folded }];
  };

  const pruneSession = (session: PrunableSessionLike) => {
    if (!readEnabled()) return { pruned: [], charsRemoved: 0 };
    const thresholdBytes = readThreshold();
    const fullSends = readFullSends();
    const headBytes = readHeadBytes();
    const tailBytes = readTailBytes();

    const nodes = [...(session?.surface?.nodes ?? [])];
    const candidates: Array<{
      readonly seq: number;
      readonly event: SurfaceEventLike;
      readonly stepOrdinal: number;
    }> = [];
    let currentStep = 0;
    for (const seq of nodes) {
      const event = session.eventAt(seq);
      if (event === undefined) continue;
      if (event.type === "assistant/message") currentStep += 1;
      else if (event.type === "tool/result") {
        candidates.push({ seq, event, stepOrdinal: Math.max(1, currentStep) });
      }
    }
    const latestStep = currentStep;
    const pruned: Array<{
      readonly originalSeq: number;
      readonly replacementSeq: number | undefined;
      readonly charsBefore: number;
      readonly charsAfter: number;
    }> = [];
    let charsRemoved = 0;

    for (const { seq, event, stepOrdinal } of candidates) {
      if (latestStep > 0 && latestStep - stepOrdinal < fullSends) continue;
      const original =
        typeof session.deriveEventMessage === "function"
          ? session.deriveEventMessage(event)
          : event.data?.message;
      if (original === undefined) continue;
      const raw = extractText(original.content);
      if (raw === "" || alreadyFolded(raw)) continue;
      const totalBytes = Buffer.byteLength(raw, "utf8");
      if (totalBytes < thresholdBytes) continue;

      const { id } = store.archive(raw);
      const folded = buildFoldedPointer(id, totalBytes, raw, headBytes, tailBytes);
      if (folded.length >= raw.length) continue;

      const replacementContent: readonly ContentBlockLike[] = [{ type: "text", text: folded }];
      const message = freezeReplacement({ ...original, content: replacementContent });
      const shadowedTokens =
        tokenMeter !== undefined ? tokenMeter.estimateMessage(original) : Math.ceil(totalBytes / 4);
      session.append("compaction/prune", {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: shadowedTokens,
      });
      const replacement = session.append(
        "tool/result",
        {
          ...event.data,
          meta: { ...event.data?.meta, observationPackId: id },
          message,
        },
        {
          surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
          sourceEventSeqs: [seq],
        },
      );
      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        charsBefore: raw.length,
        charsAfter: folded.length,
      });
      charsRemoved += raw.length - folded.length;
    }

    return { pruned, charsRemoved };
  };

  ctx.effect?.(() => {
    const disposers: Array<(() => void) | undefined> = [];

    if (typeof ctx.provide === "function") {
      const disposePruner = ctx.provide("toolResultPruner", { pruneSession, pruneContent });
      if (typeof disposePruner === "function") disposers.push(disposePruner);
    }

    if (ctx.tools !== undefined && typeof ctx.tools.register === "function") {
      disposers.push(
        ctx.tools.register({
          name: "obs_recall",
          // 中文：按字节偏移无损分页读取已归档的大工具输出，避免重跑昂贵命令。
          description:
            "Read a lossless UTF-8 byte slice from an archived ObservationPack (`[observation_pack id=...]`) without re-running expensive commands.",
          parameters: {
            type: "object",
            properties: {
              id: {
                type: "string",
                // 中文：折叠占位符中的十六进制 ObservationPack ID。
                description: "ObservationPack hex identifier from `[observation_pack id=...]`.",
              },
              offset: {
                type: "integer",
                // 中文：起始字节偏移量（默认 0）。
                description: "Starting byte offset (default: 0).",
              },
              limit: {
                type: "integer",
                // 中文：单次读取最大字节数（默认 16384，上限 262144）。
                description: "Maximum bytes to return per call (default: 16384, max: 262144).",
              },
            },
            required: ["id"],
          },
          output: {
            schema: {
              type: "object",
              properties: {
                id: { type: "string" },
                offset: { type: "integer" },
                nextOffset: { type: "integer" },
                totalBytes: { type: "integer" },
                text: { type: "string" },
              },
              required: ["id", "offset", "totalBytes", "text"],
            },
            render: (_args: unknown, value: unknown) => {
              const v = value as {
                readonly id: string;
                readonly offset: number;
                readonly nextOffset?: number | null;
                readonly totalBytes: number;
                readonly text: string;
              };
              const footer =
                typeof v.nextOffset === "number"
                  ? `\n[obs_recall id=${v.id} offset=${v.offset}..${v.nextOffset}/${v.totalBytes}; pass offset=${v.nextOffset} for more]`
                  : `\n[obs_recall id=${v.id} EOF (${v.totalBytes} bytes total)]`;
              return [{ type: "text", text: `${v.text}${footer}` }];
            },
          },
          isConcurrencySafe: () => true,
          execute: (args: Record<string, unknown>) => {
            const id = typeof args.id === "string" ? args.id : "";
            const offset = typeof args.offset === "number" ? args.offset : 0;
            const limit = typeof args.limit === "number" ? args.limit : DEFAULT_RECALL_LIMIT_BYTES;
            const slice = store.recall(id, offset, limit);
            return {
              id: slice.id,
              offset: slice.offset,
              ...(slice.nextOffset === null ? {} : { nextOffset: slice.nextOffset }),
              totalBytes: slice.totalBytes,
              text: slice.text,
            };
          },
        }),
      );
    }

    if (typeof ctx.on === "function") {
      disposers.push(
        ctx.on(
          "tools/post-execute",
          async (rawExec: unknown, rawResult: unknown, rawNext: unknown) => {
            const exec = rawExec as ToolExecLike | undefined;
            const result = rawResult as ToolResultLike | undefined;
            const next = rawNext as () => unknown;
            if (readEnabled() && exec?.name !== "obs_recall" && result !== undefined) {
              try {
                const text = extractText(result.content);
                if (text !== "" && Buffer.byteLength(text, "utf8") >= readThreshold()) {
                  store.archive(text);
                }
              } catch (error) {
                ctx.logger?.debug?.(
                  `dsh-observation-pack: archive skipped: ${errorMessage(error)}`,
                );
              }
            }
            return next();
          },
        ),
      );

      disposers.push(
        ctx.on("agent/pre-step", async (rawPayload: unknown, rawNext: unknown) => {
          const payload = rawPayload as
            | { readonly agent?: { readonly session?: PrunableSessionLike } }
            | undefined;
          const next = rawNext as () => unknown;
          const session = payload?.agent?.session;
          if (readEnabled() && session !== undefined && typeof session.eventAt === "function") {
            try {
              pruneSession(session);
            } catch (error) {
              ctx.logger?.warn?.(
                `dsh-observation-pack: pre-step prune failed: ${errorMessage(error)}`,
              );
            }
          }
          return next();
        }),
      );
    }

    return () => {
      for (const dispose of disposers) dispose?.();
    };
  }, "dsh-observation-pack.lifecycle");
}
