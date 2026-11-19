// Public-surface adapter for windowed history reads.
//
// The controller's `follow`, `page`, and `projections` endpoints are public
// methods with fixed wire shapes. This plugin replaces those properties on the
// live service, serves a cold Session from the window reader, and delegates to
// the saved originals whenever the window cannot prove an answer. It reads no
// private controller state and registers no new RPC endpoint, so the Typert
// descriptors generated for the upstream package stay in force.
import type { Context } from "@deepseek-ai/cordis";
import type { SessionController } from "@deepseek-ai/dsh-api-session-controller";
import type {
  SessionEventsPage,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionPageRequest,
  SessionProjectionsRequest,
  SessionProjectionsValue,
} from "@deepseek-ai/dsh-api-session-controller";
import { SessionLogOffset, SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session, SessionEvent, SessionId, SessionSeqCursor } from "@deepseek-ai/dsh-session";
import { SessionAssistantStreamsListener } from "@deepseek-ai/dsh-api-session-controller/src/history/assistant-stream.ts";
import {
  EventListener,
  ListenerBuffer,
} from "@deepseek-ai/dsh-api-session-controller/src/history/listener.ts";
import { pageRecords, paginate } from "@deepseek-ai/dsh-api-session-controller/src/history.ts";
import type {
  SessionHistoryRecord,
  SessionProjectionBaseline,
} from "@deepseek-ai/dsh-api-session-controller/types";
import { HistoryWindow, type WindowConfig, type WindowOpening, type WindowPage } from "./window.ts";

/** When a fast opening attaches the Agent behind the Session. */
export type Activation = "eager" | "on-prompt";

/** Loader configuration. */
export interface Config extends WindowConfig {
  /** `eager` schedules the same background activation the core opening requests; `on-prompt` leaves it to the first prompt. */
  readonly activation?: Activation;
  /** Largest in-progress assistant stream (compact records) included in an opening snapshot. */
  readonly maxAssistantStreamRecords?: number;
  /** Maximum messages in the initial opening page; older pages keep the caller's budget. */
  readonly openingMaxMessages?: number;
  /** Maximum serialized opening records; the oldest complete boundary is trimmed above it. */
  readonly maxOpeningBytes?: number;
}

/** Resolved loader configuration. */
interface ResolvedConfig extends Config {
  readonly cacheRoot?: string;
  readonly indexPath?: string;
  readonly maxWindowEvents?: number;
  readonly maxWindowBytes?: number;
  readonly maxAssistantStreamRecords: number;
  readonly openingMaxMessages: number;
  readonly maxOpeningBytes: number;
  readonly activation: Activation;
}

