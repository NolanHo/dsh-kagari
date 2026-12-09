// Windowed history reads over the current JSONL generation.
//
// The Session log stays authoritative. This module reads only the Zstandard
// frames needed for one page (via persisted/incrementally-extended frame spans
// or a reverse tail-chunk scan), restores projections from in-memory cache or
// checkpoint documents, and paginates directly over the dense suffix without
// allocating sparse full-log arrays. Any gate it cannot prove returns undefined
// so the caller falls back to the whole-log observation path.
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import {
  SessionLogOffset,
  SessionSeq,
  interruptedTurnClosers,
  isAppendSurfaceEvent,
} from "@deepseek-ai/dsh-session";
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionSeqCursor,
} from "@deepseek-ai/dsh-session";
import type { SessionPersistenceSnapshot } from "@deepseek-ai/dsh-session-persistence";
import { checkpointRecord } from "@deepseek-ai/dsh-session-projection-cache";
import type { ProjectionCheckpoint } from "@deepseek-ai/dsh-session-projection";
import { pageRecords } from "@deepseek-ai/dsh-api-session-controller/src/history.ts";
import type {
  SessionHistoryRecord,
  SessionProjectionBaseline,
} from "@deepseek-ai/dsh-api-session-controller/types";
import {
  createZstdFrameDecoder,
  scanZstdFrames,
  type ZstdFrameRange,
} from "@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts";
import { z } from "zod";
import { FrameIndex, type FrameRow } from "./frames.ts";

/** Upper bound on decoded events for one fast read. */
const DEFAULT_MAX_WINDOW_EVENTS = 40_000;
/** Upper bound on decoded plaintext for one fast read. */
const DEFAULT_MAX_WINDOW_BYTES = 64 * 1024 * 1024;
/** Initial reverse tail-chunk size when no persisted frame index exists. */
const INITIAL_TAIL_CHUNK_BYTES = 2 * 1024 * 1024;
/** Maximum coalesced compressed read per batch when using a frame index. */
const INDEXED_BATCH_BYTES = 2 * 1024 * 1024;
/** Cooperative event-loop yield budget during synchronous Zstandard decoding. */
const YIELD_BUDGET_MS = 32;
/** Current session-projcache domain version whose record identity this reader understands. */
const CHECKPOINT_DOMAIN_VERSION = 7;

const ZSTD_MAGIC_BYTES = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MESSAGE_TYPES = new Set(["user/message", "assistant/message"]);

/** The stored cache document envelope around one `checkpointRecord`. */
const cacheDocumentSchema = z.object({
  version: z.number().int(),
  record: z.unknown(),
});

/** Stop rule forwarded from the history request. */
export interface TurnWindow {
  readonly minMessages: number;
  readonly minTurns: number;
}

/** Configuration for one windowed reader. */
export interface WindowConfig {
  /** Directory holding `session_projcache/sessions/<id>.json`; absent disables disk checkpoints. */
  readonly cacheRoot?: string;
  /** Maximum decoded events one fast read may materialize. */
  readonly maxWindowEvents?: number;
  /** Maximum decoded plaintext bytes one fast read may materialize. */
  readonly maxWindowBytes?: number;
  /** Derived frame-index database; absent disables indexed reads. */
  readonly indexPath?: string;
  /** Build missing frame spans in this process after a whole-log read. */
  readonly buildFramesOnOpen?: boolean;
}

/** One opening page request. */
export interface WindowOpeningRequest {
  readonly sessionId: SessionId;
  readonly maxMessages?: number;
  readonly turnWindow?: TurnWindow;
  readonly beforeSeq?: number;
  readonly throughSeq?: number;
  /** Restore the exact projection block at the page cut. */
  readonly needProjections: boolean;
}

/** One served page. */
export interface WindowPage {
  readonly header: SessionHeader;
  readonly cursor: SessionSeqCursor;
  readonly records: readonly SessionHistoryRecord[];
  readonly hasMore: boolean;
}

/** One served opening page plus its exact projection block. */
export interface WindowOpening extends WindowPage {
  readonly projections: SessionProjectionBaseline;
}

interface CheckpointRead {
  readonly rows: ProjectionCheckpoint;
  /** Lowest stored watermark; the read window starts at or below it. */
  readonly floor: number;
  /** Inherited event count recorded in the checkpoint identity (0 for unseeded logs). */
  readonly inheritedEventCount: number;
}

interface TailRead {
  readonly header: SessionHeader;
  readonly events: readonly SessionEvent[];
  readonly cursor: SessionSeqCursor;
  /** Present when the caller asked for a page. */
  readonly page?: { readonly events: readonly SessionEvent[]; readonly hasMore: boolean };
}

interface InMemoryProjectionCache {
  cachedSnapshot(
    meta: SessionHeader,
    keys?: readonly string[],
  ): { readonly asOfSeq: number; readonly values: Record<string, unknown> } | undefined;
}

