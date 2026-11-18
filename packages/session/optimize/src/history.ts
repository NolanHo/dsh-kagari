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
import type { SessionId } from "@deepseek-ai/dsh-session";
import { SessionAssistantStreamsListener } from "@deepseek-ai/dsh-api-session-controller/src/history/assistant-stream.ts";
import {
  EventListener,
  ListenerBuffer,
} from "@deepseek-ai/dsh-api-session-controller/src/history/listener.ts";
import { HistoryWindow, type WindowConfig } from "./window.ts";

/** When a fast opening attaches the Agent behind the Session. */
export type Activation = "eager" | "on-prompt";

/** Loader configuration. */
export interface Config extends WindowConfig {
  /** `eager` schedules the same background activation the core opening requests; `on-prompt` leaves it to the first prompt. */
  readonly activation?: Activation;
}

/** Resolved loader configuration. */
interface ResolvedConfig extends Config {
  readonly cacheRoot?: string;
  readonly indexPath?: string;
  readonly maxWindowEvents?: number;
  readonly maxWindowBytes?: number;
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
  if (id === undefined || ctx.sessions.get(id) !== undefined) {
    yield* original(request, signal);
    return;
  }
  const opening = await window.open(
    {
      sessionId: id,
      maxMessages: request.maxMessages,
      turnWindow: request.turnWindow,
      needProjections: true,
    },
    signal,
  );
  if (opening === undefined || ctx.sessions.get(id) !== undefined) {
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
      snapshot = { ...snapshot, assistantStream: baseline };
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
  if (id === undefined || ctx.sessions.get(id) !== undefined) return original(request, signal);
  const page = await window.page(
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
