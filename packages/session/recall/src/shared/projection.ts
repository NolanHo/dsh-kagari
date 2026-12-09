/**
 * Pure projection from a Session event window to the Analysis transcript.
 *
 * The view exists to answer "what did we do?" without the machinery: it keeps
 * direct user messages, assistant text blocks, live assistant text while a
 * step streams, and delivered files. Injected context, reasoning, tool calls,
 * and tool results never become records, and surface replacement copies
 * (compaction) stay out so a range is never shown twice.
 *
 * The function is deliberately independent of React and of the shell's types so
 * the rules are unit-testable; payloads are read defensively because they cross
 * a durable-log boundary.
 */
import type { RecallEntryLike } from "./events.ts";

/** One declared file delivery; paths stay exactly as the model presented them. */
export interface RecallFile {
  /** Absolute path or Session-relative path, unchanged from the event. */
  readonly path: string;
  /** Optional description supplied by the model. */
  readonly description?: string;
  /** Position inside the originating `deliverables/presented` file list. */
  readonly index: number;
}

/** One question/answer pair from a structured `ask_user_question` reply. */
export interface RecallQuestionAnswer {
  /** The question text exactly as asked. */
  readonly question: string;
  /** Selected labels joined for display, with the free-text answer when present. */
  readonly answer: string;
}

/** One visible record inside a turn. */
export type RecallRecord =
  | {
      readonly kind: "user";
      readonly seq: number;
      /**
       * Readable text; empty for an attachment-only message or a structured
       * question/answer batch (whose content lives in {@link qa}).
       */
      readonly text: string;
      /** Count of non-text content blocks (images, files, …); absent when zero. */
      readonly attachments?: number;
      /** Structured question/answer pairs; absent unless the reply batch parsed. */
      readonly qa?: readonly RecallQuestionAnswer[];
    }
  | { readonly kind: "assistant"; readonly seq: number; readonly text: string }
  /** Assistant text still streaming for the current step; the durable event replaces it. */
  | {
      readonly kind: "assistant-live";
      readonly seq: number;
      readonly attemptId: string;
      readonly text: string;
    }
  | { readonly kind: "presented"; readonly seq: number; readonly files: readonly RecallFile[] };

/** Records grouped by the turn that produced them, in ascending turn order. */
export interface RecallTurn {
  /** Turn number, or null for records visible before the window's first `turn/start`. */
  readonly turn: number | null;
  /** Records in ascending Session sequence order. */
  readonly records: readonly RecallRecord[];
}

/** A JSON-object view of an event payload. */
type Payload = Readonly<Record<string, unknown>>;

/** Assembled text of one still-streaming model attempt. */
interface LiveAttempt {
  attemptId: string;
  turn: number | null;
  step: number | null;
  /** Sequence of the newest received chunk; orders the live record. */
  seq: number;
  text: string;
}

function isPayload(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(payload: Payload, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" ? value : undefined;
}

function readTurn(payload: Payload): number | undefined {
  const value = payload["turn"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readStep(payload: Payload): number | undefined {
  const value = payload["step"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Identity of one step inside a turn: a successful settlement owns its live attempt. */
function stepKey(turn: number | null, step: number | null): string | undefined {
  return turn === null || step === null ? undefined : `${turn}:${step}`;
}

/** Join the non-empty text blocks of a message, dropping images and reasoning. */
function textOfContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (!isPayload(block) || block["type"] !== "text") continue;
    const text = readString(block, "text");
    if (text === undefined || text.trim() === "") continue;
    parts.push(text);
  }
  return parts.length === 0 ? undefined : parts.join("\n");
}

/**
 * Count content blocks that are not text, so an attachment-only prompt is not
 * dropped from the review surface.
 * @param content - raw message content.
 * @returns number of non-text blocks.
 */
function nonTextBlockCount(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const block of content) {
    if (isPayload(block) && block["type"] !== "text") count += 1;
  }
  return count;
}

/**
 * Read the structured `ask_user_question` answer batch as plain data. The host
 * puts the batch JSON into a single text block; the view localizes the labels,
 * so this function returns no display copy of its own. Any parse or shape
 * deviation falls back to the original text.
 * @param content - raw message content.
 * @returns question/answer pairs, or undefined when not that batch.
 */
function questionReplyAnswers(content: unknown): readonly RecallQuestionAnswer[] | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const block = content[0];
  if (!isPayload(block) || block["type"] !== "text") return undefined;
  const raw = readString(block, "text");
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not the structured batch: keep the author's text verbatim.
    return undefined;
  }
  return answerBatch(parsed);
}