/**
 * Cut one message-aligned backwards page directly from a dense contiguous
 * event suffix starting at `windowStart`, without allocating a sparse full-log
 * array. Produces the exact same slice as upstream `paginate()`.
 * @param events - contiguous events where `events[i].seq === windowStart + i`.
 * @param windowStart - seq of `events[0]`.
 * @param beforeSeq - exclusive upper offset of an older page.
 * @param maxMessages - message budget.
 * @param throughSeq - inclusive log cut.
 * @param turnWindow - optional turn-boundary stop rule.
 * @returns the page events and `hasMore`, or undefined when the cut falls below `windowStart`.
 */
export function paginateSuffix(
  events: readonly SessionEvent[],
  windowStart: number,
  beforeSeq: number | undefined,
  maxMessages: number,
  throughSeq: SessionSeqCursor,
  turnWindow?: TurnWindow,
): { readonly events: SessionEvent[]; readonly hasMore: boolean } | undefined {
  const end = Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1);
  if (end <= 0) return { events: [], hasMore: false };
  if (end <= windowStart) return undefined;
  const maxAvailableEnd = windowStart + events.length;
  if (end > maxAvailableEnd) return undefined;

  let count = 0;
  let turns = 0;
  let cut: number | undefined;

  for (let seq = end - 1; seq >= windowStart; seq -= 1) {
    const event = events[seq - windowStart];
    if (event === undefined) return undefined;
    if (turnWindow !== undefined && event.type === "turn/start") {
      turns += 1;
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        cut = seq;
        break;
      }
    }
    if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue;
    count += 1;
    const sources = event.sourceEventSeqs;
    let groupStart: number = event.seq;
    if (sources !== undefined) {
      for (const source of sources) {
        if (source < groupStart) groupStart = source;
      }
    }
    if (count >= maxMessages) {
      cut = groupStart;
      break;
    }
  }

  if (cut === undefined) {
    // Reached the start of the suffix without hitting the budget: only valid
    // when the suffix actually begins at event 0.
    if (windowStart > 0) return undefined;
    cut = 0;
  }
  if (cut < windowStart) return undefined;
  return {
    events: events.slice(cut - windowStart, end - windowStart),
    hasMore: cut > 0,
  };
}

/**
 * Reads current-format JSONL Sessions through a bounded suffix window.
 */
export class HistoryWindow {
  private readonly maxWindowEvents: number;
  private readonly maxWindowBytes: number;
  private readonly frames: FrameIndex | undefined;
  private readonly buildFramesOnOpen: boolean;

  /**
   * @param ctx - context carrying persistence, projection, and logging services.
   * @param config - cache location and decode bounds.
   */
  constructor(
    private readonly ctx: Context,
    private readonly config: WindowConfig = {},
  ) {
    this.maxWindowEvents = config.maxWindowEvents ?? DEFAULT_MAX_WINDOW_EVENTS;
    this.maxWindowBytes = config.maxWindowBytes ?? DEFAULT_MAX_WINDOW_BYTES;
    this.frames = config.indexPath === undefined ? undefined : new FrameIndex(config.indexPath);
    this.buildFramesOnOpen = config.buildFramesOnOpen ?? true;
  }

  /** Release any owned frame-index handle. */
  dispose(): void {
    this.frames?.dispose();
  }

  /**
   * Read one opening page and its exact projection block.
   * @param request - Session identity and page budget.
   * @param signal - cancellation for the storage and decode work.
   * @returns the opening, or undefined when any gate cannot prove it.
   */
  async open(
    request: WindowOpeningRequest,
    signal: AbortSignal,
  ): Promise<WindowOpening | undefined> {
    const snapshot = await this.stat(request.sessionId, signal);
    if (snapshot === undefined) return undefined;

    // Fast path: when the in-memory projection cache already holds a validated
    // snapshot for this Session lifecycle, read only the page tail first (zero
    // 1.5 MB projcache disk read + zero double Zod validation).
    const memProjections = this.cachedProjections(snapshot.header);
    if (memProjections !== undefined) {
      const read = await this.readTail(request.sessionId, snapshot, undefined, request, signal);
      if (read === undefined || read.page === undefined) return undefined;
      if (memProjections.asOfSeq >= read.cursor) {
        return {
          header: read.header,
          cursor: read.cursor,
          records: pageRecords(read.page.events),
          hasMore: read.page.hasMore,
          projections: memProjections,
        };
      }
      // Cache lags the tail: never serve stale projections for a cold Session
      // (under `activation: "on-prompt"`, no live frames will arrive to repair them).
      // Advance from the durable checkpoint by extending the tail down to its
      // floor if needed; otherwise fall back to whole-log observation.
      const checkpoint = await this.readCheckpoint(request.sessionId, snapshot.header, signal);
      if (checkpoint === undefined) return undefined;
      const readStart = read.events[0]?.seq;
      const targetRead =
        readStart !== undefined && readStart <= checkpoint.floor
          ? read
          : await this.readTail(request.sessionId, snapshot, checkpoint, request, signal);
      if (targetRead === undefined || targetRead.page === undefined) return undefined;
      const targetStart = targetRead.events[0]?.seq;
      if (targetStart === undefined || targetStart > checkpoint.floor) return undefined;
      const projections = await this.restoreProjections(
        request.sessionId,
        checkpoint,
        targetRead,
        signal,
      );
      if (projections === undefined) return undefined;
      return {
        header: targetRead.header,
        cursor: targetRead.cursor,
        records: pageRecords(targetRead.page.events),
        hasMore: targetRead.page.hasMore,
        projections,
      };
    }

    const checkpoint = await this.readCheckpoint(request.sessionId, snapshot.header, signal);
    const read = await this.readTail(request.sessionId, snapshot, checkpoint, request, signal);
    if (read === undefined) return undefined;
    const projections = await this.restoreProjections(request.sessionId, checkpoint, read, signal);
    if (projections === undefined) return undefined;
    const page = read.page;
    if (page === undefined) return undefined;
    return {
      header: read.header,
      cursor: read.cursor,
      records: pageRecords(page.events),
      hasMore: page.hasMore,
      projections,
    };
  }

