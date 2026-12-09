/**
 * The model-facing `session_recall` tool.
 *
 * Two call shapes share one tool because they answer one question — "what was
 * said about X?" — from two ends: a keyword search returns ranked fragments,
 * and an anchored expansion returns the turn a fragment came from.
 *
 * The definition is built as a plain `ToolDefinition` object instead of going
 * through `defineTool`: this package ships no value imports outside the
 * platform module table, so the argument validation that helper would install
 * is done here, against the same JSON Schema the model sees.
 */
import type { RecallQueryEngine } from "./session-query.ts";
import { recordText } from "../shared/projection.ts";
import {
  clampLimit,
  expandRecall,
  RecallInputError,
  searchRecall,
  type RecallExpansion,
  type RecallHit,
  type RecallScope,
  type RecallSearchResult,
} from "./recall.ts";

/** Total UTF-8 bytes one call may return. */
export const RECALL_OUTPUT_MAX = 8_000;

/** Argument names the published schema declares. */
const KNOWN_ARGS = new Set(["query", "scope", "cwd", "session", "seq", "limit"]);

/** Cooperative deadline handed to the executor. */
const TIMEOUT_MS = 30_000;

/** Human-readable hint appended to every result, telling the model how to dig. */
const EXPAND_HINT =
  'Expand one fragment with {"session":"<sessionId>","seq":<seq>} to read its projected turn.';

/** JSON Schema shown to the model. */
const PARAMETERS = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description:
        "Literal words to find in what the human and the assistant said across sessions. FTS matches tokens/phrases; write the nouns and identifiers you expect, not a sentence with stop words.",
    },
    scope: {
      type: "string",
      enum: ["all", "workspace", "session"],
      description:
        "Where to search: every indexed session (default; subagent sessions are not indexed), one working directory (needs cwd), or one session (needs session).",
    },
    cwd: {
      type: "string",
      description: 'Absolute working directory; required when scope is "workspace".',
    },
    session: {
      type: "string",
      description:
        "Session id to search inside, or the session that owns `seq` when expanding a fragment.",
    },
    seq: {
      type: "integer",
      minimum: 0,
      description:
        "Anchor seq from a recall fragment. When present, the tool returns the projected turn containing it instead of searching.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 10,
      description: "Fragments to return; defaults to 5 and never exceeds 10.",
    },
  },
  required: [],
  additionalProperties: false,
} as const;

/** What one execute call returns: one text block. */
const OUTPUT = {
  schema: { type: "string" as const },
  render: (_args: unknown, value: string) => [{ type: "text" as const, text: value }],
};

/** Frozen arguments after validation. */
interface ValidArgs {
  /** Literal query text, when searching. */
  readonly query?: string;
  /** Scope selector. */
  readonly scope: RecallScope;
  /** Working directory filter. */
  readonly cwd?: string;
  /** Session id or expansion owner. */
  readonly session?: string;
  /** Expansion anchor. */
  readonly seq?: number;
  /** Fragment budget. */
  readonly limit: number;
}

/**
 * ISO 8601 rendering of an epoch-millisecond instant.
 * @param time - Unix epoch milliseconds.
 * @returns the timestamp, or `undefined` for a non-finite value.
 */
function iso(time: number): string | undefined {
  if (!Number.isFinite(time)) return undefined;
  return new Date(time).toISOString();
}

/**
 * Render one fragment as two lines: identity, then excerpt.
 * @param hit - projected fragment.
 * @param index - 1-based position in the result list.
 * @returns the rendered block.
 */
function renderHit(hit: RecallHit, index: number): string {
  const parts = [
    `seq ${hit.seq}`,
    hit.speaker,
    iso(hit.time) ?? `time ${hit.time}`,
    `session ${hit.sessionId}`,
  ];
  if (hit.cwd !== undefined) parts.push(`cwd ${hit.cwd}`);
  const head = `${index}. ${parts.join(" · ")}`;
  const body = hit.text
    .split("\n")
    .map((line) => `   ${line}`)
    .join("\n");
  return `${head}\n${body}`;
}

/**
 * Render a search result page.
 * @param query - the query text the caller asked with.
 * @param scope - scope selector used.
 * @param result - fragments and truncation flag.
 * @returns bounded text.
 */
export function renderSearch(
  query: string,
  scope: RecallScope,
  result: RecallSearchResult,
): string {
  const dropped =
    result.unprojectable === 0
      ? ""
      : ` · ${result.unprojectable} match(es) outside the projected transcript`;
  const header = `recall "${query}" · scope=${scope} · ${result.hits.length} hit(s) · truncated=${result.truncated}${dropped}`;
  if (result.hits.length === 0) {
    if (result.failed > 0) {
      return `${header}\n${result.failed} match(es) could not be verified because reading the session history failed; this is an incomplete answer, not a negative one. Retry before concluding anything.\n`;
    }
    if (result.truncated) {
      return `${header}\nNo verifiable fragment among the checked candidates; more matches exist than were checked. Narrow the query or raise limit.\n`;
    }
    return `${header}\nNo fragment matched. Nothing in what the human or the assistant said contains those words; try broader nouns or identifiers.\n`;
  }
  const body = result.hits.map((hit, index) => renderHit(hit, index + 1)).join("\n");
  return `${header}\n${body}\n\n${EXPAND_HINT}\n`;
}

