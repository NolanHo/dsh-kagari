// Public-surface adapter for windowed history reads and cold-session open fast paths.
//
// The controller's `follow`, `page`, `events`, and `projections` endpoints are
// public methods with fixed wire shapes. This plugin replaces those properties
// on the live service, serves a cold Session from the window reader, and also
// accelerates the two metadata RPCs that fire immediately on every session open
// (`skills/list` and `commands/list`) so opening a cold 90 MB Session never
// triggers a whole-log decode or premature Agent activation.
import type { Context } from "@deepseek-ai/cordis";
import type { SessionController } from "@deepseek-ai/dsh-api-session-controller";
import type {
  SessionEventsPage,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionListRequest,
  SessionListValue,
  SessionPageRequest,
  SessionProjectionsRequest,
  SessionProjectionsValue,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller";
import { SessionLogOffset, SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session, SessionId, SessionSeqCursor } from "@deepseek-ai/dsh-session";
import { SessionAssistantStreamsListener } from "@deepseek-ai/dsh-api-session-controller/src/history/assistant-stream.ts";
import {
  EventListener,
  ListenerBuffer,
} from "@deepseek-ai/dsh-api-session-controller/src/history/listener.ts";
import { pageRecords } from "@deepseek-ai/dsh-api-session-controller/src/history.ts";
import type {
  SessionHistoryRecord,
  SessionProjectionBaseline,
} from "@deepseek-ai/dsh-api-session-controller/types";
import {
  HistoryWindow,
  paginateSuffix,
  type WindowConfig,
  type WindowOpening,
  type WindowPage,
} from "./window.ts";

const CORDIS_ORIGINAL = Symbol.for("cordis.original");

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
  /** Maximum messages returned by a single `session/page` backwards pagination call. */
  readonly pageMaxMessages?: number;
  /** Maximum serialized records returned by a single `session/page` call; 0 disables trimming. */
  readonly maxPageBytes?: number;
  /** Maximum `contextHeaders.headers` entries kept in an opening `session/follow` snapshot. */
  readonly maxOpeningContextHeaders?: number;
  /** Recent turns in `turnOutline` that keep full prompt/response previews; older turns stay navigable with compact previews. */
  readonly maxFullTurnOutlineEntries?: number;
  /** Number of most recent non-live sessions that keep `subagentCatalog` in `session/list` summaries. */
  readonly listCatalogKeepRecent?: number;
  /** Short TTL cache (ms) for slimmed `session/list` responses; 0 disables caching. */
  readonly listCacheTtlMs?: number;
}

/** Resolved loader configuration. */
interface ResolvedConfig extends Config {
  readonly cacheRoot?: string;
  readonly indexPath?: string;
  readonly maxWindowEvents?: number;
  readonly maxWindowBytes?: number;
  readonly buildFramesOnOpen?: boolean;
  readonly maxAssistantStreamRecords: number;
  readonly openingMaxMessages: number;
  readonly maxOpeningBytes: number;
  readonly pageMaxMessages: number;
  readonly maxPageBytes: number;
  readonly maxOpeningContextHeaders: number;
  readonly maxFullTurnOutlineEntries: number;
  readonly listCatalogKeepRecent: number;
  readonly listCacheTtlMs: number;
  readonly activation: Activation;
}

interface SkillListRequestLike {
  readonly sessionId: SessionId;
}

interface SkillListResultLike {
  readonly skills: readonly {
    readonly name: string;
    readonly path?: string;
    readonly description: string;
    readonly whenToUse?: string;
    readonly modelInvocable: boolean;
  }[];
}

interface SkillCatalogLike {
  list(request: SkillListRequestLike, signal: AbortSignal): Promise<SkillListResultLike>;
}

interface SkillRegistryLike {
  list(options: { readonly cwd: string; readonly scope?: unknown }): Promise<
    readonly {
      readonly name: string;
      readonly path?: string;
      readonly description: string;
      readonly whenToUse?: string;
      readonly invocation: { readonly userInvocable: boolean; readonly modelInvocable: boolean };
    }[]
  >;
}