  /**
   * Read one page without projections.
   * @param request - Session identity and page budget.
   * @param signal - cancellation.
   * @returns the page, or undefined when the window cannot prove the cut.
   */
  async page(request: WindowOpeningRequest, signal: AbortSignal): Promise<WindowPage | undefined> {
    const snapshot = await this.stat(request.sessionId, signal);
    if (snapshot === undefined) return undefined;
    const read = await this.readTail(request.sessionId, snapshot, undefined, request, signal);
    if (read === undefined) return undefined;
    const page = read.page;
    if (page === undefined) return undefined;
    return {
      header: read.header,
      cursor: read.cursor,
      records: pageRecords(page.events),
      hasMore: page.hasMore,
    };
  }

  /**
   * Read the exact projection block at the stored log end.
   * @param sessionId - stored Session identity.
   * @param signal - cancellation.
   * @returns the block, or undefined when no checkpoint or window covers it.
   */
  async projections(
    sessionId: SessionId,
    signal: AbortSignal,
  ): Promise<SessionProjectionBaseline | undefined> {
    const snapshot = await this.stat(sessionId, signal);
    if (snapshot === undefined) return undefined;
    const memProjections = this.cachedProjections(snapshot.header);
    const checkpoint = await this.readCheckpoint(sessionId, snapshot.header, signal);
    if (checkpoint === undefined) return memProjections;
    const read = await this.readTail(sessionId, snapshot, checkpoint, undefined, signal);
    if (read === undefined) return memProjections;
    return (await this.restoreProjections(sessionId, checkpoint, read, signal)) ?? memProjections;
  }

  private cachedProjections(header: SessionHeader): SessionProjectionBaseline | undefined {
    const cache = this.ctx.get("sessionProjectionCache") as InMemoryProjectionCache | undefined;
    if (cache === undefined || typeof cache.cachedSnapshot !== "function") return undefined;
    try {
      const snapshot = cache.cachedSnapshot(header);
      if (snapshot === undefined) return undefined;
      return {
        asOfSeq: snapshot.asOfSeq,
        values: snapshot.values as SessionProjectionBaseline["values"],
      };
    } catch {
      return undefined;
    }
  }

  /**
   * View the durable checkpoint rows without touching event zero.
   * @param rows - stored checkpoint rows for one lifecycle.
   * @returns the wire block at the lowest served watermark, or undefined.
   */
  private checkpointProjections(rows: ProjectionCheckpoint): SessionProjectionBaseline | undefined {
    const registry = this.ctx.get("sessionProjections");
    if (registry === undefined) return undefined;
    const values = registry.viewCheckpoint(rows) as SessionProjectionBaseline["values"];
    let asOfSeq: number | undefined;
    for (const key of Object.keys(values)) {
      const row = rows[key];
      if (row !== undefined && (asOfSeq === undefined || row.seq < asOfSeq)) asOfSeq = row.seq;
    }
    return asOfSeq === undefined ? undefined : { asOfSeq, values };
  }

