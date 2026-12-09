// Windowed history reads over the current JSONL generation.
//
// The Session log stays authoritative. This module reads only the Zstandard
// frames needed for one page (via persisted/incrementally-extended frame spans
// or a reverse tail-chunk scan), restores projections from in-memory cache or
// checkpoint documents, and paginates directly over the dense suffix without
// allocating sparse full-log arrays. Any gate it cannot prove returns undefined
// so the caller falls back to the whole-log observation path.
import { stat } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { SessionPersistenceSnapshot } from "@deepseek-ai/dsh-session-persistence";
import { pageRecords } from "@deepseek-ai/dsh-api-session-controller/src/history.ts";
import type { SessionProjectionBaseline } from "@deepseek-ai/dsh-api-session-controller/types";
import { FrameIndex } from "./frames.ts";
import { generationOf } from "./window-pagination.ts";
import {
  readCachedProjections,
  readDiskCheckpoint,
  restoreWindowProjections,
} from "./window-projections.ts";
import {
  readIndexedFrames,
  readReverseTailChunks,
  type FrameReaderLimits,
} from "./window-reader.ts";
import {
  DEFAULT_MAX_WINDOW_BYTES,
  DEFAULT_MAX_WINDOW_EVENTS,
  type CheckpointRead,
  type TailRead,
  type WindowConfig,
  type WindowOpening,
  type WindowOpeningRequest,
  type WindowPage,
} from "./window-types.ts";

export { paginateSuffix } from "./window-pagination.ts";
export type {
  TurnWindow,
  WindowConfig,
  WindowOpening,
  WindowOpeningRequest,
  WindowPage,
} from "./window-types.ts";

/**
 * Reads current-format JSONL Sessions through a bounded suffix window.
 */
export class HistoryWindow {
  private readonly frames: FrameIndex | undefined;
  private readonly limits: FrameReaderLimits;

  /**
   * @param ctx - context carrying persistence, projection, and logging services.
   * @param config - cache location and decode bounds.
   */
  constructor(
    private readonly ctx: Context,
    private readonly config: WindowConfig = {},
  ) {
    this.frames = config.indexPath === undefined ? undefined : new FrameIndex(config.indexPath);
    this.limits = {
      maxWindowEvents: config.maxWindowEvents ?? DEFAULT_MAX_WINDOW_EVENTS,
      maxWindowBytes: config.maxWindowBytes ?? DEFAULT_MAX_WINDOW_BYTES,
      frames: this.frames,
      buildFramesOnOpen: config.buildFramesOnOpen ?? true,
      report: (message, sessionId, error) => this.report(message, sessionId, error),
    };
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
    const memProjections = readCachedProjections(this.ctx, snapshot.header);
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
      const checkpoint = await readDiskCheckpoint(
        this.config.cacheRoot,
        request.sessionId,
        snapshot.header,
        signal,
      );
      if (checkpoint === undefined) return undefined;
      const readStart = read.events[0]?.seq;
      const targetRead =
        readStart !== undefined && readStart <= checkpoint.floor
          ? read
          : await this.readTail(request.sessionId, snapshot, checkpoint, request, signal);
      if (targetRead === undefined || targetRead.page === undefined) return undefined;
      const targetStart = targetRead.events[0]?.seq;
      if (targetStart === undefined || targetStart > checkpoint.floor) return undefined;
      const projections = await restoreWindowProjections(
        this.ctx,
        request.sessionId,
        checkpoint,
        targetRead,
        signal,
        this.limits.report,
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

    const checkpoint = await readDiskCheckpoint(
      this.config.cacheRoot,
      request.sessionId,
      snapshot.header,
      signal,
    );
    const read = await this.readTail(request.sessionId, snapshot, checkpoint, request, signal);
    if (read === undefined) return undefined;
    const projections = await restoreWindowProjections(
      this.ctx,
      request.sessionId,
      checkpoint,
      read,
      signal,
      this.limits.report,
    );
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
    const memProjections = readCachedProjections(this.ctx, snapshot.header);
    const checkpoint = await readDiskCheckpoint(
      this.config.cacheRoot,
      sessionId,
      snapshot.header,
      signal,
    );
    if (checkpoint === undefined) return memProjections;
    const read = await this.readTail(sessionId, snapshot, checkpoint, undefined, signal);
    if (read === undefined) return memProjections;
    return (
      (await restoreWindowProjections(
        this.ctx,
        sessionId,
        checkpoint,
        read,
        signal,
        this.limits.report,
      )) ?? memProjections
    );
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
        const indexed = await readIndexedFrames(
          this.limits,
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
    return await readReverseTailChunks(
      this.limits,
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

  private report(message: string, sessionId: SessionId, error: unknown): void {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    this.ctx.logger.debug(`session-optimize history ${message} for "${sessionId}"${detail}`);
  }
}