interface AgentPresetsLike {
  acquireScope(
    agentPreset: string | undefined,
  ): Promise<({ readonly key: unknown } & AsyncDisposable) | undefined>;
}

interface ProjectionCacheLike {
  cachedSnapshot(
    meta: unknown,
    keys?: readonly string[],
  ): { readonly asOfSeq: number; readonly values: Record<string, unknown> } | undefined;
}

interface CommandRuntimeLike {
  list(agentOrScope: unknown): readonly unknown[];
}

interface GatewayPeerLike {
  readonly disposed?: boolean;
  readonly principal?: { readonly kind?: string };
}

interface GatewayLike {
  invokeRpc(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    peer: GatewayPeerLike,
  ): Promise<unknown>;
}

/**
 * Mount the windowed history adapter and cold-session metadata fast paths.
 * @param ctx - host context.
 * @param config - cache location, decode bound, and activation policy.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved: ResolvedConfig = {
    cacheRoot: config.cacheRoot,
    indexPath: config.indexPath,
    maxWindowEvents: config.maxWindowEvents,
    maxWindowBytes: config.maxWindowBytes,
    buildFramesOnOpen: config.buildFramesOnOpen,
    maxAssistantStreamRecords: config.maxAssistantStreamRecords ?? 2_000,
    openingMaxMessages: config.openingMaxMessages ?? 500,
    maxOpeningBytes: config.maxOpeningBytes ?? 0,
    pageMaxMessages: config.pageMaxMessages ?? 120,
    maxPageBytes: config.maxPageBytes ?? 524_288,
    maxOpeningContextHeaders: config.maxOpeningContextHeaders ?? 8,
    maxFullTurnOutlineEntries: config.maxFullTurnOutlineEntries ?? 80,
    listCatalogKeepRecent: config.listCatalogKeepRecent ?? 20,
    listCacheTtlMs: config.listCacheTtlMs ?? 3_000,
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
      const originalEvents =
        typeof controller.events === "function" ? controller.events.bind(controller) : undefined;
      const originalProjections = controller.projections.bind(controller);
      const originalList =
        typeof controller.list === "function" ? controller.list.bind(controller) : undefined;

      let cachedList: { readonly at: number; readonly value: SessionListValue } | undefined;
      let inflightList: Promise<SessionListValue> | undefined;
      const invalidateList = (): void => {
        cachedList = undefined;
      };
      const unsubListEvents: (() => void)[] = [];
      for (const eventName of [
        "api-session/added",
        "api-session/removed",
        "api-session/status",
        "session/created",
        "session/disposed",
      ] as const) {
        try {
          unsubListEvents.push(branch.on(eventName as never, invalidateList));
        } catch {
          // Optional event name not declared in minimal test contexts.
        }
      }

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
          return fastPage(branch, window, resolved, request, signal, originalPage);
        },
      );
      const restoreEvents =
        originalEvents === undefined
          ? () => {}
          : replace(
              controller,
              "events",
              function (
                request: SessionPageRequest,
                signal: AbortSignal,
              ): Promise<SessionEventsPage> {
                return fastPage(branch, window, resolved, request, signal, originalEvents);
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
      const restoreList =
        originalList === undefined
          ? () => {}
          : replace(
              controller,
              "list",
              async function (
                request: SessionListRequest,
                signal: AbortSignal,
              ): Promise<SessionListValue> {
                signal.throwIfAborted();
                const now = Date.now();
                if (
                  resolved.listCacheTtlMs > 0 &&
                  cachedList !== undefined &&
                  now - cachedList.at < resolved.listCacheTtlMs
                ) {
                  return cachedList.value;
                }
                if (inflightList === undefined) {
                  const run = originalList(request, new AbortController().signal).then((raw) => {
                    const slimmed: SessionListValue = {
                      ...raw,
                      items: slimSessionListItems(raw.items, resolved.listCatalogKeepRecent),
                    };
                    if (resolved.listCacheTtlMs > 0) {
                      cachedList = { at: Date.now(), value: slimmed };
                    }
                    return slimmed;
                  });
                  inflightList = run.finally(() => {
                    if (inflightList === run) inflightList = undefined;
                  });
                }
                return await raceAbort(inflightList, signal);
              },
            );

      branch.effect(
        () => () => {
          for (const dispose of unsubListEvents) dispose();
          restoreFollow();
          restorePage();
          restoreEvents();
          restoreProjections();
          restoreList();
        },
        "session-optimize: restore history endpoints",
      );
    },
  );

  // Cold `skills/list` fast path: read `workingDirectory` and `agentPreset`
  // from indexed `stat()` + in-memory `sessionProjectionCache` instead of
  // running a full-log `sessionQuery.observeSession()` on every session open.
  ctx.inject(
    ["sessionSkillCatalog" as never, "sessionPersistence", "sessions", "workingDirectory" as never],
    (branch: Context) => {
      const catalog = branch.get("sessionSkillCatalog" as never) as SkillCatalogLike | undefined;
      if (catalog === undefined || typeof catalog.list !== "function") return;
      const target = unwrapTarget(catalog);
      const originalList = catalog.list.bind(catalog);
      const restore = replaceMethod(
        target,
        "list",
        async function (
          request: SkillListRequestLike,
          signal: AbortSignal,
        ): Promise<SkillListResultLike> {
          const fast = await fastColdSkillList(branch, request.sessionId, signal);
          if (fast !== undefined) return fast;
          return originalList(request, signal);
        },
      );
      branch.effect(() => restore, "session-optimize: restore cold skills.list");
    },
  );

  // Cold `commands/list` fast path: when `activation === "on-prompt"`, serve
  // `commands/list` for cold owner sessions from the standing preset scope
  // instead of letting Typert Gateway's `agent` lookup call `resolveAgent()`
  // (which decodes the entire log AND resumes the Agent immediately on open).
  if (resolved.activation === "on-prompt") {
    ctx.inject(
      ["typertGateway" as never, "commands" as never, "agents" as never, "sessionPersistence"],
      (branch: Context) => {
        const gateway = branch.get("typertGateway" as never) as GatewayLike | undefined;
        if (gateway === undefined || typeof gateway.invokeRpc !== "function") return;
        const target = unwrapTarget(gateway);
        const originalInvokeRpc = target.invokeRpc.bind(gateway);
        const restore = replaceMethod(
          target,
          "invokeRpc",
          async function (
            endpoint: string,
            payload: unknown,
            signal: AbortSignal,
            peer: GatewayPeerLike,
          ): Promise<unknown> {
            if (endpoint === "commands/list") {
              const fast = await fastColdCommandsList(branch, payload, signal, peer);
              if (fast !== undefined) return fast;
            }
            return originalInvokeRpc(endpoint, payload, signal, peer);
          },
        );
        branch.effect(() => restore, "session-optimize: restore cold commands.list");
      },
    );
  }
}

async function fastColdSkillList(
  ctx: Context,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<SkillListResultLike | undefined> {
  if (ctx.sessions.get(sessionId) !== undefined) return undefined;
  const agents = ctx.get("agents" as never) as { get(id: SessionId): unknown } | undefined;
  if (agents?.get(sessionId) !== undefined) return undefined;
  const persistence = ctx.get("sessionPersistence");
  const cache = ctx.get("sessionProjectionCache" as never) as ProjectionCacheLike | undefined;
  const skillRegistry = ctx.get("skills" as never) as SkillRegistryLike | undefined;
  const workingDirectory = ctx.get("workingDirectory" as never) as
    | { defaultDirectory: string }
    | undefined;
  if (
    persistence === undefined ||
    cache === undefined ||
    skillRegistry === undefined ||
    workingDirectory === undefined
  ) {
    return undefined;
  }
  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  const cached = cache.cachedSnapshot(snapshot.header, ["workingDirectory", "agentPreset"]);
  if (cached === undefined) return undefined;

  const cwd =
    (typeof cached.values.workingDirectory === "string"
      ? cached.values.workingDirectory
      : undefined) ??
    snapshot.header.cwd ??
    workingDirectory.defaultDirectory;
  const agentPreset =
    typeof cached.values.agentPreset === "string" ? cached.values.agentPreset : undefined;

  const presets = ctx.get("agentPresets" as never) as AgentPresetsLike | undefined;
  let lease: ({ readonly key: unknown } & AsyncDisposable) | undefined;
  if (presets !== undefined) {
    try {
      lease = await presets.acquireScope(agentPreset);
    } catch {
      lease = undefined;
    }
  }
  try {
    const listed = await skillRegistry.list({ cwd, scope: lease?.key });
    return {
      skills: listed
        .filter((skill) => skill.invocation.userInvocable)
        .map((skill) => ({
          name: skill.name,
          ...(skill.path === undefined ? {} : { path: skill.path }),
          description: skill.description,
          ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
          modelInvocable: skill.invocation.modelInvocable,
        })),
    };
  } catch {
    return undefined;
  } finally {
    if (lease !== undefined) await lease[Symbol.asyncDispose]();
  }
}

async function fastColdCommandsList(
  ctx: Context,
  payload: unknown,
  signal: AbortSignal,
  peer: GatewayPeerLike,
): Promise<{ readonly ok: true; readonly value: readonly unknown[] } | undefined> {
  if (peer?.disposed === true || peer?.principal?.kind !== "owner") return undefined;
  if (typeof payload !== "object" || payload === null || !("args" in payload)) return undefined;
  const args = (payload as { args?: unknown }).args;
  if (typeof args !== "object" || args === null || !("agentId" in args)) return undefined;
  const agentId = (args as { agentId?: unknown }).agentId;
  if (typeof agentId !== "string" || agentId.length === 0) return undefined;
  if (Reflect.ownKeys(args).length !== 1) return undefined;

  const sessionId = agentId as SessionId;
  const agents = ctx.get("agents" as never) as { get(id: SessionId): unknown } | undefined;
  if (agents?.get(sessionId) !== undefined) return undefined;
  const commands = ctx.get("commands" as never) as CommandRuntimeLike | undefined;
  const persistence = ctx.get("sessionPersistence");
  if (commands === undefined || persistence === undefined) return undefined;

  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  signal.throwIfAborted();

  const cache = ctx.get("sessionProjectionCache" as never) as ProjectionCacheLike | undefined;
  const cached = cache?.cachedSnapshot(snapshot.header, ["agentPreset"]);
  const agentPreset =
    typeof cached?.values.agentPreset === "string" ? cached.values.agentPreset : undefined;

  const presets = ctx.get("agentPresets" as never) as AgentPresetsLike | undefined;
  let lease: ({ readonly key: unknown } & AsyncDisposable) | undefined;
  if (presets !== undefined) {
    try {
      lease = await presets.acquireScope(agentPreset);
    } catch {
      lease = undefined;
    }
  }
  try {
    const value = commands.list(lease?.key);
    return { ok: true, value };
  } catch {
    return undefined;
  } finally {
    if (lease !== undefined) await lease[Symbol.asyncDispose]();
  }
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
    rawOpening === undefined
      ? undefined
      : trimOpening(
          {
            ...rawOpening,
            records: slimWireRecords(rawOpening.records),
            projections: slimOpeningProjections(rawOpening.projections, config),
          },
          config.maxOpeningBytes,
        );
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
        // Keep the opted-in `assistantStream` baseline present (without the
        // giant active attempt) so the client transport never rejects a missing
        // baseline while still skipping serialization of a giant live stream.
        snapshot = {
          ...snapshot,
          assistantStream: { revision: baseline.revision },
        };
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
  config: ResolvedConfig,
  request: SessionPageRequest,
  signal: AbortSignal,
  original: (request: SessionPageRequest, signal: AbortSignal) => Promise<SessionEventsPage>,
): Promise<SessionEventsPage> {
  const id = ordinarySessionId(request);
  if (id === undefined) {
    const raw = await original(request, signal);
    const slimmed = slimWireRecords(raw.records);
    const trimmed = trimRecordsToBudget(slimmed, raw.hasMore, config.maxPageBytes);
    return { ...raw, records: trimmed.records, hasMore: trimmed.hasMore };
  }
  const cappedMaxMessages =
    config.pageMaxMessages > 0
      ? Math.min(request.maxMessages ?? config.pageMaxMessages, config.pageMaxMessages)
      : request.maxMessages;
  const cappedTurnWindow =
    request.turnWindow === undefined || cappedMaxMessages === undefined
      ? request.turnWindow
      : {
          minMessages: Math.min(request.turnWindow.minMessages, cappedMaxMessages),
          minTurns: request.turnWindow.minTurns,
        };
  const live = ctx.sessions.get(id);
  const page =
    live !== undefined
      ? livePage(ctx, live, {
          maxMessages: cappedMaxMessages,
          turnWindow: cappedTurnWindow,
          beforeSeq: request.beforeSeq,
          throughSeq: request.throughSeq,
        })
      : await window.page(
          {
            sessionId: id,
            maxMessages: cappedMaxMessages,
            turnWindow: cappedTurnWindow,
            beforeSeq: request.beforeSeq,
            throughSeq: request.throughSeq,
            needProjections: false,
          },
          signal,
        );
  if (page === undefined) {
    const raw = await original(
      {
        ...request,
        ...(cappedMaxMessages === undefined ? {} : { maxMessages: cappedMaxMessages }),
        ...(cappedTurnWindow === undefined ? {} : { turnWindow: cappedTurnWindow }),
      },
      signal,
    );
    const slimmed = slimWireRecords(raw.records);
    const trimmed = trimRecordsToBudget(slimmed, raw.hasMore, config.maxPageBytes);
    return { ...raw, records: trimmed.records, hasMore: trimmed.hasMore };
  }
  const slimmed = slimWireRecords(page.records);
  const trimmed = trimRecordsToBudget(slimmed, page.hasMore, config.maxPageBytes);
  return {
    cursor: page.cursor,
    records: trimmed.records,
    hasMore: trimmed.hasMore,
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
      projections,
    };
  }
  const cursor = SessionSeq(end - 1);
  const through =
    request.throughSeq === undefined ? cursor : SessionSeq(Math.min(request.throughSeq, cursor));
  if (through < 0) return { cursor: -1, records: [], hasMore: false, projections };
  const upperEnd = Math.min(through + 1, request.beforeSeq ?? through + 1);
  let from = Math.max(0, upperEnd - 4096);
  for (;;) {
    const events = session.snapshotEvents(SessionLogOffset(from), SessionLogOffset(upperEnd));
    const page = paginateSuffix(
      events,
      from,
      request.beforeSeq,
      request.maxMessages ?? 50,
      through,
      request.turnWindow,
    );
    if (page !== undefined) {
      return {
        cursor,
        records: pageRecords(page.events),
        hasMore: page.hasMore,
        projections,
      };
    }
    if (from === 0) return undefined;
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

/** Non-sidebar projection keys that bloat `POST /api/session/list` without serving list UI. */
const LIST_OMIT_PROJECTION_KEYS = new Set([
  "better-goal-history",
  "costUsage",
  "forgeChangeRequests",
  "contextHeaders",
  "contextTimeline",
  "contextActivity",
  "turnOutline",
  "modelSelection",
  "tokenUsage",
  "goal",
  "agentTeam",
]);