  private async restoreProjections(
    sessionId: SessionId,
    checkpoint: CheckpointRead | undefined,
    read: TailRead,
    signal: AbortSignal,
  ): Promise<SessionProjectionBaseline | undefined> {
    signal.throwIfAborted();
    const registry = this.ctx.get("sessionProjections");
    const cached = () =>
      checkpoint === undefined ? undefined : this.checkpointProjections(checkpoint.rows);
    if (registry === undefined || checkpoint === undefined) return cached();
    // Only the suffix from the checkpoint floor is needed; events below it are
    // already folded into the stored rows.
    const fromFloor = read.events.filter((event) => event.seq >= checkpoint.floor);
    if (fromFloor[0]?.seq !== checkpoint.floor) return cached();
    try {
      const restored = registry.restore(
        checkpoint.rows,
        fromFloor,
        SessionLogOffset(checkpoint.floor),
        read.header,
        SessionLogOffset(checkpoint.inheritedEventCount),
      );
      return {
        asOfSeq: restored.snapshot.asOfSeq,
        values: restored.snapshot.values as SessionProjectionBaseline["values"],
      };
    } catch (error: unknown) {
      // A unit registered after this Session's last checkpoint has no row, so
      // an exact fold would have to start at event zero. Serve the durable
      // checkpoint block instead: its own watermark says how stale it is, and
      // the client lets later frames supersede it.
      this.report("projection restore fell back to the checkpoint block", sessionId, error);
      return cached();
    }
  }

  private async readTail(
    sessionId: SessionId,
    snapshot: SessionPersistenceSnapshot,
    checkpoint: CheckpointRead | undefined,
    request: WindowOpeningRequest | undefined,
    signal: AbortSignal,
  ): Promise<TailRead | undefined> {
    const { header, location } = snapshot;
    if (snapshot.formatStatus !== "current") return undefined;
    if (location?.kind !== "jsonl" || !location.path.endsWith(".jsonl.zstd")) return undefined;

    const before = await stat(location.path);
    signal.throwIfAborted();
    const generation = generationOf(location.path);
    if (this.frames !== undefined && generation !== undefined) {
      const spans = await this.frames.lookupOrExtend(
        sessionId,
        generation,
        location.path,
        before.size,
        before.mtimeMs,
        signal,
      );
      if (spans !== undefined) {
        const indexed = await this.readIndexed(
          sessionId,
          header,
          location.path,
          spans,
          checkpoint,
          request,
          signal,
        );
        if (indexed !== undefined) return indexed;
      }
    }

    // Reverse tail-chunk read: avoid reading an entire 90 MB log from byte 0
    // when only the last few megabytes of Zstandard frames are needed.
    const tailed = await this.readReverseTailChunks(
      sessionId,
      header,
      location.path,
      before.size,
      before.mtimeMs,
      generation,
      checkpoint,
      request,
      signal,
    );
    return tailed;
  }

