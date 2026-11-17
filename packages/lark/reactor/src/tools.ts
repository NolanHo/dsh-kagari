/**
 * The model-facing half of the plugin: three read-only tools over the same
 * answers the service exposes.
 *
 * All three answer for **the room the calling turn runs in**:
 * `reactor_status` reads that room's counters out of the audit store,
 * `reactor_audit` reads that room's rows out of the same store, and
 * `reactor_preview` reads the observe store per call and composes the framed
 * note — with the room resolved from `exec.agent` through `larkRoutes`, never
 * from an argument, so a chat user cannot ask the model to read a room it is not
 * already in (SPEC §4.2 tools; M4 §4.7, "tools obey the room rule, including the
 * ones that only report metadata"). None of them writes an audit row and none
 * touches a turn.
 *
 * A tool call has a caller waiting to hear what went wrong, so an unusable
 * argument, a call carrying no agent, a session this process never bound, or a
 * missing service throws here. That is the deliberate opposite of the pre-step
 * hook, which skips silently because the thing waiting on it is a person's turn.
 * @module dsh-lark-reactor/tools
 */

import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { AuditOutcome, AuditRow, AuditStatus, AuditStore } from "./audit.ts";
import { PLUGIN_NAME } from "./config.ts";
import type { ResolvedConfig } from "./config.ts";
import { buildContext } from "./context.ts";
import type { LarkRoutes, ObserveService } from "./inject.ts";

/**
 * `reactor_status()` — the addressed-turn counters of one room.
 *
 * The same shape answers for every room when the in-process service reads it;
 * the model-facing tool always answers for the calling turn's own room (M4 §4.7).
 */
export interface ReactorStatus {
  /** Whether the reactor is installed (always `true` from a live service). */
  readonly enabled: boolean;
  /** The audit database the deployment configured. */
  readonly dbPath: string;
  /** Rows in the audit table. */
  readonly rows: number;
  /** `at` of the newest audit row; absent on an empty table. */
  readonly lastAt?: number;
  /** `outcome` of the newest audit row; absent on an empty table. */
  readonly lastOutcome?: AuditOutcome;
}

/** `reactor_audit(limit?)` — the newest audit rows of the calling turn's own room, newest first. */
export interface ReactorAudit {
  readonly rows: AuditRow[];
  readonly count: number;
}

/** `reactor_preview(limit?)` — the note the calling turn's own room would carry right now. */
export interface ReactorPreview {
  /** The exact framed text `inject` would put into a turn. */
  readonly text: string;
  /** How many collected rows the note carries. */
  readonly rows: number;
}

/** What `ctx.get('larkReactor')` answers; the three tool bodies, callable directly. */
export interface ReactorService {
  /**
   * The counters and the newest row across **every** room.
   *
   * In-process only, and deliberately unscoped (M4 §4.7), exactly like
   * {@link ReactorService.audit}: this is the operator's "is the reactor alive,
   * and when did it last act" surface, and no model can reach it. The
   * model-facing `reactor_status` tool counts the calling turn's own room alone.
   * @returns the deployment and the whole table's counters.
   */
  status(): ReactorStatus;
  /**
   * The newest audit rows of **every** room, newest first.
   *
   * In-process only, and deliberately unscoped (M4 §4.7): this is the operator's
   * audit surface — "what has this assistant done, and when" — and no model can
   * reach it. The model-facing `reactor_audit` tool answers for the calling
   * turn's own room alone.
   * @param limit - how many of the newest rows to return; absent returns every row.
   * @returns the rows and their count.
   */
  audit(limit?: number): ReactorAudit;
  /**
   * The note one named room would carry right now.
   *
   * In-process only — this is the plugin API, not a tool the model can reach.
   * The room stays a parameter here because a caller inside the process already
   * knows which room it is asking about (an operator script against the built
   * package, reading a room it picked from the store); `reactor_preview` refuses
   * a room id for exactly the reason this method is allowed one: a model-facing
   * room parameter would be a cross-room read of the collected conversation,
   * reachable by any chat user through the model (SPEC §4.2 tools).
   * @param chatId - the room to compose the note for; an empty id is refused.
   * @param limit - how many of the newest collected rows to consider.
   * @returns the framed text and how many rows it carries.
   */
  preview(chatId: string, limit?: number): ReactorPreview;
}

/** How many audit rows `reactor_audit` returns when the caller names no budget. */
const DEFAULT_AUDIT_LIMIT = 20;

/** The outcomes the audit table stores, as one closed list for the tool schemas. */
const OUTCOMES = ["injected", "empty", "disabled"] as const;

/**
 * Register the three read-only tools and return the service they back.
 *
 * All three tools answer for **the calling turn's own room**: `reactor_status`
 * reads the audit store's counters for it, `reactor_audit` reads that store's
 * rows for it, and `reactor_preview` reads `ctx.get('larkObserve')` per call for
 * it and composes the framed note live — none writes an audit row and none
 * touches a turn. A tool call has a caller waiting for the failure, so an
 * unusable argument, a call with no room behind it, or a missing service throws
 * here (unlike the hook, which stays silent).
 * @param ctx - plugin context; the registrations are disposed with it.
 * @param config - resolved configuration.
 * @param store - the open audit store.
 * @returns the service object the plugin provides as `larkReactor`.
 */
