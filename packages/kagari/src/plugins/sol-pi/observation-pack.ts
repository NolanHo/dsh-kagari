/**
 * `kagari-observation-pack` — content-addressed observation archiving,
 * cross-call deduplication, stable head+tail placeholders, and exact paged
 * recall via `obs_recall`.
 *
 * Adapted from NVIDIA SoL-Pi `observation-pack` for DSH Cordis:
 * - Content-addressed object store (`obs_<sha256[0:20]>`) automatically
 *   deduplicates identical tool outputs across calls.
 * - Eagerly archives large non-error text results on `tools/post-execute`
 *   without mutating the first send, attaching `meta.observationPackId` so
 *   downstream compaction (`dsh-session-micro-compact`) can swap stale large
 *   results with lossless `obs_recall` placeholders after `fullSends` requests.
 * - Registers the `obs_recall` tool for exact, UTF-8-boundary-safe paged recall.
 * @module plugins/sol-pi/observation-pack
 */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ContentBlockLike,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { requireService } from "../lib/host-services.ts";
import { EfficiencyLedger } from "./ledger.ts";

export const name = "kagari-observation-pack";

export const inject = ["tools"] as const;

export const DEFAULT_THRESHOLD_BYTES = 10_240;
export const DEFAULT_FULL_SENDS = 2;
export const DEFAULT_EXCERPT_HEAD_BYTES = 512;
export const DEFAULT_EXCERPT_TAIL_BYTES = 512;
export const HARD_MAX_RECALL_BYTES = 16_384;
export const HARD_MAX_RECALL_LINES = 400;

const OBSERVATION_ID_RE = /^obs_[a-f0-9]{20}$/u;
const READ_OBJECT_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
const CREATE_OBJECT_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

const RECEIPT_MARKERS = ["kagari_evidence_receipt_v1", "sol_pi_evidence_receipt_v1"] as const;

/** Configuration for `kagari-observation-pack` and {@link ObservationPackStore}. */
export interface ObservationPackConfig {
  /** Whether the plugin is active. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Minimum UTF-8 byte length to archive. Defaults to `10_240` (10 KiB). */
  readonly thresholdBytes?: number;
  /** Number of full provider sends before packing is allowed. Defaults to `2`. */
  readonly fullSends?: number;
  /** Whole-line head excerpt budget in bytes. Defaults to `512`. */
  readonly excerptHeadBytes?: number;
  /** Whole-line tail excerpt budget in bytes. Defaults to `512`. */
  readonly excerptTailBytes?: number;
  /** Default recall byte cap (hard-capped at 16 KiB). Defaults to `16_384`. */
  readonly maxRecallBytes?: number;
  /** Default recall line cap (hard-capped at 400). Defaults to `400`. */
  readonly maxRecallLines?: number;
  /** Root directory for content-addressed archive objects. */
  readonly archiveDir?: string;
  /** Optional path to the JSONL efficiency ledger. */
  readonly ledgerPath?: string;
  /** Optional shared {@link EfficiencyLedger} instance. */
  readonly ledger?: EfficiencyLedger;
}

/** Metadata returned when a large tool result is archived or deduplicated. */
export interface ArchivedObservation {
  readonly id: string;
  readonly bytes: number;
  readonly lines: number;
  readonly deduped: boolean;
  readonly path: string;
}

/** One exact paged recall slice returned by {@link ObservationPackStore.recall}. */
export interface ObservationRecallResult {
  readonly id: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly totalBytes: number;
  readonly eof: boolean;
  readonly content: string;
}

/** Arguments accepted by the `obs_recall` tool. */
export interface ObsRecallArgs {
  readonly id: string;
  readonly offset?: number;
  readonly max_bytes?: number;
  readonly max_lines?: number;
}

interface PostExecuteDecisionLike {
  readonly kind: string;
  readonly content?: readonly ContentBlockLike[];
  readonly [key: string]: unknown;
}