  private async readIndexed(
    sessionId: SessionId,
    header: SessionHeader,
    path: string,
    spans: readonly FrameRow[],
    checkpoint: CheckpointRead | undefined,
    request: WindowOpeningRequest | undefined,
    signal: AbortSignal,
  ): Promise<TailRead | undefined> {
    const lastSpan = spans.at(-1);
    if (lastSpan === undefined) return undefined;
    const requestedThrough = request?.throughSeq;
    const floor = checkpoint?.floor;

    const handle = await open(path, "r");
    try {
      // Fast direct seek for backwards `beforeSeq` pagination: when no
      // projections/checkpoint are needed and the file tail already ends cleanly
      // on `turn/end` (so `interruptedTurnClosers` is empty and `cursor === lastSpan.lastSeq`),
      // seek directly to `Math.min(throughSeq, beforeSeq - 1)` instead of
      // decompressing every frame from the end of an 89 MB log down to `beforeSeq`.
      let knownCursor: SessionSeqCursor | undefined;
      let endIndex = spans.length - 1;
      if (
        request !== undefined &&
        !request.needProjections &&
        floor === undefined &&
        (request.beforeSeq !== undefined || request.throughSeq !== undefined)
      ) {
        const lastBuf = await readExact(handle, lastSpan.start, lastSpan.end - lastSpan.start);
        signal.throwIfAborted();
        if (lastBuf !== undefined) {
          const dec = createZstdFrameDecoder();
          try {
            let lastEvents: SessionEvent[] | undefined;
            for (const plain of dec.decode(lastBuf, [{ start: 0, end: lastBuf.length }])) {
              lastEvents = parseFrame(plain);
            }
            if (lastEvents !== undefined && lastEvents.at(-1)?.type === "turn/end") {
              if (
                requestedThrough !== undefined &&
                (!Number.isSafeInteger(requestedThrough) ||
                  requestedThrough < -1 ||
                  Object.is(requestedThrough, -0) ||
                  requestedThrough > lastSpan.lastSeq)
              ) {
                return undefined;
              }
              knownCursor = SessionSeq(lastSpan.lastSeq);
              const effectiveThrough =
                requestedThrough === undefined ? lastSpan.lastSeq : requestedThrough;
              const throughCursor: SessionSeqCursor =
                requestedThrough === undefined
                  ? knownCursor
                  : effectiveThrough === -1
                    ? -1
                    : SessionSeq(effectiveThrough);
              const upperSeq = Math.min(
                effectiveThrough,
                request.beforeSeq === undefined ? lastSpan.lastSeq : request.beforeSeq - 1,
              );
              if (upperSeq < 0) {
                return {
                  header,
                  events: [],
                  cursor: throughCursor,
                  page: { events: [], hasMore: false },
                };
              }
              endIndex = findSpanIndexForSeq(spans, upperSeq);
              if (endIndex < 0) {
                return {
                  header,
                  events: [],
                  cursor: throughCursor,
                  page: { events: [], hasMore: false },
                };
              }
            }
          } finally {
            dec.close();
          }
        }
      }

      const tracker = request === undefined ? undefined : new ReversePageTracker(request);
      const reversedBatches: SessionEvent[][] = [];
      let oldestSeq = Number.POSITIVE_INFINITY;
      let seenTailBoundary = knownCursor !== undefined;
      let eventCount = 0;
      let decodedBytes = 0;
      let cursorIndex = endIndex;
      let sliceStart = performance.now();

      while (cursorIndex >= 0) {
        signal.throwIfAborted();
        // Coalesce a contiguous span of frames up to INDEXED_BATCH_BYTES into
        // one `pread` syscall instead of issuing 1 syscall per frame.
        const batchEndIndex = cursorIndex;
        const batchEndByte = spans[batchEndIndex]?.end;
        if (batchEndByte === undefined) return undefined;
        let batchStartIndex = batchEndIndex;
        while (batchStartIndex > 0) {
          const prev = spans[batchStartIndex - 1];
          const curr = spans[batchStartIndex];
          if (prev === undefined || curr === undefined) break;
          if (prev.end !== curr.start) break;
          if (batchEndByte - prev.start > INDEXED_BATCH_BYTES) break;
          batchStartIndex -= 1;
        }
        const batchStartByte = spans[batchStartIndex]?.start;
        if (batchStartByte === undefined || batchEndByte <= batchStartByte) return undefined;
        const batchLen = batchEndByte - batchStartByte;
        const buf = await readExact(handle, batchStartByte, batchLen);
        if (buf === undefined) return undefined;
        signal.throwIfAborted();

        // Pass independent frames in reverse order to one single-use decoder
        // generator so decoding stops immediately once the exact page cut is inside the suffix.
        const reversedRanges: ZstdFrameRange[] = [];
        for (let i = batchEndIndex; i >= batchStartIndex; i -= 1) {
          const span = spans[i];
          if (span === undefined) return undefined;
          reversedRanges.push({
            start: span.start - batchStartByte,
            end: span.end - batchStartByte,
          });
        }

        let satisfied = false;
        const decoder = createZstdFrameDecoder();
        try {
          for (const plain of decoder.decode(buf, reversedRanges)) {
            const events = parseFrame(plain);
            if (events === undefined || events.length === 0) return undefined;
            reversedBatches.push(events);
            eventCount += events.length;
            decodedBytes += plain.length;
            const first = events[0];
            if (first === undefined) return undefined;
            oldestSeq = Math.min(oldestSeq, first.seq);
            if (!seenTailBoundary && tailBoundary(events) !== undefined) {
              seenTailBoundary = true;
            }
            tracker?.observeFrame(events);
            if (eventCount > this.maxWindowEvents || decodedBytes > this.maxWindowBytes) {
              this.report("window exceeds decode bound", sessionId, undefined);
              return undefined;
            }
            if (
              seenTailBoundary &&
              (tracker === undefined
                ? floor !== undefined && oldestSeq <= floor
                : tracker.isSatisfied(oldestSeq) && (floor === undefined || oldestSeq <= floor))
            ) {
              satisfied = true;
              break;
            }
            if (performance.now() - sliceStart >= YIELD_BUDGET_MS) {
              await yieldMacrotask();
              signal.throwIfAborted();
              sliceStart = performance.now();
            }
          }
        } finally {
          decoder.close();
        }
        if (satisfied) break;
        cursorIndex = batchStartIndex - 1;
      }

      reversedBatches.reverse();
      const flat = flattenBatches(reversedBatches);
      if (knownCursor !== undefined && request !== undefined) {
        return this.finishDirectPage(header, flat, knownCursor, request);
      }
      return this.finishTail(header, flat, request);
    } finally {
      await handle.close();
    }
  }

