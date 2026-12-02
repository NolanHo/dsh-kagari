/**
 * `kagari-control` — model-facing send_message and list operations.
 *
 * send_message is a thin adapter over the native continuation manager; list
 * projects the direct-child or descendant catalog. One-shot native entries are
 * hidden; external AgentPort rows stay listable with their AgentPort label.
 */

import { peekActivity, rowActivity, usageBrief } from "../lib/activity.js";
import { briefAudit, getBrief } from "../lib/brief.js";
import { readChildName } from "../lib/name.js";
import { childStatus, directChildren, resolveChildRef } from "../lib/subagents.js";

export const name = "kagari-control";

export const inject = ["tools", "subagents", "agents", "sessionPersistence"];

/**
 * An external entry is a host-cataloged AgentPort child. `mode` is the host's
 * durable statement; `source` only covers a bridge row whose mode the host did
 * not record. Both observed bridge shapes (`source: "native"` and
 * `source: "external"`) are external children.
 */
function isExternal(entry) {
  return entry.mode === "external" || entry.source === "external";
}

/**
 * A live Agent's status is turn-level; the host's durable `activity` only says
 * a resident Session exists, so an external child between turns still reads
 * running. `activity` is only a fallback for an external row: a native row
 * keeps the baseline rule that no live Agent means inactive.
 */
/**
 * Status through the shared child rule, so the roster and the turn guard cannot
 * disagree about the same child.
 * @param ctx - preset context.
 * @param entry - one catalog entry.
 * @returns "running" or "inactive".
 */
function statusOf(ctx, entry) {
  return childStatus(ctx, entry);
}

async function project(ctx, entry, position, signal) {
  if (entry.kind === "diagnostic") {
    return {
      kind: "diagnostic",
      id: entry.id,
      reason: entry.reason,
      ...(position === undefined ? {} : { parent: position.parentId, depth: position.depth }),
    };
  }
  const external = isExternal(entry);
  if (!external && entry.mode !== "continuable") return undefined;
  // An external child has no `session/title` log of its own; its catalog `name`
  // or AgentPort label is the whole durable name. A continuable child keeps its
  // own durable title: the catalog `name` is only a reserved sibling name.
  const name = external ? (entry.name ?? entry.label) : await readChildName(ctx, entry.id, signal);
  const activity = await peekActivity(ctx, entry.id, signal);
  // A live external child's catalog row is fresher than its session log, which
  // AgentPort flushes only at settlement; the log fold covers everything else.
  const row = rowActivity(entry);
  const lastActivityAt = row.lastActivityAt ?? activity?.lastActivityAt;
  const lastActivityKind = row.lastActivityKind ?? activity?.lastActivityKind;
  const brief =
    (activity?.firstUserText === undefined ? undefined : briefAudit(activity.firstUserText)) ??
    getBrief(entry.id);
  const briefText = usageBrief(activity);
  const status = statusOf(ctx, entry);
  return {
    kind: "child",
    id: entry.id,
    label: entry.label,
    ...(name === undefined ? {} : { name }),
    status,
    settled: status !== "running",
    ...(brief === undefined ? {} : { briefComplete: brief }),
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
    ...(lastActivityKind === undefined ? {} : { lastActivityKind }),
    ...(entry.adapter === undefined ? {} : { adapter: entry.adapter }),
    ...(briefText === undefined ? {} : { usageBrief: briefText }),
    ...(position === undefined ? {} : { parent: position.parentId, depth: position.depth }),
  };
}

function render(entries) {
  if (entries.length === 0) return "(no sessions)";
  return entries
    .map((entry) => {
      const at = entry.parent === undefined ? "" : ` parent=${entry.parent} depth=${entry.depth}`;
      if (entry.kind !== "child") return `${entry.id} [diagnostic: ${entry.reason}]${at}`;
      const adapter = entry.adapter === undefined ? "" : ` adapter=${entry.adapter}`;
      const brief = entry.usageBrief === undefined ? "" : ` · ${entry.usageBrief}`;
      const kind = entry.lastActivityKind === undefined ? "" : ` (${entry.lastActivityKind})`;
      const active =
        entry.lastActivityAt === undefined
          ? ""
          : ` · active ${Math.round((Date.now() - entry.lastActivityAt) / 1000)}s ago${kind}`;
      return `${entry.id} [${entry.status}]${adapter}${at} — ${entry.name === undefined || entry.name === entry.label ? entry.label : `${entry.name} (${entry.label})`}${brief}${active}`;
    })
    .join("\n");
}

const itemSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "id"],
  properties: {
    kind: { type: "string" },
    id: { type: "string" },
    label: { type: "string" },
    name: { type: "string" },
    status: { type: "string" },
    settled: { type: "boolean" },
    lastActivityAt: { type: "number" },
    lastActivityKind: { type: "string" },
    adapter: { type: "string" },
    usageBrief: { type: "string" },
    briefComplete: {
      type: "object",
      additionalProperties: false,
      properties: {
        goal: { type: "boolean" },
        acceptance: { type: "boolean" },
        constraints: { type: "boolean" },
        scope: { type: "boolean" },
        interaction: { type: "boolean" },
      },
    },
    parent: { type: "string" },
    depth: { type: "number" },
    reason: { type: "string" },
    childId: { type: "string" },
    settledAt: { type: "number" },
    attempts: { type: "number" },
  },
};

