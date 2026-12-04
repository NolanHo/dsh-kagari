/**
 * Unified live turn-phase and incremental progress tracker for child agents
 * (both Native DSH loops and AgentPort `BridgeAgent` children).
 *
 * 中文说明：同时追踪 Native 与 AgentPort 运行中子会话的精确三阶段：
 * - `llm-wait`：等待模型首包（含 Codex 静默 reasoning 或刚结束工具回传）；
 * - `llm-stream`：已开始流式吐出 text / reasoning / tool-call chunk；
 * - `tool:<name>`：正在执行某个工具调用。
 *
 * 高并发性能不变量（防多子代理并发流式输出撑爆事件循环与 GC）：
 * 1. **按 Cordis scope 去重 + 引用计数**：同一 preset scope 内 `control` / `turn-guard` /
 *    `watchdog:stalled` 三个插件共用唯一一套事件监听（绝不 3× 重复挂载或 3× 累加计数器）；
 * 2. **动态懒挂载 `agent/assistant-stream`**：仅当存在运行中的原生子代理（`liveTurns.size > 0`）
 *    时才向 Cordis 挂载流监听，最后一个原生子代理结束立即摘除，空闲/纯 L0/纯 AgentPort 场景零开销；
 * 3. **跳过自带 `liveProgress()` 的 AgentPort 子代理**：避免对其流帧重复做无用功；
 * 4. **零拷贝 O(1) 块缓冲 `TailBuffer`**：流热路径只做数组 push + 整数累加（零字符串拼接与
 *    `.slice(-4000)` 拷贝），仅在 `liveChildProgress()` / `inspectLiveChild()` 冷路径按需拼装；
 * 5. **O(1) `liveTurnsBySession` 索引**：`session/event` 常数时间定位，杜绝 O(N) 全表扫描。
 */

const LIVE_TAIL_CHARS = 4_000;
const TAIL_COMPACT_CHARS = LIVE_TAIL_CHARS * 2;
const TAIL_HEAD_COMPACT = 64;
const LIVE_RECENT_TOOLS = 10;

/**
 * @typedef {object} TailBuffer
 * @property {string[]} chunks
 * @property {number} head
 * @property {number} chars
 */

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
 * @property {TailBuffer} textTailBuf
 * @property {TailBuffer} reasoningTailBuf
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

/**
 * @typedef {object} ScopeBinding
 * @property {Set<ProgressContext>} callers
 * @property {ProgressContext | undefined} owner
 * @property {(() => void) | undefined} disposeStatus
 * @property {(() => void) | undefined} disposeEvent
 * @property {(() => void) | undefined} disposeStream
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

/** @returns {TailBuffer} */
function createTailBuffer() {
  return { chunks: [], head: 0, chars: 0 };
}

/**
 * Append a streaming delta in O(1) without allocating concatenated strings on
 * the hot path. Drops expired head chunks only when buffered chars exceed 2x
 * the tail window.
 * @param {TailBuffer} buf
 * @param {unknown} delta
 */
function appendTail(buf, delta) {
  if (typeof delta !== "string" || delta === "") return;
  buf.chunks.push(delta);
  buf.chars += delta.length;
  if (buf.chars > TAIL_COMPACT_CHARS) {
    while (
      buf.head < buf.chunks.length - 1 &&
      buf.chars - buf.chunks[buf.head].length >= LIVE_TAIL_CHARS
    ) {
      buf.chars -= buf.chunks[buf.head].length;
      buf.chunks[buf.head] = "";
      buf.head += 1;
    }
    if (buf.head >= TAIL_HEAD_COMPACT) {
      buf.chunks = buf.chunks.slice(buf.head);
      buf.head = 0;
    }
  }
}

/**
 * Materialize the trailing `maxChars` of a `TailBuffer` lazily on inspection.
 * @param {TailBuffer} buf
 * @param {number} [maxChars]
 * @returns {string}
 */
