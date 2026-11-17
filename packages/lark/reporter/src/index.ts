/**
 * Per-room daily and weekly reports over the collected transcript: one
 * calendar-based interval pass that writes `<reportsDir>/<chatId>/<kind>-<date>.md`
 * per room per window, records what it did in its own SQLite index, and answers
 * the read-only `reporter_status` / `reporter_list` / `reporter_show` tools.
 *
 * Two rules shape everything here. **One report per room**: the pass iterates
 * rooms and each report is composed from that room's rows alone, so no report
 * ever contains another room's text (SPEC §6). And **fail closed**: a
 * deployment that asked for reports it cannot produce — no `dbPath`, no
 * `reportsDir`, an index that will not open, or a role this process does not
 * hold — gets one `error` line and one operator notice and nothing else
 * installed, because a reporter that is quietly absent is indistinguishable from
 * a room that said nothing.
 *
 * No network lives in here except the one model call a deployment asks for with
 * `summarize: true`. With `delivery: 'room'` a report is also delivered into the
 * room it describes, through the channel's in-process `larkSend` surface — a
 * text this plugin already wrote, never a way for a model to speak (SPEC §6).
 * @module dsh-lark-reporter
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/cordis-plugin-timer";
import type {} from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { LlmRuntime } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { PLUGIN_NAME, resolveConfig } from "./config.ts";
import type { ReporterConfig, ResolvedConfig } from "./config.ts";
import { composeReport } from "./report.ts";
import type { ReportRow } from "./report.ts";
import { dueWindows, nextDueAt } from "./schedule.ts";
import type { DueWindow, ReportKind } from "./schedule.ts";
import { ReportStore } from "./store.ts";
import type { ReportDeliveryCounts, ReportIndexRow, ReportOutcome } from "./store.ts";

export { Config, PLUGIN_NAME, resolveConfig } from "./config.ts";
export type { ReporterConfig, ReporterModel, ResolvedConfig } from "./config.ts";
export { dueWindows, nextDueAt } from "./schedule.ts";
export type { DueWindow, ReportKind } from "./schedule.ts";
export { composeReport } from "./report.ts";
export type { ComposedReport, ReportComposeOptions, ReportRow } from "./report.ts";
export { ReportStore } from "./store.ts";
export type {
  DeliveryState,
  ReportDeliveryCounts,
  ReportEntry,
  ReportIndexRow,
  ReportOutcome,
  ReportStatus,
} from "./store.ts";

/** Cordis plugin name used by loader diagnostics and on every log line. */
export const name = PLUGIN_NAME;

/**
 * The services this plugin needs before it can install: the tool registry, and
 * the host's `timer` service — the repeating pass is registered through
 * `ctx.setInterval`, so its registration is owned by a service rather than by
 * the global object.
 *
 * `larkObserve` is deliberately absent: lark-channel provides it only while its
 * own observe mode is on, so requiring it would leave this plugin permanently
 * inactive on a deployment that collects nothing. The pass reads it per pass
 * instead and skips when absent. `llm` is absent for a stronger reason: it is
 * read only by a deployment that asked for `summarize`, and requiring it would
 * make the default (no LLM call at all) uninstallable.
 */
export const inject = ["tools", "timer"];

/** Substitutable production boundaries; tests replace them with fakes. */
export const internals: {
  /** Operator console line; the default profile composes no logger printer. */
  notify: (line: string) => void;
} = {
  // Stamped because an operator console without a time cannot be aligned with
  // the supervisor log beside it.
  notify: (line) => void process.stderr.write(`[${new Date().toLocaleString("sv-SE")}] ${line}\n`),
};

/** One room the transcript store has rows for, as `rooms()` answers it. */
export interface ObserveRoom {
  /** The room. */
  readonly chatId: string;
  /** `group` or `p2p`. */
  readonly chatType: string;
  /** Epoch ms of that room's newest row inside the bound. */
  readonly lastAt: number;
  /** How many of that room's rows are inside the bound. */
  readonly rows: number;
}

/**
 * The `ctx.get('larkObserve')` surface this plugin calls.
 *
 * Declared structurally rather than imported: the service lives in another
 * package and is absent on a deployment that collects nothing. `rooms()` is the
 * one cross-room read this package makes and it is an aggregate — ids, counts
 * and timestamps, never content; `recent()` names exactly one room, which is
 * the only way this plugin ever reads a message.
 */
export interface ObserveService {
  /** Rooms the store has rows for, newest activity first, bounded. */
  rooms(options?: { limit?: number; sinceMs?: number }): readonly ObserveRoom[];
  /** One room's rows inside the bound, oldest first. */
  recent(
    chatId: string,
    options?: { limit?: number; sinceMs?: number; exclude?: readonly string[] },
  ): readonly ReportRow[];
}

/** Where one session's turns happen, as `lark-channel` binds it (SPEC §4.1). */
export interface LarkRoute {
  /** The room the session's turns render into. */
  readonly chatId: string;
  /** `group` or `p2p`. */
  readonly chatType: string;
}

/**
 * Read-only session → room lookup, provided by `lark-channel`.
 *
 * Declared structurally for the reason {@link ObserveService} is: the routing
 * service lives in another package and is absent on a process that never
 * installed it.
 */
export interface LarkRoutes {
  /** The room a session's turns happen in, or `undefined` when unbound. */
  chatOfSession(sessionId: string): LarkRoute | undefined;
}

/**
 * The channel's in-process send surface, as `ctx.get('larkSend')` provides it
 * (M4-C SPEC §3.1).
 *
 * Declared structurally for the reason {@link ObserveService} is: the surface
 * lives in another package, and this plugin consumes the shape it needs — one
 * message into one named room, resolved with the platform's head message id.
 * A process with no channel, or a channel that never installed, provides no such
 * service at all, which is the missing-surface case rather than a failing one.
 *
 * This is an **in-process plugin API, not a tool**: nothing here registers a way
 * for a model to reach it, and the only caller is the pass, delivering a text
 * this plugin already wrote into the room that text is about.
 */
export interface LarkSendService {
  /** Deliver one markdown message into one room; rejects when the send fails. */
  send(
    chatId: string,
    input: { readonly markdown: string },
  ): Promise<{ readonly messageId: string }>;
}

/** Where one pass writes its two log levels. */
export interface ReportLog {
  /** One line per skipped pass; never per room, never content. */
  debug(message: string): void;
  /** At most one line per failed room, naming the room and the reason. */
  warn(message: string): void;
}

/** What one digest request carries: the room, the window, and that room's rows. */
export interface SummarizeRequest {
  readonly chatId: string;
  readonly kind: ReportKind;
  readonly windowStart: number;
  readonly windowEnd: number;
  /** The rows the structured report covers — this room's rows alone. */
  readonly rows: readonly ReportRow[];
}

/**
 * Ask the configured model for a short digest of one window.
 *
 * A function rather than a client: the pass is testable without a model, and
 * the production implementation (built by `apply()` from `ctx.llm.stream` and
 * the configured `model`) is the only place in this package that reaches the
 * network.
 */
export type Summarizer = (request: SummarizeRequest) => Promise<string>;

/** Everything one pass needs, injected so the pass is testable without a plugin. */
export interface ReportPassOptions {
  /** The observe service, or `undefined` when this deployment collects nothing. */
  readonly observe: ObserveService | undefined;
  /** The open report index. */
  readonly store: ReportStore;
  /** Resolved configuration. */
  readonly config: ResolvedConfig;
  /** The instant the pass runs at; injected, never read from a clock inside. */
  readonly now: number;
  /** Log sink. */
  readonly log: ReportLog;
  /** The digest call, present exactly when `summarize` is on. */
  readonly summarize?: Summarizer;
  /**
   * The channel's send surface, read **per pass** and present exactly when a
   * `larkSend` service does. Its absence is not a delivery failure: the pass
   * warns once per room, spends no attempt, and tries again next pass.
   */
  readonly send?: LarkSendService | undefined;
}

