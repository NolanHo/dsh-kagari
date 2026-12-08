/**
 * Unified live turn-phase and incremental progress tracker for child agents
 * (both Native DSH loops and AgentPort `BridgeAgent` children).
 * @module plugins/lib/child-progress
 */
import type {
  AgentLike,
  Disposer,
  KagariContext,
  LiveProgressSnapshotLike,
  SessionEventLike,
} from "../../types/dsh.ts";
import { hostKeyOf, scopeKeyOf } from "./cordis-identity.ts";

const LIVE_TAIL_CHARS = 4_000;
const TAIL_COMPACT_CHARS = LIVE_TAIL_CHARS * 2;
const TAIL_HEAD_COMPACT = 64;
const LIVE_RECENT_TOOLS = 10;

interface TailBuffer {
  chunks: string[];
  head: number;
  chars: number;
}

export interface ToolTrace {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "ok" | "error";
  readonly startedAt: number;
  readonly finishedAt?: number;
}

interface TurnState {
  readonly agentId: string;
  sessionId: string;
  turnStartedAt: number;
  phase: string;
  phaseStartedAt: number;
  lastActivityAt: number;
  lastActivityKind?: string;
  textChars: number;
  reasoningChars: number;
  toolCallCount: number;
  toolErrorCount: number;
  eventCount: number;
  readonly activeTools: Map<string, ToolTrace>;
  readonly recentTools: ToolTrace[];
  readonly textTailBuf: TailBuffer;
  readonly reasoningTailBuf: TailBuffer;
  lastNote?: { readonly message: string; readonly at: number };
}

interface ProgressWatermark {
  readonly turnStartedAt: number;
  readonly checkedAt: number;
  readonly textChars: number;
  readonly reasoningChars: number;
  readonly toolCallCount: number;
  readonly toolErrorCount: number;
  readonly eventCount: number;
}

interface ScopeBinding {
  readonly callers: Set<KagariContext>;
  owner?: KagariContext;
  disposeStatus?: Disposer;
  disposeEvent?: Disposer;
  disposeDisposed?: Disposer;
  disposeStream?: Disposer;
}

interface ProgressStore {
  readonly liveTurns: Map<string, TurnState>;
  readonly liveTurnsBySession: Map<string, TurnState>;
  readonly watermarks: Map<string, ProgressWatermark>;
  readonly checkedAt: Map<string, number>;
  readonly scopeBindings: Map<object, ScopeBinding>;
}

export interface LiveProgressInspection {
  readonly carrier: string;
  readonly phase: string;
  readonly turnElapsedMs: number;
  readonly phaseElapsedMs: number;
  readonly silentMs: number;
  readonly lastActivityKind?: string;
  readonly firstCheck: boolean;
  readonly sinceLastCheckMs?: number;
  readonly totals: {
    readonly textChars: number;
    readonly reasoningChars: number;
    readonly toolCallCount: number;
    readonly toolErrorCount: number;
    readonly eventCount: number;
  };
  readonly delta: {
    readonly textChars: number;
    readonly reasoningChars: number;
    readonly toolCalls: number;
    readonly toolErrors: number;
    readonly events: number;
  };
  readonly recentTools: readonly ToolTrace[];
  readonly newText?: string;
  readonly textTail?: string;
  readonly reasoningTail?: string;
  readonly lastNote?: { readonly message: string; readonly at: number };
}

const STORES = new WeakMap<object, ProgressStore>();

function createTailBuffer(): TailBuffer {
  return { chunks: [], head: 0, chars: 0 };
}

