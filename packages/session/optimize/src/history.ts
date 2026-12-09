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
} from "@deepseek-ai/dsh-api-session-controller";
import { SessionLogOffset, SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session, SessionId, SessionSeqCursor } from "@deepseek-ai/dsh-session";
import type { SessionAssistantStreamsListener } from "@deepseek-ai/dsh-api-session-controller/src/history/assistant-stream.ts";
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
const MAX_UNWRAP_DEPTH = 8;

/** When a fast opening attaches the Agent behind the Session. */
export type Activation = "eager" | "on-prompt";

/**
 * Default projection keys retained on each `session/list` summary row when
 * `lazySessionList` is enabled.
 *
 * Covers DSH core list consumers (`title`, `sessionListMetadata`,
 * `subagentCatalog`, `subagent`, `agentPreset`, `tokenUsage`),
 * `dsh-better-sidebar` / `dsh-context` (`agentTeam`, `subagentTiming`,
 * `tokenUsage`), and `dsh-kagari` (`turnOutline`). Per-session projections
 * such as `goal`, `better-goal-history`, `plan`, `todos`, `inbox`,
 * `permissions`, and `forgeChangeRequests` are omitted from list rows and
 * loaded on demand when a Session is opened via `follow` or `projections`.
 */
export const DEFAULT_LIST_PROJECTION_KEYS: readonly string[] = Object.freeze([
  "title",
  "sessionListMetadata",
  "subagentCatalog",
  "subagent",
  "agentPreset",
  "tokenUsage",
  "agentTeam",
  "subagentTiming",
  "turnOutline",
]);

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
  /** Prune non-whitelisted projection keys from `session/list` summary rows; defaults to `true`. */
  readonly lazySessionList?: boolean;
  /** Projection keys kept on `session/list` summary rows when `lazySessionList` is enabled. */
  readonly listProjectionKeys?: readonly string[];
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
  readonly activation: Activation;
  readonly lazySessionList: boolean;
  readonly listProjectionKeysSet: ReadonlySet<string>;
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
  openWireStream?(
    endpoint: string,
    payload: unknown,
    uplink: AsyncIterable<unknown>,
    peer: GatewayPeerLike,
    signal: AbortSignal,
    control: AbortController,
    uplinkWindow?: unknown,
  ): Promise<AsyncIterable<unknown>>;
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
    activation: config.activation ?? "on-prompt",
    lazySessionList: config.lazySessionList ?? true,
    listProjectionKeys: config.listProjectionKeys,
    listProjectionKeysSet: new Set(config.listProjectionKeys ?? DEFAULT_LIST_PROJECTION_KEYS),
  };

  ctx.inject(
    ["sessionController", "sessionPersistence", "sessionProjections", "sessions"],
    (branch: Context) => {
      const controller = branch.sessionController as SessionController;
      const window = new HistoryWindow(branch, resolved);
      const streams = resolveControllerStreamsListener(controller);

      const originalFollow = controller.follow.bind(controller);
      const originalPage = controller.page.bind(controller);
      const originalEvents =
        typeof controller.events === "function" ? controller.events.bind(controller) : undefined;
      const originalProjections = controller.projections.bind(controller);
      const originalList =
        typeof controller.list === "function" ? controller.list.bind(controller) : undefined;
      interface InflightList {
        promise: Promise<SessionListValue>;
        readonly controller: AbortController;
        waiters: number;
      }
      const inflightLists = new Map<string, InflightList>();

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
                return fastPage(branch, window, request, signal, originalEvents);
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
      // Coalesce simultaneous in-flight `session/list` calls with identical request
      // parameters (zero TTL caching), aborting the underlying call once every
      // waiter cancels. When `lazySessionList` is enabled (default), prune each
      // summary row's `projections.values` down to the configured whitelist
      // without mutating the source payload or touching single-session reads.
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
                const key = stableSerialize(request);
                let entry = inflightLists.get(key);
                if (entry === undefined) {
                  const ac = new AbortController();
                  const current: InflightList = {
                    promise: undefined as unknown as Promise<SessionListValue>,
                    controller: ac,
                    waiters: 0,
                  };
                  const pending = originalList(request, ac.signal)
                    .then((value) =>
                      resolved.lazySessionList
                        ? pruneSessionList(value, resolved.listProjectionKeysSet)
                        : value,
                    )
                    .finally(() => {
                      if (inflightLists.get(key) === current) inflightLists.delete(key);
                    });
                  // Prevent unhandled rejections if every waiter aborts before `run` rejects.
                  void pending.catch(() => {});
                  current.promise = pending;
                  entry = current;
                  inflightLists.set(key, entry);
                }
                entry.waiters += 1;
                let released = false;
                const release = (aborted: boolean): void => {
                  if (released) return;
                  released = true;
                  entry.waiters -= 1;
                  if (aborted && entry.waiters === 0) {
                    if (inflightLists.get(key) === entry) inflightLists.delete(key);
                    entry.controller.abort(signal.reason);
                  }
                };
                try {
                  return await raceAbort(entry.promise, signal);
                } finally {
                  release(signal.aborted);
                }
              },
            );

      branch.effect(
        () => () => {
          restoreFollow();
          restorePage();
          restoreEvents();
          restoreProjections();
          restoreList();
          window.dispose();
        },
        "session-optimize: restore history endpoints",
      );
    },
  );

  // Cold `skills/list` fast path: read `workingDirectory` and `agentPreset`
  // from indexed `stat()` + `sessionProjectionCache` (or windowed checkpoint)
  // instead of running a full-log `sessionQuery.observeSession()` on every session open.
  ctx.inject(
    ["sessionSkillCatalog" as never, "sessionPersistence", "sessions", "workingDirectory" as never],
    (branch: Context) => {
      const catalog = branch.get("sessionSkillCatalog" as never) as SkillCatalogLike | undefined;
      if (catalog === undefined || typeof catalog.list !== "function") return;
      const window = new HistoryWindow(branch, resolved);
      const target = unwrapTarget(catalog);
      const originalList = catalog.list.bind(catalog);
      const restore = replaceMethod(
        target,
        "list",
        async function (
          request: SkillListRequestLike,
          signal: AbortSignal,
        ): Promise<SkillListResultLike> {
          const fast = await fastColdSkillList(branch, window, request.sessionId, signal);
          if (fast !== undefined) return fast;
          return originalList(request, signal);
        },
      );
      branch.effect(
        () => () => {
          restore();
          window.dispose();
        },
        "session-optimize: restore cold skills.list",
      );
    },
  );

  // Cold `commands/list`, `goals/get`, and `forgePanel/follow` fast paths:
  // when `activation === "on-prompt"`, serve read-only open-time RPCs/streams
  // for cold owner sessions without letting Typert Gateway's `agent`/`session`
  // lookup call `resolveAgent()` (which decodes the entire 90 MB log AND resumes
  // the Agent immediately on every sidebar click).
  if (resolved.activation === "on-prompt") {
    ctx.inject(
      ["typertGateway" as never, "agents" as never, "sessionPersistence", "sessions"],
      (branch: Context) => {
        const gateway = branch.get("typertGateway" as never) as GatewayLike | undefined;
        if (gateway === undefined || typeof gateway.invokeRpc !== "function") return;
        const window = new HistoryWindow(branch, resolved);
        const target = unwrapTarget(gateway);
        const originalInvokeRpc = target.invokeRpc.bind(gateway);
        const restoreRpc = replaceMethod(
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
            } else if (endpoint === "goals/get") {
              const fast = await fastColdGoalsGet(branch, window, payload, signal, peer);
              if (fast !== undefined) return fast;
            }
            return originalInvokeRpc(endpoint, payload, signal, peer);
          },
        );
        const restoreStream =
          typeof target.openWireStream !== "function"
            ? () => {}
            : (() => {
                const originalOpenWireStream = target.openWireStream.bind(gateway);
                return replaceMethod(
                  target,
                  "openWireStream",
                  async function (
                    endpoint: string,
                    payload: unknown,
                    uplink: AsyncIterable<unknown>,
                    peer: GatewayPeerLike,
                    signal: AbortSignal,
                    control: AbortController,
                    uplinkWindow?: unknown,
                  ): Promise<AsyncIterable<unknown>> {
                    if (endpoint === "forgePanel/follow") {
                      const deferred = await deferColdForgePanelFollow(
                        branch,
                        payload,
                        uplink,
                        peer,
                        signal,
                        control,
                        uplinkWindow,
                        originalOpenWireStream,
                      );
                      if (deferred !== undefined) return deferred;
                    }
                    return originalOpenWireStream(
                      endpoint,
                      payload,
                      uplink,
                      peer,
                      signal,
                      control,
                      uplinkWindow,
                    );
                  },
                );
              })();
        branch.effect(
          () => () => {
            restoreRpc();
            restoreStream();
            window.dispose();
          },
          "session-optimize: restore cold gateway RPCs and streams",
        );
      },
    );
  }
}

