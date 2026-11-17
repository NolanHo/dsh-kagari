/**
 * The ingest half of the plugin: one interval pass that takes a bounded batch
 * of lark-channel's silently collected group messages, hands them to Hindsight
 * grouped by room, and marks exactly the rows that were stored.
 * @module dsh-memory-hindsight/ingest
 */

import type { Context } from "@deepseek-ai/cordis";
import { PLUGIN_NAME } from "./config.ts";
import type { ResolvedConfig } from "./config.ts";
import { bankForChat } from "./banks.ts";
import { renderThrown } from "./errors.ts";
import type { HindsightClient, RetainItem } from "./hindsight.ts";

/**
 * The subset of one observe-store row this worker reads. Declared structurally
 * rather than imported: the M1 service lives in another package (and is absent
 * whenever `observe.enabled` is false), so this plugin consumes the shape it
 * needs and nothing more.
 */
export interface ObservedMessage {
  /** The platform's message id, echoed back to `markProcessed`. */
  readonly messageId: string;
  /** The room the message came from; the grouping key and the recall scope tag. */
  readonly chatId: string;
  /** The collected text. */
  readonly content: string;
  /** When the platform says the message was sent, in epoch milliseconds. */
  readonly createTime: number;
  /**
   * True for a delivery this assistant made. Absent on a store that predates
   * the transcript columns, which is why the policy below reads it as
   * "not outbound" rather than requiring it.
   */
  readonly senderIsBot?: boolean;
}

/**
 * The `ctx.get('larkObserve')` surface this worker calls. Optional on the
 * context: a deployment that collects nothing provides no service, and the
 * worker then has nothing to do.
 */
export interface ObserveService {
  /** The rows no earlier pass took, oldest first. */
  pending(limit?: number): readonly ObservedMessage[];
  /** Mark the rows a pass stored, naming the batch that took them. */
  markProcessed(ids: readonly string[], batchId: string): number;
}

/** What one pass did; the numbers a test or an operator reads. */
export interface IngestRun {
  /** Rows the store offered, before any request; 0 when no store is present. */
  readonly pending: number;
  /** Rows the bank accepted and the store then marked. */
  readonly retained: number;
  /** Rows the store reports as marked; may be lower than `retained` for ids it no longer holds. */
  readonly marked: number;
  /** Rooms whose retain request failed; their rows stay pending. */
  readonly failedGroups: number;
}

/** Where one pass writes its two log levels. */
export interface IngestLog {
  /** One line per skipped pass; never per row. */
  debug(message: string): void;
  /** At most one line per pass, and only when something failed. */
  warn(message: string): void;
}

/** Everything one pass needs, injected so the pass is testable without a plugin. */
export interface IngestPassOptions {
  /** The observe service, or `undefined` when this deployment collects nothing. */
  readonly observe: ObserveService | undefined;
  /** The shared Hindsight client. */
  readonly client: HindsightClient;
  /**
   * Resolved configuration. The pass derives each room's bank from it with the
   * same resolution a turn reads, so there is no second rule to keep in step.
   */
  readonly config: ResolvedConfig;
  /** How many pending rows to ask for. */
  readonly batchSize: number;
  /** Clock used for the batch id. */
  readonly now: () => number;
  /** Log sink. */
  readonly log: IngestLog;
  /** Cancels this pass's in-flight requests at plugin disposal. */
  readonly signal?: AbortSignal;
}

/**
 * Scope tags for one observed message: the room it came from, when it was sent,
 * and — for a delivery this assistant made — which direction it went.
 *
 * The room tag is what a later filtered recall narrows on; the timestamp rides
 * along so a message keeps its own clock even when a whole batch is extracted as
 * one document. The transcript holds both directions (M4 §4.5), so an item
 * retained from the assistant's own reply says so: `direction:out` is what lets a
 * reader of the bank tell a reply from the message it answers, at the cost of one
 * tag. Inbound items carry no direction tag, which is also what a store from
 * before the transcript columns produces.
 * @param message - the observed row.
 * @returns the tags for its retain item.
 */