function sha256Buffer(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = text.endsWith("\n") ? 0 : 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function containsEvidenceReceipt(text: string): boolean {
  return RECEIPT_MARKERS.some((marker) => text.includes(marker));
}

function completeLineExcerpt(text: string, budgetBytes: number, fromEnd: boolean): string {
  if (budgetBytes <= 0 || text.length === 0) return "";
  const lines = text.split(/(?<=\n)/u);
  const selected: string[] = [];
  let selectedBytes = 0;
  let index = fromEnd ? lines.length - 1 : 0;

  while (index >= 0 && index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (selectedBytes + lineBytes > budgetBytes) break;
    if (fromEnd) selected.unshift(line);
    else selected.push(line);
    selectedBytes += lineBytes;
    index += fromEnd ? -1 : 1;
  }

  return selected.join("");
}

function trimUtf8End(buffer: Buffer, limit: number, bytesRead: number): number {
  let end = limit;
  if (end >= bytesRead) return end;
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return end;
}

function isEexistError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function isEnoentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** Validate an observation handle (`obs_<20 lowercase hex chars>`). */
export function isObservationId(id: string): boolean {
  return OBSERVATION_ID_RE.test(id);
}

/**
 * Content-addressed archive and send-count tracker for ObservationPack.
 *
 * All archive writes are fail-open and reject symlinks via `O_NOFOLLOW`.
 */
export class ObservationPackStore {
  readonly thresholdBytes: number;
  readonly fullSends: number;
  readonly excerptHeadBytes: number;
  readonly excerptTailBytes: number;
  readonly maxRecallBytes: number;
  readonly maxRecallLines: number;
  readonly archiveDir: string;
  readonly ledger: EfficiencyLedger;

  private readonly sendCounts = new Map<string, Map<string, number>>();
  private readonly archivedByCall = new Map<string, Map<string, ArchivedObservation>>();

  constructor(config: ObservationPackConfig = {}) {
    this.thresholdBytes = Math.max(1, Math.floor(config.thresholdBytes ?? DEFAULT_THRESHOLD_BYTES));
    this.fullSends = Math.max(0, Math.floor(config.fullSends ?? DEFAULT_FULL_SENDS));
    this.excerptHeadBytes = Math.max(
      0,
      Math.floor(config.excerptHeadBytes ?? DEFAULT_EXCERPT_HEAD_BYTES),
    );
    this.excerptTailBytes = Math.max(
      0,
      Math.floor(config.excerptTailBytes ?? DEFAULT_EXCERPT_TAIL_BYTES),
    );
    this.maxRecallBytes = Math.max(
      1,
      Math.min(Math.floor(config.maxRecallBytes ?? HARD_MAX_RECALL_BYTES), HARD_MAX_RECALL_BYTES),
    );
    this.maxRecallLines = Math.max(
      1,
      Math.min(Math.floor(config.maxRecallLines ?? HARD_MAX_RECALL_LINES), HARD_MAX_RECALL_LINES),
    );
    this.archiveDir = config.archiveDir ?? join(tmpdir(), "kagari-observation-pack");
    this.ledger = config.ledger ?? new EfficiencyLedger({ path: config.ledgerPath });
  }

  /** Compute the on-disk object path for a validated observation ID. */
  objectPath(obsId: string): string {
    return join(this.archiveDir, "objects", `${obsId}.txt`);
  }

  /**
   * Archive `text` under its content-addressed `obs_<sha256[0:20]>` handle.
   *
   * Skips evidence receipts and payloads below `thresholdBytes`. Identical
   * content across calls deduplicates to the exact same handle after byte-length
   * and SHA-256 verification. Returns `undefined` on skip or any storage error
   * (fail-open).
   * @param toolName - originating tool name for telemetry.
   * @param text - UTF-8 tool output text.
   * @returns archive metadata or `undefined` when skipped/unavailable.
   */
  async archiveText(toolName: string, text: string): Promise<ArchivedObservation | undefined> {
    if (containsEvidenceReceipt(text)) return undefined;
    const utf8Bytes = Buffer.from(text, "utf8");
    const byteLength = utf8Bytes.length;
    if (byteLength < this.thresholdBytes) return undefined;

    const fullHash = sha256Buffer(utf8Bytes);
    const id = `obs_${fullHash.slice(0, 20)}`;
    const filePath = this.objectPath(id);
    const lines = countTextLines(text);

    try {
      const objectsDir = dirname(filePath);
      await mkdir(objectsDir, { recursive: true, mode: 0o700 });
      const dirStats = await lstat(objectsDir);
      if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) {
        return undefined;
      }

      let deduped = false;
      let handle: FileHandle | undefined;
      try {
        handle = await open(filePath, CREATE_OBJECT_FLAGS, 0o600);
        await handle.writeFile(utf8Bytes);
      } catch (error) {
        if (!isEexistError(error)) return undefined;
        const existingHandle = await open(filePath, READ_OBJECT_FLAGS);
        try {
          const existingStats = await existingHandle.stat();
          if (!existingStats.isFile() || existingStats.size !== byteLength) {
            return undefined;
          }
          const existingBytes = await existingHandle.readFile();
          if (sha256Buffer(existingBytes) !== fullHash) {
            return undefined;
          }
          deduped = true;
        } finally {
          await existingHandle.close();
        }
      } finally {
        await handle?.close();
      }

      this.ledger.record({
        kind: "observation_pack",
        action: deduped ? "dedup" : "archive",
        obsId: id,
        toolName,
        originalBytes: byteLength,
        packedBytes: deduped ? 0 : byteLength,
        savedBytes: deduped ? byteLength : 0,
      });

      return { id, bytes: byteLength, lines, deduped, path: filePath };
    } catch {
      // Fail-open: storage errors must never disrupt tool execution.
      return undefined;
    }
  }

  /**
   * Build a deterministic whole-line head+tail placeholder referencing the
   * archived observation handle for paged recall.
   * @param meta - archived observation metadata.
   * @param text - original UTF-8 text to excerpt.
   * @param toolName - optional tool name for telemetry.
   * @returns formatted placeholder string.
   */
  buildPlaceholder(
    meta: Pick<ArchivedObservation, "id" | "bytes" | "lines">,
    text: string,
    toolName = "unknown",
  ): string {
    const head = completeLineExcerpt(text, this.excerptHeadBytes, false);
    const tail = completeLineExcerpt(text, this.excerptTailBytes, true);

    const parts: string[] = [
      `[observation archived: id=${meta.id}, bytes=${meta.bytes}, lines=${meta.lines} — call obs_recall({ id: "${meta.id}", offset: 0 }) for exact paged recall]`,
    ];
    if (head !== "") {
      parts.push(`[head excerpt, up to ${this.excerptHeadBytes} bytes]`, head.replace(/\n$/, ""));
    }
    if (tail !== "") {
      parts.push(`[tail excerpt, up to ${this.excerptTailBytes} bytes]`, tail.replace(/\n$/, ""));
    }

    const placeholder = parts.join("\n");
    const packedBytes = Buffer.byteLength(placeholder, "utf8");
    this.ledger.record({
      kind: "observation_pack",
      action: "pack",
      obsId: meta.id,
      toolName,
      originalBytes: meta.bytes,
      packedBytes,
      savedBytes: Math.max(0, meta.bytes - packedBytes),
    });
    return placeholder;
  }

  /**
   * Read an exact, UTF-8-boundary-safe page from an archived observation.
   * @param id - validated `obs_<hex>` observation identifier.
   * @param offset - starting byte offset (must be an integer `>= 0`).
   * @param maxBytes - optional byte limit (hard-capped at 16 KiB).
   * @param maxLines - optional line limit (hard-capped at 400 lines).
   * @returns paged recall slice with `nextOffset` and `eof`.
   */
  async recall(
    id: string,
    offset = 0,
    maxBytes?: number,
    maxLines?: number,
  ): Promise<ObservationRecallResult> {
    if (!isObservationId(id)) {
      throw new Error(`obs_recall: invalid observation id "${id}"`);
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error(`obs_recall: offset must be a non-negative integer (got ${String(offset)})`);
    }

    const effectiveMaxBytes = Math.max(
      1,
      Math.min(
        maxBytes !== undefined && Number.isFinite(maxBytes)
          ? Math.floor(maxBytes)
          : this.maxRecallBytes,
        HARD_MAX_RECALL_BYTES,
      ),
    );
    const effectiveMaxLines = Math.max(
      1,
      Math.min(
        maxLines !== undefined && Number.isFinite(maxLines)
          ? Math.floor(maxLines)
          : this.maxRecallLines,
        HARD_MAX_RECALL_LINES,
      ),
    );

    const filePath = this.objectPath(id);
    let handle: FileHandle;
    try {
      handle = await open(filePath, READ_OBJECT_FLAGS);
    } catch (error) {
      if (isEnoentError(error)) {
        throw new Error(`obs_recall: unknown observation id "${id}"`);
      }
      throw error;
    }

    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        throw new Error(`obs_recall: stored observation "${id}" is not a regular file`);
      }
      if (offset > stats.size) {
        throw new Error(
          `obs_recall: offset ${offset} exceeds observation size ${stats.size} for "${id}"`,
        );
      }

      const available = Math.max(0, stats.size - offset);
      // Read up to 4 extra bytes so UTF-8 continuation bytes after `effectiveMaxBytes` are visible.
      const readLen = Math.min(available, effectiveMaxBytes + 4);
      const buffer = Buffer.alloc(readLen);
      const { bytesRead } = await handle.read(buffer, 0, readLen, offset);

      let end = Math.min(bytesRead, effectiveMaxBytes);
      let newlineCount = 0;
      for (let i = 0; i < end; i += 1) {
        if (buffer[i] !== 0x0a) continue;
        newlineCount += 1;
        if (newlineCount === effectiveMaxLines) {
          end = i + 1;
          break;
        }
      }

      end = trimUtf8End(buffer, end, bytesRead);
      const chunk = buffer.subarray(0, end);
      const nextOffset = offset + chunk.length;
      const eof = nextOffset >= stats.size;
      const content = chunk.toString("utf8");

      this.ledger.record({
        kind: "observation_pack",
        action: "recall",
        obsId: id,
        toolName: "obs_recall",
        originalBytes: stats.size,
        packedBytes: chunk.length,
        savedBytes: Math.max(0, stats.size - chunk.length),
      });

      return {
        id,
        offset,
        nextOffset,
        totalBytes: stats.size,
        eof,
        content,
      };
    } finally {
      await handle.close();
    }
  }

  /** Record one provider send of `(sessionId, callId)` and return its updated count. */
  recordSend(sessionId: string, callId: string): number {
    let byCall = this.sendCounts.get(sessionId);
    if (byCall === undefined) {
      byCall = new Map<string, number>();
      this.sendCounts.set(sessionId, byCall);
    }
    const next = (byCall.get(callId) ?? 0) + 1;
    byCall.set(callId, next);
    return next;
  }

  /** Return how many provider sends `(sessionId, callId)` has already participated in. */
  getSendCount(sessionId: string, callId: string): number {
    return this.sendCounts.get(sessionId)?.get(callId) ?? 0;
  }

  /**
   * Return `true` once `(sessionId, callId)` has been sent at least `fullSends`
   * times and may be replaced with a placeholder.
   * @param sessionId - session identifier.
   * @param callId - tool call identifier.
   */
  shouldPack(sessionId: string, callId: string): boolean {
    return this.getSendCount(sessionId, callId) >= this.fullSends;
  }

  /** Remember archived metadata for a `(sessionId, callId)` pair. */
  rememberArchived(sessionId: string, callId: string, archived: ArchivedObservation): void {
    let byCall = this.archivedByCall.get(sessionId);
    if (byCall === undefined) {
      byCall = new Map<string, ArchivedObservation>();
      this.archivedByCall.set(sessionId, byCall);
    }
    byCall.set(callId, archived);
  }

  /** Look up archived metadata previously stored for `(sessionId, callId)`. */
  getArchived(sessionId: string, callId: string): ArchivedObservation | undefined {
    return this.archivedByCall.get(sessionId)?.get(callId);
  }

  /** Drop per-session tracking state when a session or agent is disposed. */
  clearSession(sessionId: string): void {
    this.sendCounts.delete(sessionId);
    this.archivedByCall.delete(sessionId);
  }

  /** Drop all in-memory tracking state on plugin teardown. */
  clearAll(): void {
    this.sendCounts.clear();
    this.archivedByCall.clear();
  }
}