function resultCard(title, text) {
  return { card: "generic", title, content: [{ type: "text", text }] };
}

/**
 * dsh injects the child-side parent guidance ("Your parent agent id is …") only
 * when the child's own send_message carries this marker. A composition that
 * registers its own send_message without it leaves every child unable to learn
 * its parent's id. Same world-readable symbol dsh looks for.
 */
const ADJACENT_SEND_MESSAGE = Symbol.for("dsh.subagent.adjacentAgentSendMessageTool");

/** @param {object} definition - the tool definition to mark. @returns {object} the same definition. */
function withAdjacentMarker(definition) {
  Object.defineProperty(definition, ADJACENT_SEND_MESSAGE, { value: true });
  return definition;
}

export function apply(ctx) {
  ctx.tools.register(
    withAdjacentMarker({
      name: "send_message",
      description:
        // 中文：支持按直接子代理名称（list_agents 的 name）、durable session id
        // 或字面量 "parent" 发消息；运行中目标在下一步消费，空闲目标开新一轮。
        "Send a message to a session by name or id. A working session receives it at its next step; an idle session starts a new turn. Returns delivery confirmation, not the answer.",
      parameters: {
        type: "object",
        properties: {
          agent: {
            type: "string",
            description:
              'Direct child name from `list_agents`, durable session id, or the literal "parent" to address this session\'s own parent (a running child may message its parent).',
          },
          message: { type: "string", description: "Message to deliver." },
        },
        required: ["agent", "message"],
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["messageId"],
          properties: { messageId: { type: "string" } },
        },
        render: (args, value) => [
          { type: "text", text: `message ${value.messageId} delivered to ${args.agent}` },
        ],
      },
      presentCall(args) {
        return { card: "generic", title: `Send to ${args.agent}` };
      },
      presentResult(args, value) {
        return resultCard("Message delivered", `${value.messageId} → ${args.agent}`);
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const sender = exec.agent;
        if (sender === undefined) throw new Error("send_message requires a calling agent");
        // A running child addresses its parent by symbol: the exact id format a
        // child can see in its own prompt is not the id this tool accepts.
        let targetId = args.agent;
        if (targetId === "parent") {
          const parentId = sender.session?.header?.parentSession;
          if (typeof parentId !== "string" || parentId === "") {
            throw new Error("send_message: this session has no parent to address");
          }
          targetId = parentId;
        } else {
          // Resolve direct-child names consistently with `wait_agent` and
          // `interrupt_agent`; fall back to the raw value for non-direct tree
          // targets or raw session ids that `ctx.subagents.sendMessage` authorizes.
          try {
            const entries = await directChildren(ctx, sender.id, exec.signal);
            const resolved = await resolveChildRef(ctx, sender, targetId, entries, exec.signal);
            if (resolved !== undefined) targetId = resolved;
          } catch (error) {
            if (error instanceof Error && error.message.startsWith("ambiguous child")) throw error;
          }
        }
        const messageId = await ctx.subagents.sendMessage(
          sender,
          targetId,
          [{ type: "text", text: args.message }],
          { signal: exec.signal },
        );
        return { messageId };
      },
    }),
  );

  ctx.tools.register({
    name: "list_agents",
    // 中文：list 返回自己启动的会话——id、持久名、label 与 running/inactive 状态；
    // 外部 AgentPort 行额外带 adapter 与最新活动类型。children（默认）列直接子会话，
    // descendants 列整棵树并带 parent/depth。
    description:
      "List the sessions you started: ids, durable names, labels, and running/inactive status. An external AgentPort row also carries its adapter and its newest activity kind. children (default) lists direct children; descendants lists the whole tree with parent and depth.",
    parameters: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["children", "descendants"],
          description: "children (default) or descendants.",
        },
        status: {
          type: "string",
          enum: ["running", "inactive", "dormant", "settled"],
          description: "Optional status filter; dormant/settled are aliases for inactive.",
        },
      },
    },
    output: {
      schema: {
        type: "array",
        items: itemSchema,
      },
      render: (_args, entries) => [{ type: "text", text: render(entries) }],
    },
    presentCall() {
      return { card: "generic", title: "List sessions" };
    },
    presentResult(_args, entries) {
      return resultCard("Sessions", render(entries));
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent;
      if (parent === undefined) throw new Error("list_agents requires a calling agent");
      if (args.scope === "descendants") {
        const entries = await ctx.subagents.listDescendants(parent.id, exec.signal);
        return (await Promise.all(entries.map((entry) => project(ctx, entry, entry, exec.signal))))
          .filter((entry) => entry !== undefined)
          .filter(
            (entry) =>
              args.status === undefined ||
              entry.status === args.status ||
              (entry.status === "inactive" &&
                (args.status === "dormant" || args.status === "settled")),
          );
      }
      const entries = await directChildren(ctx, parent.id, exec.signal);
      return (
        await Promise.all(entries.map((entry) => project(ctx, entry, undefined, exec.signal)))
      )
        .filter((entry) => entry !== undefined)
        .filter(
          (entry) =>
            args.status === undefined ||
            entry.status === args.status ||
            (entry.status === "inactive" &&
              (args.status === "dormant" || args.status === "settled")),
        );
    },
  });
}