  private async readReverseTailChunks(
    sessionId: SessionId,
    header: SessionHeader,
    path: string,
    fileSize: number,
    fileMtimeMs: number,
    generation: number | undefined,
    checkpoint: CheckpointRead | undefined,
    request: WindowOpeningRequest | undefined,
    signal: AbortSignal,
  ): Promise<TailRead | undefined> {
    if (fileSize <= 0) return undefined;
    const floor = checkpoint?.floor;

    // Never read more compressed bytes in the reverse-tail fast path than the
    // decoded plaintext ceiling (small files still fit in one read).
    const maxChunkBytes = Math.min(
      fileSize,
      Math.max(INITIAL_TAIL_CHUNK_BYTES, this.maxWindowBytes),
    );
    let chunkSize = Math.min(fileSize, INITIAL_TAIL_CHUNK_BYTES);

    const handle = await open(path, "r");
    try {
      for (;;) {
        signal.throwIfAborted();
        const offset = fileSize - chunkSize;
        const buf = await readExact(handle, offset, chunkSize);
        if (buf === undefined) return undefined;
        signal.throwIfAborted();

        const after = await stat(path);
        if (after.size !== fileSize || after.mtimeMs !== fileMtimeMs) {
          this.report("artifact changed during read", sessionId, undefined);
          return undefined;
        }

        const chain = offset === 0 ? scanFullBuffer(buf) : locateTailFrameChain(buf);
        if (chain !== undefined) {
          const eventFrames = offset === 0 ? chain.frames.slice(1) : chain.frames;
          if (eventFrames.length > 0) {
            const decoded = await this.decodeContiguousFramesBackwards(
              sessionId,
              chain.source,
              eventFrames,
              floor,
              request,
              signal,
            );
            if (decoded === "exceeded") return undefined;
            if (decoded !== undefined && (decoded.satisfied || offset === 0)) {
              const read = this.finishTail(header, decoded.events, request);
              if (read !== undefined) {
                if (
                  offset === 0 &&
                  this.frames !== undefined &&
                  generation !== undefined &&
                  this.buildFramesOnOpen
                ) {
                  void this.frames
                    .build(sessionId, generation, buf, fileSize, fileMtimeMs)
                    .catch((error: unknown) => {
                      console.error(
                        "[session-optimize] background frame build failed:",
                        error instanceof Error ? error.message : String(error),
                      );
                    });
                }
                return read;
              }
            }
          }
        }

        if (offset === 0 || chunkSize >= maxChunkBytes) return undefined;
        chunkSize = Math.min(maxChunkBytes, chunkSize * 4);
      }
    } finally {
      await handle.close();
    }
  }

  private async decodeContiguousFramesBackwards(
    sessionId: SessionId,
    source: Buffer,
    frames: readonly ZstdFrameRange[],
    floor: number | undefined,
    request: WindowOpeningRequest | undefined,
    signal: AbortSignal,
  ): Promise<{ events: SessionEvent[]; satisfied: boolean } | "exceeded" | undefined> {
    const reversedFrames = [...frames].reverse();
    const tracker = request === undefined ? undefined : new ReversePageTracker(request);
    const decoder = createZstdFrameDecoder();
    try {
      const reversedBatches: SessionEvent[][] = [];
      let oldestSeq = Number.POSITIVE_INFINITY;
      let seenTailBoundary = false;
      let eventCount = 0;
      let decodedBytes = 0;
      let sliceStart = performance.now();

      for (const plain of decoder.decode(source, reversedFrames)) {
        const events = parseFrame(plain);
        if (events === undefined || events.length === 0) return undefined;
        reversedBatches.push(events);
        eventCount += events.length;
        decodedBytes += plain.length;
        const first = events[0];
        if (first === undefined) return undefined;
        oldestSeq = Math.min(oldestSeq, first.seq);
        if (!seenTailBoundary && tailBoundary(events) !== undefined) {
          seenTailBoundary = true;
        }
        tracker?.observeFrame(events);
        if (eventCount > this.maxWindowEvents || decodedBytes > this.maxWindowBytes) {
          this.report("window exceeds decode bound", sessionId, undefined);
          return "exceeded";
        }
        if (
          seenTailBoundary &&
          (tracker === undefined
            ? floor !== undefined && oldestSeq <= floor
            : tracker.isSatisfied(oldestSeq) && (floor === undefined || oldestSeq <= floor))
        ) {
          reversedBatches.reverse();
          return { events: flattenBatches(reversedBatches), satisfied: true };
        }
        if (performance.now() - sliceStart >= YIELD_BUDGET_MS) {
          await yieldMacrotask();
          signal.throwIfAborted();
          sliceStart = performance.now();
        }
      }
      reversedBatches.reverse();
      return { events: flattenBatches(reversedBatches), satisfied: false };
    } catch {
      return undefined;
    } finally {
      decoder.close();
    }
  }

  private finishDirectPage(
    header: SessionHeader,
    windowEvents: readonly SessionEvent[],
    cursor: SessionSeqCursor,
    request: WindowOpeningRequest,
  ): TailRead | undefined {
    if (!isContiguous(windowEvents)) {
      this.report("non-contiguous decoded window", header.id, undefined);
      return undefined;
    }
    const windowStart = windowEvents[0]?.seq;
    if (windowStart === undefined) return undefined;
    const requestedThrough = request.throughSeq;
    if (requestedThrough !== undefined && requestedThrough > cursor) return undefined;
    const through: SessionSeqCursor =
      requestedThrough === undefined
        ? cursor
        : requestedThrough === -1
          ? -1
          : SessionSeq(requestedThrough);
    const page = paginateSuffix(
      windowEvents,
      windowStart,
      request.beforeSeq,
      request.maxMessages ?? 50,
      through,
      request.turnWindow,
    );
    if (page === undefined) {
      this.report("page cut fell below decoded suffix", header.id, undefined);
      return undefined;
    }
    return { header, events: windowEvents, cursor: through, page };
  }

