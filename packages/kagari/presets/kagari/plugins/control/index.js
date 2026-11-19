/**
 * `kagari-control` — model-facing send_message and list operations.
 *
 * send_message is a thin adapter over the native continuation manager; list
 * projects the direct-child or descendant catalog. One-shot native entries are
 * hidden; external AgentPort rows stay listable with their AgentPort label.
 */

import { peekActivity, rowActivity, usageBrief } from "../lib/activity.js";
import { lastSettlement } from "../lib/child-log.js";
import { sharedLedger } from "../lib/wake-ledger.js";
import { briefAudit, getBrief } from "../lib/brief.js";
import { readChildName } from "../lib/name.js";
import { sharedWatches } from "../lib/watch.js";
import { directChildren } from "../lib/subagents.js";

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
function statusOf(ctx, entry, external) {
  const agent = ctx.agents?.get?.(entry.id);
  if (agent !== undefined) return agent.status === "running" ? "running" : "inactive";
  return external && entry.activity === "running" ? "running" : "inactive";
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
  const status = statusOf(ctx, entry, external);
  return {
    kind: "child",
    id: entry.id,
    label: entry.label,
    ...(name === undefined ? {} : { name }),
    status,
    settled: status !== "running",
    pendingSettlements: sharedLedger().pendingCount(entry.id),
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
      if (entry.kind === "pending") {
        return `${entry.childId} [${entry.status}] settled ${new Date(entry.settledAt).toISOString()} attempts=${entry.attempts}`;
      }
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
    pendingSettlements: { type: "number" },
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
        "Send a message to a session by id. A working session receives it at its next step; an idle session starts a new turn. Returns delivery confirmation, not the answer.",
      parameters: {
        type: "object",
        properties: {
          agent_id: {
            type: "string",
            description:
              'Direct child session id, or the literal "parent" to address this session\'s own parent (a running child may message its parent).',
          },
          message: { type: "string", description: "Message to deliver." },
        },
        required: ["agent_id", "message"],
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["messageId"],
          properties: { messageId: { type: "string" } },
        },
        render: (args, value) => [
          { type: "text", text: `message ${value.messageId} delivered to ${args.agent_id}` },
        ],
      },
      presentCall(args) {
        return { card: "generic", title: `Send to ${args.agent_id}` };
      },
      presentResult(args, value) {
        return resultCard("Message delivered", `${value.messageId} → ${args.agent_id}`);
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const sender = exec.agent;
        if (sender === undefined) throw new Error("send_message requires a calling agent");
        // A running child addresses its parent by symbol: the exact id format a
        // child can see in its own prompt is not the id this tool accepts.
        let targetId = args.agent_id;
        if (targetId === "parent") {
          const parentId = sender.session?.header?.parentSession;
          if (typeof parentId !== "string" || parentId === "") {
            throw new Error("send_message: this session has no parent to address");
          }
          targetId = parentId;
        }
        // Read the child's last settlement before delivering: everything at or
        // before it belongs to an earlier turn, and the new epoch must wait for a
        // newer one.
        const baseline = await lastSettlement(ctx, targetId).catch(() => undefined);
        const messageId = await ctx.subagents.sendMessage(
          sender,
          targetId,
          [{ type: "text", text: args.message }],
          { signal: exec.signal },
        );
        // A follow-up message opens a new turn on the same continuable child, and
        // that turn publishes no manager lifecycle edge. Watch it from this
        // delivery. Only a direct child is watched: a resident child may message
        // its parent, and that direction has no settlement to observe.
        try {
          const target = await ctx.sessionPersistence.open(targetId, "read");
          try {
            if (target.header?.parentSession === sender.id) {
              const watches = sharedWatches();
              const watched = watches.get(targetId);
              const settledSinceEpoch =
                watched !== undefined &&
                baseline !== undefined &&
                baseline.settledAt > (watched.since ?? 0);
              if (
                watched !== undefined &&
                watched.settledAt === undefined &&
                watched.phase !== "idle" &&
                !settledSinceEpoch
              ) {
                // The child is mid-turn: the message joins that turn and the
                // existing watch already covers it.
              } else if (watched !== undefined) {
                // A settlement the observers saw but the ledger has not recorded
                // yet must survive the epoch change; otherwise it is lost with
                // the replaced record.
                let preserved = true;
                const observedAt = watched.settledAt ?? baseline?.settledAt;
                const observedTurn = watched.settledTurn ?? baseline?.turn;
                const observedStop = watched.settledStopReason ?? baseline?.stopReason;
                if (observedAt !== undefined) {
                  try {
                    sharedLedger().recordPending({
                      parentId: watched.parentId,
                      childId: watched.childId,
                      settledAt: observedAt,
                      ...(observedTurn === undefined ? {} : { turn: observedTurn }),
                      outcome:
                        observedStop === "completed"
                          ? "success"
                          : observedStop === undefined
                            ? "unknown"
                            : "failure",
                      stopReason: observedStop,
                    });
                    sharedLedger().flush();
                  } catch {
                    preserved = false;
                  }
                }
                if (preserved) {
                  watches.open({
                    parentId: sender.id,
                    childId: targetId,
                    startedAt: Date.now(),
                    since: observedAt ?? watched.since ?? 0,
                    restart: true,
                  });
                }
              } else {
                watches.open({
                  parentId: sender.id,
                  childId: targetId,
                  startedAt: Date.now(),
                  since: baseline?.settledAt ?? 0,
                });
              }
            }
          } finally {
            await target.close();
          }
        } catch (error) {
          ctx.logger?.warn?.("kagari-control: child watch not persisted", error);
        }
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
        include: {
          type: "string",
          enum: ["pending"],
          description:
            "include=pending returns your uncollected settlements instead of session rows.",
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
      if (args.include === "pending") {
        return sharedLedger()
          .entriesFor(parent.id)
          .map((entry) => ({
            kind: "pending",
            id: entry.childId,
            childId: entry.childId,
            settledAt: entry.settledAt,
            status: entry.status,
            attempts: entry.attempts,
          }));
      }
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