function appendTail(buf: TailBuffer, chunk: string): void {
  if (chunk.length === 0) return;
  if (chunk.length >= TAIL_COMPACT_CHARS) {
    const trimmed = chunk.slice(-LIVE_TAIL_CHARS);
    buf.chunks = [trimmed];
    buf.head = 0;
    buf.chars = trimmed.length;
    return;
  }
  buf.chunks.push(chunk);
  buf.chars += chunk.length;
  if (buf.chars > TAIL_COMPACT_CHARS) {
    while (
      buf.head < buf.chunks.length - 1 &&
      buf.chars - (buf.chunks[buf.head]?.length ?? 0) >= LIVE_TAIL_CHARS
    ) {
      buf.chars -= buf.chunks[buf.head]?.length ?? 0;
      buf.chunks[buf.head] = "";
      buf.head += 1;
    }
    if (buf.head >= TAIL_HEAD_COMPACT) {
      buf.chunks = buf.chunks.slice(buf.head);
      buf.head = 0;
    }
  }
}

function readTail(buf: TailBuffer, maxChars = LIVE_TAIL_CHARS): string {
  if (buf.chars === 0) return "";
  const joined = buf.head === 0 ? buf.chunks.join("") : buf.chunks.slice(buf.head).join("");
  return joined.length <= maxChars ? joined : joined.slice(joined.length - maxChars);
}

function createTurnState(agent: AgentLike, now: number): TurnState {
  return {
    agentId: agent.id,
    sessionId: agent.session?.id ?? agent.id,
    turnStartedAt: now,
    phase: "llm-wait",
    phaseStartedAt: now,
    lastActivityAt: now,
    textChars: 0,
    reasoningChars: 0,
    toolCallCount: 0,
    toolErrorCount: 0,
    eventCount: 0,
    activeTools: new Map(),
    recentTools: [],
    textTailBuf: createTailBuffer(),
    reasoningTailBuf: createTailBuffer(),
  };
}

function setPhase(state: TurnState, nextPhase: string, now: number): void {
  if (state.phase === nextPhase) return;
  state.phase = nextPhase;
  state.phaseStartedAt = now;
}

function createStore(): ProgressStore {
  return {
    liveTurns: new Map(),
    liveTurnsBySession: new Map(),
    watermarks: new Map(),
    checkedAt: new Map(),
    scopeBindings: new Map(),
  };
}

function storeFor(ctx: KagariContext | null | undefined): ProgressStore {
  const key = hostKeyOf(ctx);
  if (key === undefined) return createStore();
  let store = STORES.get(key);
  if (store === undefined) {
    store = createStore();
    STORES.set(key, store);
  }
  return store;
}

function watchedNativeChild(agent: AgentLike | undefined): agent is AgentLike {
  return (
    agent !== undefined &&
    typeof agent.id === "string" &&
    typeof agent.liveProgress !== "function" &&
    typeof agent.session?.header?.parentSession === "string" &&
    agent.session.header.parentSession !== ""
  );
}

function syncStreamSubscription(store: ProgressStore): void {
  const needStream = store.liveTurns.size > 0;
  for (const binding of store.scopeBindings.values()) {
    if (needStream) {
      if (binding.disposeStream === undefined && typeof binding.owner?.on === "function") {
        const off = binding.owner.on(
          "agent/assistant-stream",
          (payload: { agent?: AgentLike; frame?: { sessionId?: string; chunk?: Record<string, unknown> } }) => {
            handleAssistantStream(store, payload);
          },
        );
        binding.disposeStream = typeof off === "function" ? off : () => {};
      }
    } else if (binding.disposeStream !== undefined) {
      const dispose = binding.disposeStream;
      binding.disposeStream = undefined;
      try {
        dispose();
      } catch {
        // Already disposed during scope teardown.
      }
    }
  }
}

function trackNativeChild(store: ProgressStore, agent: AgentLike, now: number): TurnState {
  const existing = store.liveTurns.get(agent.id);
  if (existing !== undefined && store.liveTurnsBySession.get(existing.sessionId) === existing) {
    store.liveTurnsBySession.delete(existing.sessionId);
  }
  const state = createTurnState(agent, now);
  store.liveTurns.set(agent.id, state);
  store.liveTurnsBySession.set(state.sessionId, state);
  syncStreamSubscription(store);
  return state;
}