export function installTools(
  ctx: Context,
  config: ResolvedConfig,
  store: AuditStore,
): ReactorService {
  /** One store answer in the shape both readers report: an absent newest value stays absent, not `undefined`. */
  const report = (current: AuditStatus): ReactorStatus => ({
    enabled: true,
    dbPath: config.dbPath,
    rows: current.rows,
    // Absent, not `undefined`: a caller comparing two status objects should see
    // the same shape before and after the first turn.
    ...(current.lastAt === undefined ? {} : { lastAt: current.lastAt }),
    ...(current.lastOutcome === undefined ? {} : { lastOutcome: current.lastOutcome }),
  });

  /** The operator's counters: every room, for a caller no model can reach. */
  const status = (): ReactorStatus => report(store.status());

  /** The operator's row read: every room, for a caller no model can reach. */
  const audit = (limit?: number): ReactorAudit => {
    const rows = store.recent(budget("limit", limit, DEFAULT_AUDIT_LIMIT));
    return { rows, count: rows.length };
  };

  /**
   * The model-facing read: one room's counters, from the store's own `WHERE`.
   *
   * `reactor_status` is the third room-scoped answer (M4 §4.7): a count and the
   * newest turn's time and outcome describe every room the table holds unless
   * they are counted per room, and a chat user drives the model that reads them.
   * The unscoped {@link ReactorService.status} stays for the operator's
   * in-process path, which no model can reach.
   * @param chatId - the calling turn's room.
   * @returns the deployment and that room's counters.
   */
  const roomStatus = (chatId: string): ReactorStatus => report(store.statusInRoom(chatId));

  /**
   * The model-facing read: one room's rows, with the budget spent inside it.
   *
   * A budget applied to a list that already mixes rooms would answer a caller
   * with fewer of its own rows than it asked for, so the filter is the store's
   * own `WHERE chat_id` and never a post-filter here (M4 §4.7).
   * @param chatId - the calling turn's room.
   * @param limit - how many of that room's newest rows the caller asked for.
   * @returns the rows and their count.
   */
  const roomAudit = (chatId: string, limit?: number): ReactorAudit => {
    const rows = store.recentInRoom(chatId, budget("limit", limit, DEFAULT_AUDIT_LIMIT));
    return { rows, count: rows.length };
  };

  /** The note for one named room; the model-facing tool never calls it with a room it was handed. */
  const preview = (chatId: string, limit?: number): ReactorPreview => {
    const room = chatId.trim();
    if (room === "") throw new Error(`${PLUGIN_NAME}: preview needs a non-empty chatId`);
    const observe = ctx.get("larkObserve") as ObserveService | undefined;
    if (observe === undefined) {
      throw new Error(
        `${PLUGIN_NAME}: reactor_preview needs the larkObserve service, which this process does not ` +
          "provide — lark-channel runs without its observe mode on.",
      );
    }
    const rows = observe.recent(room, {
      limit: budget("limit", limit, config.contextLimit),
      sinceMs: Date.now() - config.contextWindowMs,
    });
    const built = buildContext(rows, { chatId: room, maxChars: config.contextMaxChars });
    return { text: built.text, rows: built.used };
  };

  /**
   * The room one tool call runs in, or a failure naming why it cannot be named.
   *
   * Read from the execution's own agent, which the registry sets from the agent
   * loop: the room a turn's replies render into is the only room that call has
   * any business reading, and a model that could name one could read every room
   * the deployment collects. The lookup goes through `larkRoutes` per call
   * rather than capturing a service at install time, for the reason the hook
   * does (SPEC §4.2 step 1): a cached route would answer for a room the reply
   * path no longer renders into.
   * @param exec - the execution the registry handed the tool body.
   * @param tool - the calling tool's name, so the refusal names what refused.
   * @returns the calling turn's room id.
   * @throws naming which of the three reasons left the room unknowable.
   */
  const callingRoom = (exec: ToolRunContext, tool: string): string => {
    const sessionId = exec.agent?.id;
    if (sessionId === undefined) {
      throw new Error(
        `${PLUGIN_NAME}: ${tool} needs the calling turn's room, but this call carries no ` +
          "agent — the registry sets that from the agent loop, so a call without one names no session",
      );
    }
    const routes = ctx.get("larkRoutes") as LarkRoutes | undefined;
    if (routes === undefined) {
      throw new Error(
        `${PLUGIN_NAME}: ${tool} needs the calling turn's room, but this process provides no ` +
          "larkRoutes service — lark-channel is not installed here, so no session has a room",
      );
    }
    const route = routes.chatOfSession(sessionId);
    if (route === undefined) {
      throw new Error(
        `${PLUGIN_NAME}: ${tool} needs the calling turn's room, but session "${sessionId}" has ` +
          "no route in this process — lark-channel never bound it to a room",
      );
    }
    return route.chatId;
  };

  ctx.tools.register(
    defineTool({
      name: "reactor_status",
      description:
        "Report the addressed-turn reaction layer for the room this call runs in: whether it is installed, " +
        "which audit database it writes, how many of that room's turns it has recorded, and the newest " +
        "one's time and outcome. It takes no room id — another room's counts are not this call's to read. " +
        "It stores identities, counts and sizes only — never what anyone said.",
      parameters: {},
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            enabled: { type: "boolean", required: true },
            dbPath: { type: "string", required: true },
            rows: {
              type: "integer",
              required: true,
              description: "Audited turns of the calling room.",
            },
            lastAt: {
              type: "integer",
              description: "Epoch milliseconds of that room's newest audited turn.",
            },
            lastOutcome: {
              type: "string",
              enum: OUTCOMES,
              description:
                "What that room's newest audited turn did: injected, empty, or disabled.",
            },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text:
              `${PLUGIN_NAME}: ${String(value.rows)} audited turn(s) in ${value.dbPath}` +
              (value.lastAt === undefined
                ? " — none yet."
                : ` — newest at ${stamp(value.lastAt)}: ${String(value.lastOutcome)}.`),
          },
        ],
      },
      async execute(_args, exec) {
        return roomStatus(callingRoom(exec, "reactor_status"));
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "reactor_audit",
      description:
        "Read the newest audited addressed turns of the room this call runs in, newest first. Each row holds " +
        "the session, the room, the addressed message id, what the turn did (injected, empty, or disabled), " +
        "how many collected rows were packaged and how many characters the note carried — message content is " +
        "never stored. It takes no room id: another room's turn history is not this call's to read.",
      parameters: {
        limit: {
          type: "integer",
          description: `How many of the newest rows to return (default ${String(DEFAULT_AUDIT_LIMIT)}).`,
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            count: { type: "integer", required: true },
            rows: {
              type: "array",
              required: true,
              description: "The newest rows, newest first.",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  id: { type: "integer", required: true },
                  at: { type: "integer", required: true },
                  sessionId: { type: "string", required: true },
                  chatId: { type: "string", required: true },
                  messageId: { type: "string", required: true },
                  outcome: { type: "string", enum: OUTCOMES, required: true },
                  rowsUsed: { type: "integer", required: true },
                  chars: { type: "integer", required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text:
              value.rows.length === 0
                ? `${PLUGIN_NAME}: no addressed turn has been audited yet.`
                : `${PLUGIN_NAME}: ${String(value.count)} audited turn(s), newest first.\n` +
                  value.rows
                    .map(
                      (row) =>
                        `#${String(row.id)} ${stamp(row.at)} ${row.sessionId} → ${row.chatId} ` +
                        `${row.messageId} ${row.outcome} rows=${String(row.rowsUsed)} chars=${String(row.chars)}`,
                    )
                    .join("\n"),
          },
        ],
      },
      async execute(args, exec) {
        return roomAudit(callingRoom(exec, "reactor_audit"), args.limit);
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "reactor_preview",
      description:
        "Compose the exact room-context note the calling turn would carry right now, without touching " +
        "a turn and without writing an audit row. It reads the room this call runs in — the room the " +
        "turn's replies render into — and takes no room id, so a call can never name a room it is " +
        "not already in.",
      parameters: {
        limit: {
          type: "integer",
          description:
            "How many of the newest collected rows to consider (default: the configured contextLimit).",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            text: { type: "string", required: true, description: "The framed note, verbatim." },
            rows: {
              type: "integer",
              required: true,
              description: "How many collected rows it carries.",
            },
          },
        },
        render: (_args, value) => [{ type: "text", text: value.text }],
      },
      async execute(args, exec) {
        return preview(callingRoom(exec, "reactor_preview"), args.limit);
      },
    }),
  );

  return { status, audit, preview };
}

/**
 * The row budget a tool call asked for.
 *
 * `undefined` takes the caller's fallback; anything that is not a whole number
 * of at least one throws, because a tool has a caller waiting and "0 rows"
 * silently answering a question about the record is worse than the failure.
 * @param name - the argument's name, for the error text.
 * @param value - the value the caller passed, when it passed one.
 * @param fallback - the configured budget to use when it passed none.
 * @returns the budget to read with.
 * @throws naming the argument when it cannot drive a query.
 */
function budget(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `${PLUGIN_NAME}: ${name} must be a whole number of at least 1, got ${String(value)}`,
    );
  }
  return value;
}

/**
 * One audit timestamp as text a reader can place on a clock.
 * @param at - epoch milliseconds.
 * @returns the ISO instant, or the raw number when it is not a usable one.
 */
function stamp(at: number): string {
  return Number.isFinite(at) ? new Date(at).toISOString() : String(at);
}