/** One window a pass produced, or recorded as skipped. */
export interface ReportPassReport {
  readonly chatId: string;
  readonly kind: ReportKind;
  readonly windowStart: number;
  readonly windowEnd: number;
  /** Epoch ms the report was produced at. */
  readonly firedAt: number;
  readonly lateMs: number;
  /** Rows the report covers. */
  readonly rows: number;
  /** Length of the text; `0` for a skipped window. */
  readonly chars: number;
  /** Where the file was written; `''` for a skipped window. */
  readonly path: string;
  readonly outcome: ReportOutcome;
}

/** What one pass did; the numbers a test or an operator reads. */
export interface ReportPassRun {
  /** Rooms the observe store named inside the lookback; `0` when none is present. */
  readonly rooms: number;
  /** Windows whose file was written. */
  readonly written: number;
  /**
   * Windows this pass was too late to report. Each was recorded as `skipped`,
   * except a window the index already holds: a re-fire (a lost cursor) leaves
   * that row as it stands and counts the occurrence here anyway, because this
   * pass produced nothing for it.
   */
  readonly skipped: number;
  /** Rooms whose window failed this pass; their windows stay due. */
  readonly failed: number;
  /** One entry per window this pass settled, written or skipped. */
  readonly reports: readonly ReportPassReport[];
}

/** The two cadences a pass settles for every room, in the order it settles them. */
const KINDS: readonly ReportKind[] = ["daily", "weekly"];

/** How many reports a model-facing `reporter_list` answers with when the caller names no budget. */
const DEFAULT_LIST_LIMIT = 20;

