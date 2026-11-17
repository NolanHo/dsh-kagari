/**
 * The pre-step reaction: read the room a turn belongs to, package its collected
 * messages as one framed note, and record the turn.
 *
 * This is the whole of v1's visible behaviour, and it is written so that no path
 * through it can cost a turn: every skip and every failure returns the decision
 * it was handed, unchanged, and the function never throws (SPEC §4.2 step 9).
 * The two services it reads are resolved per step rather than captured at
 * install time (SPEC §4.2 step 1), because `lark-channel` provides them from its
 * own fiber: a reactor holding one across a reload would answer for a room the
 * reply path no longer renders into.
 *
 * Order is the contract here, not an implementation detail. The room lookup
 * comes before anything else that costs work; the dedupe read comes before the
 * observe store is touched at all, so a second sighting of the same message
 * costs neither a second note nor a second query; and the `inject: false` step
 * is audited as `disabled` without reading the room, because "the deployment
 * turned injection off" and "the room had nothing to say" are different facts
 * and an audit that conflated them would answer the wrong question (SPEC §4.4).
 * The `empty`/`injected` line is drawn by the same rule: it follows the rows the
 * note actually carries, never the count the room happened to offer. Identity
 * follows the route's platform message id where it carries one (M4 §4.4): a
 * redelivered platform event arrives as a fresh host UUID for the same room
 * message, so a host-id key would package and record one message twice.
 * @module dsh-lark-reactor/inject
 */

import type { Context } from "@deepseek-ai/cordis";
import type { Agent, PreStepDecision } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { AuditEntry, AuditSink } from "./audit.ts";
import { PLUGIN_NAME } from "./config.ts";
import type { ResolvedConfig } from "./config.ts";
import { buildContext } from "./context.ts";
import { renderThrown } from "./errors.ts";

/** Where a session's replies are rendered (SPEC §4.1). */
export interface LarkRoute {
  readonly chatId: string;
  readonly chatType: string;
  /**
   * Platform id of the most recent inbound message dispatched to this session
   * (M4 §4.4). The key is **absent** — not `undefined` — for a session created
   * outside an inbound message, which is the only shape that has no id. The host
   * `UserMessage.id` is a fresh `randomUUID()` per delivery and cannot tie a turn
   * to the room's real message, so this id is what dedupe, the audit row and the
   * room read's `exclude` use.
   */
  readonly messageId?: string;
}

/** Read-only session → room lookup, provided by `lark-channel`. */
export interface LarkRoutes {
  /** The room a session's replies go to, or `undefined` when this process never bound it. */
  chatOfSession(sessionId: string): LarkRoute | undefined;
}

/**
 * The subset of one collected observe-store row this plugin reads. Declared
 * structurally rather than imported: the M1 service lives in another package
 * and is absent whenever that package's observe mode is off.
 */
export interface ObservedRow {
  /** The platform's message id. */
  readonly messageId: string;
  /** The room the message came from. */
  readonly chatId: string;
  /** Who said it; absent when the store never learned a name. */
  readonly senderName?: string | null;
  /** The collected text. */
  readonly content: string;
  /** When the platform says the message was sent, in epoch milliseconds. */
  readonly createTime: number;
}

/** The `ctx.get('larkObserve')` surface this plugin calls. */
export interface ObserveService {
  /**
   * The newest up to `limit` stored rows for one chat, oldest first.
   * @param chatId - the room to read; an empty id matches nothing.
   * @param options - `limit` (absent 50), a `sinceMs` lower bound, and the
   *   `exclude` message ids to leave out of the newest-N selection *before* the
   *   limit applies, so an excluded row never takes a slot.
   */
  recent(
    chatId: string,
    options?: { limit?: number; sinceMs?: number; exclude?: readonly string[] },
  ): readonly ObservedRow[];
}

