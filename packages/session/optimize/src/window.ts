// Windowed history reads over the current JSONL generation.
//
// The Session log stays authoritative. This module reads only the Zstandard
// frames needed for one page, restores the projection checkpoints from the
// documented per-record cache documents, and hands the core's own `paginate`
// rule a suffix window. Any gate it cannot prove returns undefined so the
// caller falls back to the whole-log observation path.
import { open, readFile, stat } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import { SessionLogOffset, SessionSeq, interruptedTurnClosers } from "@deepseek-ai/dsh-session";
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionSeqCursor,
} from "@deepseek-ai/dsh-session";
import type { SessionPersistenceSnapshot } from "@deepseek-ai/dsh-session-persistence";
import { checkpointRecord } from "@deepseek-ai/dsh-session-projection-cache";
import type { ProjectionCheckpoint } from "@deepseek-ai/dsh-session-projection";
import { pageRecords, paginate } from "@deepseek-ai/dsh-api-session-controller/src/history.ts";
import type {
  SessionHistoryRecord,
  SessionProjectionBaseline,
} from "@deepseek-ai/dsh-api-session-controller/types";
import {
  decompressZstdFrame,
  scanZstdFrames,
} from "@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts";
import { z } from "zod";
import { FrameIndex, type FrameRow } from "./frames.ts";

/** Messages read beyond the page budget before the window is widened. */
const PAGE_MARGIN_MESSAGES = 64;
/** Turn starts read beyond the page budget before the window is widened. */
const PAGE_MARGIN_TURNS = 2;
/** Upper bound on decoded events for one fast read. */
const DEFAULT_MAX_WINDOW_EVENTS = 20_000;
/** Upper bound on decoded plaintext for one fast read. */
const DEFAULT_MAX_WINDOW_BYTES = 64 * 1024 * 1024;
/** Current session-projcache domain version whose record identity this reader understands. */
const CHECKPOINT_DOMAIN_VERSION = 7;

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
  /** Directory holding `session_projcache/sessions/<id>.json`; absent disables projections. */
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
}

