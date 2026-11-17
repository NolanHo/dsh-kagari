/**
 * The composer: one room's rows, one window, one human-readable report.
 *
 * The room is the isolation boundary of every read in this package (SPEC §6),
 * so the composer enforces it a second time rather than trusting its caller:
 * a row whose `chatId` is not the report's room is never read into the text,
 * and a row outside the half-open window is never read either. A pass that
 * handed this function the whole store would produce exactly the same report it
 * produces from the room's own rows.
 * @module dsh-lark-reporter/report
 */

import type { ReportKind } from "./schedule.ts";

/**
 * One transcript row as the composer reads it — the subset of lark-channel's
 * `ObservedRecord` a report is built from.
 *
 * Declared structurally rather than imported: the record lives in another
 * package (and is absent whenever that channel's observe mode is off), so this
 * plugin consumes the shape it needs and nothing more. A real `ObservedRecord`
 * is assignable to it as it stands.
 */
export interface ReportRow {
  /** The platform's message id. */
  readonly messageId: string;
  /** The room the row came from; the isolation key of every report. */
  readonly chatId: string;
  /** The sender's platform id, when the store has one. */
  readonly senderId?: string | null;
  /** The sender's display name; the grouping key of the report's participant list. */
  readonly senderName?: string | null;
  /** The collected text. */
  readonly content: string;
  /** When the message was sent, epoch ms — what places it inside the window. */
  readonly createTime: number;
  /** `in` for a message into the room, `out` for a delivery this assistant made. */
  readonly direction: "in" | "out";
  /**
   * Inbound only: the message asked this assistant something. What the report's
   * "addressed" section is built from, together with the answers below it.
   */
  readonly addressed?: boolean;
}

/** What one report covers: the room, the cadence, the window, and the row cap. */
export interface ReportComposeOptions {
  /** The room this report is for; every other room's rows are ignored. */
  readonly chatId: string;
  /** Which cadence produced the window. */
  readonly kind: ReportKind;
  /** Epoch ms of the first instant the report covers (inclusive). */
  readonly windowStart: number;
  /** Epoch ms of the last instant it covers (exclusive). */
  readonly windowEnd: number;
  /** Cap on rows the report may cover; the newest rows of the window win. */
  readonly maxRows: number;
  /**
   * The instant the report is produced, when it is later than the window's end:
   * a late report reads up to here rather than pretending the room stopped
   * talking at the scheduled minute. The window it *names* stays the scheduled
   * one, so the cursor never moves and no window is reported twice.
   */
  readonly until?: number;
}

/** The composed report: the text and what it cost. */
export interface ComposedReport {
  /** The markdown report. */
  readonly text: string;
  /** How many rows the report covers — never more than `maxRows`. */
  readonly used: number;
  /** `true` when the cap cut rows the window held. */
  readonly capped: boolean;
  /**
   * The rows `text` actually covers, oldest first: this room's rows inside
   * `[windowStart, until)`, capped to the newest `maxRows`.
   *
   * Handed back so a caller does not have to re-derive the covered set: the
   * digest above the structured part is asked about **these** rows, and a second
   * pass over the same input that filtered or capped differently would let one
   * file describe two conversations.
   */
  readonly covered: readonly ReportRow[];
}

/** The local calendar date of an instant, `YYYY-MM-DD`. */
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
 * One row's text as a single report line.
 *
 * A message is one line by construction: a stored content that carries newlines
 * would otherwise put a second, unlabelled line into the report and break the
 * one-line-per-message reading the structure promises (and the per-line
 * isolation assertion with it).
 * @param content - the stored text.
 * @returns the text with its line breaks folded into spaces.
 */
function oneLine(content: string): string {
  return content.replace(/\s*\n\s*/g, " ").trim();
}

/** Who a row is attributed to: the display name, the id, or nothing worth naming. */
function speakerOf(row: ReportRow): string {
  const name = row.senderName?.trim() ?? "";
  if (name !== "") return name;
  const id = row.senderId?.trim() ?? "";
  return id === "" ? "unknown sender" : id;
}

