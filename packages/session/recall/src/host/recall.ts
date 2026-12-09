/**
 * Recall pipeline: one query in, projected turn fragments out.
 *
 * The pipeline is deliberately thin. The index already holds every event's
 * semantic text, so the corpus this feature wants — what the human said and
 * what the assistant answered — is expressed as query-time predicates
 * (`type` + `surface`) instead of a second index. Each returned fragment keeps
 * the event `seq` so a caller can expand the exact turn later.
 *
 * Nothing here writes: search reads the index, expansion reads one bounded raw
 * window, and the projection runs on the same pure rules as the browser view.
 */
import type { RecallEntryLike } from "../shared/events.ts";
import { projectRecall, recordText, type RecallTurn } from "../shared/projection.ts";
import type { RecallEventFilter, RecallQueryEngine, RecallSessionFilter } from "./session-query.ts";

/** Default fragments per search. */
export const RECALL_DEFAULT_LIMIT = 5;

/** Hard ceiling on fragments per search, so one call cannot flood context. */
export const RECALL_MAX_LIMIT = 10;

/** Initial ranked sessions inspected before backfilling further candidates. */
const CANDIDATE_SESSIONS = 3;

/** Hard ceiling on ranked sessions inspected while backfilling up to `limit`. */
const MAX_CANDIDATE_SESSIONS = 12;

/** Hard ceiling on cursor pages scanned for a single `scope: "session"` search. */
const MAX_SESSION_SEARCH_PAGES = 10;

/** Fragments requested per candidate session. */
const PER_SESSION = 3;

/** Maximum occurrences recorded per query token when choosing an excerpt anchor. */
const MAX_OCCURRENCES_PER_TOKEN = 32;

/** Characters of excerpt kept per fragment. */
export const RECALL_TEXT_MAX = 800;

/**
 * Raw events read before the expansion target.
 *
 * The engine caps each side of a bounded read at its `readWindowMax`, which
 * defaults to 50 events across `before + after + 1`; asking for more throws
 * instead of clamping, and a throwing read would silently drop every fragment.
 * The default therefore stays inside that budget, and `expandRecall` retries
 * once with a smaller window when a deployment configures a tighter cap.
 */
const EXPAND_BEFORE = 35;

/** Raw events read after the expansion target. */
const EXPAND_AFTER = 14;

/** Fallback window used when the deployment caps reads below the default. */
const EXPAND_BEFORE_RETRY = 10;

/** Fallback window after the target used with `EXPAND_BEFORE_RETRY`. */
const EXPAND_AFTER_RETRY = 5;

/** Recall scope: everything indexed, one working directory, or one session. */
export type RecallScope = "all" | "workspace" | "session";

/** One projected search fragment. */
export interface RecallHit {
  /** Session that owns the event. */
  readonly sessionId: string;
  /** Absolute working directory the session was created in, when recorded. */
  readonly cwd?: string;
  /** Creation time of the owning session in Unix epoch milliseconds. */
  readonly createdAt?: number;
  /** Event seq anchoring this fragment. */
  readonly seq: number;
  /** Event timestamp in Unix epoch milliseconds. */
  readonly time: number;
  /** Which side of the conversation the fragment came from. */
  readonly speaker: "user" | "assistant";
  /** Bounded excerpt around the match. */
  readonly text: string;
}

/** One search request. */
export interface RecallSearchInput {
  /** Literal query text handed to the full-text index. */
  readonly query: string;
  /** Scope selector; `workspace` requires `cwd`, `session` requires `session`. */
  readonly scope: RecallScope;
  /** Working directory filter for the `workspace` scope. */
  readonly cwd?: string;
  /** Session filter for the `session` scope. */
  readonly session?: string;
  /** Requested fragment count. */
  readonly limit?: number;
}

