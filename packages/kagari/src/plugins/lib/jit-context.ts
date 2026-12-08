/**
 * KV-Cache-safe Just-In-Time (JIT) situational context injection helpers.
 *
 * 中文说明：把情境型规则（例如代码探索引导、卡死升级协议、编辑后未验证提醒）
 * 移出常驻系统提示词，改在真实触发条件命中时通过 `tools/post-execute` 的
 * `additionalContexts` 注入。由于只追加在当前 step 的动态上下文之后、绝不改写
 * `systemPrompt`，对前缀 KV-Cache 零破坏；按 `WeakMap<object, Set<string>>`
 * 记录每个 agent 已投递过的 key，避免反复刷屏。
 * @module plugins/lib/jit-context
 */

import { createNoticeMessage } from "./notice.ts";

export interface PostExecuteDecisionWithContexts {
  readonly kind?: string;
  readonly additionalContexts?: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface JitNoticeSpec {
  readonly source: string;
  readonly text: string;
  readonly summary: string;
}

/**
 * Per-agent one-shot tracker backed by a `WeakMap` so disposed agents GC cleanly.
 */
export interface JitOnceTracker {
  /** Whether `key` has already been emitted for `agent`. */
  has(agent: object, key: string): boolean;
  /** Mark `key` emitted for `agent`; returns `true` only on the first call. */
  claim(agent: object, key: string): boolean;
  /** Reset all emitted keys for `agent` (e.g. on a fresh user turn if desired). */
  clear(agent: object): void;
}

/** Create an isolated per-agent one-shot JIT tracker. */
export function createJitOnceTracker(): JitOnceTracker {
  const seen = new WeakMap<object, Set<string>>();
  return {
    has(agent: object, key: string): boolean {
      return seen.get(agent)?.has(key) === true;
    },
    claim(agent: object, key: string): boolean {
      let keys = seen.get(agent);
      if (keys === undefined) {
        keys = new Set();
        seen.set(agent, keys);
      }
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
    clear(agent: object): void {
      seen.delete(agent);
    },
  };
}

/**
 * Append one or more JIT plugin notices onto a `tools/post-execute` decision
 * without mutating the incoming decision object or dropping existing contexts.
 */
export function attachJitContexts<T extends PostExecuteDecisionWithContexts>(
  decision: T,
  notices: readonly JitNoticeSpec[],
): T {
  if (notices.length === 0) return decision;
  const injected = notices.map((spec) =>
    createNoticeMessage(spec.source, spec.text, spec.summary),
  );
  const existing = Array.isArray(decision?.additionalContexts) ? decision.additionalContexts : [];
  return {
    ...decision,
    additionalContexts: [...injected, ...existing],
  };
}