function untrackNativeChild(store: ProgressStore, agentId: string): void {
  const existing = store.liveTurns.get(agentId);
  if (existing === undefined) return;
  store.liveTurns.delete(agentId);
  if (store.liveTurnsBySession.get(existing.sessionId) === existing) {
    store.liveTurnsBySession.delete(existing.sessionId);
  }
  if (store.liveTurns.size === 0) syncStreamSubscription(store);
}

function carrierOf(agent: AgentLike | undefined): string {
  if (agent === undefined) return "native";
  if (typeof agent.adapter?.id === "string" && agent.adapter.id !== "") {
    return `agentport:${agent.adapter.id}`;
  }
  const provider = agent.options?.provider;
  if (typeof provider === "string" && provider.startsWith("agentport")) return provider;
  return "native";
}

function handleAssistantStream(
  store: ProgressStore,
  payload: { agent?: AgentLike; frame?: { sessionId?: string; chunk?: Record<string, unknown> } } | undefined,
): void {
  if (store.liveTurns.size === 0) return;
  const agent = payload?.agent;
  const frame = payload?.frame;
  const id = agent?.id ?? frame?.sessionId;
  if (typeof id !== "string") return;
  const state = store.liveTurns.get(id) ?? store.liveTurnsBySession.get(id);
  if (state === undefined) return;
  const chunk = frame?.chunk;
  if (chunk === undefined || chunk === null || typeof chunk !== "object") return;
  const now = Date.now();
  switch (chunk.type) {
    case "text-delta":
      state.lastActivityAt = now;
      state.lastActivityKind = "text";
      state.eventCount += 1;
      if (typeof chunk.text === "string" && chunk.text.length > 0) {
        state.textChars += chunk.text.length;
        appendTail(state.textTailBuf, chunk.text);
      }
      setPhase(state, "llm-stream", now);
      break;
    case "reasoning-delta":
      state.lastActivityAt = now;
      state.lastActivityKind = "thinking";
      state.eventCount += 1;
      if (typeof chunk.text === "string" && chunk.text.length > 0) {
        state.reasoningChars += chunk.text.length;
        appendTail(state.reasoningTailBuf, chunk.text);
      }
      setPhase(state, "llm-stream", now);
      break;
    case "tool-call-delta":
      state.lastActivityAt = now;
      state.lastActivityKind = "tool";
      state.eventCount += 1;
      setPhase(state, "llm-stream", now);
      break;
    default:
      break;
  }
}

