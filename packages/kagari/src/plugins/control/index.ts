/**
 * `kagari-control` — model-facing send_message and list_agents operations.
 *
 * send_message is a thin adapter over the native continuation manager;
 * list_agents projects the direct-child or descendant catalog, and when called
 * with `agent` returns live incremental progress deltas since the parent's last
 * check (phase, duration, +Δ text/reasoning/tool calls, recent tools, adapter
 * warnings, and output tail), advancing the parent's inspection watermark and
 * resetting the 10-minute child monitor reminder.
 * @module plugins/control
 */

import type {
  ContentBlockLike,
  KagariContext,
  SessionEventLike,
  SubagentEntry,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { foldActivity, rowActivity, usageBrief } from "../lib/activity.ts";
import { briefAudit, getBrief, type BriefAudit } from "../lib/brief.ts";
import {
  attachChildProgress,
  inspectLiveChild,
  liveChildProgress,
  type LiveProgressInspection,
} from "../lib/child-progress.ts";
import { scopeKeyOf } from "../lib/cordis-identity.ts";
import { formatDuration } from "../lib/duration.ts";
import { errorMessage } from "../lib/errors.ts";
import { type ExtendedToolsService, requireService } from "../lib/host-services.ts";
import { isMnemonAgentId } from "../lib/mnemon.ts";
import { extractChildName } from "../lib/name.ts";
import { readSessionLog } from "../lib/session-read.ts";
import { childStatus, directChildren, resolveChildRef } from "../lib/subagents.ts";

export const name = "kagari-control";

export const inject = ["tools", "subagents", "agents", "sessionPersistence"];

interface DiagnosticRosterEntry {
  readonly kind: "diagnostic";
  readonly id: string;
  readonly reason?: string;
  readonly parent?: string;
  readonly depth?: number;
}

interface ChildRosterEntry {
  readonly kind: "child";
  readonly id: string;
  readonly label?: string;
  readonly name?: string;
  readonly status: "running" | "inactive";
  readonly settled: boolean;
  readonly phase?: string;
  readonly briefComplete?: BriefAudit;
  readonly lastActivityAt?: number;
  readonly lastActivityKind?: string;
  readonly adapter?: string;
  readonly usageBrief?: string;
  readonly parent?: string;
  readonly depth?: number;
}

type RosterEntry = DiagnosticRosterEntry | ChildRosterEntry;

interface RunningInspection extends LiveProgressInspection {
  readonly kind: "inspection";
  readonly id: string;
  readonly name?: string;
  readonly label?: string;
  readonly adapter?: string;
  readonly status: "running";
  readonly settled: false;
}

interface SettledInspection {
  readonly kind: "inspection";
  readonly id: string;
  readonly name?: string;
  readonly label?: string;
  readonly adapter?: string;
  readonly status: "inactive";
  readonly settled: true;
  readonly usageBrief?: string;
  readonly textTail?: string;
}

type InspectionResult = RunningInspection | SettledInspection;

type ListAgentsOutput = readonly RosterEntry[] | InspectionResult;

interface SendMessageOutput {
  readonly messageId: string;
}

function isExternal(entry: SubagentEntry): boolean {
  return entry.mode === "external" || entry.source === "external";
}

function statusOf(ctx: KagariContext, entry: SubagentEntry): "running" | "inactive" {
  return childStatus(ctx, entry);
}

/** Extract tail text of the last assistant message from an already-read session log. */
function extractSettledTail(
  events: readonly SessionEventLike[],
  tailChars: number,
): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type !== "assistant/message") continue;
    const msg = event.data?.message as
      | { readonly content?: readonly ContentBlockLike[] }
      | undefined;
    const parts: string[] = [];
    for (const block of msg?.content ?? []) {
      if (block?.type === "text" && typeof block.text === "string" && block.text !== "") {
        parts.push(block.text);
      }
    }
    if (parts.length > 0) {
      const joined = parts.join("\n");
      return joined.length <= tailChars ? joined : joined.slice(joined.length - tailChars);
    }
  }
  return undefined;
}

