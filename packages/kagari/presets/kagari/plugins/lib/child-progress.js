/**
 * Unified live turn-phase and incremental progress tracker for child agents
 * (both Native DSH loops and AgentPort `BridgeAgent` children).
 *
 * 中文说明：同时追踪 Native 与 AgentPort 运行中子会话的精确三阶段：
 * - `llm-wait`：等待模型首包（含 Codex 静默 reasoning 或刚结束工具回传）；
 * - `llm-stream`：已开始流式吐出 text / reasoning / tool-call chunk；
 * - `tool:<name>`：正在执行某个工具调用。
 * 同时为每对 `(parentId, childId)` 维护检查水位（watermark），让父会话调用
 * `list_agents({ agent })` 时能直接看到「相比上次检查多了多少文本 / reasoning /
 * 工具调用」，并重置 10 分钟提醒时钟。状态挂在 `WeakMap(ctx.agents)` 上，
 * 绝不使用进程级单例。
 */

const LIVE_TAIL_CHARS = 4_000;
const LIVE_RECENT_TOOLS = 10;

/**
 * @typedef {object} ToolTrace
 * @property {string} id
 * @property {string} name
 * @property {"running" | "ok" | "error"} status
 * @property {number} startedAt
 * @property {number} [finishedAt]
 */

/**
 * @typedef {object} TurnState
 * @property {string} agentId
 * @property {string} sessionId
 * @property {number} turnStartedAt
 * @property {string} phase
 * @property {number} phaseStartedAt
 * @property {number} lastActivityAt
 * @property {string | undefined} lastActivityKind
 * @property {number} textChars
 * @property {number} reasoningChars
 * @property {number} toolCallCount
 * @property {number} toolErrorCount
 * @property {number} eventCount
 * @property {Map<string, ToolTrace>} activeTools
 * @property {ToolTrace[]} recentTools
 * @property {string} textTail
 * @property {string} reasoningTail
 * @property {string | undefined} lastNote
 */

/**
 * @typedef {object} ProgressSnapshot
 * @property {string} [carrier]
 * @property {number} turnStartedAt
 * @property {string} phase
 * @property {number} phaseStartedAt
 * @property {number} lastActivityAt
 * @property {string} [lastActivityKind]
 * @property {number} textChars
 * @property {number} reasoningChars
 * @property {number} toolCallCount
 * @property {number} toolErrorCount
 * @property {number} eventCount
 * @property {ToolTrace[]} recentTools
 * @property {string} textTail
 * @property {string} reasoningTail
 * @property {string} [lastNote]
 */

/**
 * @typedef {object} ProgressWatermark
 * @property {number} turnStartedAt
 * @property {number} checkedAt
 * @property {number} textChars
 * @property {number} reasoningChars
 * @property {number} toolCallCount
 * @property {number} toolErrorCount
 * @property {number} eventCount
 */

/**
 * @typedef {object} LiveAgentLike
 * @property {string} id
 * @property {string} [status]
 * @property {{ provider?: string, model?: string }} [options]
 * @property {{ id?: string }} [adapter]
 * @property {{ id?: string, header?: { parentSession?: string } }} [session]
 * @property {() => ProgressSnapshot | undefined} [liveProgress]
 */

/**
 * @typedef {object} ProgressContext
 * @property {{ list?: () => LiveAgentLike[], get?: (id: string) => LiveAgentLike | undefined }} [agents]
 * @property {(event: string, listener: (...args: any[]) => void) => (() => void) | void} [on]
 * @property {(fn: () => (() => void) | void, label?: string) => void} [effect]
 */

/** @type {WeakMap<object, ReturnType<typeof createStore>>} */
const STORES = new WeakMap();

/**
 * Normalize an agent's carrier label (`native` or `agentport:<adapter>`).
 * @param {LiveAgentLike | undefined} agent
 * @returns {string}
 */
export function carrierOf(agent) {
  if (agent?.options?.provider === "agentport") {
    const adapter = agent.adapter?.id ?? agent.options?.model;
    return typeof adapter === "string" && adapter !== "" ? `agentport:${adapter}` : "agentport";
  }
  return "native";
}

/**
 * @param {LiveAgentLike} agent
 * @param {number} now
 * @returns {TurnState}
 */
function createTurnState(agent, now) {
  return {
    agentId: agent.id,
    sessionId: agent.session?.id ?? agent.id,
    turnStartedAt: now,
    phase: "llm-wait",
    phaseStartedAt: now,
    lastActivityAt: now,
    lastActivityKind: undefined,
    textChars: 0,
    reasoningChars: 0,
    toolCallCount: 0,
    toolErrorCount: 0,
    eventCount: 0,
    activeTools: new Map(),
    recentTools: [],
    textTail: "",
    reasoningTail: "",
    lastNote: undefined,
  };
}

