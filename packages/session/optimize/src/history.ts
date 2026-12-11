// Public-surface adapter for windowed history reads and cold-session open fast paths.
//
// The controller's `follow`, `page`, `events`, and `projections` endpoints are
// public methods with fixed wire shapes. This plugin replaces those properties
// on the live service, serves a cold Session from the window reader, and also
// accelerates the two metadata RPCs that fire immediately on every session open
// (`skills/list` and `commands/list`) so opening a cold 90 MB Session never
// triggers a whole-log decode or premature Agent activation.
import type { Context } from "@deepseek-ai/cordis";
import type {
  SessionController,
  SessionEventsPage,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionPageRequest,
  SessionProjectionsRequest,
  SessionProjectionsValue,
} from "@deepseek-ai/dsh-api-session-controller";
import {
  fastFollow,
  fastPage,
  fastProjections,
  replaceControllerMethod,
  replaceMethod,
  resolveControllerStreamsListener,
  unwrapTarget,
} from "./attached-tail.ts";
import type { Session, SessionId } from "@deepseek-ai/dsh-session";
import {
  deferColdForgePanelFollow,
  extractFeedbackMutationSessionId,
  fastCoalescedMnemonSettings,
  fastColdCommandsList,
  fastColdGoalsGet,
  fastColdMessageFeedbackList,
  fastColdMnemonRead,
  fastColdSkillList,
  FeedbackCache,
  isFeedbackMutationEndpoint,
  isMutatingMnemonRpc,
  MnemonColdCache,
  type GatewayLike,
  type GatewayPeerLike,
  type SkillCatalogLike,
  type SkillListRequestLike,
  type SkillListResultLike,
} from "./cold-rpcs.ts";
import {
  createCoalescedSessionList,
  DEFAULT_LIST_PROJECTION_KEYS,
  pruneSessionList,
} from "./list-pruning.ts";
import { HistoryWindow, type WindowConfig } from "./window.ts";

export { DEFAULT_LIST_PROJECTION_KEYS, pruneSessionList };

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

      const restoreFollow = replaceControllerMethod(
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
      const restorePage = replaceControllerMethod(
        controller,
        "page",
        function (request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
          return fastPage(branch, window, request, signal, originalPage);
        },
      );
      const restoreEvents =
        originalEvents === undefined
          ? () => {}
          : replaceControllerMethod(
              controller,
              "events",
              function (
                request: SessionPageRequest,
                signal: AbortSignal,
              ): Promise<SessionEventsPage> {
                return fastPage(branch, window, request, signal, originalEvents);
              },
            );
      const restoreProjections = replaceControllerMethod(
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
          : replaceControllerMethod(
              controller,
              "list",
              createCoalescedSessionList(
                originalList,
                resolved.lazySessionList,
                resolved.listProjectionKeysSet,
              ),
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

  // Cold gateway RPC & stream fast paths:
  // - `messageFeedback/list`: SQLite/LRU cached cold reads + zero-parse empty-log scan + in-flight coalescing.
  // - `dshMnemon/settings`: zero-TTL in-flight coalescing for page-load bursts.
  // - `dshMnemon/read`: bounded LRU + in-flight coalescing for cold session reads.
  // - When `activation === "on-prompt"`: `commands/list`, `goals/get`, and `forgePanel/follow`
  //   avoid waking cold Sessions or calling `resolveAgent()` on sidebar clicks.
  ctx.inject(["typertGateway" as never, "sessionPersistence", "sessions"], (branch: Context) => {
    const gateway = branch.get("typertGateway" as never) as GatewayLike | undefined;
    if (gateway === undefined || typeof gateway.invokeRpc !== "function") return;
    const window = new HistoryWindow(branch, resolved);
    const feedbackCache = new FeedbackCache(resolved.indexPath);
    const mnemonCache = new MnemonColdCache();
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
        if (resolved.activation === "on-prompt") {
          if (endpoint === "commands/list") {
            const fast = await fastColdCommandsList(branch, payload, signal, peer);
            if (fast !== undefined) return fast;
          } else if (endpoint === "goals/get") {
            const fast = await fastColdGoalsGet(branch, window, payload, signal, peer);
            if (fast !== undefined) return fast;
          }
        }
        if (endpoint === "messageFeedback/list") {
          const fast = await fastColdMessageFeedbackList(
            branch,
            feedbackCache,
            payload,
            signal,
            peer,
            originalInvokeRpc,
          );
          if (fast !== undefined) return fast;
        } else if (isFeedbackMutationEndpoint(endpoint)) {
          const targetSessionId = extractFeedbackMutationSessionId(payload);
          if (targetSessionId !== undefined) feedbackCache.invalidate(targetSessionId);
          try {
            return await originalInvokeRpc(endpoint, payload, signal, peer);
          } finally {
            if (targetSessionId !== undefined) feedbackCache.invalidate(targetSessionId);
          }
        } else if (endpoint === "dshMnemon/settings") {
          const coalesced = await fastCoalescedMnemonSettings(
            mnemonCache,
            payload,
            signal,
            peer,
            originalInvokeRpc,
          );
          if (coalesced !== undefined) return coalesced;
          mnemonCache.invalidateAll();
          try {
            return await originalInvokeRpc(endpoint, payload, signal, peer);
          } finally {
            mnemonCache.invalidateAll();
          }
        } else if (endpoint === "dshMnemon/read") {
          const fast = await fastColdMnemonRead(
            branch,
            mnemonCache,
            payload,
            signal,
            peer,
            originalInvokeRpc,
          );
          if (fast !== undefined) return fast;
        } else if (isMutatingMnemonRpc(endpoint, payload)) {
          mnemonCache.invalidateAll();
          try {
            return await originalInvokeRpc(endpoint, payload, signal, peer);
          } finally {
            mnemonCache.invalidateAll();
          }
        }
        return originalInvokeRpc(endpoint, payload, signal, peer);
      },
    );
    const restoreStream =
      resolved.activation !== "on-prompt" || typeof target.openWireStream !== "function"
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
    const offCreated = branch.on("session/created", (created: Session) => {
      feedbackCache.invalidate(created.id);
      mnemonCache.invalidateSession(created.id);
    });
    const offFeedbackCommitted = branch.on(
      "feedback/committed" as never,
      (inspection: { readonly meta?: { readonly id?: SessionId } }) => {
        const committedId = inspection?.meta?.id;
        if (typeof committedId === "string" && committedId.length > 0) {
          feedbackCache.invalidate(committedId);
        }
      },
    );
    branch.effect(
      () => () => {
        offCreated();
        offFeedbackCommitted();
        restoreRpc();
        restoreStream();
        feedbackCache.dispose();
        mnemonCache.dispose();
        window.dispose();
      },
      "session-optimize: restore cold gateway RPCs and streams",
    );
  });
}