/**
 * Strip dead wire bloat from durable history records without mutating in-memory
 * session events: `assistant/message.data.stream` (token-by-token chunk timings)
 * accounts for 50-74% of history page bytes and is never read by the client on
 * settled messages (live streaming reads `assistantStream.activeAttempt.stream`).
 */
export function slimWireRecords(
  records: readonly SessionHistoryRecord[],
): readonly SessionHistoryRecord[] {
  let changed = false;
  const out = records.map((record) => {
    if (record.type !== "event") return record;
    const event = record.event as unknown as {
      readonly type?: string;
      readonly data?: Record<string, unknown>;
    };
    if (event.type !== "assistant/message") return record;
    const data = event.data;
    if (data === undefined || !("stream" in data) || data.stream === undefined) return record;
    changed = true;
    const { stream: _omitted, ...restData } = data;
    return {
      ...record,
      event: {
        ...record.event,
        data: restData,
      },
    } as SessionHistoryRecord;
  });
  return changed ? out : records;
}

/**
 * Bound the two largest projections on `session/follow` opening snapshots while
 * keeping every client view functional:
 * - `contextHeaders.headers`: keep the most recent N headers (default 8 vs 50).
 * - `turnOutline`: keep full previews for the newest N turns (default 80) and
 *   compact previews for older turns while preserving every `{ turn, seq }`
 *   anchor so the entire Turn Rail remains navigable.
 */
