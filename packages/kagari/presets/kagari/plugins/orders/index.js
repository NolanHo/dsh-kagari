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

import { basename, dirname } from "node:path";
import { deliver, recordScopeCheck, tryFinish } from "./lib/gate.js";
import { createOrderStore, createOrderStoreAt } from "./lib/store.js";
import { summarize } from "./lib/order.js";

export const name = "kagari-orders";

/** Terminal facts arrive through the subagent service. */
export const inject = ["tools", "agents"];

/** Kinds a child may post on its own order; verdicts belong to reviewers. */
const CHILD_KINDS = ["note", "question", "answer"];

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
   * Mirror a terminal order onto its Team task, one direction only: the order
   * finishes the plan row. A missing Team service, a missing task, or a revision
   * conflict is recorded on the thread and never rolls the order back.
   * @param {object} order
   * @param {"complete" | "release"} action
   */
  async function syncTask(order, action) {
    if (order.taskId === undefined) return;
    const teams = typeof ctx.get === "function" ? ctx.get("agentTeams") : ctx.agentTeams;
    if (teams === undefined || teams === null) return;
    const agent = ctx.agents?.get(order.parent);
    if (agent === undefined) return;
    try {
      const task = teams.getTask(agent, order.taskId);
      if (task === undefined) throw new Error(`team task ${order.taskId} not found`);
      if (action === "complete" && task.status === "completed") return;
      if (action === "release" && task.status === "pending") return;
      await teams.updateTask(agent, {
        taskId: order.taskId,
        expectedRevision: task.revision,
        action,
      });
    } catch (error) {
      const store = storeFor(order.parent);
      await store.comment(order.id, {
        author: "system",
        kind: "event",
        body: `team task ${order.taskId} not updated (${error instanceof Error ? error.message : String(error)}); the order keeps its state`,
      });
    }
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
      const result = await deliver(store, order.id, textOf(info.lastAssistantMessage));
      const current = (await store.get(order.id)) ?? order;
      await recordScopeCheck(store, current);
      if (result.outcome === "done" && result.order !== undefined) {
        await syncTask(result.order, "complete");
        // A review order finishing may be the last thing the reviewed order
        // was waiting for; re-check it so the dispatcher need not redispatch.
        if (result.order.reviews !== undefined) {
          const reviewed = await tryFinish(store, result.order.reviews);
          if (reviewed.outcome === "done" && reviewed.order !== undefined) {
            await syncTask(reviewed.order, "complete");
          }
        }
      }
    } catch (error) {
      ctx.logger?.warn?.("kagari-orders: delivery gate failed", error);
      try {
        const store = storeFor(info.parentSessionId);
        const orders = await store.list();
        const order = orders.find((candidate) => candidate.childId === info.id);
        if (order !== undefined) {
          await store.comment(order.id, {
            author: "system",
            kind: "event",
            body: `delivery gate failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      } catch {
        // Nothing left to record onto; the warning above stays the only trace.
      }
    }
  }

  /**
   * Resolve the store and order a tool call refers to. A child carries the
   * order file path from its identity card; the dispatcher names the order id
   * inside its own session.
   * @param {{ order_id?: string, order_file?: string }} args
   * @param {string} caller - calling session id.
   */
  async function locate(args, caller) {
    if (typeof args.order_file === "string" && args.order_file.trim() !== "") {
      const file = args.order_file.trim();
      const store = createOrderStoreAt({ dir: dirname(file) });
      const derived = basename(file).replace(/\.json$/u, "");
      const id = args.order_id ?? derived;
      if (id === undefined || id === "")
        throw new Error("orders: cannot derive the order id from order_file");
      const order = await store.get(id);
      if (order === undefined) throw new Error(`orders: no order at ${file}`);
      return { store, order };
    }
    if (typeof args.order_id !== "string" || args.order_id.trim() === "") {
      throw new Error("orders: give order_id (and order_file when posting from a child)");
    }
    const store = storeFor(caller);
    const order = await store.get(args.order_id.trim());
    if (order === undefined) throw new Error(`orders: unknown order ${args.order_id}`);
    return { store, order };
  }

  ctx.tools.register({
    name: "order_list",
    description:
      "List this session's work orders with state, goal, risk, last comment, and unread count.",
    parameters: { type: "object", properties: {} },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          orders: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                state: { type: "string" },
                risk: { type: "string" },
                goal: { type: "string" },
                summary: { type: "string" },
                unread: { type: "integer" },
                acceptance: { type: "array", items: { type: "string" } },
                verdict: { type: "string" },
                comments: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: { kind: { type: "string" }, body: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.orders.length === 0
              ? "(no orders)"
              : value.orders
                  .map(
                    (order) =>
                      `${order.id} [${order.state}] ${order.goal}${order.unread === 0 ? "" : ` · unread ${order.unread}`}`,
                  )
                  .join("\n"),
        },
      ],
    },
    async execute(_args, exec) {
      const caller = exec.agent?.id;
      if (caller === undefined) throw new Error("order_list requires a calling agent");
      const store = storeFor(caller);
      const orders = await store.list();
      return {
        orders: await Promise.all(
          orders.map(async (order) => ({
            id: order.id,
            state: order.state,
            risk: order.risk,
            goal: order.goal,
            summary: summarize(order),
            unread: await store.unread(order.id, caller),
            acceptance: order.acceptance.map(
              (item) => `${item.claim} — ${item.verify.kind}: ${item.verify.spec}`,
            ),
            ...(order.report?.verdict === undefined ? {} : { verdict: order.report.verdict }),
            comments: order.comments
              .slice(-5)
              .map((comment) => ({ kind: comment.kind, body: comment.body })),
          })),
        ),
      };
    },
  });

  ctx.tools.register({
    name: "order_comment",
    description:
      'Post a comment on an order thread: "note" to explain, "question" to ask the dispatcher, "answer" to reply. A question blocks the order until answered. Comments are append-only.',
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        order_file: {
          type: "string",
          description: "Order file path from the identity card (children only).",
        },
        kind: { type: "string", enum: ["note", "question", "answer"] },
        body: { type: "string" },
      },
      required: ["kind", "body"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          orderId: { type: "string" },
          state: { type: "string" },
          comments: { type: "integer" },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: `order ${value.orderId}: ${value.state} (${value.comments} comments)`,
        },
      ],
    },
    async execute(args, exec) {
      const caller = exec.agent?.id;
      if (caller === undefined) throw new Error("order_comment requires a calling agent");
      const { store, order } = await locate(args, caller);
      const isParent = order.parent === caller;
      if (!isParent && !CHILD_KINDS.includes(args.kind)) {
        throw new Error(`order_comment: a child may post ${CHILD_KINDS.join(", ")} only`);
      }
      let updated = await store.comment(order.id, {
        author: caller,
        kind: args.kind,
        body: args.body,
      });
      if (isParent && args.kind === "answer" && updated.state === "blocked") {
        updated = await store.transition(order.id, "working");
      } else if (!isParent && args.kind === "question" && updated.state === "working") {
        updated = await store.transition(order.id, "blocked");
      }
      await store.markRead(order.id, caller);
      return { orderId: updated.id, state: updated.state, comments: updated.comments.length };
    },
  });

  ctx.tools.register({
    name: "order_state",
    description:
      'Change an order state as its dispatcher: "abort" ends it with a reason, "block" and "unblock" mark a stall. Dispatchers only; children post comments instead.',
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        order_file: {
          type: "string",
          description: "Order file path from the identity card (children only).",
        },
        action: { type: "string", enum: ["abort", "block", "unblock"] },
        reason: { type: "string" },
      },
      required: ["order_id", "action"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { orderId: { type: "string" }, state: { type: "string" } },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: `order ${value.orderId}: ${value.state}`,
        },
      ],
    },
    async execute(args, exec) {
      const caller = exec.agent?.id;
      if (caller === undefined) throw new Error("order_state requires a calling agent");
      const { store, order } = await locate(args, caller);
      if (order.parent !== caller)
        throw new Error("order_state: only the dispatcher may change an order state");
      const next =
        args.action === "abort" ? "aborted" : args.action === "block" ? "blocked" : "working";
      const updated = await store.transition(order.id, next);
      if (typeof args.reason === "string" && args.reason.trim() !== "") {
        await store.comment(order.id, {
          author: "system",
          kind: "event",
          body: args.reason.trim(),
        });
      }
      if (updated.state === "aborted") await syncTask(updated, "release");
      return { orderId: updated.id, state: updated.state };
    },
  });

  ctx.effect(() => ctx.on("subagent/end", (info) => void settle(info)), "kagari-orders.delivery");
}