function isPureTextBlocks(blocks: readonly ContentBlockLike[] | undefined): boolean {
  return (
    Array.isArray(blocks) &&
    blocks.length > 0 &&
    blocks.every((block) => block.type === "text" && typeof block.text === "string")
  );
}

function joinTextBlocks(blocks: readonly ContentBlockLike[]): string {
  return blocks.map((block) => block.text ?? "").join("\n");
}

function extractSessionKey(exec: ToolExecLike): string {
  const headerId = exec.agent?.session?.header?.id ?? exec.session?.header?.id;
  if (typeof headerId === "string" && headerId !== "") return headerId;
  const sessionId = exec.agent?.session?.id ?? exec.session?.id;
  if (typeof sessionId === "string" && sessionId !== "") return sessionId;
  if (typeof exec.agent?.id === "string" && exec.agent.id !== "") return exec.agent.id;
  return "default";
}

function attachObservationPackId(result: ToolResultLike | undefined, obsId: string): void {
  if (result === undefined || result === null || typeof result !== "object") return;
  try {
    if (result.meta !== undefined && result.meta !== null && typeof result.meta === "object") {
      if (!Object.isFrozen(result.meta)) {
        result.meta.observationPackId = obsId;
      }
      return;
    }
    if (!Object.isFrozen(result)) {
      (result as { meta?: Record<string, unknown> }).meta = { observationPackId: obsId };
    }
  } catch {
    // Fail-open: frozen result objects still keep handle lookup via store.getArchived().
  }
}