/**
 * Mount the windowed history adapter.
 * @param ctx - host context.
 * @param config - cache location, decode bound, and activation policy.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved: ResolvedConfig = {
    cacheRoot: config.cacheRoot,
    indexPath: config.indexPath,
    maxWindowEvents: config.maxWindowEvents,
    maxWindowBytes: config.maxWindowBytes,
    maxAssistantStreamRecords: config.maxAssistantStreamRecords ?? 2_000,
    openingMaxMessages: config.openingMaxMessages ?? 500,
    maxOpeningBytes: config.maxOpeningBytes ?? 0,
    activation: config.activation ?? "on-prompt",
  };
  ctx.inject(
    ["sessionController", "sessionPersistence", "sessionProjections", "sessions"],
    (branch: Context) => {
      const controller = branch.sessionController as SessionController;
      const window = new HistoryWindow(branch, resolved);
      const streams = new SessionAssistantStreamsListener(branch);

      const originalFollow = controller.follow.bind(controller);
      const originalPage = controller.page.bind(controller);
      const originalProjections = controller.projections.bind(controller);

      const restoreFollow = replace(
        controller,
        "follow",
        function (
          request: SessionFollowRequest,
          signal: AbortSignal,
        ): AsyncIterable<SessionFollowFrame> {
          return fastFollow(
            branch,
            controller,
            window,
            streams,
            resolved,
            request,
            signal,
            originalFollow,
          );
        },
      );
      const restorePage = replace(
        controller,
        "page",
        function (request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
          return fastPage(branch, window, request, signal, originalPage);
        },
      );
      const restoreProjections = replace(
        controller,
        "projections",
        function (
          request: SessionProjectionsRequest,
          signal: AbortSignal,
        ): Promise<SessionProjectionsValue> {
          return fastProjections(branch, window, request, signal, originalProjections);
        },
      );

      branch.effect(
        () => () => {
          restoreFollow();
          restorePage();
          restoreProjections();
        },
        "session-optimize: restore history endpoints",
      );
    },
  );
}

async function* fastFollow(
  ctx: Context,
  controller: SessionController,
  window: HistoryWindow,
  streams: SessionAssistantStreamsListener,
  config: ResolvedConfig,
  request: SessionFollowRequest,
  signal: AbortSignal,
  original: (
    request: SessionFollowRequest,
    signal: AbortSignal,
  ) => AsyncIterable<SessionFollowFrame>,
): AsyncIterable<SessionFollowFrame> {
  const id = ordinarySessionId(request);
  if (id === undefined) {
    yield* original(request, signal);
    return;
  }
  const live = ctx.sessions.get(id);
  const maxMessages = Math.min(
    request.maxMessages ?? config.openingMaxMessages,
    config.openingMaxMessages,
  );
  const rawOpening =
    live !== undefined
      ? liveOpening(ctx, live, {
          maxMessages,
          turnWindow: request.turnWindow,
        })
      : await window.open(
          {
            sessionId: id,
            maxMessages,
            turnWindow: request.turnWindow,
            needProjections: true,
          },
          signal,
        );
  const opening =
    rawOpening === undefined ? undefined : trimOpening(rawOpening, config.maxOpeningBytes);
  if (opening === undefined || (live === undefined && ctx.sessions.get(id) !== undefined)) {
    yield* original(request, signal);
    return;
  }

  const queue = new ListenerBuffer<SessionFollowFrame>(ctx, signal);
  const listener = new EventListener(ctx, id, signal, queue);
  const assistant = request.assistantStream === true ? streams.bind(id, signal, queue) : undefined;
  try {
    listener.setCursor(opening.cursor);
    let snapshot: SessionFollowFrame = {
      type: "snapshot",
      header: { ...opening.header },
      cursor: opening.cursor,
      records: opening.records,
      hasMore: opening.hasMore,
      projections: opening.projections,
    };
    if (assistant !== undefined) {
      const { baseline, ordinal } = assistant.snapshot();
      const records = baseline.activeAttempt?.stream.length ?? 0;
      if (records <= config.maxAssistantStreamRecords) {
        snapshot = { ...snapshot, assistantStream: baseline };
      } else {
        // A long in-progress stream makes the opening frame, its JSON
        // serialization, and the client's reconstruction dominate the open.
        // The durable page still carries every committed message; the partial
        // attempt resumes with the next live frame.
        ctx.logger.debug(
          `session-optimize: omitted ${records} assistant stream records for "${id}"`,
        );
      }
      assistant.setOrdinalCut(ordinal);
    }
    yield snapshot;
    if (request.activate === true && config.activation === "eager") {
      // The core starts promotion before yielding the opening. Starting it
      // after the snapshot keeps the read fast and still attaches the Agent for
      // a prompt that follows immediately.
      setImmediate(() => {
        void controller.resolveAgent(id).catch((error: unknown) => {
          ctx.logger.warn(
            `session-optimize: background activation for "${id}" failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      });
    }
    yield* queue.items();
  } finally {
    assistant?.[Symbol.dispose]();
    listener[Symbol.dispose]();
    queue[Symbol.dispose]();
  }
}

async function fastPage(
  ctx: Context,
  window: HistoryWindow,
  request: SessionPageRequest,
  signal: AbortSignal,
  original: (request: SessionPageRequest, signal: AbortSignal) => Promise<SessionEventsPage>,
): Promise<SessionEventsPage> {
  const id = ordinarySessionId(request);
  if (id === undefined) return original(request, signal);
  const live = ctx.sessions.get(id);
  const page =
    live !== undefined
      ? livePage(ctx, live, {
          maxMessages: request.maxMessages,
          turnWindow: request.turnWindow,
          beforeSeq: request.beforeSeq,
          throughSeq: request.throughSeq,
        })
      : await window.page(
          {
            sessionId: id,
            maxMessages: request.maxMessages,
            turnWindow: request.turnWindow,
            beforeSeq: request.beforeSeq,
            throughSeq: request.throughSeq,
            needProjections: false,
          },
          signal,
        );
  if (page === undefined) return original(request, signal);
  return {
    cursor: page.cursor,
    records: page.records,
    hasMore: page.hasMore,
  };
}

async function fastProjections(
  ctx: Context,
  window: HistoryWindow,
  request: SessionProjectionsRequest,
  signal: AbortSignal,
  original: (
    request: SessionProjectionsRequest,
    signal: AbortSignal,
  ) => Promise<SessionProjectionsValue>,
): Promise<SessionProjectionsValue> {
  if (ctx.sessions.get(request.sessionId) !== undefined) return original(request, signal);
  const snapshot = await window.projections(request.sessionId, signal);
  if (snapshot === undefined) return original(request, signal);
  return {
    kind: "sequenced",
    asOfSeq: snapshot.asOfSeq,
    values: snapshot.values,
  } as SessionProjectionsValue;
}

/**
 * Serve one page from the attached Session's in-memory log. The live log is
 * already balanced, so no closers or disk reads are involved; a bounded tail
 * slice widens until the page cut is inside it.
 * @param ctx - host context carrying the projection registry.
 * @param session - attached Session.
 * @param request - page request with a resolved message budget.
 * @returns the opening/page, or undefined when projections are unavailable.
 */