export function slimOpeningProjections(
  projections: SessionProjectionBaseline,
  options: {
    readonly maxOpeningContextHeaders?: number;
    readonly maxFullTurnOutlineEntries?: number;
  },
): SessionProjectionBaseline {
  const maxHeaders = options.maxOpeningContextHeaders ?? 8;
  const maxFullTurns = options.maxFullTurnOutlineEntries ?? 80;
  const values = projections.values as Record<string, unknown> | undefined;
  if (values === undefined || values === null) return projections;
  let nextValues: Record<string, unknown> | undefined;

  const rawHeaders = values.contextHeaders as { readonly headers?: readonly unknown[] } | undefined;
  if (
    maxHeaders > 0 &&
    rawHeaders !== undefined &&
    Array.isArray(rawHeaders.headers) &&
    rawHeaders.headers.length > maxHeaders
  ) {
    nextValues = nextValues ?? { ...values };
    nextValues.contextHeaders = {
      ...rawHeaders,
      headers: rawHeaders.headers.slice(-maxHeaders),
    };
  }

  const rawOutline = values.turnOutline;
  if (maxFullTurns > 0 && Array.isArray(rawOutline) && rawOutline.length > maxFullTurns) {
    const cutoff = rawOutline.length - maxFullTurns;
    let compacted = false;
    const slimOutline = rawOutline.map((entry, idx) => {
      if (idx >= cutoff || typeof entry !== "object" || entry === null) return entry;
      const item = entry as {
        readonly turn?: unknown;
        readonly seq?: unknown;
        readonly prompt?: unknown;
        readonly response?: unknown;
      };
      const prompt =
        typeof item.prompt === "string" ? compactPreview(item.prompt, 48) : item.prompt;
      const response =
        typeof item.response === "string" ? compactPreview(item.response, 48) : item.response;
      if (prompt === item.prompt && response === item.response) return entry;
      compacted = true;
      return { ...item, prompt, response };
    });
    if (compacted) {
      nextValues = nextValues ?? { ...values };
      nextValues.turnOutline = slimOutline;
    }
  }

  return nextValues === undefined
    ? projections
    : { ...projections, values: nextValues as SessionProjectionBaseline["values"] };
}

function compactPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Slim `POST /api/session/list` summaries by omitting non-sidebar projection
 * columns and keeping `subagentCatalog` only on live sessions plus the N most
 * recent sessions (older sessions still fetch their catalog on open/hover).
 */
export function slimSessionListItems(
  items: readonly SessionSummary[],
  keepRecentCatalogs: number,
): SessionSummary[] {
  return items.map((item, index) => {
    const projections = item.projections;
    if (projections === undefined) return item;
    const values = projections.values as Record<string, unknown> | undefined;
    if (values === undefined) return item;
    const keepCatalog = item.running || item.agentAvailable || index < keepRecentCatalogs;
    let changed = false;
    const nextValues: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values)) {
      if (LIST_OMIT_PROJECTION_KEYS.has(key)) {
        changed = true;
        continue;
      }
      if (key === "subagentCatalog" && !keepCatalog) {
        changed = true;
        continue;
      }
      nextValues[key] = value;
    }
    if (!changed) return item;
    if (Object.keys(nextValues).length === 0) {
      const { projections: _omitted, ...rest } = item;
      return rest as SessionSummary;
    }
    return {
      ...item,
      projections: {
        ...projections,
        values: nextValues as SessionSummary["projections"] extends { values: infer V } ? V : never,
      },
    };
  });
}