function handleSessionEvent(
  store: ProgressStore,
  session: { readonly id?: string } | undefined,
  event: SessionEventLike | undefined,
): void {
  if (store.liveTurns.size === 0) return;
  if (session === undefined || typeof session.id !== "string" || event === undefined) return;
  const state = store.liveTurnsBySession.get(session.id) ?? store.liveTurns.get(session.id);
  if (state === undefined) return;
  const now = Date.now();
  state.lastActivityAt = now;
  state.eventCount += 1;
  switch (event.type) {
    case "request/header":
      state.activeTools.clear();
      setPhase(state, "llm-wait", now);
      break;
    case "tool/call": {
      const callId = String(event.data?.callId ?? `call-${state.toolCallCount + 1}`);
      const toolName = String(event.data?.name ?? "tool");
      const entry: ToolTrace = { id: callId, name: toolName, status: "running", startedAt: now };
      state.activeTools.set(callId, entry);
      state.recentTools.push(entry);
      if (state.recentTools.length > LIVE_RECENT_TOOLS) {
        state.recentTools.splice(0, state.recentTools.length - LIVE_RECENT_TOOLS);
      }
      state.toolCallCount += 1;
      state.lastActivityKind = "tool";
      setPhase(state, `tool:${toolName}`, now);
      break;
    }
    case "tool/result": {
      const msg = event.data?.message as
        | {
            readonly toolCallId?: unknown;
            readonly source?: { readonly callId?: unknown };
            readonly callId?: unknown;
            readonly isError?: unknown;
          }
        | undefined;
      const callId = String(
        msg?.toolCallId ?? msg?.source?.callId ?? msg?.callId ?? event.data?.callId ?? "",
      );
      const isError = msg?.isError === true || event.data?.error !== undefined;
      if (isError) state.toolErrorCount += 1;
      state.activeTools.delete(callId);
      const idx = state.recentTools.findIndex((item) => item.id === callId);
      if (idx >= 0) {
        const existing = state.recentTools[idx];
        if (existing !== undefined) {
          state.recentTools[idx] = {
            ...existing,
            status: isError ? "error" : "ok",
            finishedAt: now,
          };
        }
      }
      state.lastActivityKind = "tool";
      let lastActive: ToolTrace | undefined;
      for (const item of state.activeTools.values()) lastActive = item;
      setPhase(state, lastActive === undefined ? "llm-wait" : `tool:${lastActive.name}`, now);
      break;
    }
    case "assistant/message": {
      if (state.textChars === 0 && state.reasoningChars === 0) {
        const msg = event.data?.message as { content?: readonly { type?: unknown; text?: unknown }[] } | undefined;
        for (const block of msg?.content ?? []) {
          if (block?.type === "text" && typeof block.text === "string") {
            state.textChars += block.text.length;
            appendTail(state.textTailBuf, block.text);
            state.lastActivityKind = "text";
          } else if (block?.type === "reasoning" && typeof block.text === "string") {
            state.reasoningChars += block.text.length;
            appendTail(state.reasoningTailBuf, block.text);
            state.lastActivityKind = "thinking";
          }
        }
      }
      break;
    }
    default:
      break;
  }
}

function mountBindingListeners(
  store: ProgressStore,
  binding: ScopeBinding,
  owner: KagariContext,
): void {
  binding.owner = owner;
  if (typeof owner.on !== "function") return;
  const offStatus = owner.on("agent/status", ({ agent, status }: { agent?: AgentLike; status?: string }) => {
    if (agent === undefined || typeof agent.id !== "string") return;
    if (status !== "running") {
      untrackNativeChild(store, agent.id);
      return;
    }
    if (!watchedNativeChild(agent)) return;
    trackNativeChild(store, agent, Date.now());
  });
  binding.disposeStatus = typeof offStatus === "function" ? offStatus : () => {};

  const offEvent = owner.on(
    "session/event",
    (session: { id?: string } | undefined, event: SessionEventLike | undefined) => {
      handleSessionEvent(store, session, event);
    },
  );
  binding.disposeEvent = typeof offEvent === "function" ? offEvent : () => {};

  const offDisposed = owner.on("agent/disposed", (rawPayload: unknown) => {
    const rec =
      rawPayload !== undefined && rawPayload !== null && typeof rawPayload === "object"
        ? (rawPayload as { readonly agent?: { readonly id?: unknown }; readonly id?: unknown })
        : undefined;
    const disposedId =
      typeof rec?.agent?.id === "string"
        ? rec.agent.id
        : typeof rec?.id === "string"
          ? rec.id
          : undefined;
    if (disposedId === undefined) return;
    untrackNativeChild(store, disposedId);
    const prefix = `${disposedId}\0`;
    const suffix = `\0${disposedId}`;
    for (const key of store.watermarks.keys()) {
      if (key.startsWith(prefix) || key.endsWith(suffix)) store.watermarks.delete(key);
    }
    for (const key of store.checkedAt.keys()) {
      if (key.startsWith(prefix) || key.endsWith(suffix)) store.checkedAt.delete(key);
    }
  });
  binding.disposeDisposed = typeof offDisposed === "function" ? offDisposed : () => {};

  syncStreamSubscription(store);
}