/**
 * Extract one parsed answer batch.
 * @param value - parsed JSON value.
 * @returns question/answer pairs, or undefined on shape mismatch.
 */
function answerBatch(value: unknown): readonly RecallQuestionAnswer[] | undefined {
  if (!isPayload(value) || value["kind"] !== "answer_to_pending_question") return undefined;
  const questions = value["questions"];
  const answers = value["answers"];
  if (!Array.isArray(questions) || !Array.isArray(answers)) return undefined;

  const answersById = new Map<string, { selected: readonly string[]; custom?: string }>();
  for (const item of answers) {
    if (!isPayload(item)) continue;
    const id = readString(item, "id");
    if (id === undefined) continue;
    const selected: string[] = [];
    const selectedRaw = item["selected"];
    if (Array.isArray(selectedRaw)) {
      for (const choice of selectedRaw) {
        if (typeof choice === "string" && choice !== "") selected.push(choice);
      }
    }
    const custom = readString(item, "custom");
    answersById.set(
      id,
      custom === undefined || custom === "" ? { selected } : { selected, custom },
    );
  }

  const pairs: RecallQuestionAnswer[] = [];
  for (const item of questions) {
    if (!isPayload(item)) continue;
    const id = readString(item, "id");
    const question = readString(item, "question");
    if (id === undefined || question === undefined) continue;
    const answer = answersById.get(id);
    if (answer === undefined) continue;
    const base = answer.selected.join("、");
    const response =
      answer.custom === undefined
        ? base
        : base === ""
          ? `（${answer.custom}）`
          : `${base}（${answer.custom}）`;
    if (response === "") continue;
    pairs.push({ question, answer: response });
  }
  return pairs.length === 0 ? undefined : pairs;
}

function filesOf(payload: Payload): readonly RecallFile[] | undefined {
  const files = payload["files"];
  if (!Array.isArray(files)) return undefined;
  const parsed: RecallFile[] = [];
  for (const [index, file] of files.entries()) {
    if (!isPayload(file)) continue;
    const path = readString(file, "path");
    if (path === undefined || path === "") continue;
    const description = readString(file, "description");
    parsed.push(
      description === undefined || description === ""
        ? { path, index }
        : { path, description, index },
    );
  }
  return parsed.length === 0 ? undefined : parsed;
}

/**
 * A direct human input source: the typed prompt itself or an answer to
 * `ask_user_question`. Everything else (`working-directory`, skill/context
 * injection, goal continuation rounds, …) is harness narration.
 */
function isHumanSource(kind: string | undefined): boolean {
  return kind === "user" || kind === "user-question-reply";
}

function userRecord(seq: number, data: unknown): RecallRecord | undefined {
  if (!isPayload(data)) return undefined;
  const source = data["source"];
  if (!isPayload(source)) return undefined;
  const kind = readString(source, "kind");
  if (!isHumanSource(kind)) return undefined;
  const content = data["content"];
  const attachments = nonTextBlockCount(content);
  const qa = kind === "user-question-reply" ? questionReplyAnswers(content) : undefined;
  const text = qa === undefined ? textOfContent(content) : undefined;
  if (text === undefined && attachments === 0 && qa === undefined) return undefined;
  return {
    kind: "user",
    seq,
    text: text ?? "",
    ...(attachments > 0 ? { attachments } : {}),
    ...(qa === undefined ? {} : { qa }),
  };
}