/**
 * Trim the oldest records from a contiguous suffix until its serialized bytes
 * fit `maxBytes`. Prefers a `turn/start` or `user/message` boundary, and when
 * the single newest turn alone exceeds `maxBytes`, falls back to the earliest
 * clean message/tool boundary rather than bailing out and returning an uncapped
 * multi-megabyte page.
 */
export function trimRecordsToBudget(
  records: readonly SessionHistoryRecord[],
  hasMore: boolean,
  maxBytes: number,
): { readonly records: readonly SessionHistoryRecord[]; readonly hasMore: boolean } {
  if (maxBytes <= 0 || records.length <= 1) return { records, hasMore };
  const sizes = records.map((record) => JSON.stringify(record).length);
  let total = 0;
  for (const size of sizes) total += size;
  if (total <= maxBytes) return { records, hasMore };

  let rawStart = 0;
  while (rawStart < records.length - 1 && total > maxBytes) {
    total -= sizes[rawStart] ?? 0;
    rawStart += 1;
  }

  // First preference: align forward to a clean turn or user-message boundary.
  let turnStart = rawStart;
  while (turnStart < records.length - 1) {
    const next = records[turnStart];
    const type = next?.type === "event" ? next.event.type : undefined;
    if (type === "turn/start" || type === "user/message") break;
    turnStart += 1;
  }
  if (turnStart > 0 && turnStart < records.length - 1) {
    return { records: records.slice(turnStart), hasMore: true };
  }

  // Fallback when a single newest turn exceeds maxBytes: align to the earliest
  // clean message/result step at or after rawStart so the budget is still obeyed.
  let stepStart = rawStart;
  while (stepStart < records.length - 1) {
    const next = records[stepStart];
    const type = next?.type === "event" ? next.event.type : undefined;
    if (
      type === "turn/start" ||
      type === "user/message" ||
      type === "assistant/message" ||
      type === "tool/result"
    ) {
      break;
    }
    stepStart += 1;
  }
  const cut = stepStart > 0 && stepStart < records.length ? stepStart : rawStart;
  if (cut <= 0 || cut >= records.length) return { records, hasMore };
  return { records: records.slice(cut), hasMore: true };
}