function tagsFor(message: ObservedMessage): string[] {
  const tags = [`chat:${message.chatId}`];
  if (Number.isFinite(message.createTime))
    tags.push(`ts:${new Date(message.createTime).toISOString()}`);
  if (message.senderIsBot === true) tags.push("direction:out");
  return tags;
}

/**
 * Run one ingest pass: take a bounded batch, group it by room, retain each
 * group in one request into that room's own bank, and mark the rows of the
 * groups that were stored.
 *
 * Failures are per group and never throw: a group whose request failed keeps
 * its rows pending, so the next pass retries them, and the whole pass logs at
 * most one warning line. A room whose chat id cannot name a bank is refused
 * before its request is built — its rows stay pending too, and they are counted
 * as a failed group rather than rerouted to a bank another room owns.
 * @param options - service, client, configuration, batch sizing, clock, and log sink.
 * @returns what the pass did.
 */
export async function runIngestPass(options: IngestPassOptions): Promise<IngestRun> {
  const { observe, client, log } = options;
  if (observe === undefined) {
    log.debug(
      `${PLUGIN_NAME}: no larkObserve service (observe collection is off); nothing to ingest`,
    );
    return { pending: 0, retained: 0, marked: 0, failedGroups: 0 };
  }
  let batch: readonly ObservedMessage[];
  try {
    batch = observe.pending(options.batchSize);
  } catch (error: unknown) {
    log.warn(`${PLUGIN_NAME}: could not read the pending observe rows — ${renderThrown(error)}`);
    return { pending: 0, retained: 0, marked: 0, failedGroups: 0 };
  }
  if (batch.length === 0) return { pending: 0, retained: 0, marked: 0, failedGroups: 0 };

  // The transcript holds both directions; extraction is a policy on top of it.
  // By default the assistant's own replies are not handed to the extractor —
  // they were derived from the message they answer, so extracting them doubles
  // the bill for the same facts — but they must still leave the queue, or every
  // pass would re-read them and one busy room's replies could crowd a batch out
  // of the fixed budget. They are marked with a batch id that records the
  // decision, not with the pass's own id.
  const skippedIds: string[] = [];
  const extractable: ObservedMessage[] = [];
  for (const message of batch) {
    if (message.senderIsBot === true && options.config.includeOutbound !== true)
      skippedIds.push(message.messageId);
    else extractable.push(message);
  }

  const groups = new Map<string, ObservedMessage[]>();
  for (const message of extractable) {
    const existing = groups.get(message.chatId);
    if (existing === undefined) groups.set(message.chatId, [message]);
    else existing.push(message);
  }

  const retainedIds: string[] = [];
  let failedGroups = 0;
  let firstRefusal: string | undefined;
  let firstFailure: unknown;
  for (const [chatId, messages] of groups) {
    const items: RetainItem[] = messages.map((message) => ({
      content: message.content,
      tags: tagsFor(message),
    }));
    let bankId: string;
    try {
      bankId = bankForChat(chatId, options.config);
    } catch (error: unknown) {
      // An unusable chat id names no bank, so this room gets no request at all:
      // its rows stay pending, and they are never rerouted to a bank another
      // room owns. The refusal is remembered by its own text so the pass's one
      // warning can attribute the skip to the offending id.
      failedGroups += 1;
      firstRefusal ??= renderThrown(error);
      continue;
    }
    try {
      await client.retain(bankId, items, options.signal);
      retainedIds.push(...messages.map((message) => message.messageId));
    } catch (error: unknown) {
      failedGroups += 1;
      firstFailure ??= error;
    }
  }

  let marked = 0;
  if (skippedIds.length > 0) {
    try {
      marked += observe.markProcessed(skippedIds, `${String(options.now())}:outbound-skipped`);
    } catch (error: unknown) {
      log.warn(
        `${PLUGIN_NAME}: could not take ${String(skippedIds.length)} outbound row(s) off the queue — ` +
          renderThrown(error),
      );
    }
  }
  if (retainedIds.length > 0) {
    try {
      marked += observe.markProcessed(retainedIds, String(options.now()));
    } catch (error: unknown) {
      log.warn(
        `${PLUGIN_NAME}: retained ${String(retainedIds.length)} message(s) but could not mark them — ` +
          renderThrown(error),
      );
      return { pending: batch.length, retained: retainedIds.length, marked: 0, failedGroups };
    }
    // Marking fewer rows than were stored means the store no longer knows them
    // (or the ids differ), and the next pass hands them over again: the bank
    // grows a duplicate per pass. Silence here is what makes that look like
    // working memory, so name it — and name the id that actually did not take,
    // which is not `retainedIds[0]`: that is the first id *submitted*, and the
    // store usually refuses a later one. Asking for the pending rows again is
    // the only way the service surface exposes which ids stayed behind, so it
    // happens on this branch alone and never on the happy path.
    if (marked < retainedIds.length) {
      let missing: string | undefined;
      try {
        const stillPending = new Set(
          observe.pending(options.batchSize).map((row) => row.messageId),
        );
        missing = retainedIds.find((id) => stillPending.has(id));
      } catch {
        /* the count below is still worth reporting */
      }
      log.warn(
        `${PLUGIN_NAME}: retained ${String(retainedIds.length)} message(s) but the store marked ` +
          `${String(marked)} — ` +
          (missing === undefined
            ? "it no longer holds at least one of them"
            : `id ${JSON.stringify(missing)} did not take`) +
          "; the next pass will retain them again",
      );
    }
  }

  if (failedGroups > 0) {
    // An unusable chat id is named first: its room was refused before any
    // request existed, and the reader has to be able to tell that apart from a
    // service failure — only one of the two is a configuration bug. A retain
    // failure names its own message, because "the bank answered HTTP 500" is
    // what points an operator at the service.
    log.warn(
      `${PLUGIN_NAME}: ingest retained ${String(retainedIds.length)} of ${String(batch.length)} message(s); ` +
        `${String(failedGroups)} of ${String(groups.size)} room(s) failed and stay pending for the next pass — ` +
        (firstRefusal ?? renderThrown(firstFailure)) +
        (firstRefusal === undefined || firstFailure === undefined
          ? ""
          : `; room request failed: ${renderThrown(firstFailure)}`),
    );
  }
  return { pending: batch.length, retained: retainedIds.length, marked, failedGroups };
}