async function project(
  ctx: KagariContext,
  briefScope: object,
  entry: SubagentEntry,
  position: SubagentEntry | undefined,
  signal: AbortSignal | undefined,
): Promise<RosterEntry | undefined> {
  if (isMnemonAgentId(entry.id) || isMnemonAgentId(position?.parentId)) return undefined;
  if (entry.kind === "diagnostic") {
    return {
      kind: "diagnostic",
      id: entry.id,
      ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
      ...(position?.parentId === undefined ? {} : { parent: position.parentId }),
      ...(position?.depth === undefined ? {} : { depth: position.depth }),
    };
  }
  const external = isExternal(entry);
  if (!external && entry.mode !== "continuable") return undefined;
  const log = await readSessionLog(ctx, entry.id, signal);
  const childName = external
    ? (entry.name ?? entry.label)
    : log === undefined
      ? undefined
      : extractChildName(log.events);
  const activity = log === undefined ? undefined : foldActivity(log.events, log.inherited);
  const row = rowActivity(entry);
  const lastActivityAt = row.lastActivityAt ?? activity?.lastActivityAt;
  const lastActivityKind = row.lastActivityKind ?? activity?.lastActivityKind;
  const brief =
    (activity?.firstUserText === undefined ? undefined : briefAudit(activity.firstUserText)) ??
    getBrief(entry.id, briefScope);
  const briefText = usageBrief(activity);
  const status = statusOf(ctx, entry);
  let phase = typeof entry.phase === "string" ? entry.phase : undefined;
  if (phase === undefined && status === "running") {
    const live = liveChildProgress(ctx, entry.id);
    if (live !== undefined && (live.eventCount > 0 || live.phase !== "llm-wait")) {
      phase = live.phase;
    }
  }
  const adapter = typeof entry.adapter === "string" ? entry.adapter : undefined;
  return {
    kind: "child",
    id: entry.id,
    ...(entry.label === undefined ? {} : { label: entry.label }),
    ...(childName === undefined ? {} : { name: childName }),
    status,
    settled: status !== "running",
    ...(phase === undefined ? {} : { phase }),
    ...(brief === undefined ? {} : { briefComplete: brief }),
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
    ...(lastActivityKind === undefined ? {} : { lastActivityKind }),
    ...(adapter === undefined ? {} : { adapter }),
    ...(briefText === undefined ? {} : { usageBrief: briefText }),
    ...(position?.parentId === undefined ? {} : { parent: position.parentId }),
    ...(position?.depth === undefined ? {} : { depth: position.depth }),
  };
}

function renderRoster(entries: readonly RosterEntry[]): string {
  if (entries.length === 0) return "(no sessions)";
  return entries
    .map((entry) => {
      const at = `${entry.parent === undefined ? "" : ` parent=${entry.parent}`}${entry.depth === undefined ? "" : ` depth=${entry.depth}`}`;
      if (entry.kind !== "child") {
        return `${entry.id} [diagnostic: ${entry.reason ?? "unknown"}]${at}`;
      }
      const adapter = entry.adapter === undefined ? "" : ` adapter=${entry.adapter}`;
      const brief = entry.usageBrief === undefined ? "" : ` · ${entry.usageBrief}`;
      const kind = entry.lastActivityKind === undefined ? "" : ` (${entry.lastActivityKind})`;
      const phaseTag =
        entry.status === "running" && typeof entry.phase === "string" ? ` · ${entry.phase}` : "";
      const active =
        entry.lastActivityAt === undefined
          ? ""
          : ` · active ${Math.round((Date.now() - entry.lastActivityAt) / 1000)}s ago${kind}`;
      const display =
        entry.name === undefined
          ? (entry.label ?? "(unlabelled)")
          : entry.label === undefined || entry.name === entry.label
            ? entry.name
            : `${entry.name} (${entry.label})`;
      return `${entry.id} [${entry.status}${phaseTag}]${adapter}${at} — ${display}${brief}${active}`;
    })
    .join("\n");
}