/**
 * Trim the oldest complete boundary from an opening page until its serialized
 * records fit the byte budget. The page stays a contiguous suffix, so the
 * client can page backwards cleanly.
 * @param opening - full opening page.
 * @param maxBytes - serialized records budget; 0 disables trimming.
 * @returns the trimmed opening.
 */
function trimOpening(opening: WindowOpening, maxBytes: number): WindowOpening {
  const trimmed = trimRecordsToBudget(opening.records, opening.hasMore, maxBytes);
  if (trimmed.records === opening.records && trimmed.hasMore === opening.hasMore) return opening;
  return {
    ...opening,
    records: trimmed.records,
    hasMore: trimmed.hasMore,
  };
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function ordinarySessionId(
  request: SessionFollowRequest | SessionPageRequest,
): SessionId | undefined {
  return request.address.kind === "session" ? request.address.sessionId : undefined;
}

function unwrapTarget<T extends object>(value: T): T {
  let current: unknown = value;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof current !== "object" || current === null) break;
    const inner = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL];
    if (inner === undefined || inner === current) break;
    current = inner;
  }
  return current as T;
}

function replace<K extends "follow" | "page" | "events" | "projections" | "list">(
  target: SessionController,
  method: K,
  value: SessionController[K],
): () => void {
  return replaceMethod(unwrapTarget(target), method, value);
}

function replaceMethod<T extends object, K extends keyof T>(
  target: T,
  method: K,
  value: T[K],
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