/** One search result page. */
export interface RecallSearchResult {
  /** Fragments in relevance order; every one is present in its projected turn. */
  readonly hits: readonly RecallHit[];
  /** Whether the index reported more matches than were returned. */
  readonly truncated: boolean;
  /** Matches whose event never projects into a visible record (injected context, replaced copies). */
  readonly unprojectable: number;
  /** Matches whose verification could not run (a read failed); the answer is incomplete, not negative. */
  readonly failed: number;
}

/** One expansion request. */
export interface RecallExpandInput {
  /** Session that owns the anchored event. */
  readonly session: string;
  /** Anchor seq from a search fragment. */
  readonly seq: number;
}

/** One expansion result: the projected turn that contains the anchor. */
export interface RecallExpansion {
  /** Session that owns the turn. */
  readonly sessionId: string;
  /** Absolute working directory the session was created in, when recorded. */
  readonly cwd?: string;
  /** Projected turn holding the anchor. */
  readonly turn: RecallTurn;
  /** First raw seq the expansion observed. */
  readonly startSeq: number;
  /** Last raw seq the expansion observed. */
  readonly endSeq: number;
  /** Anchor seq the caller asked about. */
  readonly anchorSeq: number;
}

/** Durable event types that carry the reviewable sides of a conversation. */
const SPEAKER_OF: Readonly<Record<string, RecallHit["speaker"]>> = {
  "user/message": "user",
  "assistant/message": "assistant",
};

/**
 * Corpus predicates: the two speaking sides, and only events still on the
 * folded surface (compaction copies are `shadowed`, structural events are
 * `log-only`).
 */
const EVENT_FILTERS: readonly RecallEventFilter[] = [
  { kind: "type", values: ["user/message", "assistant/message"] },
  { kind: "surface", values: ["current"] },
];

/**
 * Clamp a requested fragment count into the supported interval.
 * @param limit - caller-provided limit.
 * @returns a positive integer no larger than the ceiling.
 */
export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return RECALL_DEFAULT_LIMIT;
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  return Math.min(floored, RECALL_MAX_LIMIT);
}

/**
 * Cut an excerpt down to the fragment budget without splitting a surrogate pair.
 * @param text - raw excerpt or semantic text.
 * @returns trimmed, bounded text.
 */