async function fastColdSkillList(
  ctx: Context,
  window: HistoryWindow,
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
  if (persistence === undefined || skillRegistry === undefined || workingDirectory === undefined) {
    return undefined;
  }
  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  const cached =
    cache?.cachedSnapshot(snapshot.header, ["workingDirectory", "agentPreset"]) ??
    (await window.projections(sessionId, signal));
  if (cached === undefined) return undefined;

  const cwd =
    (typeof cached.values.workingDirectory === "string"
      ? cached.values.workingDirectory
      : undefined) ??
    snapshot.header.cwd ??
    workingDirectory.defaultDirectory;
  const agentPreset =
    (typeof cached.values.agentPreset === "string" ? cached.values.agentPreset : undefined) ??
    (typeof snapshot.header.agentPreset === "string" ? snapshot.header.agentPreset : undefined);

  const presets = ctx.get("agentPresets" as never) as AgentPresetsLike | undefined;
  let lease: ({ readonly key: unknown } & AsyncDisposable) | undefined;
  if (presets !== undefined) {
    try {
      lease = await presets.acquireScope(agentPreset);
    } catch {
      return undefined;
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

function extractOwnerSingleStringArg(
  payload: unknown,
  peer: GatewayPeerLike,
  field: "agentId" | "sessionId",
): SessionId | undefined {
  if (peer?.disposed === true || peer?.principal?.kind !== "owner") return undefined;
  if (typeof payload !== "object" || payload === null || !("args" in payload)) return undefined;
  const args = (payload as { args?: unknown }).args;
  if (typeof args !== "object" || args === null || !(field in args)) return undefined;
  const value = (args as Record<string, unknown>)[field];
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (Reflect.ownKeys(args).length !== 1) return undefined;
  return value as SessionId;
}

function extractOwnerAgentId(payload: unknown, peer: GatewayPeerLike): SessionId | undefined {
  return extractOwnerSingleStringArg(payload, peer, "agentId");
}

async function deferColdForgePanelFollow(
  ctx: Context,
  payload: unknown,
  uplink: AsyncIterable<unknown>,
  peer: GatewayPeerLike,
  signal: AbortSignal,
  control: AbortController,
  uplinkWindow: unknown,
  originalOpenWireStream: NonNullable<GatewayLike["openWireStream"]>,
): Promise<AsyncIterable<unknown> | undefined> {
  const sessionId = extractOwnerSingleStringArg(payload, peer, "sessionId");
  if (sessionId === undefined) return undefined;
  if (ctx.sessions.get(sessionId) !== undefined) return undefined;
  const agents = ctx.get("agents" as never) as { get(id: SessionId): unknown } | undefined;
  if (agents?.get(sessionId) !== undefined) return undefined;
  if (ctx.get("forgePanel" as never) === undefined) return undefined;
  const persistence = ctx.get("sessionPersistence");
  if (persistence === undefined) return undefined;

  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  signal.throwIfAborted();
  // Re-check after await in case the Session activated concurrently.
  if (ctx.sessions.get(sessionId) !== undefined) return undefined;

  const cache = ctx.get("sessionProjectionCache" as never) as ProjectionCacheLike | undefined;
  const cached = cache?.cachedSnapshot(snapshot.header, [
    "workingDirectory",
    "forgeChangeRequests",
  ]);
  const workingDirectory = ctx.get("workingDirectory" as never) as
    | { defaultDirectory: string }
    | undefined;
  const directory =
    (typeof cached?.values.workingDirectory === "string"
      ? cached.values.workingDirectory
      : undefined) ??
    snapshot.header.cwd ??
    workingDirectory?.defaultDirectory ??
    process.cwd();
  const rawChangeRequests = Array.isArray(cached?.values.forgeChangeRequests)
    ? (cached.values.forgeChangeRequests as readonly Record<string, unknown>[])
    : [];

  const coldInitialState = {
    directory,
    checkout: { state: "pending" as const },
    repository: null,
    readiness: null,
    changeRequests: rawChangeRequests.map((entry) => ({ ...entry, snapshot: null })),
    worktree: {
      editable: false,
      blocker: null,
      request: null,
      created: null,
      creation: null,
      failure: null,
      missing: null,
      restoration: null,
      waiting: null,
    },
    local: null,
  };

  return (async function* (): AsyncIterable<unknown> {
    yield coldInitialState;
    if (signal.aborted) return;

    // Wait quietly until either the follower disconnects or the Session
    // activates (`session/created`), then hand off seamlessly to the live
    // ForgePanel stream without ever activating cold history Sessions.
    let wake: (() => void) | undefined;
    const onWake = () => {
      wake?.();
    };
    const offCreated = ctx.on("session/created", (created: Session) => {
      if (created.id === sessionId) onWake();
    });
    signal.addEventListener("abort", onWake, { once: true });
    try {
      while (!signal.aborted && ctx.sessions.get(sessionId) === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    } finally {
      offCreated();
      signal.removeEventListener("abort", onWake);
    }

    if (signal.aborted) return;
    const liveStream = await originalOpenWireStream(
      "forgePanel/follow",
      payload,
      uplink,
      peer,
      signal,
      control,
      uplinkWindow,
    );
    yield* liveStream;
  })();
}

interface GoalProjectionLike {
  readonly goal: Record<string, unknown>;
  readonly roundsStarted: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

function isGoalProjection(value: unknown): value is GoalProjectionLike {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.goal === "object" &&
    record.goal !== null &&
    typeof record.roundsStarted === "number" &&
    typeof record.createdAt === "number" &&
    typeof record.updatedAt === "number"
  );
}

async function fastColdGoalsGet(
  ctx: Context,
  window: HistoryWindow,
  payload: unknown,
  signal: AbortSignal,
  peer: GatewayPeerLike,
): Promise<{ readonly ok: true; readonly value: unknown } | undefined> {
  const sessionId = extractOwnerAgentId(payload, peer);
  if (sessionId === undefined) return undefined;
  if (ctx.sessions?.get(sessionId) !== undefined) return undefined;
  const agents = ctx.get("agents" as never) as { get(id: SessionId): unknown } | undefined;
  if (agents?.get(sessionId) !== undefined) return undefined;
  if (ctx.get("goals" as never) === undefined) return undefined;
  const persistence = ctx.get("sessionPersistence");
  if (persistence === undefined) return undefined;

  const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
  if (snapshot === undefined) return undefined;
  signal.throwIfAborted();

  const cache = ctx.get("sessionProjectionCache" as never) as ProjectionCacheLike | undefined;
  let values: Record<string, unknown> | undefined = cache?.cachedSnapshot(snapshot.header, [
    "goal",
  ])?.values;
  if (values === undefined || !("goal" in values)) {
    const projected = await window.projections(sessionId, signal);
    values = projected?.values as Record<string, unknown> | undefined;
  }
  if (values === undefined || !("goal" in values)) return undefined;

  const current = values.goal;
  if (current === null) return { ok: true, value: undefined };
  if (!isGoalProjection(current)) return undefined;
  // A cold (non-live) Session never holds process-local continuation authority:
  // both native `dsh-goal` and `dsh-better-goal` initialize runtime activation to `"disarmed"`.
  return {
    ok: true,
    value: {
      ...current.goal,
      roundsStarted: current.roundsStarted,
      createdAt: current.createdAt,
      updatedAt: current.updatedAt,
      activation: "disarmed",
    },
  };
}

async function fastColdCommandsList(
  ctx: Context,
  payload: unknown,
  signal: AbortSignal,
  peer: GatewayPeerLike,
): Promise<{ readonly ok: true; readonly value: readonly unknown[] } | undefined> {
  const sessionId = extractOwnerAgentId(payload, peer);
  if (sessionId === undefined) return undefined;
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
    (typeof cached?.values.agentPreset === "string" ? cached.values.agentPreset : undefined) ??
    (typeof snapshot.header.agentPreset === "string" ? snapshot.header.agentPreset : undefined);

  const presets = ctx.get("agentPresets" as never) as AgentPresetsLike | undefined;
  let lease: ({ readonly key: unknown } & AsyncDisposable) | undefined;
  if (presets !== undefined) {
    try {
      lease = await presets.acquireScope(agentPreset);
    } catch {
      return undefined;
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
  streams: Pick<SessionAssistantStreamsListener, "bind"> | undefined,
  config: ResolvedConfig,
  request: SessionFollowRequest,
  signal: AbortSignal,
  original: (
    request: SessionFollowRequest,
    signal: AbortSignal,
  ) => AsyncIterable<SessionFollowFrame>,
): AsyncIterable<SessionFollowFrame> {
  const id = ordinarySessionId(request);
  if (id === undefined || (request.assistantStream === true && streams === undefined)) {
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
  const assistant =
    request.assistantStream === true && streams !== undefined
      ? streams.bind(id, signal, queue)
      : undefined;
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
  const logCursor: SessionSeqCursor = end === 0 ? -1 : SessionSeq(end - 1);
  const requestedThrough = request.throughSeq;
  if (requestedThrough !== undefined) {
    if (
      !Number.isSafeInteger(requestedThrough) ||
      requestedThrough < -1 ||
      Object.is(requestedThrough, -0) ||
      requestedThrough > logCursor
    ) {
      return undefined;
    }
  }
  const through: SessionSeqCursor =
    requestedThrough === undefined
      ? logCursor
      : requestedThrough === -1
        ? -1
        : SessionSeq(requestedThrough);
  if (through === -1) return { cursor: -1, records: [], hasMore: false, projections };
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
        cursor: through,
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

/**
 * Trim the oldest complete boundary from an opening page until its serialized
 * records fit the byte budget. The page stays a contiguous suffix aligned to a
 * turn/message boundary, so the client can page backwards cleanly.
 * @param opening - full opening page.
 * @param maxBytes - serialized records budget; 0 disables trimming.
 * @returns the trimmed opening.
 */
function trimOpening(opening: WindowOpening, maxBytes: number): WindowOpening {
  if (maxBytes <= 0 || opening.records.length <= 1) return opening;
  const sizes = opening.records.map((record) => JSON.stringify(record).length);
  let total = 0;
  for (const size of sizes) total += size;
  if (total <= maxBytes) return opening;

  let start = 0;
  while (start < opening.records.length - 1 && total > maxBytes) {
    total -= sizes[start] ?? 0;
    start += 1;
  }
  // Advance past the cut to the next clean turn/user-message boundary if one
  // exists before the final record.
  while (start < opening.records.length - 1) {
    const next = opening.records[start];
    const type = next?.type === "event" ? next.event.type : undefined;
    if (type === "turn/start" || type === "user/message") break;
    start += 1;
  }
  if (start === 0 || start >= opening.records.length - 1) return opening;
  return {
    ...opening,
    records: opening.records.slice(start),
    hasMore: true,
  };
}

function resolveControllerStreamsListener(
  controller: SessionController,
): Pick<SessionAssistantStreamsListener, "bind"> | undefined {
  const raw = unwrapTarget(controller);
  const direct: unknown = Reflect.get(raw, "streamsListener");
  const historyController: unknown = Reflect.get(raw, "historyController");
  const nested: unknown =
    typeof historyController === "object" && historyController !== null
      ? Reflect.get(historyController, "streamsListener")
      : undefined;
  const candidate = direct ?? nested;
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof Reflect.get(candidate, "bind") === "function"
  ) {
    return candidate as Pick<SessionAssistantStreamsListener, "bind">;
  }
  return undefined;
}

function ordinarySessionId(
  request: SessionFollowRequest | SessionPageRequest,
): SessionId | undefined {
  return request.address.kind === "session" ? request.address.sessionId : undefined;
}

function unwrapTarget<T extends object>(value: T): T {
  let current: unknown = value;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null) break;
    const inner = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL];
    if (
      inner === undefined ||
      inner === null ||
      inner === current ||
      (typeof inner !== "object" && typeof inner !== "function")
    ) {
      break;
    }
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

/**
 * Filter each `session/list` summary row's `projections.values` down to the
 * configured whitelist without mutating the source payload, synthesizing
 * missing keys, or altering row count, order, or non-projection metadata.
 * Rows whose filtered `projections.values` become empty omit `projections`,
 * matching upstream `hintsOf` semantics.
 *
 * @param result - original `session/list` response value.
 * @param allowedKeys - whitelist of projection keys to retain.
 * @returns pruned `SessionListValue` (or `result` unchanged when no row changed).
 */
export function pruneSessionList(
  result: SessionListValue,
  allowedKeys: ReadonlySet<string>,
): SessionListValue {
  if (typeof result !== "object" || result === null || !Array.isArray(result.items)) {
    return result;
  }
  let changed = false;
  const nextItems = result.items.map((item) => {
    if (typeof item !== "object" || item === null) return item;
    const projections = item.projections;
    if (typeof projections !== "object" || projections === null) return item;
    const rawValues = projections.values as Readonly<Record<string, unknown>> | undefined;
    if (typeof rawValues !== "object" || rawValues === null) return item;

    const filtered: Record<string, unknown> = {};
    let kept = 0;
    let dropped = 0;
    for (const [key, val] of Object.entries(rawValues)) {
      if (allowedKeys.has(key)) {
        filtered[key] = val;
        kept += 1;
      } else {
        dropped += 1;
      }
    }
    if (dropped === 0 && kept > 0) return item;
    changed = true;
    if (kept === 0) {
      const rest = { ...item };
      delete (rest as { projections?: unknown }).projections;
      return rest;
    }
    return {
      ...item,
      projections: {
        ...projections,
        values: filtered as typeof projections.values,
      },
    };
  });
  if (!changed) return result;
  return { ...result, items: nextItems };
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const entryVal = (value as Record<string, unknown>)[key];
    if (entryVal === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${stableSerialize(entryVal)}`);
  }
  return `{${entries.join(",")}}`;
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