  private finishTail(
    header: SessionHeader,
    windowEvents: readonly SessionEvent[],
    request: WindowOpeningRequest | undefined,
  ): TailRead | undefined {
    if (!isContiguous(windowEvents)) {
      this.report("non-contiguous decoded window", header.id, undefined);
      return undefined;
    }
    const windowStart = windowEvents[0]?.seq;
    if (windowStart === undefined) return undefined;

    const boundary = tailBoundary(windowEvents);
    if (boundary === undefined) return undefined;
    const closers = boundary === "turn/end" ? [] : interruptedTurnClosers(windowEvents);
    const balanced = closers.length === 0 ? windowEvents : [...windowEvents, ...closers];
    if (!isContiguous(balanced)) return undefined;
    const end = balanced.at(-1);
    if (end === undefined) return undefined;
    const cursor = SessionSeq(end.seq);

    if (request === undefined) return { header, events: balanced, cursor };

    const maxMessages = request.maxMessages ?? 50;
    const turnWindow = request.turnWindow;
    const requestedThrough = request.throughSeq;
    if (requestedThrough !== undefined && requestedThrough > end.seq) return undefined;
    const through: SessionSeqCursor =
      requestedThrough === undefined
        ? cursor
        : requestedThrough === -1
          ? -1
          : SessionSeq(requestedThrough);

    const page = paginateSuffix(
      balanced,
      windowStart,
      request.beforeSeq,
      maxMessages,
      through,
      turnWindow,
    );
    if (page === undefined) {
      this.report("page cut fell below decoded suffix", header.id, undefined);
      return undefined;
    }
    return { header, events: balanced, cursor: through, page };
  }

  private async stat(
    sessionId: SessionId,
    signal: AbortSignal,
  ): Promise<SessionPersistenceSnapshot | undefined> {
    const persistence = this.ctx.get("sessionPersistence");
    if (persistence === undefined) return undefined;
    try {
      return await persistence.stat(sessionId, { signal });
    } catch (error: unknown) {
      this.report("stat failed", sessionId, error);
      return undefined;
    }
  }

  private async readCheckpoint(
    sessionId: SessionId,
    header: SessionHeader,
    signal: AbortSignal,
  ): Promise<CheckpointRead | undefined> {
    const cacheRoot = this.config.cacheRoot;
    if (cacheRoot === undefined) return undefined;
    signal.throwIfAborted();
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(`${cacheRoot}/${sessionId}.json`, "utf8"));
    } catch {
      return undefined;
    }
    const document = cacheDocumentSchema.safeParse(raw);
    if (!document.success || document.data.version !== CHECKPOINT_DOMAIN_VERSION) return undefined;
    const record = checkpointRecord.safeParse(document.data.record);
    if (!record.success) return undefined;
    const identity = record.data.identity;
    const inheritedEventCount = identity.inheritedEventCount ?? 0;
    if (
      identity.formatVersion !== header.version ||
      identity.createdAt !== header.createdAt ||
      identity.cwd !== header.cwd ||
      (identity.isSeeded ?? false) !== header.isSeeded ||
      (!header.isSeeded && inheritedEventCount !== 0)
    )
      return undefined;
    const rows = record.data.rows as ProjectionCheckpoint;
    const floor = Math.min(...Object.values(rows).map((row) => row.seq));
    if (!Number.isSafeInteger(floor) || floor <= 0) return undefined;
    return { rows, floor, inheritedEventCount };
  }

  private report(message: string, sessionId: SessionId, error: unknown): void {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    this.ctx.logger.debug(`session-optimize history ${message} for "${sessionId}"${detail}`);
  }
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function readExact(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer | undefined> {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
    if (bytesRead <= 0) return undefined;
    done += bytesRead;
  }
  return buffer;
}

function scanFullBuffer(buf: Buffer): { source: Buffer; frames: ZstdFrameRange[] } | undefined {
  try {
    const scan = scanZstdFrames(buf);
    if (scan.tornStart !== undefined || scan.frames.length <= 1) return undefined;
    return { source: buf, frames: scan.frames };
  } catch {
    return undefined;
  }
}

/**
 * Locate the earliest structurally complete Zstandard frame chain inside a
 * suffix buffer that reaches exact EOF. Each candidate is verified against
 * Zstandard frame structure; content checksums and `seq` contiguity are then
 * checked during decode.
 */