/**
 * Start the interval worker for the lifetime of `ctx`.
 *
 * The service is read on every pass rather than captured here: lark-channel
 * provides `larkObserve` only while its observe mode is on, and may come up
 * after this plugin. `setInterval` gives the SPEC's "wait one interval first"
 * for free — the first pass runs one interval after activation.
 * @param ctx - plugin context; the timer is disposed with it.
 * @param config - resolved configuration (interval and batch size).
 * @param client - the shared Hindsight client.
 */
export function installIngest(ctx: Context, config: ResolvedConfig, client: HindsightClient): void {
  const controller = new AbortController();
  const log: IngestLog = {
    debug: (message) => {
      ctx.logger.debug(message);
    },
    warn: (message) => {
      ctx.logger.warn(message);
    },
  };
  let inFlight = false;
  const pass = async (): Promise<void> => {
    // A pass that outlives its interval must not stack a second one behind it:
    // the next tick is the retry.
    if (inFlight || controller.signal.aborted) return;
    inFlight = true;
    try {
      await runIngestPass({
        observe: ctx.get("larkObserve") as ObserveService | undefined,
        client,
        config,
        batchSize: config.ingestBatchSize,
        now: Date.now,
        log,
        signal: controller.signal,
      });
    } catch (error: unknown) {
      // Last-resort containment: a pass that somehow threw must not take the
      // interval down with it, or one bad batch would end ingestion silently.
      ctx.logger.warn(`${PLUGIN_NAME}: ingest pass failed — ${renderThrown(error)}`);
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => {
    void pass();
  }, config.ingestIntervalMs);
  ctx.effect(
    () => () => {
      clearInterval(timer);
      controller.abort();
    },
    `${PLUGIN_NAME}: ingest interval`,
  );
}