function unmountBindingListeners(binding: ScopeBinding): void {
  for (const fn of [
    binding.disposeStream,
    binding.disposeDisposed,
    binding.disposeEvent,
    binding.disposeStatus,
  ]) {
    if (typeof fn === "function") {
      try {
        fn();
      } catch {
        // Already disposed during scope teardown.
      }
    }
  }
  binding.disposeStream = undefined;
  binding.disposeDisposed = undefined;
  binding.disposeEvent = undefined;
  binding.disposeStatus = undefined;
  binding.owner = undefined;
}

/** Attach live event listeners once per Cordis scope. */
export function attachChildProgress(ctx: KagariContext): ProgressStore {
  const store = storeFor(ctx);
  if (ctx === null || typeof ctx !== "object") return store;

  const nowSeed = Date.now();
  for (const agent of ctx.agents?.list?.() ?? []) {
    if (watchedNativeChild(agent) && agent.status === "running" && !store.liveTurns.has(agent.id)) {
      trackNativeChild(store, agent, nowSeed);
    }
  }

  if (typeof ctx.on !== "function") return store;

  const scopeKey = scopeKeyOf(ctx);
  let binding = store.scopeBindings.get(scopeKey);
  if (binding === undefined) {
    binding = { callers: new Set() };
    store.scopeBindings.set(scopeKey, binding);
  }
  if (binding.callers.has(ctx)) return store;
  binding.callers.add(ctx);

  if (binding.owner === undefined) {
    mountBindingListeners(store, binding, ctx);
  }

  const activeBinding = binding;
  const cleanup = (): void => {
    activeBinding.callers.delete(ctx);
    if (activeBinding.owner === ctx) {
      unmountBindingListeners(activeBinding);
      const nextOwner = activeBinding.callers.values().next().value;
      if (nextOwner !== undefined) {
        mountBindingListeners(store, activeBinding, nextOwner);
      }
    }
    if (activeBinding.callers.size === 0) {
      unmountBindingListeners(activeBinding);
      store.scopeBindings.delete(scopeKey);
    }
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => cleanup, "kagari-child-progress.binding");
  }

  return store;
}

/** Read a live child's current phase and progress snapshot (Native or AgentPort). */
export function liveChildProgress(
  ctx: KagariContext,
  childId: string,
): (LiveProgressSnapshotLike & { readonly carrier: string }) | undefined {
  const store = attachChildProgress(ctx);
  const agent = ctx.agents?.get?.(childId);
  if (agent === undefined || agent.status !== "running") return undefined;

  if (typeof agent.liveProgress === "function") {
    const ext = agent.liveProgress();
    if (ext !== undefined) {
      return {
        carrier: carrierOf(agent),
        ...ext,
      };
    }
  }

  let state = store.liveTurns.get(childId);
  if (state === undefined) {
    state = trackNativeChild(store, agent, Date.now());
  }
  return {
    carrier: carrierOf(agent),
    turnStartedAt: state.turnStartedAt,
    phase: state.phase,
    phaseStartedAt: state.phaseStartedAt,
    lastActivityAt: state.lastActivityAt,
    ...(state.lastActivityKind === undefined ? {} : { lastActivityKind: state.lastActivityKind }),
    textChars: state.textChars,
    reasoningChars: state.reasoningChars,
    toolCallCount: state.toolCallCount,
    toolErrorCount: state.toolErrorCount,
    eventCount: state.eventCount,
    recentTools: state.recentTools.map((tool) => ({ ...tool })),
    textTail: readTail(state.textTailBuf, LIVE_TAIL_CHARS),
    reasoningTail: readTail(state.reasoningTailBuf, LIVE_TAIL_CHARS),
    ...(state.lastNote === undefined ? {} : { lastNote: state.lastNote }),
  };
}

export function markChildChecked(
  ctx: KagariContext,
  parentId: string,
  childId: string,
  at = Date.now(),
): void {
  if (typeof parentId !== "string" || typeof childId !== "string") return;
  storeFor(ctx).checkedAt.set(`${parentId}\0${childId}`, at);
}