function assistantRecord(seq: number, data: unknown): RecallRecord | undefined {
  if (!isPayload(data)) return undefined;
  const message = data["message"];
  if (!isPayload(message)) return undefined;
  const text = textOfContent(message["content"]);
  return text === undefined ? undefined : { kind: "assistant", seq, text };
}

function presentedRecord(seq: number, data: unknown): RecallRecord | undefined {
  if (!isPayload(data)) return undefined;
  const files = filesOf(data);
  return files === undefined ? undefined : { kind: "presented", seq, files };
}

/** One transient chunk carrying assistant text for an unsettled step. */
function liveText(
  event: RecallEntryLike["event"],
): { attemptId: string; text: string } | undefined {
  if (event.type !== "assistant/live-chunk") return undefined;
  if (!isPayload(event.data)) return undefined;
  const attemptId = readString(event.data, "attemptId");
  const chunk = event.data["chunk"];
  if (attemptId === undefined || attemptId === "" || !isPayload(chunk)) return undefined;
  if (chunk["type"] !== "text-delta") return undefined;
  const text = readString(chunk, "text");
  return text === undefined || text === "" ? undefined : { attemptId, text };
}

/**
 * Count the review exchanges a projection holds: one pair is a turn carrying
 * both a user record and an assistant record. History filling targets these
 * pairs rather than raw turns, because a turn that only holds tool work (or
 * only a user message) is not something the reader scrolls back for.
 * @param turns - projected turns in ascending order.
 * @returns how many turns hold both speakers.
 */
export function countReviewPairs(turns: readonly RecallTurn[]): number {
  let pairs = 0;
  for (const turn of turns) {
    let user = false;
    let assistant = false;
    for (const record of turn.records) {
      if (record.kind === "user") user = true;
      else if (record.kind === "assistant" || record.kind === "assistant-live") assistant = true;
      if (user && assistant) break;
    }
    if (user && assistant) pairs += 1;
  }
  return pairs;
}

/** How much assistant prose one turn keeps when it is projected. */
export interface ProjectRecallOptions {
  /**
   * `last` (default) keeps the turn's final assistant text, which is what a
   * reader wants. `all` keeps every assistant record, which is what a verifier
   * needs when a search hit landed on an earlier step of the same turn.
   */
  readonly assistantPerTurn?: "last" | "all";
}

/**
 * Project one Session event window into the Analysis transcript.
 * @param entries - contiguous window entries in ascending `seq` order.
 * @param options - assistant-prose folding; defaults to the reading surface.
 * @returns one group per turn that has at least one visible record, in
 *   ascending turn order; `null` groups records that predate the window's
 *   first `turn/start`.
 */
export function projectRecall(
  entries: readonly RecallEntryLike[],
  options: ProjectRecallOptions = {},
): readonly RecallTurn[] {
  const base = buildBaseProjection(entries, entries.length, options);
  return materializeTurns(base, base.liveAttempts, options);
}

/** Cached projection of a durable prefix before trailing transient streaming chunks. */
interface BaseProjection {
  readonly groups: ReadonlyMap<number | null, readonly RecallRecord[]>;
  readonly settled: ReadonlySet<string>;
  readonly currentTurn: number | null;
  readonly liveAttempts: ReadonlyMap<string, LiveAttempt>;
  readonly durableTurns: readonly RecallTurn[];
}