/**
 * Compose one room's report for one window.
 *
 * The room and the window are enforced here as well as by the caller: a row of
 * another room, or a row outside `[windowStart, windowEnd)`, is never read into
 * the text, so a pass that handed this function the whole store would still
 * produce a report about one room alone (SPEC §6).
 *
 * The cap keeps the **newest** `maxRows` rows of the window — the same end of
 * the conversation the transcript read keeps — and, when it bites, one line
 * states how many older rows it cut. A report that read past its own window end
 * (a late fire) says so on its own line, because a reader comparing it with the
 * next window has to know where the overlap starts. The structures a person
 * reads:
 *
 * - a title naming the room and the cadence, and a window line naming both ends
 *   in local dates;
 * - how far past the window's end the reading ran, when it did;
 * - a participants section, one line per speaker with the rows they contributed;
 * - a messages section, one line per covered message in chronological order,
 *   with an addressed message's answer appended to its own line (the answer is
 *   after the question it answers, never merely somewhere in the file);
 * - a counts section with one line per direction.
 * @param rows - the transcript rows offered; only this room's in-window rows are read.
 * @param options - room, cadence, window, and cap.
 * @returns the text, the row accounting behind it, and the rows it covers.
 */
export function composeReport(
  rows: readonly ReportRow[],
  options: ReportComposeOptions,
): ComposedReport {
  const maxRows = Number.isFinite(options.maxRows) ? Math.max(0, Math.trunc(options.maxRows)) : 0;
  const readThrough = options.until ?? options.windowEnd;
  const inWindow = rows
    .filter((row) => row.chatId === options.chatId)
    .filter((row) => row.createTime >= options.windowStart && row.createTime < readThrough);
  // Chronological, and stable: rows that share an instant keep the order they
  // arrived in, and the caller never has to arrange a reading order.
  const ordered = [...inWindow].sort((left, right) => left.createTime - right.createTime);
  const dropped = Math.max(0, ordered.length - maxRows);
  const covered = ordered.slice(dropped);

  const participants = new Map<string, number>();
  const answers = new Map<number, number>();
  for (const [index, row] of covered.entries()) {
    const speaker = speakerOf(row);
    participants.set(speaker, (participants.get(speaker) ?? 0) + 1);
    // The first delivery after an addressed message is the answer to it; it is
    // rendered with the question rather than as a second, unattached line.
    if (row.direction !== "in" || row.addressed !== true) continue;
    const answer = covered.findIndex((other, at) => at > index && other.direction === "out");
    if (answer !== -1 && !answers.has(answer)) answers.set(answer, index);
  }
  const answeredBy = new Map<number, number>();
  for (const [answer, question] of answers) answeredBy.set(question, answer);

  const lines: string[] = [
    `# ${options.chatId} — ${options.kind} report`,
    "",
    `- Room: ${options.chatId}`,
    `- Window: ${localStamp(options.windowStart)} → ${localStamp(options.windowEnd)}`,
    `- Dates: ${localDate(options.windowStart)} to ${localDate(options.windowEnd)}`,
    `- Rows covered: ${String(covered.length)}`,
  ];
  if (dropped > 0) {
    lines.push(`- capped at ${String(maxRows)} row(s): ${String(dropped)} older row(s) dropped`);
  }
  if (readThrough > options.windowEnd) {
    // Disclosed rather than silently absorbed: these rows are the next window's
    // too, and only the file itself can tell a reader where the overlap starts.
    lines.push(`- Read through: ${localStamp(readThrough)} (past this window's end)`);
  }

  lines.push("", "## Participants");
  if (participants.size === 0) {
    lines.push("- nobody spoke in this window");
  } else {
    for (const [speaker, count] of participants) {
      lines.push(`- ${speaker}: ${String(count)} message(s)`);
    }
  }

  lines.push("", "## Messages");
  if (covered.length === 0) {
    lines.push("- no message was collected in this window");
  }
  for (const [index, row] of covered.entries()) {
    if (answers.has(index)) continue;
    const head = `- [${localStamp(row.createTime)}] ${speakerOf(row)} (${row.direction}): ${oneLine(row.content)}`;
    const answerIndex = answeredBy.get(index);
    if (answerIndex === undefined) {
      lines.push(head);
      continue;
    }
    const answer = covered[answerIndex];
    lines.push(
      `${head} → answered [${localStamp(answer.createTime)}] by ${speakerOf(answer)} ` +
        `(${answer.direction}): ${oneLine(answer.content)}`,
    );
  }

  const inbound = covered.filter((row) => row.direction === "in").length;
  const outbound = covered.filter((row) => row.direction === "out").length;
  lines.push(
    "",
    "## Counts",
    `- inbound messages: ${String(inbound)}`,
    `- outbound messages: ${String(outbound)}`,
  );

  return { text: `${lines.join("\n")}\n`, used: covered.length, capped: dropped > 0, covered };
}