/** Marker appended when the anchor record itself is clipped to fit the byte budget. */
const ANCHOR_TRUNCATED_MARKER = "\n   [truncated: anchor exceeds output budget]";

/**
 * Render one expanded turn.
 * @param expansion - projected turn and window facts.
 * @returns bounded text.
 */
export function renderExpansion(expansion: RecallExpansion): string {
  const turn = expansion.turn;
  const title = turn.turn === null ? "earlier turn (window starts mid-turn)" : `turn ${turn.turn}`;
  const head = `expand ${title} · session ${expansion.sessionId} · anchor seq ${expansion.anchorSeq} · window ${expansion.startSeq}..${expansion.endSeq}`;

  const blocks = turn.records.map((record) => {
    const label =
      record.kind === "presented"
        ? "presented"
        : record.kind === "user"
          ? "user"
          : record.kind === "assistant-live"
            ? "assistant (streaming)"
            : "assistant";
    const body =
      record.kind === "presented"
        ? record.files.map((file) => file.path).join(", ")
        : recordText(record);
    const text = body
      .split("\n")
      .map((line) => `   ${line}`)
      .join("\n");
    return { seq: record.seq, text: `${label} · seq ${record.seq}\n${text}` };
  });

  // The anchor record must always survive the byte budget: allocate it first,
  // UTF-8-clipping its body when it alone exceeds the budget, then fill around
  // it in order.
  const anchor = blocks.find((block) => block.seq === expansion.anchorSeq);
  const budget = Math.max(0, RECALL_OUTPUT_MAX - utf8SizeOf(head) - 8);
  const chosen = new Map<number, string>();
  let used = 0;
  if (anchor !== undefined) {
    const size = utf8SizeOf(anchor.text) + 1;
    if (size <= budget) {
      chosen.set(anchor.seq, anchor.text);
      used += size;
    } else {
      const clipped = clipBlockToBudget(anchor.text, Math.max(0, budget - 1));
      chosen.set(anchor.seq, clipped);
      used += utf8SizeOf(clipped) + 1;
    }
  }
  for (const block of blocks) {
    if (chosen.has(block.seq)) continue;
    const size = utf8SizeOf(block.text) + 1;
    if (used + size > budget) continue;
    chosen.set(block.seq, block.text);
    used += size;
  }

  const rendered = blocks
    .filter((block) => chosen.has(block.seq))
    .map((block) => chosen.get(block.seq) ?? block.text)
    .join("\n");
  const omitted = blocks.filter((block) => !chosen.has(block.seq)).map((block) => block.seq);
  const note =
    omitted.length === 0
      ? ""
      : `\n[omitted seq ${omitted.join(", ")}: output budget; read them with a narrower anchor]`;
  return `${head}\n${rendered}${note}\n`;
}

/**
 * Validate model arguments against the published schema.
 * @param args - raw arguments from the executor.
 * @returns normalized arguments.
 * @throws RecallInputError when a value is missing or mistyped.
 */
export function validateArgs(args: unknown): ValidArgs {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new RecallInputError("RECALL_ARGS_INVALID", "arguments must be an object");
  }
  const raw = args as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_ARGS.has(key)) {
      throw new RecallInputError("RECALL_ARGS_INVALID", `unknown argument "${key}"`);
    }
  }
  const query = raw["query"];
  if (query !== undefined && (typeof query !== "string" || query.trim() === "")) {
    throw new RecallInputError("RECALL_ARGS_INVALID", "query must be a non-empty string");
  }
  const scopeRaw = raw["scope"];
  const scope: RecallScope =
    scopeRaw === undefined
      ? "all"
      : scopeRaw === "all" || scopeRaw === "workspace" || scopeRaw === "session"
        ? scopeRaw
        : (() => {
            throw new RecallInputError(
              "RECALL_ARGS_INVALID",
              'scope must be "all", "workspace", or "session"',
            );
          })();
  const session = raw["session"];
  if (session !== undefined && (typeof session !== "string" || session.trim() === "")) {
    throw new RecallInputError("RECALL_ARGS_INVALID", "session must be a non-empty string");
  }
  const cwd = raw["cwd"];
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim() === "")) {
    throw new RecallInputError("RECALL_ARGS_INVALID", "cwd must be a non-empty string");
  }
  const seqRaw = raw["seq"];
  if (seqRaw !== undefined && (!Number.isSafeInteger(seqRaw) || (seqRaw as number) < 0)) {
    throw new RecallInputError("RECALL_ARGS_INVALID", "seq must be a non-negative integer");
  }
  const limitRaw = raw["limit"];
  if (limitRaw !== undefined && (!Number.isSafeInteger(limitRaw) || (limitRaw as number) < 1)) {
    throw new RecallInputError("RECALL_ARGS_INVALID", "limit must be a positive integer");
  }
  const expanding = seqRaw !== undefined;
  if (expanding && session === undefined) {
    throw new RecallInputError(
      "RECALL_SESSION_REQUIRED",
      "expanding a fragment requires the session id that owns its seq",
    );
  }
  if (!expanding && query === undefined) {
    throw new RecallInputError(
      "RECALL_QUERY_REQUIRED",
      "pass query to search, or session + seq to expand a fragment",
    );
  }
  return {
    ...(query === undefined ? {} : { query }),
    scope,
    ...(cwd === undefined ? {} : { cwd }),
    ...(session === undefined ? {} : { session }),
    ...(seqRaw === undefined ? {} : { seq: seqRaw as number }),
    limit: clampLimit(limitRaw as number | undefined),
  };
}