function renderInspection(info: InspectionResult): string {
  const title =
    info.name === undefined || info.name === info.label
      ? `${info.id} (${info.label ?? "child"})`
      : info.label === undefined
        ? `${info.name} (${info.id})`
        : `${info.name} (${info.id}, ${info.label})`;
  if (info.status !== "running") {
    const lines = [
      `${title} [${info.status}${info.adapter ? ` · ${info.adapter}` : ""}]`,
      ...(info.usageBrief ? [`- usage: ${info.usageBrief}`] : []),
      ...(info.textTail
        ? ["", "last output tail:", info.textTail]
        : ["", "(no recorded assistant output)"]),
    ];
    return lines.join("\n");
  }
  const d = info.delta;
  const windowLabel = info.firstCheck
    ? "totals since turn start"
    : `delta since last check (${formatDuration(info.sinceLastCheckMs ?? 0)} ago)`;
  const deltaParts = [
    `+${d.textChars} text chars`,
    ...(d.reasoningChars > 0 ? [`+${d.reasoningChars} reasoning chars`] : []),
    `+${d.toolCalls} tool calls`,
    ...(d.toolErrors > 0 ? [`${d.toolErrors} errors`] : []),
  ];
  const lines = [
    `${title} [running · ${info.carrier}]`,
    `- turn: ${formatDuration(info.turnElapsedMs)} · phase: ${info.phase} (${formatDuration(info.phaseElapsedMs)}) · last activity: ${formatDuration(info.silentMs)} ago`,
    `- ${windowLabel}: ${deltaParts.join(", ")} (total: ${info.totals.textChars} text, ${info.totals.reasoningChars} reasoning, ${info.totals.toolCallCount} tools)`,
  ];
  if (info.lastNote !== undefined) {
    lines.push(`- adapter note: ${info.lastNote.message}`);
  }
  if (Array.isArray(info.recentTools) && info.recentTools.length > 0) {
    const toolsSummary = info.recentTools
      .slice(-8)
      .map((t) => `${t.name}[${t.status}]`)
      .join(" → ");
    lines.push(`- recent tools: ${toolsSummary}`);
  }
  if (typeof info.newText === "string" && info.newText !== "") {
    lines.push("", "new output since last check:", info.newText);
  } else if (typeof info.textTail === "string" && info.textTail !== "") {
    lines.push("", "recent output tail (unchanged since last check):", info.textTail);
  } else if (typeof info.reasoningTail === "string" && info.reasoningTail !== "") {
    lines.push("", "recent reasoning tail:", info.reasoningTail);
  } else {
    lines.push("", "(no streamed text output yet)");
  }
  return lines.join("\n");
}

function renderOutput(value: ListAgentsOutput): string {
  if (Array.isArray(value)) return renderRoster(value);
  return renderInspection(value as InspectionResult);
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
    phase: { type: "string" },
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

const toolEntrySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "status", "startedAt"],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    status: { type: "string" },
    startedAt: { type: "number" },
    finishedAt: { type: "number" },
  },
};

const inspectionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "id", "status", "settled"],
  properties: {
    kind: { type: "string", const: "inspection" },
    id: { type: "string" },
    name: { type: "string" },
    label: { type: "string" },
    adapter: { type: "string" },
    status: { type: "string" },
    settled: { type: "boolean" },
    carrier: { type: "string" },
    phase: { type: "string" },
    turnElapsedMs: { type: "number" },
    phaseElapsedMs: { type: "number" },
    silentMs: { type: "number" },
    lastActivityKind: { type: "string" },
    firstCheck: { type: "boolean" },
    sinceLastCheckMs: { type: "number" },
    totals: {
      type: "object",
      additionalProperties: false,
      required: ["textChars", "reasoningChars", "toolCallCount", "toolErrorCount", "eventCount"],
      properties: {
        textChars: { type: "number" },
        reasoningChars: { type: "number" },
        toolCallCount: { type: "number" },
        toolErrorCount: { type: "number" },
        eventCount: { type: "number" },
      },
    },
    delta: {
      type: "object",
      additionalProperties: false,
      required: ["textChars", "reasoningChars", "toolCalls", "toolErrors", "events"],
      properties: {
        textChars: { type: "number" },
        reasoningChars: { type: "number" },
        toolCalls: { type: "number" },
        toolErrors: { type: "number" },
        events: { type: "number" },
      },
    },
    recentTools: { type: "array", items: toolEntrySchema },
    newText: { type: "string" },
    textTail: { type: "string" },
    reasoningTail: { type: "string" },
    usageBrief: { type: "string" },
    lastNote: {
      type: "object",
      additionalProperties: false,
      required: ["message", "at"],
      properties: {
        message: { type: "string" },
        at: { type: "number" },
      },
    },
  },
};

function resultCard(title: string, text: string) {
  return { card: "generic", title, content: [{ type: "text", text }] };
}

function resultText(result: ToolResultLike): string {
  return (result.content ?? [])
    .map((block) => (typeof block?.text === "string" ? block.text : ""))
    .filter((chunk) => chunk !== "")
    .join("\n");
}

const ADJACENT_SEND_MESSAGE = Symbol.for("dsh.subagent.adjacentAgentSendMessageTool");

function withAdjacentMarker<T extends object>(definition: T): T {
  Object.defineProperty(definition, ADJACENT_SEND_MESSAGE, { value: true });
  return definition;
}

function matchesStatusFilter(entry: RosterEntry, statusFilter: unknown): boolean {
  if (statusFilter === undefined) return true;
  if (entry.kind !== "child") return false;
  return (
    entry.status === statusFilter ||
    (entry.status === "inactive" && (statusFilter === "dormant" || statusFilter === "settled"))
  );
}

/**
 * Mount `send_message` and `list_agents` onto the Cordis context.
 * @param ctx - plugin context.
 */