export function clampText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= RECALL_TEXT_MAX) return trimmed;
  let cut = trimmed.slice(0, RECALL_TEXT_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * Turn one indexed hit into a fragment, or drop it when it is not a speaking side.
 * @param hit - indexed event hit.
 * @param session - owning session metadata.
 * @returns the fragment, or undefined for an unusable hit.
 */
function toHit(
  hit: {
    readonly sessionId: string;
    readonly seq: number;
    readonly type: string;
    readonly time: number;
    readonly snippet: string;
    readonly text?: string;
    readonly surface?: string;
  },
  session: { readonly cwd?: string; readonly createdAt?: number },
): RecallHit | undefined {
  // The corpus is defined by the folded surface, not only by the event type: a
  // provider that ignores `eventFilters` must not hand back a shadowed copy.
  // An unreported surface is untrusted for the same reason.
  if (hit.surface !== "current") return undefined;
  const speaker = SPEAKER_OF[hit.type];
  if (speaker === undefined) return undefined;
  const text = clampText(hit.text ?? hit.snippet);
  if (text === "") return undefined;
  return {
    sessionId: hit.sessionId,
    seq: hit.seq,
    time: hit.time,
    speaker,
    text,
    ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
    ...(session.createdAt === undefined ? {} : { createdAt: session.createdAt }),
  };
}

/**
 * Run one recall search.
 * @param engine - host query engine.
 * @param input - query, scope, filters, limit.
 * @param signal - caller cancellation.
 * @returns ranked fragments and whether more matches exist.
 */
export async function searchRecall(
  engine: RecallQueryEngine,
  input: RecallSearchInput,
  signal?: AbortSignal,
): Promise<RecallSearchResult> {
  const limit = clampLimit(input.limit);
  const exec = signal === undefined ? undefined : { signal };

  if (input.scope === "session") {
    if (input.session === undefined || input.session === "") {
      throw new RecallInputError(
        "RECALL_SESSION_REQUIRED",
        'scope "session" requires a session id',
      );
    }
    const kept: RecallHit[] = [];
    const seenSeq = new Set<number>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let dropped = 0;
    let failed = 0;
    let leftoverUnverified = false;
    let morePages = false;

    for (
      let pageIndex = 0;
      pageIndex < MAX_SESSION_SEARCH_PAGES && kept.length < limit;
      pageIndex += 1
    ) {
      const page = await engine.searchEvents(
        {
          sessionId: input.session,
          query: input.query,
          filters: EVENT_FILTERS,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        },
        exec,
      );
      const hits: RecallHit[] = [];
      for (const item of page.items) {
        if (seenSeq.has(item.seq)) continue;
        seenSeq.add(item.seq);
        const hit = toHit(item, {});
        if (hit !== undefined) hits.push(hit);
      }
      if (hits.length > 0) {
        const verified = await verifyHits(engine, hits, input.query, limit - kept.length, signal);
        kept.push(...verified.kept);
        dropped += verified.dropped;
        failed += verified.failed;
        if (verified.consumed < hits.length) leftoverUnverified = true;
      }
      if (page.nextCursor === undefined) {
        morePages = false;
        break;
      }
      morePages = true;
      if (kept.length >= limit || seenCursors.has(page.nextCursor) || page.items.length === 0) {
        break;
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }

    return {
      hits: kept,
      truncated: leftoverUnverified || morePages || dropped > 0,
      unprojectable: dropped,
      failed,
    };
  }

  const sessionFilters: readonly RecallSessionFilter[] | undefined =
    input.scope === "workspace"
      ? input.cwd === undefined || input.cwd === ""
        ? (() => {
            throw new RecallInputError("RECALL_CWD_REQUIRED", 'scope "workspace" requires a cwd');
          })()
        : [{ kind: "cwd", values: [input.cwd] }]
      : undefined;

  const page = await engine.searchSessions(
    {
      query: input.query,
      ...(sessionFilters === undefined ? {} : { sessionFilters }),
      eventFilters: EVENT_FILTERS,
      limit: Math.min(20, Math.max(limit * 3, 6)),
    },
    exec,
  );
  const seen = new Set<string>();
  const kept: RecallHit[] = [];
  let dropped = 0;
  let failed = 0;
  let moreEvents = false;
  let leftoverUnverified = false;
  const scanCap = Math.min(page.items.length, MAX_CANDIDATE_SESSIONS);
  let scannedSessions = 0;

  /** Collect unique usable candidate fragments from one ranked session. */
  const collectSessionHits = async (
    candidate: (typeof page.items)[number],
  ): Promise<RecallHit[]> => {
    const cwd = candidate.header.cwd;
    const createdAt = candidate.header.createdAt;
    const meta = { createdAt, ...(cwd === undefined ? {} : { cwd }) };
    const sessionHits = await engine.searchEvents(
      {
        sessionId: candidate.header.id,
        query: input.query,
        filters: EVENT_FILTERS,
        limit: PER_SESSION,
      },
      exec,
    );
    if (sessionHits.nextCursor !== undefined) moreEvents = true;
    const collected: RecallHit[] = [];
    for (const item of sessionHits.items) {
      const hit = toHit(item, meta);
      if (hit !== undefined) collected.push(hit);
    }
    // A provider that ignores metadata filters must not silently lose the
    // strongest evidence it already ranked: fall back to the grouped best match.
    if (collected.length === 0) {
      const best = candidate.bestMatch;
      const fallback = toHit(
        {
          sessionId: best.sessionId,
          seq: best.seq,
          type: best.type,
          time: best.time,
          snippet: best.snippet,
          ...(best.surface === undefined ? {} : { surface: best.surface }),
        },
        meta,
      );
      if (fallback !== undefined) collected.push(fallback);
    }
    return collected.filter((hit) => {
      const key = `${hit.sessionId}:${hit.seq}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  while (kept.length < limit && scannedSessions < scanCap) {
    const batchEnd =
      scannedSessions === 0 ? Math.min(CANDIDATE_SESSIONS, scanCap) : scannedSessions + 1;
    const batchHits: RecallHit[] = [];
    for (; scannedSessions < batchEnd; scannedSessions += 1) {
      const candidate = page.items[scannedSessions];
      if (candidate === undefined) continue;
      const sessionHits = await collectSessionHits(candidate);
      batchHits.push(...sessionHits);
    }
    if (batchHits.length === 0) continue;
    const verified = await verifyHits(engine, batchHits, input.query, limit - kept.length, signal);
    kept.push(...verified.kept);
    dropped += verified.dropped;
    failed += verified.failed;
    if (verified.consumed < batchHits.length) leftoverUnverified = true;
  }

  // Three ways to be incomplete: the session page kept candidates we never
  // expanded, an expanded session had more event pages, or the fragment budget
  // cut the merged list.
  const moreCandidates = page.nextCursor !== undefined || scannedSessions < page.items.length;
  return {
    hits: kept,
    truncated: leftoverUnverified || moreCandidates || moreEvents || dropped > 0,
    unprojectable: dropped,
    failed,
  };
}

/**
 * Split a full-text query into normalized lowercase match tokens.
 *
 * Double-quoted spans stay intact as phrases; unquoted words split on
 * whitespace and punctuation so multi-word FTS queries match non-adjacent
 * terms in projected text.
 * @param query - raw query string.
 * @returns unique lowercase tokens in query order.
 */
export function queryTokens(query: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const push = (token: string): void => {
    if (token === "" || seen.has(token)) return;
    seen.add(token);
    tokens.push(token);
  };
  const pattern = /"([^"]+)"|([^"\s]+)/g;
  for (const match of query.matchAll(pattern)) {
    const quoted = match[1];
    if (quoted !== undefined) {
      push(quoted.trim().toLowerCase());
      continue;
    }
    const word = match[2];
    if (word === undefined) continue;
    const parts = word
      .toLowerCase()
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((part) => part !== "");
    if (parts.length > 0) {
      for (const part of parts) push(part);
    } else {
      push(word.trim().toLowerCase());
    }
  }
  return tokens;
}

/**
 * Verify that every query token appears in `lowerText` and select the densest
 * (earliest-tie) span inside the excerpt budget to anchor `excerptAround`.
 * @param lowerText - lowercased projected record text.
 * @param tokens - normalized lowercase query tokens.
 * @returns anchor offset and length, or undefined if any token is absent.
 */
function findMatchAnchor(
  lowerText: string,
  tokens: readonly string[],
): { at: number; length: number } | undefined {
  if (tokens.length === 0) return { at: -1, length: 0 };
  const occurrences: { pos: number; end: number; tokenIndex: number }[] = [];
  for (const [tokenIndex, token] of tokens.entries()) {
    let from = 0;
    let count = 0;
    while (count < MAX_OCCURRENCES_PER_TOKEN) {
      const pos = lowerText.indexOf(token, from);
      if (pos < 0) break;
      occurrences.push({ pos, end: pos + token.length, tokenIndex });
      from = pos + Math.max(1, token.length);
      count += 1;
    }
    if (count === 0) return undefined;
  }
  const first = occurrences[0];
  if (first === undefined) return undefined;
  if (tokens.length === 1) {
    return { at: first.pos, length: first.end - first.pos };
  }
  occurrences.sort((a, b) => a.pos - b.pos || a.end - b.end);
  const maxSpan = RECALL_TEXT_MAX - 2;
  const initial = occurrences[0] ?? first;
  let bestStart = initial.pos;
  let bestEnd = initial.end;
  let bestDistinct = 1;
  for (let left = 0; left < occurrences.length; left += 1) {
    const leftOcc = occurrences[left];
    if (leftOcc === undefined) continue;
    const start = leftOcc.pos;
    const seen = new Set<number>();
    let bestRightEnd = leftOcc.end;
    let maxHere = 0;
    for (let right = left; right < occurrences.length; right += 1) {
      const occ = occurrences[right];
      if (occ === undefined) continue;
      if (occ.end - start > maxSpan) break;
      if (!seen.has(occ.tokenIndex)) {
        seen.add(occ.tokenIndex);
        maxHere = seen.size;
        bestRightEnd = Math.max(bestRightEnd, occ.end);
      }
    }
    const span = bestRightEnd - start;
    const bestSpan = bestEnd - bestStart;
    if (
      maxHere > bestDistinct ||
      (maxHere === bestDistinct && (span < bestSpan || (span === bestSpan && start < bestStart)))
    ) {
      bestDistinct = maxHere;
      bestStart = start;
      bestEnd = bestRightEnd;
    }
  }
  return { at: bestStart, length: bestEnd - bestStart };
}

/**
 * Keep only the fragments the projection can actually show.
 *
 * The index speaks event types; the projection additionally requires an
 * appended event with a human source (user) and drops replaced copies. A hit
 * that fails those rules is noise for this feature — injected context lands in
 * exactly that gap — so each candidate is projected once and dropped when its
 * turn does not hold the anchor or its projected text lacks any query token.
 * Expansions run in bounded parallel batches and stop once `limit` hits are kept.
 * @param engine - host query engine.
 * @param hits - candidate fragments in relevance order.
 * @param query - raw query string.
 * @param limit - maximum verified hits to keep from this list.
 * @param signal - caller cancellation.
 * @returns kept hits, dropped/failed counts, and how many candidates were checked.
 */
async function verifyHits(
  engine: RecallQueryEngine,
  hits: readonly RecallHit[],
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ kept: RecallHit[]; dropped: number; failed: number; consumed: number }> {
  const tokens = queryTokens(query);
  let dropped = 0;
  let failed = 0;
  let consumed = 0;
  const kept: RecallHit[] = [];
  // Bound the concurrent reads: each one may load and clone a whole session log.
  const CONCURRENCY = 4;
  while (consumed < hits.length && kept.length < limit) {
    const batchSize = Math.min(CONCURRENCY, limit - kept.length);
    const batch = hits.slice(consumed, consumed + batchSize);
    consumed += batch.length;
    const settled = await Promise.allSettled(
      batch.map(async (hit) => {
        const expansion = await expandRecall(
          engine,
          { session: hit.sessionId, seq: hit.seq },
          signal,
        ).catch((error: unknown) => {
          // An anchor that projects to no record is a rejected fragment, not a
          // failed read; only the latter makes the answer incomplete.
          if (error instanceof RecallInputError && error.code === "RECALL_TURN_NOT_FOUND")
            return undefined;
          throw error;
        });
        if (expansion === undefined) return undefined;
        const record = expansion.turn.records.find((entry) => entry.seq === hit.seq);
        if (record === undefined) return undefined;
        // The index also carries tool-call names and arguments inside an
        // assistant message; a fragment must come from the projected text.
        const text = recordText(record);
        if (text.trim() === "") return undefined;
        const anchor = findMatchAnchor(text.toLowerCase(), tokens);
        if (anchor === undefined) return undefined;
        return { ...hit, text: excerptAround(text, anchor.at, anchor.length) };
      }),
    );
    settled.forEach((outcome) => {
      if (outcome.status === "rejected") {
        if (signal?.aborted === true) return;
        failed += 1;
        console.warn("[dsh-session-recall] fragment verification failed", {
          error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        });
        return;
      }
      if (outcome.value === undefined) dropped += 1;
      else kept.push(outcome.value);
    });
  }
  if (signal?.aborted === true)
    throw new RecallInputError("RECALL_ABORTED", "verification was cancelled");
  return { kept, dropped, failed, consumed };
}

/**
 * Excerpt around a match span, centering it inside the fragment budget.
 * @param text - projected record text.
 * @param at - match offset, or -1 when the query is empty.
 * @param length - match span length.
 * @returns the bounded excerpt.
 */
function excerptAround(text: string, at: number, length: number): string {
  if (at < 0) return clampText(text);
  const budget = RECALL_TEXT_MAX - 2;
  const pad = Math.max(0, Math.floor((budget - length) / 2));
  const rawStart = Math.max(0, at - pad);
  let end = Math.min(text.length, rawStart + budget);
  let start = Math.max(0, end - budget);
  if (start > 0) {
    const first = text.charCodeAt(start);
    if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  }
  if (end < text.length && end > start) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  const body = text.slice(start, end);
  return clampText(`${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`);
}

/**
 * Expand one anchor seq into its projected turn.
 * @param engine - host query engine.
 * @param input - owning session and anchor seq.
 * @param signal - caller cancellation.
 * @returns the projection of the turn holding the anchor.
 */
export async function expandRecall(
  engine: RecallQueryEngine,
  input: RecallExpandInput,
  signal?: AbortSignal,
): Promise<RecallExpansion> {
  const read = async (
    before: number,
    after: number,
  ): Promise<Awaited<ReturnType<RecallQueryEngine["readEvent"]>>> =>
    engine.readEvent({ sessionId: input.session, seq: input.seq, before, after }, signal);
  // A deployment may cap `readWindowMax` lower than the default; the first
  // refusal is not a reason to lose the anchor, so retry inside a smaller window.
  const window = await read(EXPAND_BEFORE, EXPAND_AFTER).catch((error: unknown) => {
    if (signal?.aborted === true) throw error;
    // Only a window-size refusal is worth retrying; anything else (a missing
    // anchor, a broken reader) must surface instead of being retried blindly.
    const message = error instanceof Error ? error.message : String(error);
    if (!/window|readWindowMax/i.test(message)) throw error;
    return read(EXPAND_BEFORE_RETRY, EXPAND_AFTER_RETRY);
  });
  const entries: readonly RecallEntryLike[] = window.events.map((event) => ({
    type: "event",
    event: {
      type: event.type,
      seq: event.seq,
      ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp }),
      data: event.data,
    },
  }));
  const turns = projectRecall(entries, { assistantPerTurn: "all" });
  const turn = locateTurn(turns, input.seq);
  if (turn === undefined) {
    throw new RecallInputError(
      "RECALL_TURN_NOT_FOUND",
      `no projected turn covers seq ${input.seq} in session ${input.session}`,
    );
  }
  return {
    sessionId: window.session.id,
    ...(window.session.cwd === undefined ? {} : { cwd: window.session.cwd }),
    turn,
    startSeq: window.startSeq,
    endSeq: window.endSeq,
    anchorSeq: input.seq,
  };
}

/**
 * Pick the projected turn that covers an anchor.
 *
 * The window may begin mid-turn, so a turn number is not required: the match
 * first looks for the anchor inside a record, then falls back to the last turn
 * whose records start before it, then to the first projected turn.
 * @param turns - projected turns in ascending order.
 * @param seq - anchor event seq.
 * @returns the covering turn, or undefined when the window projected nothing.
 */
export function locateTurn(turns: readonly RecallTurn[], seq: number): RecallTurn | undefined {
  // Only an exact record match identifies the turn: inferring by position would
  // hand back a neighbouring turn whenever the anchor never projects (a tool
  // event, an injected message, a replaced copy).
  return turns.find((turn) => turn.records.some((record) => record.seq === seq));
}

/** Input or state error carrying a stable machine-routable code. */
export class RecallInputError extends Error {
  /**
   * @param code - stable machine-routable code.
   * @param message - one-line human-readable reason.
   */
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "RecallInputError";
  }
}