/** Render a thrown value as the single line a log message can carry. */
function renderThrown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The local calendar date of an instant, `YYYY-MM-DD` — the report file's name part. */
function localDate(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The local wall clock of an instant, `YYYY-MM-DD HH:MM`. */
function localStamp(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${localDate(at)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The alphabet a room id a real deployment carries is drawn from (`oc_…`,
 * `ou_…`).
 *
 * Enforced before any path is built from an id, and before anything is read for
 * it: a `chatId` holding a separator or a `..` (`a/../oc_b`, `..`, `oc/../../x`)
 * would make two rooms share one report file — the one path by which one room's
 * text could reach another room's answer (SPEC §6) — and an empty one would land
 * a file in the reports root itself. An id outside this shape names no file this
 * package may write.
 */
const SAFE_CHAT_ID = /^[A-Za-z0-9_-]+$/;

/** `true` when a resolved path is the reports root itself or a path below it. */
function withinDirectory(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * Ensure the reports root exists, owner-only, and answer its real path.
 *
 * 0700 for the reason the report files are 0600: the directory names are the
 * rooms this deployment reports on, and the default umask would hand them to
 * every account on the machine. Creation is the caller's to report as it likes —
 * an operator may mount the directory somewhere this process cannot create it,
 * and the window that cannot be written stays due rather than being lost.
 * @param reportsDir - the configured root.
 * @returns the root with its own symlinks resolved.
 */
function ensureReportsRoot(reportsDir: string): string {
  mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
  return realpathSync(reportsDir);
}

/**
 * Write one report file, owner-only, into the room's own directory on the way.
 *
 * The room's directory is resolved before anything is written into it: a room
 * whose directory is a symlink is refused, because following it would put this
 * room's text wherever the link points — possibly over another room's file. The
 * `lstat` runs before the `mkdir` because the `mkdir` and the write behind it
 * both follow the link: a check that ran afterwards would be reporting a write
 * that had already left the root. The file itself is checked the same way and
 * for the same reason — a planted link where this room's report belongs is how
 * one room's report overwrites another's — and what is left is required to sit
 * inside the root's own resolved path, so no path this function creates or
 * writes leaves it.
 *
 * The file is 0600 for the reason the index is: a report is a room's
 * conversation, and the default umask would hand it to every account on the
 * machine. A failure here is the caller's to report and the window's to keep —
 * nothing has been recorded yet.
 * @param reportsDir - the configured reports root.
 * @param chatId - the room, already checked against {@link SAFE_CHAT_ID}.
 * @param name - the file's name inside the room's directory.
 * @param text - the report, digest included.
 * @returns the path the file was actually written to.
 * @throws when the room's directory or the report file is a symlink, when the
 *   directory resolves outside the root, or when the write itself fails.
 */
function writeReportFile(reportsDir: string, chatId: string, name: string, text: string): string {
  const root = ensureReportsRoot(reportsDir);
  const roomDir = join(root, chatId);
  const existing = lstatSync(roomDir, { throwIfNoEntry: false });
  if (existing !== undefined && existing.isSymbolicLink()) {
    throw new Error(
      `the room directory ${roomDir} is a symlink — refusing to write a report through it`,
    );
  }
  mkdirSync(roomDir, { recursive: true, mode: 0o700 });
  const realRoom = realpathSync(roomDir);
  if (realRoom === root || !withinDirectory(root, realRoom)) {
    throw new Error(
      `the room directory ${roomDir} resolves to ${realRoom}, outside the reports directory ${root}`,
    );
  }
  const path = join(realRoom, name);
  const existingFile = lstatSync(path, { throwIfNoEntry: false });
  if (existingFile !== undefined && existingFile.isSymbolicLink()) {
    throw new Error(`the report file ${path} is a symlink — refusing to write a report through it`);
  }
  writeFileSync(path, text, { mode: 0o600 });
  // `writeFileSync`'s mode only decides a file it creates, and it is masked by
  // the umask; an existing file would otherwise keep whatever mode it had.
  chmodSync(path, 0o600);
  return path;
}

/**
 * One stored report's text, when the file it names is still that room's own.
 *
 * The index outlives the code that wrote it, so a stored path cannot be trusted
 * on the strength of having been recorded: a row written before this process
 * validated its room (a chat id like `a/../oc_b`), or a report file — or the
 * room's own directory — since replaced by a symlink, would hand one room's text
 * to another room's tool call — the leak every other check in this package
 * exists to prevent. A path is therefore read the way it would be written: the
 * room id has to be a safe token, and the file has to resolve into that room's
 * own directory beside the reports root's resolved path. Anything else is not a
 * report this process may answer with.
 * @param reportsDir - the configured reports root.
 * @param chatId - the room the caller asked about.
 * @param path - the path the index stored for that room's window.
 * @returns the file's text, or `undefined` when no report may be read there.
 */
function readReportText(reportsDir: string, chatId: string, path: string): string | undefined {
  if (!SAFE_CHAT_ID.test(chatId)) return undefined;
  try {
    // The room's directory is built from the root's own resolved path and the
    // room's id — never resolved again from the stored path's side. A room
    // directory that is a link (into a sibling room, or out of the root) would
    // otherwise resolve to its target and let a file there pass the check below,
    // which is exactly the link a write through it would have followed.
    const roomDir = join(realpathSync(reportsDir), chatId);
    const file = realpathSync(path);
    if (dirname(file) !== roomDir) return undefined;
    return readTextIfPresent(file);
  } catch {
    // A root, a room directory or a file that is not there is nothing to read.
    return undefined;
  }
}

/** A file's text, or `undefined` when it is not readable. */
function readTextIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Run one report pass, contained: every failure is a log line and a counter, and
 * the promise the interval worker waits on never rejects.
 *
 * The pass contract (SPEC §4.1 "The pass"):
 *
 * 1. `observe === undefined` ⇒ one `debug` line and an all-zero run: a
 *    deployment that collects nothing has nothing to report. Delivery is not
 *    reporting, so the retry scan still runs (step 8).
 * 2. Rooms come from `observe.rooms({ sinceMs: now - lookbackMs })` — a round
 *    trip that does not name any room but carries no content. A room whose id is
 *    not a safe path token is failed with one `warn` line and nothing is written
 *    for it, because an id holding a separator names no file of its own.
 * 3. For each room × kind: `dueWindows(kind, now, store.lastFiredAt(room, kind),
 *    config)` — every window the cursor missed inside the horizon, oldest first.
 *    Nothing due ⇒ nothing happens for that room/kind.
 * 4. A window that is not skipped is read as `observe.recent(room, { limit:
 *    maxRowsPerReport + 1, sinceMs: window.windowStart })` and composed with
 *    `composeReport`, which is what caps it and says so; with `summarize` on, one
 *    `summarize(...)` call over the rows the composer covered adds a digest above
 *    the structured part, and a **model failure still writes the structured
 *    report** (one warn line, never a lost report).
 * 5. A window is written to `<reportsDir>/<chatId>/<kind>-<YYYY-MM-DD>.md`
 *    (the window end's local date, 0600), never through a symlinked room
 *    directory, and **then** recorded in the index and marked fired. A write that
 *    fails records nothing and leaves that window due, so the next pass re-fires
 *    rather than loses it.
 * 6. A skipped window writes no file, records `outcome: 'skipped'` with an
 *    empty path and zero counts, and marks the window fired so it is never
 *    reported later.
 * 7. With `delivery: 'room'`, a window that was just written is delivered once,
 *    into its own room, through the `send` surface, as long as it is not already
 *    delivered and its budget is unspent: the text is the file's own text, and
 *    `delivered_at` is this pass's `now` — never a clock read inside. A missing
 *    surface logs one `warn` per room per pass naming the room and `larkSend`,
 *    spends **no** attempt and leaves the window to the next pass; a rejected
 *    send spends one attempt and records its message, and the report itself
 *    stays written and settled either way.
 * 8. A pass that settled no window (nothing was due) works through the windows
 *    earlier passes left undelivered — the stored scan
 *    `outcome = 'written' AND delivered_at IS NULL AND delivery_attempts <
 *    maxDeliveryAttempts` — oldest window first, so a retry survives a restart
 *    and a window that has spent its budget is never retried again. That
 *    includes the two passes above with nothing to report: an observer that is
 *    absent or unreachable does not freeze a delivery backlog.
 * 9. Failures are per room and never throw: one `warn` line naming the room and
 *    the reason — once per distinct reason, so a reports directory the whole
 *    deployment cannot use is one line rather than one per room — the other
 *    rooms keep going, and the pass resolves with the counts it managed. Nothing
 *    logs message content at any level.
 * @param options - observe service, index, configuration, clock, log sink, digest call.
 * @returns what the pass did.
 */
export async function runReportPass(options: ReportPassOptions): Promise<ReportPassRun> {
  try {
    return await runPass(options);
  } catch (error: unknown) {
    // Nothing below is supposed to reach here; if something did, the interval
    // keeps its next tick and the reason is on the record.
    options.log.warn(`${PLUGIN_NAME}: report pass failed — ${renderThrown(error)}`);
    return { rooms: 0, written: 0, skipped: 0, failed: 0, reports: [] };
  }
}

/** One pass, with every failure the contract names contained where it happens. */
async function runPass(options: ReportPassOptions): Promise<ReportPassRun> {
  const { observe, store, config, now, log } = options;
  /** Reasons already on the record this pass, so one condition is one line. */
  const warned = new Set<string>();
  /** Rooms already told that this process has no send surface, once per pass each. */
  const warnedMissing = new Set<string>();
  /** The delivery context every attempt in this pass shares. */
  const delivery: DeliveryContext = {
    store,
    config,
    log,
    send: options.send,
    now,
    warned,
    warnedMissing,
  };
  if (observe === undefined) {
    // Not a warning: a deployment that collects nothing has nothing to report,
    // and that is the documented state rather than a fault. Delivery is not
    // reporting, though: a deployment whose observer is off while its channel is
    // up still owes the windows earlier passes wrote, and this pass is a pass
    // where nothing is due.
    log.debug(`${PLUGIN_NAME}: no larkObserve service in this process — nothing to report`);
    await retryDeliveries(delivery, 0);
    return { rooms: 0, written: 0, skipped: 0, failed: 0, reports: [] };
  }
  let rooms: readonly ObserveRoom[];
  try {
    rooms = observe.rooms({ sinceMs: now - config.lookbackMs });
  } catch (error: unknown) {
    // No room could be named, so nothing may be attributed to one — and the
    // pass still resolves, because a rejection here would end the worker. The
    // delivery backlog does not depend on that listing, so it is still worked.
    log.warn(`${PLUGIN_NAME}: could not list the rooms to report on — ${renderThrown(error)}`);
    await retryDeliveries(delivery, 0);
    return { rooms: 0, written: 0, skipped: 0, failed: 0, reports: [] };
  }

  const reports: ReportPassReport[] = [];
  let written = 0;
  let skipped = 0;
  let failed = 0;
  for (const room of rooms) {
    // Before any path is built from the id: a room the transcript store should
    // never have held names no file this package may write, and joining one into
    // the reports path is the only way one room's text could land in another
    // room's answer. The room is failed once — the fault is its identity, not
    // either cadence — and its windows stay due.
    if (!SAFE_CHAT_ID.test(room.chatId)) {
      failed += 1;
      log.warn(
        `${PLUGIN_NAME}: unsafe chat id ${JSON.stringify(room.chatId)} — refusing to write reports for it`,
      );
      continue;
    }
    for (const kind of KINDS) {
      try {
        // Every window the cursor missed, oldest first: the ones past the
        // catch-up bound are recorded as skipped and the newest may be written,
        // so a gap leaves one row per window rather than nothing at all.
        for (const window of dueWindows(kind, now, store.lastFiredAt(room.chatId, kind), config)) {
          if (window.skipped) {
            // Too old to report, and recorded so the next pass does not consider it
            // again: a week of downtime must not produce seven reports. A window the
            // index already holds is left exactly as it stands, though: this walk
            // reaches it only because a cursor was lost, and the row may describe a
            // report that was written and delivered — replacing it with `skipped`
            // would erase its path and call a period that was read one that never
            // was. The pass result still counts the occurrence as skipped, because
            // that is what this pass did with it.
            if (store.window(room.chatId, kind, window.windowEnd) === undefined) {
              store.record({
                chatId: room.chatId,
                kind,
                windowStart: window.windowStart,
                windowEnd: window.windowEnd,
                firedAt: now,
                lateMs: window.lateMs,
                rowsUsed: 0,
                chars: 0,
                path: "",
                outcome: "skipped",
              });
            }
            store.markFired(room.chatId, kind, window.windowEnd);
            skipped += 1;
            reports.push({
              chatId: room.chatId,
              kind,
              windowStart: window.windowStart,
              windowEnd: window.windowEnd,
              firedAt: now,
              lateMs: window.lateMs,
              rows: 0,
              chars: 0,
              path: "",
              outcome: "skipped",
            });
            continue;
          }

          const rows = observe.recent(room.chatId, {
            // One row more than the report may carry: the composer is what caps
            // the window, so the file says the window was capped instead of
            // losing rows the report never mentions. The count it states is a
            // floor — this read is bounded too, so a window far over the cap is
            // stated as capped rather than counted to the row.
            limit: config.maxRowsPerReport + 1,
            sinceMs: window.windowStart,
          });
          const composed = composeReport(rows, {
            chatId: room.chatId,
            kind,
            windowStart: window.windowStart,
            windowEnd: window.windowEnd,
            maxRows: config.maxRowsPerReport,
            // A late report reads up to now: the window it names is the scheduled
            // one, but the room kept talking while the pass was not running, and a
            // report that dropped those rows would be wrong about its own room.
            until: options.now,
          });
          // The digest is asked about the rows the report itself covers —
          // `composed.covered`, the same filtered and capped array the text was
          // built from — so the two halves of one file can never describe
          // different conversations, late rows included.
          const digest = await digestFor(options, room.chatId, kind, window, composed.covered);
          const text = digest === "" ? composed.text : `${digest}\n\n${composed.text}`;
          // File first, then the record, then the cursor: a crash between any two
          // of them re-fires the window rather than losing or double-claiming it.
          const path = writeReportFile(
            config.reportsDir,
            room.chatId,
            `${kind}-${localDate(window.windowEnd)}.md`,
            text,
          );
          const stored = store.record({
            chatId: room.chatId,
            kind,
            windowStart: window.windowStart,
            windowEnd: window.windowEnd,
            firedAt: now,
            lateMs: window.lateMs,
            rowsUsed: composed.used,
            chars: text.length,
            path,
            outcome: "written",
          });
          store.markFired(room.chatId, kind, window.windowEnd);
          written += 1;
          reports.push({
            chatId: room.chatId,
            kind,
            windowStart: window.windowStart,
            windowEnd: window.windowEnd,
            firedAt: now,
            lateMs: window.lateMs,
            rows: composed.used,
            chars: text.length,
            path,
            outcome: "written",
          });
          // Last, and only for a window that is not already delivered and still
          // has budget: the file and the record are settled by now, so nothing a
          // send does can un-settle them. The text is the file's own text — the
          // same string that was recorded, `chars` included. The budget is read
          // here as well as in the retry scan because a lost cursor re-fires a
          // window the delivery path has already given up on, and "stuck, never
          // retried" has to hold for that window too.
          if (
            config.delivery === "room" &&
            stored.deliveredAt === undefined &&
            stored.deliveryAttempts < config.maxDeliveryAttempts
          ) {
            await deliverReport(delivery, {
              chatId: room.chatId,
              kind,
              windowEnd: window.windowEnd,
              text,
              attempts: stored.deliveryAttempts,
            });
          }
        }
      } catch (error: unknown) {
        // Per room × kind, never per pass: one unreadable room must not cost the
        // others their reports. The loop ends here rather than moving on, so the
        // cursor is never advanced past a window that failed — that window and
        // every newer one stay due for the next pass.
        failed += 1;
        // One line per distinct reason per pass: a reports root the process
        // cannot use fails every room with the same message, and an operator
        // wants that condition once. A failure of a room's own names that room's
        // path, so those stay one line each.
        const reason = renderThrown(error);
        if (!warned.has(reason)) {
          warned.add(reason);
          // "could not be finished", not "failed": this catch wraps the write, the
          // index row and the delivery, and a send that landed with only its
          // record failing is not a report that failed.
          log.warn(
            `${PLUGIN_NAME}: ${room.chatId}: the ${kind} report could not be finished — ${reason}`,
          );
        }
      }
    }
  }
  // Nothing was due, so this pass is the retry.
  await retryDeliveries(delivery, written + skipped);
  return { rooms: rooms.length, written, skipped, failed, reports };
}

/**
 * Work through the windows earlier passes wrote and could not deliver.
 *
 * Only when this pass settled no window of its own: a window that was due is
 * handled by the pass that wrote it, and re-attempting it here would both double
 * the attempt a failure spends and put two lines on the record for one
 * condition. Reading the index rather than anything this process held is what
 * makes the retry survive a restart, and the query's own budget test is what
 * records a window as stuck by never selecting it again.
 *
 * The surface is checked **before** the report file is read: with no `larkSend`
 * this pass has nothing to send anything through, and a file that is missing on
 * top of that must not be mistaken for a send that failed — a deployment whose
 * channel is down for a weekend would otherwise burn a budget on sends it never
 * attempted.
 * @param context - the pass's delivery context.
 * @param settled - windows this pass settled itself; a non-zero count means this
 *   is not a retry pass at all.
 */
async function retryDeliveries(context: DeliveryContext, settled: number): Promise<void> {
  if (context.config.delivery !== "room" || settled > 0) return;
  try {
    for (const row of context.store.pendingDeliveries(context.config.maxDeliveryAttempts)) {
      if (!hasSendSurface(context, row.chatId)) continue;
      const text = readReportText(context.config.reportsDir, row.chatId, row.path);
      if (text === undefined) {
        // The file the index names is not that room's own any more (removed, or
        // replaced by a link). Nothing may be sent for it, and a window that
        // cannot produce its text spends an attempt like any other failure
        // rather than being retried forever.
        spendAttempt(
          context,
          {
            chatId: row.chatId,
            kind: row.kind,
            windowEnd: row.windowEnd,
            attempts: row.deliveryAttempts,
          },
          `no readable report file (${basename(row.path)})`,
        );
        continue;
      }
      await deliverReport(context, {
        chatId: row.chatId,
        kind: row.kind,
        windowEnd: row.windowEnd,
        text,
        attempts: row.deliveryAttempts,
      });
    }
  } catch (error: unknown) {
    // Contained here rather than by the pass's outer catch: the retry is the last
    // thing a pass does, and a throw out of it would turn a pass that wrote its
    // reports into an all-zero run.
    context.log.warn(
      `${PLUGIN_NAME}: could not retry the undelivered reports — ${renderThrown(error)}`,
    );
  }
}

/** One window the delivery path owes a send: which row it is, and how much it has spent. */
interface DeliveryTarget {
  readonly chatId: string;
  readonly kind: ReportKind;
  /** The window's end, which is how the row is identified for the write-back. */
  readonly windowEnd: number;
  /** Failed sends this window has already spent. */
  readonly attempts: number;
}

/** One window the delivery path owes a send, with the text its file holds. */
interface Deliverable extends DeliveryTarget {
  /** The report text, exactly as the file holds it. */
  readonly text: string;
}

/** What every delivery in one pass shares: the index, the surface, the log and the pass's dedupe sets. */
interface DeliveryContext {
  readonly store: ReportStore;
  readonly config: ResolvedConfig;
  readonly log: ReportLog;
  /** The surface this process provides, or `undefined` when it provides none. */
  readonly send: LarkSendService | undefined;
  /** The instant the pass runs at; a delivered window records this, never a clock read. */
  readonly now: number;
  /** Reasons already on the record this pass. */
  readonly warned: Set<string>;
  /** Rooms already told that no send surface exists, once per pass each. */
  readonly warnedMissing: Set<string>;
}

/**
 * Deliver one written report into its own room, once.
 *
 * The caller has established that this pass has a surface to send through (see
 * {@link hasSendSurface}); what is left is the two outcomes a send can have:
 *
 * - **A rejected send**: one attempt spent and its message recorded, one `warn`
 *   naming the room and the reason. The file, `fired_at` and the outcome are not
 *   touched — what failed is the delivery, never the report.
 * - **A send that resolves**: `delivered_at` is this pass's `now` and the error
 *   is cleared to `''`; the attempts already spent stay spent, because they are
 *   what the window cost, not what it currently holds.
 * @param context - the pass's delivery context.
 * @param deliverable - the window to deliver and the text its file holds.
 */
async function deliverReport(context: DeliveryContext, deliverable: Deliverable): Promise<void> {
  const { store, now } = context;
  const { chatId, kind, windowEnd } = deliverable;
  if (!hasSendSurface(context, chatId)) return;
  // The check above proved it: `send` is the surface this process provides, and
  // nothing between there and here can remove it.
  const send = context.send as LarkSendService;
  try {
    await send.send(chatId, { markdown: deliverable.text });
  } catch (error: unknown) {
    spendAttempt(context, deliverable, renderThrown(error));
    return;
  }
  store.recordDelivery(
    { chatId, kind, windowEnd },
    { deliveredAt: now, attempts: deliverable.attempts, error: "" },
  );
}

/**
 * Answer whether this pass has a surface to send through, warning once per room.
 *
 * The warning is per room per pass and names the room, the literal `larkSend`
 * and what becomes of the window; it is the whole of what a missing surface
 * costs. No attempt is spent and nothing about the report changes, because a
 * delivery this process cannot even attempt is not a delivery that failed.
 * @param context - the pass's delivery context.
 * @param chatId - the room whose window is being delivered.
 * @returns `true` when the pass may send, `false` when it has nothing to send through.
 */
function hasSendSurface(context: DeliveryContext, chatId: string): boolean {
  if (context.send !== undefined) return true;
  if (context.warnedMissing.has(chatId)) return false;
  context.warnedMissing.add(chatId);
  context.log.warn(
    `${PLUGIN_NAME}: ${chatId}: this process provides no larkSend service — the reports written for ` +
      "this room stay written and undelivered, and the next pass tries them again",
  );
  return false;
}

/**
 * Record one failed delivery: the attempt it spent, why, and one line per reason.
 *
 * The warning names the room and the reason and never the report's text: a
 * delivery failure is an operational fact about a room, not something the room
 * said.
 * @param context - the pass's delivery context.
 * @param deliverable - the window that could not be delivered.
 * @param reason - the failure's message.
 */
function spendAttempt(context: DeliveryContext, deliverable: DeliveryTarget, reason: string): void {
  const { store, log } = context;
  const { chatId, kind, windowEnd } = deliverable;
  const attempts = deliverable.attempts + 1;
  store.recordDelivery({ chatId, kind, windowEnd }, { attempts, error: reason });
  const key = `${chatId}: ${reason}`;
  if (context.warned.has(key)) return;
  context.warned.add(key);
  log.warn(
    `${PLUGIN_NAME}: ${chatId}: the ${kind} report for the window ending ${localStamp(windowEnd)} ` +
      `could not be delivered — ${reason}`,
  );
}

/**
 * The digest one window's report carries, or `''` when it carries none.
 *
 * A model failure costs the digest and never the report: the deployment asked
 * for one more paragraph, not for the record of the room's day to depend on a
 * provider. That is why the failure is a `warn` here — naming the room and the
 * reason and nothing the room said — while the structured report goes on to be
 * written and recorded.
 * @param options - the pass's own options, for the injected digest call.
 * @param chatId - the room the window belongs to.
 * @param kind - which cadence produced the window.
 * @param window - the window, for its bounds.
 * @param covered - the rows the structured part of this same file covers, in the
 *   order it read them.
 * @returns the digest, trimmed, or `''`.
 */
async function digestFor(
  options: ReportPassOptions,
  chatId: string,
  kind: ReportKind,
  window: DueWindow,
  covered: readonly ReportRow[],
): Promise<string> {
  if (options.config.summarize !== true || options.summarize === undefined) return "";
  // Exactly the rows `composeReport` used, never a second pass over the read: a
  // digest that filtered or capped differently would summarize a conversation
  // the text below it does not show — and a late report reads past its window
  // end, so the rows past the end are part of the report it digests.
  try {
    const digest = await options.summarize({
      chatId,
      kind,
      windowStart: window.windowStart,
      windowEnd: window.windowEnd,
      rows: covered,
    });
    return digest.trim();
  } catch (error: unknown) {
    options.log.warn(
      `${PLUGIN_NAME}: ${chatId}: the ${kind} digest failed — ${renderThrown(error)}`,
    );
    return "";
  }
}

/** One kind's schedule state for a room: what ran last, and what is next. */
export interface ReporterScheduleState {
  /** The `windowEnd` this kind last produced; absent when it never has. */
  readonly lastFiredAt?: number;
  /** The next scheduled occurrence strictly after `now`. */
  readonly nextDueAt: number;
}

/**
 * The schedule state of one scope — a room for a tool call, the whole index for
 * the in-process service.
 */
export interface ReporterStatus {
  /** Whether the reporter is installed (always `true` from a live answer). */
  readonly enabled: boolean;
  /** The index database this deployment configured. */
  readonly dbPath: string;
  /** Where the report files are written. */
  readonly reportsDir: string;
  /** How often the pass wakes. */
  readonly intervalMs: number;
  /** The local wall-clock time the daily window ends at. */
  readonly dailyAt: string;
  /** The local weekday the weekly window ends on (0 = Sunday). */
  readonly weeklyOn: number;
  /** Index rows this scope holds, written and skipped alike. */
  readonly reports: number;
  /** `firedAt` of this scope's newest row; absent when it holds none. */
  readonly lastAt?: number;
  /** The daily schedule of this scope. */
  readonly daily: ReporterScheduleState;
  /** The weekly schedule of this scope. */
  readonly weekly: ReporterScheduleState;
  /** How many of this scope's written windows are delivered, pending and stuck. */
  readonly delivery: ReportDeliveryCounts;
}

/** The same answer, unscoped: the operator's view of the whole index. */
export interface ReporterServiceStatus extends ReporterStatus {
  /** Rooms the index holds at least one row for. */
  readonly rooms: number;
}

/** One report as `reporter_list` answers it: kind, window, rows, path, delivery. */
export interface ReporterListEntry {
  readonly kind: ReportKind;
  readonly windowStart: number;
  readonly windowEnd: number;
  readonly firedAt: number;
  readonly lateMs: number;
  readonly rows: number;
  readonly chars: number;
  readonly path: string;
  readonly outcome: ReportOutcome;
  /** Epoch ms of the successful send into this room; absent when never delivered. */
  readonly deliveredAt?: number;
  /** Failed sends this window has spent. */
  readonly deliveryAttempts: number;
  /** The last failure's message, or `''`. */
  readonly deliveryError: string;
}

/** The newest reports of one scope, newest first. */
export interface ReporterList {
  readonly count: number;
  readonly entries: readonly ReporterListEntry[];
}

/** The newest written report of one room, with its text read back from the file. */
export interface ReporterShow {
  readonly kind: ReportKind;
  readonly windowStart: number;
  readonly windowEnd: number;
  readonly firedAt: number;
  readonly path: string;
  readonly text: string;
}

/**
 * What `ctx.get('larkReporter')` answers: the operator's unscoped view plus a
 * way to force a pass.
 *
 * Unscoped on purpose — this is the plugin API, not a tool the model can reach,
 * and a caller inside the process already knows which room it is asking about.
 * The model-facing tools answer for the calling turn's own room alone and
 * refuse a call that names no room. A refusal is a **thrown** `Error`, like the
 * sibling plugins' tools, naming the tool and one of the three reasons
 * lark-reactor's `callingRoom` names: a call that **carries no agent**, a
 * process that provides **no larkRoutes service**, and a session that has **no
 * route in this process**. `reporter_show` refuses the same way when the room
 * has no written report yet, naming the room it looked in.
 */
export interface ReporterService {
  /** The deployment and the whole index's counters. */
  status(): ReporterServiceStatus;
  /** The newest reports across every room, newest first. */
  list(limit?: number): ReporterList;
  /** The newest written report of one named room, or `undefined` when it has none. */
  show(chatId: string, kind?: ReportKind): ReporterShow | undefined;
  /**
   * Force one pass at `now` (default: the wall clock), for a test or a repair.
   *
   * Under the same in-flight guard as the interval: a forced pass that lands
   * while one is running answers with that pass's run rather than starting a
   * second pass over the same windows.
   */
  runOnce(now?: number): Promise<ReportPassRun>;
}

/**
 * Register the reporter for the lifetime of `ctx`: the repeating pass on
 * `ctx.setInterval`, the `larkReporter` service, and the three read-only tools.
 *
 * The lifetime contract it keeps:
 *
 * - exactly one repeating registration, at `config.intervalMs`, through the
 *   `timer` service (`ctx.setInterval`, injected as `['timer']`);
 * - one `inFlight` guard over every way a pass can start, so a pass that
 *   outlives its interval does not stack a second pass behind it and a forced
 *   `runOnce` landing during one is answered with that pass rather than starting
 *   its own — the next tick is the retry;
 * - the registration is released with the plugin fiber, not with the process;
 * - the pass is contained: it reads `ctx.get('larkObserve')` per pass (the
 *   service may come up after this plugin) and can never reject, or one bad
 *   room would end reporting silently.
 * @param ctx - plugin context; every registration is disposed with it.
 * @param config - resolved configuration.
 * @param store - the open report index this apply owns.
 * @param summarize - the digest call, present exactly when `summarize` is on.
 * @returns nothing; the service is provided on `ctx` as `larkReporter`.
 */
export function installReporter(
  ctx: Context,
  config: ResolvedConfig,
  store: ReportStore,
  summarize?: Summarizer,
): void {
  let inFlight: Promise<ReportPassRun> | undefined;
  const log: ReportLog = {
    // DEBUG is the skip level: a deployment that collects nothing says so once
    // per pass, never as a warning an operator would chase.
    debug: (message) => {
      ctx.logger.debug(message);
    },
    warn: (message) => {
      ctx.logger.warn(message);
    },
  };
  const pass = async (now: number): Promise<ReportPassRun> =>
    runReportPass({
      // Read per pass, never captured: lark-channel provides the observer from its
      // own fiber, and a reporter holding one across a reload would report on a
      // store the process no longer writes to.
      observe: ctx.get("larkObserve") as ObserveService | undefined,
      // Read per pass for the same reason, and because a channel that installs
      // after this plugin is exactly the deployment whose earlier passes warned
      // about a missing surface: the window they left written is delivered by the
      // first pass that can see one.
      send: ctx.get("larkSend") as LarkSendService | undefined,
      store,
      config,
      now,
      log,
      ...(summarize === undefined ? {} : { summarize }),
    });

  /**
   * Start a pass unless one is already running, and answer the run either way.
   *
   * The guard is the whole concurrency story, and it is one guard for both
   * entries: a pass that outlives its own interval is still working, and a
   * forced pass landing behind it — from a tool, a repair, a test — must not
   * start a second one over the same windows. Two passes over one window would
   * race the cursor and write the file twice. A caller that lands during a pass
   * is answered with **that** pass's run rather than a second pass or an empty
   * answer, because the work it asked for is the work already happening.
   * @param now - the instant the pass runs at.
   * @returns the run in flight, or the one this call started.
   */
  const startPass = (now: number): Promise<ReportPassRun> => {
    if (inFlight !== undefined) return inFlight;
    const run = pass(now)
      .catch((error: unknown) => {
        // `runReportPass` contains its own failures; this is the last line of
        // defense, so an unforeseen throw cannot end the interval worker.
        ctx.logger.warn(`${PLUGIN_NAME}: report pass failed — ${renderThrown(error)}`);
        return { rooms: 0, written: 0, skipped: 0, failed: 0, reports: [] };
      })
      .finally(() => {
        inFlight = undefined;
      });
    inFlight = run;
    return run;
  };

  // Exactly one registration, owned by this fiber: `ctx.setInterval` ties the
  // timer to the context it was called on, so disposal releases it with
  // everything else this apply registered. A tick landing during a pass is
  // dropped; the next one is the retry.
  ctx.setInterval(() => {
    void startPass(Date.now());
  }, config.intervalMs);

  /** One kind's schedule for one scope: the cursor that ran, and the next occurrence. */
  const scheduleState = (chatId: string, kind: ReportKind, at: number): ReporterScheduleState => {
    const lastFiredAt = store.lastFiredAt(chatId, kind);
    return {
      // Absent, not `undefined`: a caller comparing two states should see the
      // same shape before and after the first report.
      ...(lastFiredAt === undefined ? {} : { lastFiredAt }),
      nextDueAt: nextDueAt(kind, at, config),
    };
  };

  /**
   * The model-facing status: one room's counters and schedule.
   *
   * Deliberately without the operator's cross-room totals — "how many rooms does
   * this deployment report on" is not a question the room a call runs in may
   * answer.
   */
  const roomStatus = (chatId: string): ReporterStatus => {
    const at = Date.now();
    const current = store.statusFor(chatId);
    return {
      enabled: true,
      dbPath: config.dbPath,
      reportsDir: config.reportsDir,
      intervalMs: config.intervalMs,
      dailyAt: config.dailyAt,
      weeklyOn: config.weeklyOn,
      reports: current.rows,
      ...(current.lastAt === undefined ? {} : { lastAt: current.lastAt }),
      daily: scheduleState(chatId, "daily", at),
      weekly: scheduleState(chatId, "weekly", at),
      // Counted inside the calling room alone, like every other counter here:
      // another room's failed sends are not this room's answer.
      delivery: store.deliveryCounts(chatId, config.maxDeliveryAttempts),
    };
  };

  /** The operator's status: the whole index, and the deployment's next occurrences. */
  const operatorStatus = (): ReporterServiceStatus => {
    const at = Date.now();
    const totals = store.totals();
    const newest = store.recent(1)[0];
    return {
      enabled: true,
      dbPath: config.dbPath,
      reportsDir: config.reportsDir,
      intervalMs: config.intervalMs,
      dailyAt: config.dailyAt,
      weeklyOn: config.weeklyOn,
      reports: totals.rows,
      rooms: totals.rooms,
      ...(newest === undefined ? {} : { lastAt: newest.firedAt }),
      daily: { nextDueAt: nextDueAt("daily", at, config) },
      weekly: { nextDueAt: nextDueAt("weekly", at, config) },
      delivery: store.deliveryTotals(config.maxDeliveryAttempts),
    };
  };

  /** One stored row as both readers report it: what it covered, where the file is, how it was delivered. */
  const entryOf = (row: ReportIndexRow): ReporterListEntry => ({
    kind: row.kind,
    windowStart: row.windowStart,
    windowEnd: row.windowEnd,
    firedAt: row.firedAt,
    lateMs: row.lateMs,
    rows: row.rowsUsed,
    chars: row.chars,
    path: row.path,
    outcome: row.outcome,
    // Absent rather than `undefined`: a reader comparing an undelivered row with
    // a delivered one should see the same shape, and `null` is never this
    // surface's spelling of "no instant" — that is the index's own.
    ...(row.deliveredAt === undefined ? {} : { deliveredAt: row.deliveredAt }),
    deliveryAttempts: row.deliveryAttempts,
    deliveryError: row.deliveryError,
  });

  /** The operator's read: every room's newest reports. */
  const list = (limit?: number): ReporterList => {
    const rows = store.recent(limit);
    return { count: rows.length, entries: rows.map(entryOf) };
  };

  /** One room's newest reports, for the tool and for the service's named-room read. */
  const listInRoom = (chatId: string, limit?: number): ReporterList => {
    const rows = store.list(chatId, limit);
    return { count: rows.length, entries: rows.map(entryOf) };
  };

  /**
   * One room's newest written report, read back from the file it was written to.
   *
   * Only `written` rows are candidates — a skipped window has no file to show —
   * and a row whose file has since been removed is skipped rather than answered
   * with empty text: the answer to "show me the report" is the report. A row
   * whose path is not that room's own file inside the reports root is skipped
   * too, however the index came to hold it (see {@link readReportText}).
   * @param chatId - the room to read.
   * @param kind - which cadence, when the caller named one.
   * @returns the report, or `undefined` when the room has none to show.
   */
  const show = (chatId: string, kind?: ReportKind): ReporterShow | undefined => {
    for (const row of store.list(chatId)) {
      if (row.outcome !== "written" || row.path === "") continue;
      if (kind !== undefined && row.kind !== kind) continue;
      const text = readReportText(config.reportsDir, chatId, row.path);
      if (text === undefined) continue;
      return {
        kind: row.kind,
        windowStart: row.windowStart,
        windowEnd: row.windowEnd,
        firedAt: row.firedAt,
        path: row.path,
        text,
      };
    }
    return undefined;
  };

  /**
   * The room one tool call runs in, or a failure naming why it cannot be named.
   *
   * Read from the execution's own agent, which the registry sets from the agent
   * loop: the room a turn's replies render into is the only room that call has
   * any business reading, and a model that could name one could read every room
   * the deployment collects. The lookup goes through `larkRoutes` per call rather
   * than capturing a service at install time: a cached route would answer for a
   * room the reply path no longer renders into.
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
      name: "reporter_status",
      description:
        "Report the per-room report schedule for the room this call runs in: which database and reports " +
        "directory the deployment writes, how often the pass wakes, when the daily and weekly windows " +
        "end, how many reports this room already has and how they stand on delivery (delivered into the " +
        "room, still pending a retry, or stuck with the retry budget spent), and when each kind last " +
        "fired and fires next. " +
        "It takes no room id — another room's report history is not this call's to read — and it " +
        "carries no message content.",
      parameters: {},
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            enabled: { type: "boolean", required: true },
            dbPath: { type: "string", required: true },
            reportsDir: { type: "string", required: true },
            intervalMs: {
              type: "integer",
              required: true,
              description: "How often the pass wakes, in ms.",
            },
            dailyAt: {
              type: "string",
              required: true,
              description: "Local wall clock the daily window ends at.",
            },
            weeklyOn: {
              type: "integer",
              required: true,
              description: "Local weekday the weekly window ends on (0 = Sunday).",
            },
            reports: {
              type: "integer",
              required: true,
              description: "Index rows for the calling room.",
            },
            lastAt: { type: "integer", description: "Epoch ms of that room's newest report row." },
            daily: {
              type: "object",
              additionalProperties: false,
              required: true,
              properties: {
                lastFiredAt: {
                  type: "integer",
                  description: "The window end the daily report last covered.",
                },
                nextDueAt: { type: "integer", required: true },
              },
            },
            weekly: {
              type: "object",
              additionalProperties: false,
              required: true,
              properties: {
                lastFiredAt: {
                  type: "integer",
                  description: "The window end the weekly report last covered.",
                },
                nextDueAt: { type: "integer", required: true },
              },
            },
            delivery: {
              type: "object",
              additionalProperties: false,
              required: true,
              description:
                "How this room's written windows stand on delivery. A skipped window counts in none of the three.",
              properties: {
                delivered: {
                  type: "integer",
                  required: true,
                  description: "Windows sent into this room.",
                },
                pending: {
                  type: "integer",
                  required: true,
                  description: "Written, undelivered, with retry budget left.",
                },
                stuck: {
                  type: "integer",
                  required: true,
                  description: "Written, undelivered, with the budget spent and never retried.",
                },
              },
            },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text:
              `${PLUGIN_NAME}: ${String(value.reports)} report(s) for this room in ${value.dbPath}` +
              ` — daily at ${value.dailyAt} (${describe(value.daily)}), weekly (${describe(value.weekly)})` +
              `, files in ${value.reportsDir}` +
              ` — delivery: ${String(value.delivery.delivered)} delivered, ` +
              `${String(value.delivery.pending)} pending, ${String(value.delivery.stuck)} stuck`,
          },
        ],
      },
      async execute(_args, exec) {
        return roomStatus(callingRoom(exec, "reporter_status"));
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "reporter_list",
      description:
        "List the newest reports of the room this call runs in, newest window first: the cadence, the " +
        "window it covers, when it fired, how late it was, how many rows it covered, how long the text " +
        "is, where the file was written, and how the window stands on delivery into this room — the " +
        "instant it was delivered, how many failed sends it has spent, and the last failure. One report " +
        "per room per window — it takes no room id, and it never returns another room's path or content.",
      parameters: {
        limit: {
          type: "integer",
          description: `How many of the newest reports to return (default ${String(DEFAULT_LIST_LIMIT)}).`,
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            count: { type: "integer", required: true },
            entries: {
              type: "array",
              required: true,
              description: "The newest reports of the calling room, newest window first.",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  kind: { type: "string", enum: ["daily", "weekly"], required: true },
                  windowStart: { type: "integer", required: true },
                  windowEnd: { type: "integer", required: true },
                  firedAt: { type: "integer", required: true },
                  lateMs: { type: "integer", required: true },
                  rows: { type: "integer", required: true },
                  chars: { type: "integer", required: true },
                  path: { type: "string", required: true },
                  outcome: { type: "string", enum: ["written", "skipped"], required: true },
                  deliveredAt: {
                    type: "integer",
                    description:
                      "Epoch ms of the successful send into this room; absent while undelivered.",
                  },
                  deliveryAttempts: {
                    type: "integer",
                    required: true,
                    description: "Failed sends this window has spent.",
                  },
                  deliveryError: {
                    type: "string",
                    required: true,
                    description: "The last failure's message, or empty.",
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
              value.entries.length === 0
                ? `${PLUGIN_NAME}: this room has no report yet.`
                : `${PLUGIN_NAME}: ${String(value.count)} report(s), newest window first.\n` +
                  value.entries
                    .map(
                      (entry) =>
                        `${entry.kind} ${localStamp(entry.windowStart)} → ` +
                        `${localStamp(entry.windowEnd)} ${entry.outcome} rows=${String(entry.rows)} ` +
                        `late=${String(entry.lateMs)}ms ${entry.path} ` +
                        (entry.deliveredAt === undefined
                          ? `undelivered attempts=${String(entry.deliveryAttempts)}` +
                            (entry.deliveryError === "" ? "" : ` error=${entry.deliveryError}`)
                          : `delivered=${localStamp(entry.deliveredAt)}`),
                    )
                    .join("\n"),
          },
        ],
      },
      async execute(args, exec) {
        const answer = listInRoom(
          callingRoom(exec, "reporter_list"),
          budget("limit", args.limit, DEFAULT_LIST_LIMIT),
        );
        // Spread rather than handed over as-is: the service's answer is readonly,
        // and the canonical value the registry validates is a plain array.
        return { count: answer.count, entries: [...answer.entries] };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "reporter_show",
      description:
        "Read the newest report this room has, with its text: the markdown file the pass wrote for the " +
        "room this call runs in, covering that room's own window and no other room's rows. An " +
        "optional kind reads the newest report of that cadence instead. It takes no room id, and it " +
        "refuses when this room has no written report yet.",
      parameters: {
        kind: {
          type: "string",
          enum: ["daily", "weekly"],
          description: "Which cadence to read; omitted reads the room's newest report.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            kind: { type: "string", enum: ["daily", "weekly"], required: true },
            windowStart: { type: "integer", required: true },
            windowEnd: { type: "integer", required: true },
            firedAt: { type: "integer", required: true },
            path: { type: "string", required: true },
            text: { type: "string", required: true, description: "The report, verbatim." },
          },
        },
        render: (_args, value) => [{ type: "text", text: value.text }],
      },
      async execute(args, exec) {
        const chatId = callingRoom(exec, "reporter_show");
        const report = show(chatId, args.kind);
        if (report === undefined) {
          throw new Error(
            `${PLUGIN_NAME}: reporter_show has no written${args.kind === undefined ? "" : ` ${args.kind}`} ` +
              `report for room "${chatId}" yet — the pass writes one when the room's window comes due`,
          );
        }
        return report;
      },
    }),
  );

  // The operator's view: unscoped on purpose — this is the plugin API, not a
  // tool the model can reach, and a caller inside the process already knows which
  // room it is asking about.
  ctx.provide("larkReporter", {
    status: operatorStatus,
    list,
    show,
    runOnce: (now?: number) => startPass(now ?? Date.now()),
  } satisfies ReporterService);
}

/** One schedule state as a reader places it on a clock. */
function describe(state: ReporterScheduleState): string {
  return state.lastFiredAt === undefined
    ? `never fired, next ${localStamp(state.nextDueAt)}`
    : `last ${localStamp(state.lastFiredAt)}, next ${localStamp(state.nextDueAt)}`;
}

/**
 * The row budget a tool call asked for.
 *
 * `undefined` takes the caller's fallback; anything that is not a whole number
 * of at least one throws, because a tool has a caller waiting and "0 reports"
 * silently answering a question about the record is worse than the failure.
 * @param name - the argument's name, for the error text.
 * @param value - the value the caller passed, when it passed one.
 * @param fallback - the budget to use when it passed none.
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
 * The digest prompt one window's rows make.
 *
 * One room, one window, and that room's rows alone — the same rule the composer
 * enforces, because the model is outside this process and a digest is text that
 * goes into the report file. Message text is the *only* place content is handed
 * out at all, and it is handed to the configured model of a deployment that
 * asked for it (SPEC §6).
 * @param request - the room, the window and the rows it covers.
 * @returns the prompt text.
 */
function digestPrompt(request: SummarizeRequest): string {
  const rows = request.rows
    .map(
      (row) =>
        `[${localStamp(row.createTime)}] ${row.senderName ?? row.senderId ?? "unknown"} ` +
        `(${row.direction}): ${row.content}`,
    )
    .join("\n");
  return (
    `Room: ${request.chatId}\n` +
    `Window: ${localStamp(request.windowStart)} → ${localStamp(request.windowEnd)}\n\n` +
    `Collected messages of this window:\n${rows}`
  );
}

/** What the digest is asked for, and what it must not do. */
const DIGEST_SYSTEM =
  "You summarize one room's collected messages for that room's report. " +
  "Answer with a short digest of what the room covered, in a few sentences, with no preamble. " +
  "Use only the messages you are given: never invent facts, and never mention another room.";

/**
 * The production digest call: one `ctx.llm.stream` request per window, against
 * the model the deployment configured.
 *
 * Built here and read lazily, so a deployment with `summarize: false` never
 * touches the model service at all and one whose `llm` service is absent still
 * gets its structured reports — the failure is a `warn` in the pass and nothing
 * more.
 * @param ctx - plugin context, for the `llm` service.
 * @param config - resolved configuration, for the provider/model pair.
 * @returns the summarizer the pass calls.
 */
function productionSummarizer(ctx: Context, config: ResolvedConfig): Summarizer {
  return async (request: SummarizeRequest): Promise<string> => {
    const llm = ctx.get("llm") as LlmRuntime | undefined;
    if (llm === undefined) {
      throw new Error(
        `${PLUGIN_NAME}: summarize is on, but this process provides no llm service to ask for the digest`,
      );
    }
    const target = config.model;
    if (target === undefined) {
      throw new Error(
        `${PLUGIN_NAME}: summarize is on, but no model is configured — model must name a provider and a model`,
      );
    }
    const stream = llm.stream({
      provider: target.provider,
      model: target.model,
      system: DIGEST_SYSTEM,
      messages: [
        createUserMessage({
          content: [{ type: "text", text: digestPrompt(request) }],
          source: { kind: "plugin", plugin: PLUGIN_NAME },
        }),
      ],
    });
    let text = "";
    for await (const chunk of stream) {
      if (chunk.type === "text-delta") text += chunk.text;
    }
    return text;
  };
}

/**
 * Install the reporter on a deployment that can run it.
 *
 * The refusal contract, each one an `error` line, one operator notice, and
 * nothing else installed (no store, no service, no tool, no timer):
 *
 * - `enabled === false` ⇒ **nothing at all**: no refusal, no notice, no error,
 *   no opinion about the rest of the configuration;
 * - `dbPath` missing or empty;
 * - `reportsDir` missing or empty;
 * - an index that will not open at `dbPath` (missing directory, a path that is
 *   a directory, an unusable file);
 * - `requireRole` non-empty and different from `process.env.DSH_ROLE` — the
 *   message names **both** sides.
 *
 * `delivery: 'room'` is not one of them any more: since M4-C the channel
 * provides a send surface and this plugin delivers through it, so a process that
 * happens not to provide one installs all the same and warns once per pass per
 * room until the surface appears.
 *
 * On a deployment that can run it, install happens synchronously: the reports
 * directory is created owner-only (0700, the directory half of the files' 0600),
 * one boot line goes to the operator naming the index, the reports directory and
 * the cadence — and never any message content, at any level. A reports directory
 * that cannot be created is one `warn` line, not a refusal: the pass retries it.
 *
 * Synchronous on purpose: the store is opened here and every registration is
 * fiber-scoped, so there is no window in which the plugin looks installed and
 * reports nothing. The refusal paths return rather than throw because a throw
 * from `apply()` leaves the loader with a half-applied plugin.
 * @param ctx - plugin context; every registration is disposed with it.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: ReporterConfig): void {
  // Off is off: no store, no timer, no tool, and no opinion about the rest of
  // the configuration — a disabled deployment must not fail on keys it never uses.
  if (config.enabled === false) return;
  let resolved: ResolvedConfig;
  try {
    resolved = resolveConfig(config);
  } catch (error: unknown) {
    refuseToInstall(ctx, error);
    return;
  }
  const refusal = unwritable(resolved);
  if (refusal !== undefined) {
    refuseToInstall(ctx, refusal);
    return;
  }
  let store: ReportStore;
  try {
    store = new ReportStore({ path: resolved.dbPath });
  } catch (error: unknown) {
    // The path is named here rather than left to the driver: "unable to open
    // database file" without it is a refusal an operator cannot act on.
    refuseToInstall(
      ctx,
      new Error(`cannot open the report index at "${resolved.dbPath}" — ${renderThrown(error)}`, {
        cause: error,
      }),
    );
    return;
  }
  // The fiber owns the file: disposal releases the handle with everything else
  // this apply registered.
  ctx.effect(
    () => () => {
      store.close();
    },
    `${PLUGIN_NAME}: report index`,
  );
  installReporter(
    ctx,
    resolved,
    store,
    resolved.summarize ? productionSummarizer(ctx, resolved) : undefined,
  );
  // Created here, owner-only, so the directory the boot line names exists from
  // the moment the reporter does. A failure is not a refusal: a mount or a
  // permission can come back, and the window that cannot be written stays due
  // for the next pass rather than being lost to a plugin that never installed.
  try {
    mkdirSync(resolved.reportsDir, { recursive: true, mode: 0o700 });
  } catch (error: unknown) {
    ctx.logger.warn(
      `${PLUGIN_NAME}: cannot create the reports directory at "${resolved.reportsDir}" — ` +
        `${renderThrown(error)}; the next pass retries`,
    );
  }
  // One line, at boot, naming the index, the reports directory and the cadence —
  // and no message content anywhere (SPEC §6). It goes through the operator
  // notice rather than the logger because an installed deployment's logger lines
  // do not reach the service log this profile is read from, and "did the
  // reporter actually install, and with what cadence" is an operator question.
  internals.notify(
    `${PLUGIN_NAME}: one report per room into ${resolved.reportsDir}, indexed in ${resolved.dbPath} — ` +
      `interval ${String(resolved.intervalMs)} ms, daily at ${resolved.dailyAt}, ` +
      `weekly on ${String(resolved.weeklyOn)}`,
  );
}

/**
 * Check a configuration a store must not be opened from, and report what is wrong.
 *
 * All three checks are configuration mistakes rather than runtime conditions: a
 * deployment asked for reports has nowhere to write them, or this process does
 * not hold the role the deployment reserved for the assistant. Refusing here is
 * what keeps either from looking like a deployment that produced no reports.
 *
 * `delivery` is deliberately not checked: both modes are deliveries this version
 * makes, and whether `larkSend` exists in this process is a per-pass condition
 * rather than a property of the configuration — refusing to install on it would
 * turn a channel that comes up a minute later into a reporter that never did.
 * @param config - resolved configuration.
 * @returns the error to refuse with, or `undefined` when there is nothing to refuse.
 */
function unwritable(config: ResolvedConfig): Error | undefined {
  if (config.dbPath === "") {
    return new Error(
      "dbPath is required when the reporter is enabled — there is nowhere to record the reports " +
        "this deployment asked for",
    );
  }
  if (config.reportsDir === "") {
    return new Error(
      "reportsDir is required when the reporter is enabled — there is nowhere to write the report " +
        "files this deployment asked for",
    );
  }
  if (config.requireRole !== "" && process.env.DSH_ROLE !== config.requireRole) {
    const held = process.env.DSH_ROLE;
    // Both values, always: a message naming one of them cannot say which
    // deployment and which process disagreed.
    return new Error(
      `requireRole is "${config.requireRole}" but DSH_ROLE is ` +
        `${held === undefined || held === "" ? "unset" : `"${held}"`}`,
    );
  }
  return undefined;
}

/**
 * Report a deployment that must not be installed, and install nothing.
 *
 * The error level is for the supervisor log, the notice for whichever console an
 * operator actually reads; one line each, so a refusal is never mistaken for
 * chatter. Returning is the fail-closed half: no store is opened, no service is
 * provided, no tool is registered and no timer is armed.
 * @param ctx - plugin context, for its logger.
 * @param error - what the check refused with.
 */
function refuseToInstall(ctx: Context, error: unknown): void {
  const reason = renderThrown(error);
  ctx.logger.error(`${PLUGIN_NAME}: not installing this reporter — ${reason}`);
  internals.notify(`${PLUGIN_NAME}: not installing this reporter — ${reason}`);
}