/**
 * Build the tool definition handed to `ctx.tools.register`.
 * @param engine - host query engine resolved at call time.
 * @returns the model-facing tool definition.
 */
export function createRecallTool(engine: () => RecallQueryEngine | undefined) {
  return {
    name: "session_recall",
    description:
      "Recall what was actually said in earlier sessions: search the human/assistant text of past conversations " +
      "(tool output excluded) and return short fragments with a session id and seq anchor. " +
      "Pass session + seq from a fragment to read that turn's projected transcript. Read-only.",
    parameters: PARAMETERS,
    output: OUTPUT,
    timeoutMs: TIMEOUT_MS,
    isConcurrencySafe: (_args: unknown) => true,
    async execute(args: unknown, exec: { signal?: AbortSignal }): Promise<string> {
      try {
        const valid = validateArgs(args);
        const query = engine();
        if (query === undefined) {
          return "RECALL_UNAVAILABLE: the session query service is not mounted in this deployment\n";
        }
        if (valid.seq !== undefined && valid.session !== undefined) {
          const expansion = await expandRecall(
            query,
            { session: valid.session, seq: valid.seq },
            exec.signal,
          );
          return clip(renderExpansion(expansion));
        }
        const result = await searchRecall(
          query,
          {
            query: valid.query ?? "",
            scope: valid.scope,
            ...(valid.cwd === undefined ? {} : { cwd: valid.cwd }),
            ...(valid.session === undefined ? {} : { session: valid.session }),
            limit: valid.limit,
          },
          exec.signal,
        );
        return clip(renderSearch(valid.query ?? "", valid.scope, result));
      } catch (error) {
        if (exec.signal?.aborted === true) throw error;
        if (error instanceof RecallInputError)
          return `${error.code}: ${error.message.slice(error.code.length + 2)}\n`;
        console.warn("[dsh-session-recall] session_recall failed:", error);
        return `RECALL_FAILED: the session history index could not answer this query\n`;
      }
    },
  };
}

/**
 * UTF-8 size of one code point.
 * @param code - Unicode code point.
 * @returns its encoded byte length.
 */
function utf8Size(code: number): number {
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code < 0x10000) return 3;
  return 4;
}

/**
 * Take the longest UTF-8 code-point prefix of `text` fitting inside `maxBytes`.
 * @param text - source text.
 * @param maxBytes - byte budget.
 * @returns prefix whose UTF-8 byte length does not exceed `maxBytes`.
 */
function clipUtf8Prefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const size = utf8Size(code);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * Clip one rendered block to `maxBytes` UTF-8 bytes with a clear truncation marker.
 * @param text - block text.
 * @param maxBytes - available byte budget for this block.
 * @returns clipped block text.
 */
function clipBlockToBudget(text: string, maxBytes: number): string {
  const markerBytes = utf8SizeOf(ANCHOR_TRUNCATED_MARKER);
  if (maxBytes <= markerBytes) return clipUtf8Prefix(text, maxBytes);
  const cut = clipUtf8Prefix(text, maxBytes - markerBytes);
  const lastBreak = cut.lastIndexOf("\n");
  const body = lastBreak > 0 && lastBreak > cut.length / 2 ? cut.slice(0, lastBreak) : cut;
  return `${body}${ANCHOR_TRUNCATED_MARKER}`;
}

/**
 * Bound rendered text to the output budget, counted in UTF-8 bytes so a CJK
 * answer cannot exceed 8KB of context.
 * @param text - rendered result.
 * @returns the text, truncated on a line boundary when oversized.
 */
function clip(text: string): string {
  const notice = "\n[truncated: narrow the query or lower limit]\n";
  const budget = RECALL_OUTPUT_MAX - utf8SizeOf(notice);
  const cut = clipUtf8Prefix(text, budget);
  if (cut.length === text.length) return text;
  const lastBreak = cut.lastIndexOf("\n");
  // A single long line would lose everything to the line-boundary fallback;
  // keep the code-point prefix in that case.
  const body = lastBreak > 0 && lastBreak > cut.length / 2 ? cut.slice(0, lastBreak) : cut;
  return `${body}${notice}`;
}

/**
 * UTF-8 byte length of a string.
 * @param text - the text to measure.
 * @returns its encoded size.
 */
function utf8SizeOf(text: string): number {
  let bytes = 0;
  for (const char of text) bytes += utf8Size(char.codePointAt(0) ?? 0);
  return bytes;
}