export function apply(ctx: KagariContext): void {
  attachChildProgress(ctx);
  const briefScope = scopeKeyOf(ctx);

  const tools: ExtendedToolsService = requireService(ctx.tools, name, "tools");

  tools.register(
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
        render: (args: Record<string, unknown>, value: SendMessageOutput) => [
          { type: "text", text: `message ${value.messageId} delivered to ${String(args.agent)}` },
        ],
        presentationMeta: (args: Record<string, unknown>, value: SendMessageOutput) => ({
          messageId: value.messageId,
          agent:
            typeof args.agent === "string"
              ? args.agent
              : typeof args.agent === "number"
                ? String(args.agent)
                : "",
        }),
      },
      presentCall(args: Record<string, unknown>) {
        return { card: "generic", title: `Send to ${String(args.agent)}` };
      },
      presentResult(args: Record<string, unknown> | undefined, result: ToolResultLike) {
        if (result.isError) return undefined;
        const meta = result.meta as Record<string, unknown> | undefined;
        const messageId = typeof meta?.messageId === "string" ? meta.messageId : undefined;
        const target =
          typeof args?.agent === "string" && args.agent !== ""
            ? args.agent
            : typeof meta?.agent === "string" && meta.agent !== ""
              ? meta.agent
              : undefined;
        const text =
          messageId !== undefined && target !== undefined
            ? `${messageId} → ${target}`
            : resultText(result);
        return resultCard("Message delivered", text);
      },
      isConcurrencySafe: () => false,
      async execute(args: Record<string, unknown>, exec: ToolExecLike): Promise<SendMessageOutput> {
        const sender = exec.agent;
        if (sender === undefined) throw new Error("send_message requires a calling agent");
        let targetId = (
          typeof args.agent === "string"
            ? args.agent
            : typeof args.agent === "number"
              ? String(args.agent)
              : ""
        ).trim();
        if (targetId === "parent") {
          const parentId = sender.session?.header?.parentSession;
          if (typeof parentId !== "string" || parentId === "") {
            throw new Error("send_message: this session has no parent to address");
          }
          targetId = parentId;
        } else if (targetId !== "") {
          let resolved: string | undefined;
          if (typeof ctx.subagents?.resolveName === "function") {
            try {
              const candidate = await ctx.subagents.resolveName(sender, targetId, exec.signal);
              if (typeof candidate === "string" && candidate !== "" && candidate !== targetId) {
                resolved = candidate;
              }
            } catch {
              // Fall back to direct-child catalog/title resolution below.
            }
          }
          if (resolved !== undefined) {
            targetId = resolved;
          } else {
            try {
              const entries = await directChildren(ctx, sender.id, exec.signal);
              const childResolved = await resolveChildRef(
                ctx,
                sender,
                targetId,
                entries,
                exec.signal,
              );
              if (childResolved !== undefined) targetId = childResolved;
            } catch (error) {
              if (error instanceof Error && errorMessage(error).startsWith("ambiguous child")) {
                throw error;
              }
            }
          }
        }
        if (typeof ctx.subagents?.sendMessage !== "function") {
          throw new Error("send_message: subagents service is unavailable");
        }
        const messageId = (await ctx.subagents.sendMessage(
          sender,
          targetId,
          [
            {
              type: "text",
              text:
                typeof args.message === "string"
                  ? args.message
                  : typeof args.message === "number" || typeof args.message === "boolean"
                    ? String(args.message)
                    : "",
            },
          ],
          { signal: exec.signal },
        )) as string;
        return { messageId };
      },
    }),
  );

  tools.register({
    name: "list_agents",
    // 中文：不传 agent 时列出自己启动的子会话清单（id、持久名、label、running/inactive、
    // 实时 phase 与外部 adapter）；传入 agent（子会话名或 id）时做只读增量进度诊断，
    // 返回当前 phase、相比上次检查新增的字符/reasoning/工具调用数、最近工具时间线与
    // 输出尾，并重置 10 分钟提醒计时器——仅供长跑检查与决定是否 interrupt_agent，不要轮询。
    description:
      "List the sessions you started (ids, durable names, labels, status, live phase, and external adapter), OR pass `agent` (child name or id) to inspect that child's live incremental progress since your last check (+delta text/reasoning/tool calls, current phase, recent tools, adapter notes, and recent output tail). Use `agent` inspection when a 10-minute check-in notice arrives to decide whether to continue or call `interrupt_agent` — do not poll in a loop (use `wait_agent` to block).",
    parameters: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description:
            "Optional direct child name or durable session id to inspect in detail (returns incremental progress delta since your last check and resets the reminder timer).",
        },
        tail_chars: {
          type: "integer",
          description:
            "Optional maximum tail characters when inspecting `agent` (default 1500, max 8000).",
        },
        scope: {
          type: "string",
          enum: ["children", "descendants"],
          description: "children (default) or descendants (ignored when `agent` is set).",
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
        oneOf: [{ type: "array", items: itemSchema }, inspectionSchema],
      },
      render: (_args: Record<string, unknown> | undefined, value: ListAgentsOutput) => [
        { type: "text", text: renderOutput(value) },
      ],
    },
    presentCall(args: Record<string, unknown> | undefined) {
      return {
        card: "generic",
        title:
          typeof args?.agent === "string" && args.agent !== ""
            ? `Inspect ${args.agent}`
            : "List sessions",
      };
    },
    presentResult(args: Record<string, unknown> | undefined, result: ToolResultLike) {
      if (result.isError) return undefined;
      return resultCard(
        typeof args?.agent === "string" && args.agent !== ""
          ? `Progress: ${args.agent}`
          : "Sessions",
        resultText(result),
      );
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec: ToolExecLike): Promise<ListAgentsOutput> {
      const parent = exec.agent;
      if (parent === undefined) throw new Error("list_agents requires a calling agent");

      if (typeof args?.agent === "string" && args.agent.trim() !== "") {
        const ref = args.agent.trim();
        const entries = await directChildren(ctx, parent.id, exec.signal);
        const resolvedId = await resolveChildRef(ctx, parent, ref, entries, exec.signal);
        if (resolvedId === undefined) {
          throw new Error(
            `list_agents: "${ref}" is not a direct child of this agent (call list_agents without arguments to see your children)`,
          );
        }
        const entry = entries.find((candidate) => candidate.id === resolvedId);
        const external = entry !== undefined && isExternal(entry);
        const tailChars =
          typeof args.tail_chars === "number" && Number.isFinite(args.tail_chars)
            ? args.tail_chars
            : 1_500;
        const adapter = typeof entry?.adapter === "string" ? entry.adapter : undefined;
        const live = inspectLiveChild(ctx, parent.id, resolvedId, {
          tailChars,
          advanceWatermark: true,
        });
        if (live !== undefined) {
          let childName: string | undefined;
          if (entry !== undefined) {
            if (external) {
              childName = entry.name ?? entry.label;
            } else {
              const log = await readSessionLog(ctx, entry.id, exec.signal);
              childName = log === undefined ? undefined : extractChildName(log.events);
            }
          }
          return {
            kind: "inspection",
            id: resolvedId,
            ...(childName === undefined ? {} : { name: childName }),
            ...(entry?.label === undefined ? {} : { label: entry.label }),
            ...(adapter === undefined ? {} : { adapter }),
            status: "running",
            settled: false,
            ...live,
          };
        }
        const log = await readSessionLog(ctx, resolvedId, exec.signal);
        const childName =
          entry === undefined
            ? undefined
            : external
              ? (entry.name ?? entry.label)
              : log === undefined
                ? undefined
                : extractChildName(log.events);
        const activity = log === undefined ? undefined : foldActivity(log.events, log.inherited);
        const briefText = usageBrief(activity);
        const textTail = log === undefined ? undefined : extractSettledTail(log.events, tailChars);
        return {
          kind: "inspection",
          id: resolvedId,
          ...(childName === undefined ? {} : { name: childName }),
          ...(entry?.label === undefined ? {} : { label: entry.label }),
          ...(adapter === undefined ? {} : { adapter }),
          status: "inactive",
          settled: true,
          ...(briefText === undefined ? {} : { usageBrief: briefText }),
          ...(textTail === undefined ? {} : { textTail }),
        };
      }

      if (args.scope === "descendants") {
        const entries =
          typeof ctx.subagents?.listDescendants === "function"
            ? await ctx.subagents.listDescendants(parent.id, exec.signal)
            : [];
        const byId = new Map(entries.map((entry) => [entry.id, entry]));
        const hasMnemonAncestor = (entry: SubagentEntry): boolean => {
          let cursor: SubagentEntry | undefined = entry;
          const seen = new Set<string>();
          while (cursor !== undefined && !seen.has(cursor.id)) {
            if (isMnemonAgentId(cursor.id) || isMnemonAgentId(cursor.parentId)) return true;
            seen.add(cursor.id);
            cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) : undefined;
          }
          return false;
        };
        const visible = entries.filter((entry) => !hasMnemonAncestor(entry));
        return (
          await Promise.all(
            visible.map((entry) => project(ctx, briefScope, entry, entry, exec.signal)),
          )
        )
          .filter((entry): entry is RosterEntry => entry !== undefined)
          .filter((entry) => matchesStatusFilter(entry, args.status));
      }
      const entries = await directChildren(ctx, parent.id, exec.signal);
      return (
        await Promise.all(
          entries.map((entry) => project(ctx, briefScope, entry, undefined, exec.signal)),
        )
      )
        .filter((entry): entry is RosterEntry => entry !== undefined)
        .filter((entry) => matchesStatusFilter(entry, args.status));
    },
  });
}