function buildBaseProjection(
  entries: readonly RecallEntryLike[],
  endIndex: number,
  options: ProjectRecallOptions,
): BaseProjection {
  const groups = new Map<number | null, RecallRecord[]>();
  const live = new Map<string, LiveAttempt>();
  /** Turn/step pairs whose durable append message already published. */
  const settled = new Set<string>();
  let currentTurn: number | null = null;

  const push = (turn: number | null, record: RecallRecord): void => {
    const records = groups.get(turn);
    if (records === undefined) groups.set(turn, [record]);
    else records.push(record);
  };

  for (let index = 0; index < endIndex; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const { event } = entry;
    if (entry.type === "transient") {
      applyLiveEntry(live, event, currentTurn);
      continue;
    }
    if (entry.type !== "event") continue;
    // Surface replacements (compaction copies) shadow a range the reader has
    // already seen; only append-origin messages belong to the transcript.
    const appended = event.surfaceOp === "append";
    const data = event.data;
    switch (event.type) {
      case "turn/start": {
        if (isPayload(data)) currentTurn = readTurn(data) ?? currentTurn;
        break;
      }
      case "user/message": {
        if (!appended) break;
        const record = userRecord(event.seq, data);
        if (record !== undefined) push(currentTurn, record);
        break;
      }
      case "assistant/message": {
        if (!appended) break;
        const payload = isPayload(data) ? data : undefined;
        const turn = payload === undefined ? currentTurn : (readTurn(payload) ?? currentTurn);
        if (payload !== undefined) {
          // A successful settlement publishes its durable message while the
          // step's transient rows are still retained; this pair owns them.
          const key = stepKey(readTurn(payload) ?? currentTurn, readStep(payload) ?? null);
          if (key !== undefined) settled.add(key);
        }
        const record = assistantRecord(event.seq, data);
        if (record !== undefined) push(turn, record);
        break;
      }
      case "deliverables/presented": {
        // Log-only event: no surface placement, and no append filter.
        const turn = isPayload(data) ? (readTurn(data) ?? currentTurn) : currentTurn;
        const record = presentedRecord(event.seq, data);
        if (record !== undefined) push(turn, record);
        break;
      }
      default:
        break;
    }
  }

  const assistantPerTurn = options.assistantPerTurn ?? "last";
  const durableTurns = [...groups].map(([turn, records]) => {
    const sorted = records.slice().sort((left, right) => left.seq - right.seq);
    return {
      turn,
      records: assistantPerTurn === "all" ? sorted : lastAssistantOnly(sorted),
    };
  });
  durableTurns.sort((left, right) => (left.turn ?? -1) - (right.turn ?? -1));

  return { groups, settled, currentTurn, liveAttempts: live, durableTurns };
}

function applyLiveEntry(
  live: Map<string, LiveAttempt>,
  event: RecallEntryLike["event"],
  currentTurn: number | null,
): void {
  const delta = liveText(event);
  if (delta === undefined) return;
  const attempt = live.get(delta.attemptId);
  if (attempt === undefined) {
    const payload = isPayload(event.data) ? event.data : {};
    live.set(delta.attemptId, {
      attemptId: delta.attemptId,
      turn: readTurn(payload) ?? currentTurn,
      step: readStep(payload) ?? null,
      seq: event.seq,
      text: delta.text,
    });
  } else {
    attempt.seq = event.seq;
    attempt.text += delta.text;
  }
}

