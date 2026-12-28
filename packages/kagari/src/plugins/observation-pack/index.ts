/**
 * `kagari-observation-pack` — KV-cache-safe delayed content-addressed tool
 * output archiver (`24 KiB / 6` default) and `O_NOFOLLOW` `obs_recall` tool.
 *
 * Replaces `dsh-session-micro-compact` inside the official `compaction`
 * isolation realm (`isolate: { compaction: true, toolResultPruner: true }`):
 * - Ablation proof (`dsh-headless-rl` Waves 2-13): `micro_compact` hurt Non-D5
 *   by `-10.00%` (`p=0.0033`) and dropped KV-Cache by `-10.6pp`, whereas
 *   delayed `observation_pack(24 KiB, 6)` lifted Non-D5 by `+8.93%` (`p=0.0141`,
 *   Judge `4:0`) while keeping KV-Cache at `96.4%`.
 * - Keeps full tool output verbatim for `fullSends` steps (default `6`) so the
 *   hot prefix cache is never invalidated mid-episode.
 * - Archives tool outputs `>= thresholdBytes` (default `24_576`) to content-
 *   addressed SHA-256 files under a session-owned temp directory (`0o600`).
 * - Exposes `obs_recall` with strict ID validation and `O_NOFOLLOW` reads for
 *   lossless UTF-8-safe paginated recall.
 * @module plugins/observation-pack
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
import type {
  ContentBlockLike,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";

export const name = "kagari-observation-pack";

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
    this.dir = archiveDir ?? join(tmpdir(), "dsh-kagari-obs-packs");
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

export function apply(ctx: KagariContext, config: ObservationPackConfig = {}): void {
  const enabled = config.enabled !== false;
  const thresholdBytes =
    typeof config.thresholdBytes === "number" && config.thresholdBytes >= 1_024
      ? Math.floor(config.thresholdBytes)
      : DEFAULT_THRESHOLD_BYTES;
  const fullSends =
    typeof config.fullSends === "number" && config.fullSends >= 1
      ? Math.floor(config.fullSends)
      : DEFAULT_FULL_SENDS;
  const headBytes =
    typeof config.headBytes === "number" && config.headBytes >= 128
      ? Math.floor(config.headBytes)
      : DEFAULT_HEAD_BYTES;
  const tailBytes =
    typeof config.tailBytes === "number" && config.tailBytes >= 128
      ? Math.floor(config.tailBytes)
      : DEFAULT_TAIL_BYTES;

  const store = new ObservationPackStore(config.archiveDir);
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
    const minBytes = limits?.thresholdChars ?? thresholdBytes;
    const totalBytes = Buffer.byteLength(raw, "utf8");
    if (totalBytes < minBytes) return null;
    const { id } = store.archive(raw);
    const h = limits?.headChars ?? headBytes;
    const t = limits?.tailChars ?? tailBytes;
    const folded = buildFoldedPointer(id, totalBytes, raw, h, t);
    if (Buffer.byteLength(folded, "utf8") >= totalBytes) return null;
    return [{ type: "text", text: folded }];
  };

  const pruneSession = (session: PrunableSessionLike) => {
    if (!enabled) return { pruned: [], charsRemoved: 0 };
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
          description:
            "Read a lossless UTF-8 byte slice from an archived ObservationPack (`[observation_pack id=...]`) without re-running expensive commands.",
          parameters: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "ObservationPack hex identifier from `[observation_pack id=...]`.",
              },
              offset: {
                type: "integer",
                description: "Starting byte offset (default: 0).",
              },
              limit: {
                type: "integer",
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
            render: (_args, value) => {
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
          execute: (args) => {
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

    if (enabled && typeof ctx.on === "function") {
      disposers.push(
        ctx.on(
          "tools/post-execute",
          async (rawExec: unknown, rawResult: unknown, rawNext: unknown) => {
            const exec = rawExec as ToolExecLike | undefined;
            const result = rawResult as ToolResultLike | undefined;
            const next = rawNext as () => unknown;
            if (exec?.name !== "obs_recall" && result !== undefined) {
              try {
                const text = extractText(result.content);
                if (text !== "" && Buffer.byteLength(text, "utf8") >= thresholdBytes) {
                  store.archive(text);
                }
              } catch (error) {
                ctx.logger?.debug?.(
                  `kagari-observation-pack: archive skipped: ${errorMessage(error)}`,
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
          if (session !== undefined && typeof session.eventAt === "function") {
            try {
              pruneSession(session);
            } catch (error) {
              ctx.logger?.warn?.(
                `kagari-observation-pack: pre-step prune failed: ${errorMessage(error)}`,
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
  }, "kagari-observation-pack.lifecycle");
}