function liveWindow(
  ctx: Context,
  session: Session,
  request: {
    readonly maxMessages?: number;
    readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number };
    readonly beforeSeq?: number;
    readonly throughSeq?: number;
  },
):
  | {
      readonly cursor: SessionSeqCursor;
      readonly records: readonly SessionHistoryRecord[];
      readonly hasMore: boolean;
      readonly projections?: SessionProjectionBaseline;
    }
  | undefined {
  const registry = ctx.get("sessionProjections");
  if (registry === undefined) return undefined;
  const end = session.seq;
  const snapshot = registry.snapshot(session);
  const projections: SessionProjectionBaseline = {
    asOfSeq: snapshot.asOfSeq,
    values: snapshot.values as SessionProjectionBaseline["values"],
  };
  if (end === 0) {
    return {
      cursor: -1,
      records: [],
      hasMore: false,
      ...(request === undefined ? {} : { projections }),
    };
  }
  const cursor = SessionSeq(end - 1);
  const through =
    request.throughSeq === undefined ? cursor : SessionSeq(Math.min(request.throughSeq, cursor));
  if (through < 0) return { cursor: -1, records: [], hasMore: false, projections };
  let from = Math.max(0, end - 4096);
  for (;;) {
    const events = session.snapshotEvents(SessionLogOffset(from), end);
    const indexed: SessionEvent[] = [];
    indexed.length = end;
    for (const event of events) indexed[event.seq] = event;
    const page = paginate(
      indexed,
      request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
      request.maxMessages ?? 50,
      through,
      request.turnWindow,
    );
    const first = page.events[0]?.seq;
    if (first === undefined || first >= from || from === 0) {
      return {
        cursor,
        records: pageRecords(page.events),
        hasMore: page.hasMore,
        projections,
      };
    }
    from = Math.max(0, Math.floor(from / 2));
  }
}

function liveOpening(
  ctx: Context,
  session: Session,
  request: Parameters<typeof liveWindow>[2],
): WindowOpening | undefined {
  const window = liveWindow(ctx, session, request);
  if (window === undefined || window.projections === undefined) return undefined;
  return {
    header: session.header,
    cursor: window.cursor,
    records: window.records,
    hasMore: window.hasMore,
    projections: window.projections,
  };
}

function livePage(
  ctx: Context,
  session: Session,
  request: Parameters<typeof liveWindow>[2],
): WindowPage | undefined {
  const window = liveWindow(ctx, session, request);
  if (window === undefined) return undefined;
  return {
    header: session.header,
    cursor: window.cursor,
    records: window.records,
    hasMore: window.hasMore,
  };
}

/**
 * Trim the oldest complete boundary from an opening page until its serialized
 * records fit the byte budget. The page stays a contiguous suffix, so the
 * client can page backwards from its new base.
 * @param opening - full opening page.
 * @param maxBytes - serialized records budget; 0 disables trimming.
 * @returns the trimmed opening.
 */
function trimOpening(opening: WindowOpening, maxBytes: number): WindowOpening {
  if (maxBytes <= 0) return opening;
  const sizes = opening.records.map((record) => JSON.stringify(record).length);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= maxBytes) return opening;
  let start = 0;
  while (start < opening.records.length - 1 && total > maxBytes) {
    total -= sizes[start] ?? 0;
    start += 1;
    const next = opening.records[start];
    const type = next?.type === "event" ? next.event.type : undefined;
    if (total <= maxBytes && (type === "turn/start" || type === "user/message")) break;
  }
  if (start === 0 || start >= opening.records.length - 1) return opening;
  return {
    ...opening,
    records: opening.records.slice(start),
    hasMore: true,
  };
}

function ordinarySessionId(
  request: SessionFollowRequest | SessionPageRequest,
): SessionId | undefined {
  return request.address.kind === "session" ? request.address.sessionId : undefined;
}

function replace<K extends "follow" | "page" | "projections">(
  target: SessionController,
  method: K,
  value: SessionController[K],
): () => void {
  const original = Object.getOwnPropertyDescriptor(target, method);
  Object.defineProperty(target, method, {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (original === undefined) {
      // The endpoint lives on the prototype; deleting the instance property
      // restores prototype dispatch.
      Reflect.deleteProperty(target, method);
      return;
    }
    Object.defineProperty(target, method, original);
  };
}