function materializeTurns(
  base: BaseProjection,
  liveAttempts: ReadonlyMap<string, LiveAttempt>,
  options: ProjectRecallOptions,
): readonly RecallTurn[] {
  if (liveAttempts.size === 0) return base.durableTurns;

  const hasNewerDurableAssistant = (turn: number | null, seq: number): boolean =>
    base.groups.get(turn)?.some((record) => record.kind === "assistant" && record.seq > seq) ===
    true;

  const liveByTurn = new Map<number | null, RecallRecord[]>();
  for (const attempt of liveAttempts.values()) {
    if (attempt.text.trim() === "") continue;
    const key = stepKey(attempt.turn, attempt.step);
    if (key !== undefined) {
      if (base.settled.has(key)) continue;
    } else if (hasNewerDurableAssistant(attempt.turn, attempt.seq)) {
      // Without turn/step identity, fall back to order: a durable assistant
      // message later in the same turn already carries this step's text.
      continue;
    }
    const bucket = liveByTurn.get(attempt.turn);
    const liveRecord: RecallRecord = {
      kind: "assistant-live",
      seq: attempt.seq,
      attemptId: attempt.attemptId,
      text: attempt.text,
    };
    if (bucket === undefined) liveByTurn.set(attempt.turn, [liveRecord]);
    else bucket.push(liveRecord);
  }

  if (liveByTurn.size === 0) return base.durableTurns;

  const assistantPerTurn = options.assistantPerTurn ?? "last";
  const result: RecallTurn[] = [];
  const handled = new Set<number | null>();
  for (const turn of base.durableTurns) {
    const extra = liveByTurn.get(turn.turn);
    if (extra === undefined) {
      result.push(turn);
      continue;
    }
    handled.add(turn.turn);
    const combined = [...(base.groups.get(turn.turn) ?? []), ...extra].sort(
      (left, right) => left.seq - right.seq,
    );
    result.push({
      turn: turn.turn,
      records: assistantPerTurn === "all" ? combined : lastAssistantOnly(combined),
    });
  }
  let addedNewTurn = false;
  for (const [turnNum, extra] of liveByTurn) {
    if (handled.has(turnNum)) continue;
    addedNewTurn = true;
    const sorted = extra.slice().sort((left, right) => left.seq - right.seq);
    result.push({
      turn: turnNum,
      records: assistantPerTurn === "all" ? sorted : lastAssistantOnly(sorted),
    });
  }
  if (addedNewTurn) {
    result.sort((left, right) => (left.turn ?? -1) - (right.turn ?? -1));
  }
  return result;
}

/**
 * Incremental projector for live views: memoizes the durable prefix projection
 * across streaming `assistant/live-chunk` deltas so each incoming token only
 * folds the new delta instead of re-scanning the full session history.
 */
export interface IncrementalRecallProjector {
  /** Project the current window entries, reusing cached durable state when unchanged. */
  project(entries: readonly RecallEntryLike[]): readonly RecallTurn[];
  /** Number of full durable-prefix recomputations performed (for diagnostics/tests). */
  readonly durableRecomputes: number;
}

/**
 * Create an incremental recall projector for a streaming view instance.
 * @param options - assistant-prose folding; defaults to the reading surface.
 * @returns stateful projector reusing durable prefix state across live chunks.
 */
