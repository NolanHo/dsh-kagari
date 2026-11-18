/**
 * `kagari-orders` — the delivery gate.
 *
 * A child's settlement is the only moment the order can learn what happened:
 * the closing message either carries a report or it does not. This plugin
 * watches `subagent/end`, finds the order the child was dispatched against, and
 * hands the closing text to the gate. Nothing here blocks the child — the
 * child already finished; what changes is whether the order may call itself
 * done.
 */

import { deliver } from "./lib/gate.js";
import { createOrderStore } from "./lib/store.js";

export const name = "kagari-orders";

/** Terminal facts arrive through the subagent service. */
export const inject = ["subagents"];

/**
 * Join the text blocks of a closing message.
 * @param {unknown} blocks - `subagent/end.lastAssistantMessage`.
 * @returns {string}
 */
function textOf(blocks) {
  if (!Array.isArray(blocks)) return "";
  const parts = [];
  for (const block of blocks) {
    if (
      block !== null &&
      typeof block === "object" &&
      block.type === "text" &&
      typeof block.text === "string"
    ) {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * @param {object} ctx - plugin context.
 * @param {{ base?: string }} [config] - optional store root override.
 */
export function apply(ctx, config = {}) {
  const base =
    typeof config.base === "string" && config.base.trim() !== "" ? config.base.trim() : undefined;
  /** @type {Map<string, ReturnType<typeof createOrderStore>>} */
  const stores = new Map();

  /**
   * @param {string} sessionId
   */
  function storeFor(sessionId) {
    let store = stores.get(sessionId);
    if (store === undefined) {
      store = createOrderStore({ sessionId, ...(base === undefined ? {} : { base }) });
      stores.set(sessionId, store);
    }
    return store;
  }

  /**
   * @param {{ parentSessionId: string, id: string, lastAssistantMessage?: unknown }} info
   */
  async function settle(info) {
    try {
      const store = storeFor(info.parentSessionId);
      const orders = await store.list();
      const order = orders.find((candidate) => candidate.childId === info.id);
      if (order === undefined || order.state !== "working") return;
      await deliver(store, order.id, textOf(info.lastAssistantMessage));
    } catch (error) {
      ctx.logger?.warn?.("kagari-orders: delivery gate failed", error);
    }
  }

  ctx.effect(() => ctx.on("subagent/end", (info) => void settle(info)), "kagari-orders.delivery");
}