/** Everything one pre-step reaction reads; injected so the flow is testable without a plugin. */
export interface PreStepInput {
  /** The agent proposing the step; its id is the session the turn ran in. */
  readonly agent: Agent;
  /** The downstream decision; returned untouched on every skip and failure path. */
  readonly decision: PreStepDecision;
  /** The step's admitted messages, in order. */
  readonly messages: readonly UserMessage[];
  /** The root context the two services are read from, per step. */
  readonly ctx: Context;
  /** Resolved plugin configuration (caps, window, inject switch). */
  readonly config: ResolvedConfig;
  /** The audit store, or `undefined` when a deployment has none. */
  readonly audit: AuditSink | undefined;
  /** Clock used for the audit row and the window bound; defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * React to one proposed step: read the room, package its collected messages as
 * one appended note, and record the turn.
 *
 * Returns the decision untouched on every failure and skip path and never
 * throws — a reactor that is broken must not cost a turn (SPEC §4.2, §6).
 * @param input - decision, step messages, services, configuration, audit sink.
 * @returns the decision, with at most one synthetic message appended.
 */
export function runPreStep(input: PreStepInput): PreStepDecision {
  const { decision, ctx } = input;
  try {
    // A rejected step reaches no model, and a step that is not entering admits
    // nothing this listener could add to.
    if (decision.kind !== "enter") return decision;
    const routes = ctx.get("larkRoutes") as LarkRoutes | undefined;
    if (routes === undefined) return decision;
    const observe = ctx.get("larkObserve") as ObserveService | undefined;
    // A deployment that collects nothing provides no observe service, and there
    // is then no room to package: untouched, and no row, because this plugin saw
    // nothing it could react to (SPEC §4.2 step 1).
    if (observe === undefined) return decision;
    const route = routes.chatOfSession(input.agent.id);
    // Every non-Feishu session in the process lands here. A row each would drown
    // the record, so no route means no row at all (SPEC §4.2 step 2).
    if (route === undefined) return decision;
    const asked = latestUserMessage(input.messages);
    // Later steps of the same turn carry no user message of their own; they are
    // the same turn, already packaged.
    if (asked === undefined) return decision;
    // One question has two identities. The route's platform id is stable across
    // deliveries and is the only one a later reader can tie back to the room, so
    // it is the turn's identity whenever the route carries one; the host id is a
    // fresh UUID per delivery and remains only as the fallback for a session
    // bound outside an inbound message (M4 §4.4).
    const platformId = route.messageId;
    const turnId = platformId ?? asked.id;
    // The dedupe read comes before any room read: the second sighting of one
    // message — a redelivered platform event included — costs neither a note nor
    // a query.
    if (input.audit?.has(input.agent.id, turnId) === true) return decision;
    const now = input.now?.() ?? Date.now();
    const turn = {
      at: now,
      sessionId: input.agent.id,
      chatId: route.chatId,
      messageId: turnId,
    };
    if (!input.config.inject) {
      // Audit only: the collected conversation is not read at all, and the row
      // says why nothing rode the turn (SPEC §4.4).
      keepTurn(ctx, input.audit, { ...turn, outcome: "disabled", rowsUsed: 0, chars: 0 });
      return decision;
    }
    const rows = observe.recent(route.chatId, {
      limit: input.config.contextLimit,
      sinceMs: now - input.config.contextWindowMs,
      // A full transcript means the message being answered is in the room before
      // this step reads it, so the store is told to leave it out of the newest-N
      // selection: the note frames the room's history and never quotes the
      // question back. A route with no platform id has nothing to name, and the
      // key is then omitted rather than sent empty.
      ...(platformId === undefined ? {} : { exclude: [platformId] }),
    });
    const built = buildContext(rows, {
      chatId: route.chatId,
      maxChars: input.config.contextMaxChars,
    });
    // What the note carries, not how many rows the room offered, is what the
    // turn receives: an empty room, rows that hold only whitespace, and a cap too
    // small to fit even one line all build a header with no line under it.
    // Injecting that would put a note in the turn that says nothing, and calling
    // it `injected` would misreport what the turn got (SPEC §4.2 step 6).
    if (built.used === 0) {
      keepTurn(ctx, input.audit, { ...turn, outcome: "empty", rowsUsed: 0, chars: 0 });
      return decision;
    }
    // One message, `snapshot` form: the note is the room's current state, and the
    // next turn's note from this producer supersedes it. The `sections` entry
    // carries the same text the block does, so a consumer that renders sections
    // rather than blocks shows the note and not an empty row (SPEC §4.2 step 7).
    const note = createUserMessage({
      content: [{ type: "text", text: built.text }],
      source: {
        kind: "plugin",
        plugin: PLUGIN_NAME,
        form: "snapshot",
        sections: [{ name: PLUGIN_NAME, text: built.text }],
      },
    });
    // Fail-open on the record, fail-closed on the turn: a lost audit row is one
    // line in a log, a lost note is context the answer needed.
    keepTurn(ctx, input.audit, {
      ...turn,
      outcome: "injected",
      rowsUsed: built.used,
      chars: built.text.length,
    });
    // Appended, never a replacement: what other listeners admitted is theirs.
    return { ...decision, messages: [...decision.messages, note] };
  } catch (error: unknown) {
    // One line, one level, and the turn proceeds on the context it already has.
    ctx.logger.warn(`${PLUGIN_NAME}: no room context for this step — ${renderThrown(error)}`);
    return decision;
  }
}

/**
 * Register the prepended `agent/pre-step` listener for the lifetime of `ctx`.
 *
 * Prepended, and that is what makes the note land last: every listener that adds
 * context appends after `await next()`, so the outermost listener is the one
 * whose message ends up nearest the request.
 * @param ctx - plugin context; the listener is disposed with it.
 * @param config - resolved configuration.
 * @param audit - the open audit store.
 */
export function installInject(ctx: Context, config: ResolvedConfig, audit: AuditSink): void {
  ctx.on(
    "agent/pre-step",
    async ({ agent }, next): Promise<PreStepDecision> => {
      const decision = await next();
      return runPreStep({
        agent,
        decision,
        // The decision's own messages, not the payload's: the step's user message
        // is the one the downstream listeners admitted.
        messages: decision.kind === "enter" ? decision.messages : [],
        ctx,
        config,
        audit,
      });
    },
    { prepend: true },
  );
}

/**
 * The last admitted user-role message, the one this turn is answering.
 *
 * Only a real user message counts. Plugin-sourced context (assembled sections,
 * other injections) and tool results are not questions, so a step that carries
 * neither — every step after the first in a turn — is not a new addressed turn.
 * @param messages - the decision's admitted messages, in order.
 * @returns the message, or `undefined` when the step carries none.
 */
function latestUserMessage(messages: readonly UserMessage[]): UserMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // The payload is host-typed, but this listener must not be the thing that
    // throws on a malformed one: a skipped turn is free, a broken step is not.
    if (message === undefined || message.source.kind !== "user") continue;
    const text = message.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
      .trim();
    if (text !== "") return message;
  }
  return undefined;
}

/**
 * Record one turn, reporting a store that will not take the row.
 *
 * The audit is the plugin's own bookkeeping, so its failure is a warning and not
 * a reason to skip the injection: SPEC §4.2 step 9 keeps the turn whole and logs
 * at most one line.
 * @param ctx - plugin context, for its logger.
 * @param audit - the store to write through, when the deployment has one.
 * @param entry - the turn to record.
 */
function keepTurn(ctx: Context, audit: AuditSink | undefined, entry: AuditEntry): void {
  if (audit === undefined) return;
  try {
    audit.record(entry);
  } catch (error: unknown) {
    ctx.logger.warn(`${PLUGIN_NAME}: could not record the addressed turn — ${renderThrown(error)}`);
  }
}