export function lastChildCheckedAt(
  ctx: KagariContext,
  parentId: string,
  childId: string,
): number | undefined {
  if (typeof parentId !== "string" || typeof childId !== "string") return undefined;
  return storeFor(ctx).checkedAt.get(`${parentId}\0${childId}`);
}

export function inspectLiveChild(
  ctx: KagariContext,
  parentId: string,
  childId: string,
  options: { readonly tailChars?: number; readonly advanceWatermark?: boolean } = {},
): LiveProgressInspection | undefined {
  const snap = liveChildProgress(ctx, childId);
  if (snap === undefined) return undefined;
  const store = storeFor(ctx);
  const now = Date.now();
  const tailChars = Math.min(8_000, Math.max(100, Math.trunc(options.tailChars ?? 1_500)));
  const key = `${parentId}\0${childId}`;
  const prev = store.watermarks.get(key);
  const sameTurn = prev !== undefined && prev.turnStartedAt === snap.turnStartedAt;

  const deltaTextChars = sameTurn ? Math.max(0, snap.textChars - prev.textChars) : snap.textChars;
  const deltaReasoningChars = sameTurn
    ? Math.max(0, snap.reasoningChars - prev.reasoningChars)
    : snap.reasoningChars;
  const deltaToolCalls = sameTurn
    ? Math.max(0, snap.toolCallCount - prev.toolCallCount)
    : snap.toolCallCount;
  const deltaToolErrors = sameTurn
    ? Math.max(0, snap.toolErrorCount - prev.toolErrorCount)
    : snap.toolErrorCount;
  const deltaEvents = sameTurn ? Math.max(0, snap.eventCount - prev.eventCount) : snap.eventCount;

  const newText =
    deltaTextChars > 0 && snap.textTail !== ""
      ? snap.textTail.slice(-Math.min(deltaTextChars, tailChars))
      : "";
  const textTail = snap.textTail.slice(-tailChars);
  const reasoningTail = snap.reasoningTail.slice(-Math.min(tailChars, 800));

  if (options.advanceWatermark !== false) {
    store.watermarks.set(key, {
      turnStartedAt: snap.turnStartedAt,
      checkedAt: now,
      textChars: snap.textChars,
      reasoningChars: snap.reasoningChars,
      toolCallCount: snap.toolCallCount,
      toolErrorCount: snap.toolErrorCount,
      eventCount: snap.eventCount,
    });
    store.checkedAt.set(key, now);
  }

  return {
    carrier: snap.carrier,
    phase: snap.phase,
    turnElapsedMs: Math.max(0, now - snap.turnStartedAt),
    phaseElapsedMs: Math.max(0, now - snap.phaseStartedAt),
    silentMs: Math.max(0, now - snap.lastActivityAt),
    ...(snap.lastActivityKind === undefined ? {} : { lastActivityKind: snap.lastActivityKind }),
    firstCheck: !sameTurn,
    ...(sameTurn ? { sinceLastCheckMs: Math.max(0, now - prev.checkedAt) } : {}),
    totals: {
      textChars: snap.textChars,
      reasoningChars: snap.reasoningChars,
      toolCallCount: snap.toolCallCount,
      toolErrorCount: snap.toolErrorCount,
      eventCount: snap.eventCount,
    },
    delta: {
      textChars: deltaTextChars,
      reasoningChars: deltaReasoningChars,
      toolCalls: deltaToolCalls,
      toolErrors: deltaToolErrors,
      events: deltaEvents,
    },
    recentTools: snap.recentTools,
    ...(newText === "" ? {} : { newText }),
    ...(textTail === "" ? {} : { textTail }),
    ...(reasoningTail === "" ? {} : { reasoningTail }),
    ...(snap.lastNote === undefined ? {} : { lastNote: snap.lastNote }),
  };
}