function readTail(buf, maxChars = LIVE_TAIL_CHARS) {
  if (buf.chars === 0) return "";
  const joined = buf.head === 0 ? buf.chunks.join("") : buf.chunks.slice(buf.head).join("");
  return joined.length <= maxChars ? joined : joined.slice(joined.length - maxChars);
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
    textTailBuf: createTailBuffer(),
    reasoningTailBuf: createTailBuffer(),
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
 * Resolve the Cordis scope key for `ctx` (by inspecting the `dsh.scope` symbol
 * along the prototype chain), falling back to `ctx.agents ?? ctx` when unscoped.
 * Ensures sibling plugins in the same preset scope share a single listener set.
 * @param {ProgressContext} ctx
 * @returns {object}
 */
function scopeKeyOf(ctx) {
  /** @type {object | null} */
  let cursor = ctx;
  while (cursor !== null && cursor !== Object.prototype) {
    for (const sym of Object.getOwnPropertySymbols(cursor)) {
      if (sym.description === "dsh.scope") {
        const value = /** @type {any} */ (cursor)[sym];
        if (value !== null && (typeof value === "object" || typeof value === "function")) {
          return value;
        }
      }
    }
    cursor = Object.getPrototypeOf(cursor);
  }
  return ctx.agents ?? ctx;
}

function createStore() {
  /** @type {Map<string, TurnState>} agentId -> mutable native turn state. */
  const liveTurns = new Map();
  /** @type {Map<string, TurnState>} sessionId -> mutable native turn state (O(1) lookup). */
  const liveTurnsBySession = new Map();
  /** @type {Map<string, ProgressWatermark>} `${parentId}\0${childId}` -> last peek watermark. */
  const watermarks = new Map();
  /** @type {Map<string, number>} `${parentId}\0${childId}` -> last manual check/wait timestamp. */
  const checkedAt = new Map();
  /** @type {Map<object, ScopeBinding>} scopeKey -> refcounted listener binding. */
  const scopeBindings = new Map();

  return { liveTurns, liveTurnsBySession, watermarks, checkedAt, scopeBindings };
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
 * Whether `agent` is a native child tracked by `child-progress`.
 * AgentPort `BridgeAgent` children expose their own `liveProgress()` directly,
 * so `child-progress` skips them to avoid duplicate stream work.
 * @param {LiveAgentLike | undefined} agent
 * @returns {agent is LiveAgentLike}
 */
function watchedNativeChild(agent) {
  return (
    agent !== undefined &&
    typeof agent.id === "string" &&
    typeof agent.liveProgress !== "function" &&
    typeof agent.session?.header?.parentSession === "string" &&
    agent.session.header.parentSession !== ""
  );
}

/**
 * Synchronize the lazy `agent/assistant-stream` subscription across active
 * scope bindings: attached ONLY while at least one native child is running.
 * @param {ReturnType<typeof createStore>} store
 */
function syncStreamSubscription(store) {
  const wantStream = store.liveTurns.size > 0;
  for (const binding of store.scopeBindings.values()) {
    if (wantStream) {
      if (binding.disposeStream === undefined && binding.owner !== undefined) {
        const owner = binding.owner;
        if (typeof owner.on === "function") {
          const off = owner.on("agent/assistant-stream", (/** @type {any} */ payload) => {
            handleAssistantStream(store, payload);
          });
          binding.disposeStream = typeof off === "function" ? off : () => {};
        }
      }
    } else if (binding.disposeStream !== undefined) {
      const off = binding.disposeStream;
      binding.disposeStream = undefined;
      try {
        off();
      } catch {
        // Already disposed during scope teardown.
      }
    }
  }
}

/**
 * @param {ReturnType<typeof createStore>} store
 * @param {LiveAgentLike} agent
 * @param {number} now
 * @returns {TurnState}
 */
function trackNativeChild(store, agent, now) {
  const existing = store.liveTurns.get(agent.id);
  if (existing !== undefined) return existing;
  const state = createTurnState(agent, now);
  store.liveTurns.set(agent.id, state);
  store.liveTurnsBySession.set(state.sessionId, state);
  syncStreamSubscription(store);
  return state;
}

/**
 * @param {ReturnType<typeof createStore>} store
 * @param {string} agentId
 */
function untrackNativeChild(store, agentId) {
  const state = store.liveTurns.get(agentId);
  if (state === undefined) return;
  store.liveTurns.delete(agentId);
  if (store.liveTurnsBySession.get(state.sessionId) === state) {
    store.liveTurnsBySession.delete(state.sessionId);
  }
  syncStreamSubscription(store);
}

/**
 * Handle one `agent/assistant-stream` event in O(1) with zero string copies.
 * @param {ReturnType<typeof createStore>} store
 * @param {any} payload
 */
function handleAssistantStream(store, payload) {
  if (store.liveTurns.size === 0) return;
  const frame = payload?.frame;
  const chunk = frame?.chunk;
  if (chunk === undefined || chunk === null) return;
  const agentId = payload?.agent?.id ?? frame?.sessionId;
  if (typeof agentId !== "string") return;
  const state = store.liveTurns.get(agentId);
  if (state === undefined) return;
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

/**
 * Handle one `session/event` in O(1) via `liveTurnsBySession`.
 * @param {ReturnType<typeof createStore>} store
 * @param {{ id?: string } | undefined} session
 * @param {any} event
 */
function handleSessionEvent(store, session, event) {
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
      let lastActive;
      for (const item of state.activeTools.values()) lastActive = item;
      setPhase(state, lastActive === undefined ? "llm-wait" : `tool:${lastActive.name}`, now);
      break;
    }
    case "assistant/message": {
      // If stream frames were not observed (e.g. non-streaming provider or test),
      // account for committed text/reasoning blocks here.
      if (state.textChars === 0 && state.reasoningChars === 0) {
        for (const block of event.data?.message?.content ?? []) {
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

/**
 * Mount the single shared listener set on `owner` for a scope binding.
 * @param {ReturnType<typeof createStore>} store
 * @param {ScopeBinding} binding
 * @param {ProgressContext} owner
 */
function mountBindingListeners(store, binding, owner) {
  binding.owner = owner;
  if (typeof owner.on !== "function") return;
  const offStatus = owner.on(
    "agent/status",
    (/** @type {{ agent?: LiveAgentLike, status?: string }} */ { agent, status }) => {
      if (agent === undefined || typeof agent.id !== "string") return;
      if (status !== "running") {
        untrackNativeChild(store, agent.id);
        return;
      }
      if (!watchedNativeChild(agent)) return;
      trackNativeChild(store, agent, Date.now());
    },
  );
  binding.disposeStatus = typeof offStatus === "function" ? offStatus : () => {};

  const offEvent = owner.on(
    "session/event",
    (/** @type {{ id?: string } | undefined} */ session, /** @type {any} */ event) => {
      handleSessionEvent(store, session, event);
    },
  );
  binding.disposeEvent = typeof offEvent === "function" ? offEvent : () => {};

  syncStreamSubscription(store);
}

/**
 * Tear down all listeners currently owned by `binding`.
 * @param {ScopeBinding} binding
 */
function unmountBindingListeners(binding) {
  for (const fn of [binding.disposeStream, binding.disposeEvent, binding.disposeStatus]) {
    if (typeof fn === "function") {
      try {
        fn();
      } catch {
        // Already disposed during scope teardown.
      }
    }
  }
  binding.disposeStream = undefined;
  binding.disposeEvent = undefined;
  binding.disposeStatus = undefined;
  binding.owner = undefined;
}

/**
 * Attach live event listeners once per Cordis scope so native turn phases and
 * stream counters stay warm with zero duplicate listeners.
 * @param {ProgressContext} ctx
 * @returns {ReturnType<typeof createStore>}
 */
export function attachChildProgress(ctx) {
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
    binding = {
      callers: new Set(),
      owner: undefined,
      disposeStatus: undefined,
      disposeEvent: undefined,
      disposeStream: undefined,
    };
    store.scopeBindings.set(scopeKey, binding);
  }
  if (binding.callers.has(ctx)) return store;
  binding.callers.add(ctx);

  if (binding.owner === undefined) {
    mountBindingListeners(store, binding, ctx);
  }

  const activeBinding = binding;
  const cleanup = () => {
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