interface TailRead {
  readonly header: SessionHeader;
  readonly events: readonly SessionEvent[];
  readonly cursor: SessionSeqCursor;
  /** Present when the caller asked for a page. */
  readonly page?: { readonly events: readonly SessionEvent[]; readonly hasMore: boolean };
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
    const checkpoint = await this.readCheckpoint(request.sessionId, signal);
    const read = await this.readTail(request.sessionId, checkpoint, request, signal);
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
    const read = await this.readTail(request.sessionId, undefined, request, signal);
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
    const checkpoint = await this.readCheckpoint(sessionId, signal);
    if (checkpoint === undefined) return undefined;
    const read = await this.readTail(sessionId, checkpoint, undefined, signal);
    if (read === undefined) return undefined;
    return this.restoreProjections(sessionId, checkpoint, read, signal);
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
        SessionLogOffset(0),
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
    checkpoint: CheckpointRead | undefined,
    request: WindowOpeningRequest | undefined,
    signal: AbortSignal,
  ): Promise<TailRead | undefined> {
    const snapshot = await this.stat(sessionId, signal);
    if (snapshot === undefined) return undefined;
    const { header, location } = snapshot;
    if (snapshot.formatStatus !== "current" || header.isSeeded) return undefined;
    if (location?.kind !== "jsonl" || !location.path.endsWith(".jsonl.zstd")) return undefined;

    const before = await stat(location.path);
    signal.throwIfAborted();
    const generation = generationOf(location.path);
    if (this.frames !== undefined && generation !== undefined) {
      const spans = this.frames.lookup(sessionId, generation, before.size, before.mtimeMs);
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

    const bytes = await readFile(location.path);
    signal.throwIfAborted();
    const after = await stat(location.path);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      this.report("artifact changed during read", sessionId, undefined);
      return undefined;
    }

    const scan = scanZstdFrames(bytes);
    if (scan.tornStart !== undefined || scan.frames.length <= 1) return undefined;

    const windowEvents = await this.decodeFrames(
      sessionId,
      scan.frames,
      async (frame) => bytes.subarray(frame.start, frame.end),
      checkpoint,
      request,
      signal,
      1,
    );
    if (windowEvents === undefined) return undefined;
    const read = this.finishTail(header, windowEvents, request);
    if (
      read !== undefined &&
      this.frames !== undefined &&
      generation !== undefined &&
      this.buildFramesOnOpen
    ) {
      void this.frames.build(sessionId, generation, bytes, before.size, before.mtimeMs);
    }
    return read;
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
    let endIndex = spans.length - 1;
    const requestedThrough = request?.throughSeq;
    if (requestedThrough !== undefined) {
      endIndex = -1;
      for (let index = spans.length - 1; index >= 0; index -= 1) {
        const span = spans[index];
        if (span !== undefined && span.firstSeq <= requestedThrough) {
          endIndex = index;
          break;
        }
      }
      if (endIndex < 0) return undefined;
    }
    const handle = await open(path, "r");
    try {
      const windowEvents = await this.decodeFrames(
        sessionId,
        spans,
        async (span) => {
          const length = span.end - span.start;
          if (length <= 0) return undefined;
          const buffer = Buffer.allocUnsafe(length);
          await handle.read(buffer, 0, length, span.start);
          return buffer;
        },
        checkpoint,
        request,
        signal,
        0,
        endIndex,
      );
      if (windowEvents === undefined) return undefined;
      return this.finishTail(header, windowEvents, request);
    } finally {
      await handle.close();
    }
  }

  private async decodeFrames(
    sessionId: SessionId,
    frames: readonly { readonly start: number; readonly end: number }[],
    readFrame: (frame: {
      readonly start: number;
      readonly end: number;
    }) => Promise<Buffer | undefined>,
    checkpoint: CheckpointRead | undefined,
    request: WindowOpeningRequest | undefined,
    signal: AbortSignal,
    minIndex = 0,
    startIndex: number = frames.length - 1,
  ): Promise<SessionEvent[] | undefined> {
    const maxMessages = request?.maxMessages ?? 50;
    const turnWindow = request?.turnWindow;
    const needMessages =
      request === undefined ? Number.POSITIVE_INFINITY : maxMessages + PAGE_MARGIN_MESSAGES;
    const needTurns = (turnWindow?.minTurns ?? 0) + PAGE_MARGIN_TURNS;
    const floor = checkpoint?.floor;

    const decoded: SessionEvent[][] = [];
    let oldestSeq = Number.POSITIVE_INFINITY;
    let messages = 0;
    let turns = 0;
    let eventCount = 0;
    let decodedBytes = 0;

    for (let index = startIndex; index >= minIndex; index -= 1) {
      signal.throwIfAborted();
      const frame = frames[index];
      if (frame === undefined) break;
      const buffer = await readFrame(frame);
      if (buffer === undefined) return undefined;
      const plain = await decompressZstdFrame(buffer);
      signal.throwIfAborted();
      const events = parseFrame(plain);
      if (events === undefined || events.length === 0) return undefined;
      decoded.unshift(events);
      eventCount += events.length;
      decodedBytes += plain.length;
      const first = events[0];
      if (first === undefined) return undefined;
      oldestSeq = Math.min(oldestSeq, first.seq);
      for (const event of events) {
        if (MESSAGE_TYPES.has(event.type)) messages += 1;
        if (event.type === "turn/start") turns += 1;
      }
      if (eventCount > this.maxWindowEvents || decodedBytes > this.maxWindowBytes) {
        this.report("window exceeds decode bound", sessionId, undefined);
        return undefined;
      }
      if (
        request === undefined
          ? floor !== undefined && oldestSeq <= floor
          : messages >= needMessages &&
            turns >= needTurns &&
            (floor === undefined || oldestSeq <= floor)
      )
        break;
    }
    return decoded.flat();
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
    const through = requestedThrough === undefined ? cursor : SessionSeq(requestedThrough);

    const indexed: SessionEvent[] = [];
    indexed.length = end.seq + 1;
    for (const event of balanced) indexed[event.seq] = event;
    let page: ReturnType<typeof paginate>;
    try {
      page = paginate(
        indexed,
        request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
        maxMessages,
        through,
        turnWindow,
      );
    } catch (error: unknown) {
      this.report("page cut refused", header.id, error);
      return undefined;
    }
    const pageStart = page.events[0]?.seq;
    if (pageStart !== undefined && pageStart < windowStart) return undefined;
    return { header, events: balanced, cursor, page };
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
    const header = (await this.stat(sessionId, signal))?.header;
    if (header === undefined) return undefined;
    if (
      identity.formatVersion !== header.version ||
      identity.createdAt !== header.createdAt ||
      identity.cwd !== header.cwd ||
      (identity.isSeeded ?? false) !== header.isSeeded ||
      (identity.inheritedEventCount ?? 0) !== 0
    )
      return undefined;
    const rows = record.data.rows as ProjectionCheckpoint;
    const floor = Math.min(...Object.values(rows).map((row) => row.seq));
    if (!Number.isSafeInteger(floor) || floor <= 0) return undefined;
    return { rows, floor };
  }

  private report(message: string, sessionId: SessionId, error: unknown): void {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    this.ctx.logger.debug(`session-optimize history ${message} for "${sessionId}"${detail}`);
  }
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