function extractDisposedIds(rawPayload: unknown): readonly string[] {
  if (rawPayload === null || rawPayload === undefined || typeof rawPayload !== "object") {
    return [];
  }
  const rec = rawPayload as {
    readonly agent?: {
      readonly id?: unknown;
      readonly session?: { readonly id?: unknown; readonly header?: { readonly id?: unknown } };
    };
    readonly id?: unknown;
  };
  const ids: string[] = [];
  const candidates = [
    rec.agent?.session?.header?.id,
    rec.agent?.session?.id,
    rec.agent?.id,
    rec.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate !== "" && !ids.includes(candidate)) {
      ids.push(candidate);
    }
  }
  return ids;
}

/**
 * Register the `kagari-observation-pack` plugin: provides `kagariObservationPack`,
 * eagerly archives large text tool results on `tools/post-execute`, registers
 * `obs_recall`, and cleans up per-session state on `agent/disposed`.
 * @param ctx - Cordis host context.
 * @param config - optional observation-pack configuration.
 */
export function apply(ctx: KagariContext, config: ObservationPackConfig = {}): void {
  if (config.enabled === false) return;

  const tools = requireService(ctx.tools, name, "tools");
  const store = new ObservationPackStore(config);

  const provideDisposer = ctx.provide?.("kagariObservationPack", store);

  const unregisterTool = tools.register<ObsRecallArgs, ObservationRecallResult>({
    name: "obs_recall",
    description:
      "Read an exact UTF-8 byte-paged slice of an archived large tool output by observation id (`obs_...`) and byte offset.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Observation handle (`obs_<20 hex chars>`) from an archived placeholder.",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Starting UTF-8 byte offset (defaults to 0).",
        },
        max_bytes: {
          type: "integer",
          minimum: 1,
          maximum: HARD_MAX_RECALL_BYTES,
          description: "Maximum UTF-8 bytes to return (capped at 16384).",
        },
        max_lines: {
          type: "integer",
          minimum: 1,
          maximum: HARD_MAX_RECALL_LINES,
          description: "Maximum lines to return (capped at 400).",
        },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["id", "offset", "nextOffset", "totalBytes", "eof", "content"],
        properties: {
          id: { type: "string" },
          offset: { type: "integer" },
          nextOffset: { type: "integer" },
          totalBytes: { type: "integer" },
          eof: { type: "boolean" },
          content: { type: "string" },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: [
            `[obs_recall id=${value.id} offset=${value.offset} next_offset=${value.nextOffset} total_bytes=${value.totalBytes} eof=${value.eof}]`,
            value.content,
          ].join("\n"),
        },
      ],
    },
    async execute(args: ObsRecallArgs): Promise<ObservationRecallResult> {
      return await store.recall(args.id, args.offset ?? 0, args.max_bytes, args.max_lines);
    },
  });

  const installPostExecute = (): (() => void) | undefined => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "tools/post-execute",
      async (rawExec: unknown, rawResult: unknown, rawNext: unknown) => {
        const exec = rawExec as ToolExecLike;
        const result = rawResult as ToolResultLike | undefined;
        const next = rawNext as () => Promise<PostExecuteDecisionLike>;

        const decision = await next();
        if (decision.kind !== "accept") return decision;
        if (exec.name === "obs_recall") return decision;
        if (result?.isError === true) return decision;

        const blocks = decision.content ?? result?.content;
        if (!isPureTextBlocks(blocks) || blocks === undefined) return decision;

        const text = joinTextBlocks(blocks);
        if (Buffer.byteLength(text, "utf8") < store.thresholdBytes) return decision;

        try {
          const archived = await store.archiveText(exec.name ?? "unknown", text);
          if (archived !== undefined) {
            attachObservationPackId(result, archived.id);
            const sessionKey = extractSessionKey(exec);
            if (typeof exec.callId === "string" && exec.callId !== "") {
              store.rememberArchived(sessionKey, exec.callId, archived);
            }
          }
        } catch {
          // Fail-open: never disturb tool delivery if archiving fails.
        }
        return decision;
      },
    );
  };

  const installDisposed = (): (() => void) | undefined => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on("agent/disposed", (rawPayload: unknown) => {
      for (const id of extractDisposedIds(rawPayload)) {
        store.clearSession(id);
      }
    });
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      const offPost = installPostExecute();
      const offDisposed = installDisposed();
      return () => {
        offPost?.();
        offDisposed?.();
        unregisterTool();
        provideDisposer?.();
        store.clearAll();
      };
    }, "kagari-observation-pack.lifecycle");
  } else {
    installPostExecute();
    installDisposed();
  }
}