function locateTailFrameChain(
  tail: Buffer,
): { source: Buffer; frames: ZstdFrameRange[] } | undefined {
  let pos = 0;
  while (pos <= tail.length - 4) {
    const found = tail.indexOf(ZSTD_MAGIC_BYTES, pos);
    if (found === -1) return undefined;
    const sub = found === 0 ? tail : tail.subarray(found);
    try {
      const scan = scanZstdFrames(sub);
      if (
        scan.tornStart === undefined &&
        scan.frames.length >= 1 &&
        scan.frames.at(-1)?.end === sub.length
      ) {
        return { source: sub, frames: scan.frames };
      }
    } catch {
      // False-positive 4-byte magic inside compressed payload; advance past it.
    }
    pos = found + 1;
  }
  return undefined;
}

function flattenBatches(batches: readonly (readonly SessionEvent[])[]): SessionEvent[] {
  const out: SessionEvent[] = [];
  for (const batch of batches) {
    for (const event of batch) {
      out.push(event);
    }
  }
  return out;
}

function parseFrame(plain: Buffer): SessionEvent[] | undefined {
  const events: SessionEvent[] = [];
  for (const line of plain.toString("utf8").split("\n")) {
    if (line.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (typeof value !== "object" || value === null) return undefined;
    if (!("type" in value) || typeof value.type !== "string") return undefined;
    if (!("seq" in value) || typeof value.seq !== "number" || !Number.isSafeInteger(value.seq))
      return undefined;
    // Committed JSONL records were validated by the backend at append time; the
    // window read only needs the envelope fields it indexes and pages on.
    events.push(value as SessionEvent);
  }
  return events;
}

function generationOf(path: string): number | undefined {
  const match = /\.v(\d+)\.jsonl\.zstd$/.exec(path);
  if (match?.[1] === undefined) return undefined;
  const generation = Number(match[1]);
  return Number.isSafeInteger(generation) ? generation : undefined;
}

function isContiguous(events: readonly SessionEvent[]): boolean {
  for (let index = 1; index < events.length; index += 1) {
    const previous = events[index - 1];
    const current = events[index];
    if (previous === undefined || current === undefined) return false;
    if (current.seq !== previous.seq + 1) return false;
  }
  return true;
}

function tailBoundary(events: readonly SessionEvent[]): "turn/end" | "turn/start" | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index]?.type;
    if (type === "turn/end" || type === "turn/start") return type;
  }
  return undefined;
}

/**
 * Binary-search the last frame span whose `firstSeq <= targetSeq`.
 * @param spans - ascending `FrameRow[]`.
 * @param targetSeq - inclusive upper sequence number.
 * @returns matching span index, or -1 when all spans start above `targetSeq`.
 */
function findSpanIndexForSeq(spans: readonly FrameRow[], targetSeq: number): number {
  let lo = 0;
  let hi = spans.length - 1;
  let result = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const span = spans[mid];
    if (span !== undefined && span.firstSeq <= targetSeq) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

/**
 * Exact reverse-order mirror of `paginateSuffix()` used while decoding Zstandard
 * frames backwards. Guarantees we never stop mid-turn before the `turn/start`
 * (or `sourceEventSeqs` group start) that `paginateSuffix()` cuts on, while
 * stopping immediately once the exact cut is inside the decoded suffix.
 */
class ReversePageTracker {
  private readonly upperEnd: number;
  private readonly maxMessages: number;
  private readonly turnWindow: TurnWindow | undefined;
  private count = 0;
  private turns = 0;
  private cutSeq: number | undefined;

  constructor(request: WindowOpeningRequest) {
    const throughEnd =
      request.throughSeq === undefined ? Number.POSITIVE_INFINITY : request.throughSeq + 1;
    const beforeEnd =
      request.beforeSeq === undefined ? Number.POSITIVE_INFINITY : request.beforeSeq;
    this.upperEnd = Math.min(throughEnd, beforeEnd);
    this.maxMessages = request.maxMessages ?? 50;
    this.turnWindow = request.turnWindow;
  }

  observeFrame(events: readonly SessionEvent[]): void {
    if (this.cutSeq !== undefined) return;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event === undefined || event.seq >= this.upperEnd) continue;
      if (this.turnWindow !== undefined && event.type === "turn/start") {
        this.turns += 1;
        if (this.count >= this.turnWindow.minMessages && this.turns >= this.turnWindow.minTurns) {
          this.cutSeq = event.seq;
          return;
        }
      }
      if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue;
      this.count += 1;
      let groupStart: number = event.seq;
      const sources = event.sourceEventSeqs;
      if (sources !== undefined) {
        for (const source of sources) {
          if (source < groupStart) groupStart = source;
        }
      }
      if (this.count >= this.maxMessages) {
        this.cutSeq = groupStart;
        return;
      }
    }
  }

  isSatisfied(oldestSeq: number): boolean {
    return this.cutSeq !== undefined && oldestSeq <= this.cutSeq;
  }
}