export function createIncrementalRecallProjector(
  options: ProjectRecallOptions = {},
): IncrementalRecallProjector {
  let cachedPrefixLen = -1;
  let cachedFirstEntry: RecallEntryLike | undefined;
  let cachedLastPrefixEntry: RecallEntryLike | undefined;
  let cachedFirstSeq: number | undefined;
  let cachedLastPrefixSeq: number | undefined;
  let cachedBase: BaseProjection | undefined;
  let cachedTotalLen = 0;
  let cachedLastEntry: RecallEntryLike | undefined;
  let cachedLive = new Map<string, LiveAttempt>();
  let cachedResult: readonly RecallTurn[] = [];
  let recomputes = 0;

  return {
    get durableRecomputes(): number {
      return recomputes;
    },
    project(entries: readonly RecallEntryLike[]): readonly RecallTurn[] {
      // Find the contiguous tail of transient streaming entries in O(tail).
      let prefixLen = entries.length;
      while (prefixLen > 0 && entries[prefixLen - 1]?.type === "transient") {
        prefixLen -= 1;
      }

      const firstEntry = prefixLen > 0 ? entries[0] : undefined;
      const lastPrefixEntry = prefixLen > 0 ? entries[prefixLen - 1] : undefined;
      const firstSeq = firstEntry?.event.seq;
      const lastPrefixSeq = lastPrefixEntry?.event.seq;

      const prefixUnchanged =
        cachedBase !== undefined &&
        prefixLen === cachedPrefixLen &&
        firstEntry === cachedFirstEntry &&
        lastPrefixEntry === cachedLastPrefixEntry &&
        firstSeq === cachedFirstSeq &&
        lastPrefixSeq === cachedLastPrefixSeq;

      if (!prefixUnchanged || cachedBase === undefined) {
        cachedBase = buildBaseProjection(entries, prefixLen, options);
        cachedPrefixLen = prefixLen;
        cachedFirstEntry = firstEntry;
        cachedLastPrefixEntry = lastPrefixEntry;
        cachedFirstSeq = firstSeq;
        cachedLastPrefixSeq = lastPrefixSeq;
        cachedTotalLen = prefixLen;
        cachedLastEntry = lastPrefixEntry;
        cachedLive = cloneLiveAttempts(cachedBase.liveAttempts);
        recomputes += 1;
      }

      const base = cachedBase;
      if (entries.length === prefixLen) {
        cachedTotalLen = prefixLen;
        cachedLastEntry = lastPrefixEntry;
        cachedLive = cloneLiveAttempts(base.liveAttempts);
        cachedResult = materializeTurns(base, base.liveAttempts, options);
        return cachedResult;
      }

      const monotonicAppend =
        prefixUnchanged &&
        entries.length >= cachedTotalLen &&
        (cachedTotalLen === prefixLen || entries[cachedTotalLen - 1] === cachedLastEntry);

      if (monotonicAppend) {
        if (entries.length === cachedTotalLen) return cachedResult;
        for (let index = cachedTotalLen; index < entries.length; index += 1) {
          const entry = entries[index];
          if (entry !== undefined) applyLiveEntry(cachedLive, entry.event, base.currentTurn);
        }
      } else {
        cachedLive = cloneLiveAttempts(base.liveAttempts);
        for (let index = prefixLen; index < entries.length; index += 1) {
          const entry = entries[index];
          if (entry !== undefined) applyLiveEntry(cachedLive, entry.event, base.currentTurn);
        }
      }

      cachedTotalLen = entries.length;
      cachedLastEntry = entries[entries.length - 1];
      cachedResult = materializeTurns(base, cachedLive, options);
      return cachedResult;
    },
  };
}

function cloneLiveAttempts(source: ReadonlyMap<string, LiveAttempt>): Map<string, LiveAttempt> {
  const copy = new Map<string, LiveAttempt>();
  for (const [id, attempt] of source) copy.set(id, { ...attempt });
  return copy;
}

/**
 * The text one record contributes to reading, searching, and verification.
 *
 * A structured `ask_user_question` reply keeps its pairs in `qa` and leaves
 * `text` empty, so every consumer must read through this function instead of
 * reaching for `record.text` directly.
 * @param record - one projected record.
 * @returns the record's visible text; empty for a file-only delivery.
 */
export function recordText(record: RecallRecord): string {
  if (record.kind === "presented") return record.files.map((file) => file.path).join("\n");
  if (record.kind === "user" && record.qa !== undefined) {
    return record.qa.map((pair) => `${pair.question}\n${pair.answer}`).join("\n");
  }
  return record.text;
}

/** @param record - projected record. @returns whether it is assistant prose. */
function isAssistantRecord(record: RecallRecord): boolean {
  return record.kind === "assistant" || record.kind === "assistant-live";
}

/**
 * Keep one assistant record per turn: the newest one.
 *
 * A turn runs one model step per tool round, and every step may narrate what
 * it is about to do. The review surface wants the turn's final text, not that
 * running commentary between tool calls; a later assistant message (or the
 * step still streaming) supersedes every earlier one in the same turn.
 * @param records - one turn's records in ascending `seq` order.
 * @returns the same records without superseded assistant prose.
 */
function lastAssistantOnly(records: readonly RecallRecord[]): readonly RecallRecord[] {
  let newest: RecallRecord | undefined;
  for (const record of records) {
    if (isAssistantRecord(record)) newest = record;
  }
  if (newest === undefined) return records;
  return records.filter((record) => record === newest || !isAssistantRecord(record));
}