/**
 * @param {TurnState} state
 * @param {string} nextPhase
 * @param {number} now
 */
function setPhase(state, nextPhase, now) {
  if (state.phase === nextPhase) return;
  state.phase = nextPhase;
  state.phaseStartedAt = now;
}

/**
 * @param {string} existing
 * @param {unknown} delta
 * @returns {string}
 */
function pushTail(existing, delta) {
  if (typeof delta !== "string" || delta === "") return existing;
  const combined = existing + delta;
  return combined.length <= LIVE_TAIL_CHARS
    ? combined
    : combined.slice(combined.length - LIVE_TAIL_CHARS);
}

function createStore() {
  /** @type {Map<string, TurnState>} agentId -> mutable native turn state. */
  const liveTurns = new Map();
  /** @type {Map<string, ProgressWatermark>} `${parentId}\0${childId}` -> last peek watermark. */
  const watermarks = new Map();
  /** @type {Map<string, number>} `${parentId}\0${childId}` -> last manual check/wait timestamp. */
  const checkedAt = new Map();
  /** @type {WeakSet<object>} Contexts already subscribed (avoids duplicate listeners per ctx). */
  const attached = new WeakSet();

  return { liveTurns, watermarks, checkedAt, attached };
}

/**
 * @param {ProgressContext | null | undefined} ctx
 * @returns {ReturnType<typeof createStore>}
 */
function storeFor(ctx) {
  const key = ctx?.agents ?? ctx;
  if (key === null || typeof key !== "object") return createStore();
  let store = STORES.get(key);
  if (store === undefined) {
    store = createStore();
    STORES.set(key, store);
  }
  return store;
}

/**
 * @param {LiveAgentLike | undefined} agent
 * @returns {agent is LiveAgentLike}
 */
function watchedChild(agent) {
  return (
    agent !== undefined &&
    typeof agent.id === "string" &&
    typeof agent.session?.header?.parentSession === "string" &&
    agent.session.header.parentSession !== ""
  );
}

/**
 * Attach live event listeners once for a context so native turn phases and
 * stream counters stay warm in memory.
 * @param {ProgressContext} ctx
 * @returns {ReturnType<typeof createStore>}
 */
export function attachChildProgress(ctx) {
  const store = storeFor(ctx);
  if (ctx === null || typeof ctx !== "object" || store.attached.has(ctx)) return store;
  store.attached.add(ctx);

  const nowSeed = Date.now();
  for (const agent of ctx.agents?.list?.() ?? []) {
    if (watchedChild(agent) && agent.status === "running" && !store.liveTurns.has(agent.id)) {
      store.liveTurns.set(agent.id, createTurnState(agent, nowSeed));
    }
  }

  if (typeof ctx.on !== "function") return store;

  /**
   * @param {string} label
   * @param {() => (() => void) | void} fn
   */
  const register = (label, fn) => {
    if (typeof ctx.effect === "function") ctx.effect(fn, label);
    else fn();
  };

  register("kagari-child-progress.status", () =>
    ctx.on?.("agent/status", (/** @type {{ agent?: LiveAgentLike, status?: string }} */ { agent, status }) => {
      if (agent === undefined || typeof agent.id !== "string") return;
      if (status !== "running") {
        store.liveTurns.delete(agent.id);
        return;
      }
      if (!watchedChild(agent)) return;
      if (!store.liveTurns.has(agent.id)) {
        store.liveTurns.set(agent.id, createTurnState(agent, Date.now()));
      }
    }),
  );

  register("kagari-child-progress.session-event", () =>
    ctx.on?.("session/event", (/** @type {{ id?: string } | undefined} */ session, /** @type {any} */ event) => {
      if (session === undefined || typeof session.id !== "string" || event === undefined) return;
      const now = Date.now();
      for (const [agentId, state] of store.liveTurns) {
        const liveSessionId = ctx.agents?.get?.(agentId)?.session?.id;
        if (typeof liveSessionId === "string" && liveSessionId !== state.sessionId) {
          state.sessionId = liveSessionId;
        }
        if (state.sessionId !== session.id && agentId !== session.id) continue;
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
            /** @type {ToolTrace} */
            const entry = { id: callId, name: toolName, status: "running", startedAt: now };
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
            const callId = String(event.data?.message?.callId ?? event.data?.callId ?? "");
            const isError = event.data?.message?.isError === true || event.data?.error !== undefined;
            if (isError) state.toolErrorCount += 1;
            state.activeTools.delete(callId);
            const idx = state.recentTools.findIndex((item) => item.id === callId);
            if (idx >= 0) {
              state.recentTools[idx] = {
                ...state.recentTools[idx],
                status: isError ? "error" : "ok",
                finishedAt: now,
              };
            }
            state.lastActivityKind = "tool";
            const remaining = [...state.activeTools.values()].at(-1);
            setPhase(state, remaining === undefined ? "llm-wait" : `tool:${remaining.name}`, now);
            break;
          }
          case "assistant/message": {
            // If stream frames were not observed (e.g. non-streaming provider or test),
            // account for committed text/reasoning blocks here.
            if (state.textChars === 0 && state.reasoningChars === 0) {
              for (const block of event.data?.message?.content ?? []) {
                if (block?.type === "text" && typeof block.text === "string") {
                  state.textChars += block.text.length;
                  state.textTail = pushTail(state.textTail, block.text);
                  state.lastActivityKind = "text";
                } else if (block?.type === "reasoning" && typeof block.text === "string") {
                  state.reasoningChars += block.text.length;
                  state.reasoningTail = pushTail(state.reasoningTail, block.text);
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
    }),
  );

  register("kagari-child-progress.stream", () =>
    ctx.on?.("agent/assistant-stream", (/** @type {any} */ payload) => {
      const agentId = payload?.agent?.id ?? payload?.frame?.sessionId;
      if (typeof agentId !== "string") return;
      const state = store.liveTurns.get(agentId);
      if (state === undefined) return;
      const chunk = payload?.frame?.chunk;
      if (chunk === undefined || chunk === null) return;
      const now = Date.now();
      switch (chunk.type) {
        case "block-start":
          state.lastActivityAt = now;
          state.eventCount += 1;
          setPhase(state, "llm-stream", now);
          break;
        case "text-delta":
          state.lastActivityAt = now;
          state.lastActivityKind = "text";
          state.eventCount += 1;
          if (typeof chunk.text === "string") {
            state.textChars += chunk.text.length;
            state.textTail = pushTail(state.textTail, chunk.text);
          }
          setPhase(state, "llm-stream", now);
          break;
        case "reasoning-delta":
          state.lastActivityAt = now;
          state.lastActivityKind = "thinking";
          state.eventCount += 1;
          if (typeof chunk.text === "string") {
            state.reasoningChars += chunk.text.length;
            state.reasoningTail = pushTail(state.reasoningTail, chunk.text);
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
    }),
  );

  return store;
}

/**
 * Read a live child's current phase and progress snapshot (Native or AgentPort).
 * Returns `undefined` when the child is not currently running.
 * @param {ProgressContext} ctx
 * @param {string} childId
 * @returns {(ProgressSnapshot & { carrier: string }) | undefined}
 */
export function liveChildProgress(ctx, childId) {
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
    state = createTurnState(agent, Date.now());
    store.liveTurns.set(childId, state);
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
    textTail: state.textTail,
    reasoningTail: state.reasoningTail,
    ...(state.lastNote === undefined ? {} : { lastNote: state.lastNote }),
  };
}

/**
 * Record that a parent inspected or waited on a child, resetting its next
 * reminder interval.
 * @param {ProgressContext} ctx
 * @param {string} parentId
 * @param {string} childId
 * @param {number} [at]
 */
export function markChildChecked(ctx, parentId, childId, at = Date.now()) {
  if (typeof parentId !== "string" || typeof childId !== "string") return;
  const store = storeFor(ctx);
  store.checkedAt.set(`${parentId}\0${childId}`, at);
}

/**
 * Timestamp of the parent's most recent check/wait for this child, or undefined.
 * @param {ProgressContext} ctx
 * @param {string} parentId
 * @param {string} childId
 * @returns {number | undefined}
 */
export function lastChildCheckedAt(ctx, parentId, childId) {
  if (typeof parentId !== "string" || typeof childId !== "string") return undefined;
  return storeFor(ctx).checkedAt.get(`${parentId}\0${childId}`);
}

/**
 * Compute live progress + exact incremental deltas since the parent's previous
 * check for a running child.
 * @param {ProgressContext} ctx
 * @param {string} parentId
 * @param {string} childId
 * @param {{ tailChars?: number, advanceWatermark?: boolean }} [options]
 */
export function inspectLiveChild(ctx, parentId, childId, options = {}) {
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
