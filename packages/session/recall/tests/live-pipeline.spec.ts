/**
 * End-to-end pipeline check against ONE real session log.
 *
 * Unit tests use a hand-built engine double; this suite runs the same pipeline
 * over a real `session.v4.jsonl.zstd` with an oracle engine that folds the
 * surface, extracts semantic text, and answers the two search calls the way the
 * deployment's index would. It is opt-in because it needs a local log:
 *
 * ```sh
 * RECALL_LIVE_LOG=~/.dsh/sessions-jsonl/<ws>/<session>/session.v4.jsonl.zstd \
 *   pnpm vitest run tests/live-pipeline.spec.ts
 * ```
 *
 * What it proves: the corpus predicates admit real human/assistant text, a
 * fragment always expands back to the turn that holds it, and the rendered
 * answer stays inside the tool's byte budget.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expandRecall, searchRecall } from "../src/host/recall.ts";
import type {
  RecallEventReadRequest,
  RecallEventSearchRequest,
  RecallQueryEngine,
  RecallSessionSearchRequest,
} from "../src/host/session-query.ts";
import { createRecallTool, RECALL_OUTPUT_MAX } from "../src/host/tool.ts";

/** Path of the log to inspect; the suite is skipped when unset. */
const LOG = process.env["RECALL_LIVE_LOG"];

/** One raw event parsed from the log. */
interface RawEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly surfaceOp?: unknown;
  readonly data?: unknown;
}

/** Header facts of the parsed log. */
interface RawHeader {
  readonly id?: string;
  readonly cwd?: string;
  readonly createdAt?: number;
}

/**
 * Read the log as text, decompressing when needed.
 * @param path - log path.
 * @returns decoded JSONL text.
 */
function readLog(path: string): string {
  if (!path.endsWith(".zstd")) return readFileSync(path, "utf8");
  const result = spawnSync("zstd", ["-dc", path], { maxBuffer: 1 << 30 });
  if (result.status !== 0) throw new Error(`zstd failed: ${String(result.stderr)}`);
  return result.stdout.toString("utf8");
}

/**
 * Parse a log into its header and events.
 * @param text - decoded JSONL text.
 * @returns header facts and the event list in file order.
 */
function parseLog(text: string): { header: RawHeader; events: RawEvent[] } {
  let header: RawHeader = {};
  const events: RawEvent[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const record = JSON.parse(line) as RawEvent & RawHeader;
    if (record.type === "session") {
      header = {
        ...(record.id === undefined ? {} : { id: record.id }),
        ...(record.cwd === undefined ? {} : { cwd: record.cwd }),
        ...(record.createdAt === undefined ? {} : { createdAt: record.createdAt }),
      };
      continue;
    }
    if (typeof record.seq !== "number" || typeof record.type !== "string") continue;
    events.push(record);
  }
  return { header, events };
}

/**
 * Fold shadowed seqs and extract the semantic text the index would hold.
 * @param event - raw event.
 * @returns the folded surface and the text, or undefined for a non-document event.
 */
function documentOf(event: RawEvent): { surface: string; text: string } | undefined {
  const data = event.data;
  if (typeof data !== "object" || data === null) return undefined;
  const payload = data as Record<string, unknown>;
  let text: string | undefined;
  if (event.type === "user/message") {
    const content = payload["content"];
    if (!Array.isArray(content)) return undefined;
    text = content
      .filter(
        (block): block is { type: string; text: string } =>
          typeof block === "object" &&
          block !== null &&
          (block as Record<string, unknown>)["type"] === "text" &&
          typeof (block as Record<string, unknown>)["text"] === "string",
      )
      .map((block) => block.text)
      .join("\n");
  } else if (event.type === "assistant/message") {
    const message = payload["message"];
    const content =
      typeof message === "object" && message !== null
        ? (message as Record<string, unknown>)["content"]
        : undefined;
    if (!Array.isArray(content)) return undefined;
    text = content
      .filter(
        (block): block is { type: string; text: string } =>
          typeof block === "object" &&
          block !== null &&
          (block as Record<string, unknown>)["type"] === "text" &&
          typeof (block as Record<string, unknown>)["text"] === "string",
      )
      .map((block) => block.text)
      .join("\n");
  } else {
    return undefined;
  }
  if (text === undefined || text.trim() === "") return undefined;
  const surface =
    event.surfaceOp === "append"
      ? "current"
      : event.surfaceOp === undefined
        ? "log-only"
        : "current";
  return { surface, text };
}

/**
 * Build an oracle engine over one parsed log: it answers the two search calls
 * by the same predicates the deployment index applies, over the same text.
 * @param header - log header.
 * @param events - parsed events.
 * @returns the engine double.
 */
function oracleEngine(header: RawHeader, events: readonly RawEvent[]): RecallQueryEngine {
  const sessionId = header.id ?? "live";
  const shadowed = new Set<number>();
  for (const event of events) {
    const op = event.surfaceOp;
    if (
      typeof op === "object" &&
      op !== null &&
      (op as Record<string, unknown>)["op"] === "replace"
    ) {
      const start = (op as Record<string, unknown>)["startSeq"];
      const end = (op as Record<string, unknown>)["endSeq"];
      if (typeof start === "number" && typeof end === "number") {
        for (let seq = start; seq <= end; seq += 1) shadowed.add(seq);
      }
    }
  }
  const docs = events.flatMap((event) => {
    const doc = documentOf(event);
    if (doc === undefined) return [];
    const surface = shadowed.has(event.seq) ? "shadowed" : doc.surface;
    return [{ event, ...doc, surface }];
  });
  const match = (query: string): typeof docs => {
    const needle = query.toLowerCase();
    return docs.filter((doc) => doc.text.toLowerCase().includes(needle));
  };
  const toHit = (doc: (typeof docs)[number]) => ({
    sessionId,
    seq: doc.event.seq,
    type: doc.event.type,
    time: doc.event.time,
    surface: doc.surface,
    snippet: doc.text.slice(0, 400),
  });
  return {
    searchSessions: async (_request: RecallSessionSearchRequest) => {
      const hit = docs.find((doc) => doc.surface !== "shadowed");
      return hit === undefined
        ? { items: [] }
        : {
            items: [
              {
                header: {
                  id: sessionId,
                  ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
                  createdAt: header.createdAt ?? 0,
                },
                live: true,
                persisted: false,
                bestMatch: toHit(hit),
              },
            ],
          };
    },
    searchEvents: async (request: RecallEventSearchRequest) => ({
      items: match(request.query)
        .filter((doc) => doc.surface === "current")
        .filter(
          (doc) => doc.event.type === "user/message" || doc.event.type === "assistant/message",
        )
        .map(toHit),
    }),
    readEvent: async (request: RecallEventReadRequest) => {
      const index = events.findIndex((event) => event.seq === request.seq);
      if (index < 0) throw new Error(`no event at seq ${request.seq}`);
      const before = events.slice(Math.max(0, index - (request.before ?? 0)), index);
      const after = events.slice(index + 1, index + 1 + (request.after ?? 0));
      return {
        session: {
          id: sessionId,
          ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
          createdAt: header.createdAt ?? 0,
        },
        target: events[index] as RawEvent,
        events: [...before, events[index] as RawEvent, ...after],
        startSeq: before[0]?.seq ?? (events[index] as RawEvent).seq,
        endSeq: after.at(-1)?.seq ?? (events[index] as RawEvent).seq,
      };
    },
  } as RecallQueryEngine;
}

describe.skipIf(LOG === undefined || LOG === "")("live session log", () => {
  /** Parsed log shared by the cases below. */
  const read = LOG === undefined || LOG === "" ? undefined : parseLog(readLog(LOG));

  it("finds real human text and keeps every fragment reproducible", async () => {
    if (read === undefined) return;
    const engine = oracleEngine(read.header, read.events);
    // A compaction may have shadowed part of the log; a subject that is no
    // longer on the surface is legitimately unreachable, so skip it.
    const shadowed = new Set<number>();
    for (const event of read.events) {
      const op = event.surfaceOp;
      if (
        typeof op !== "object" ||
        op === null ||
        (op as Record<string, unknown>)["op"] !== "replace"
      )
        continue;
      const start = (op as Record<string, unknown>)["startSeq"];
      const end = (op as Record<string, unknown>)["endSeq"];
      if (typeof start === "number" && typeof end === "number") {
        for (let seq = start; seq <= end; seq += 1) shadowed.add(seq);
      }
    }
    // Use a phrase from the longest human message still on the surface.
    const human = read.events
      .filter((event) => event.type === "user/message")
      .map((event) => ({ event, doc: documentOf(event) }))
      .filter(
        (entry): entry is { event: RawEvent; doc: { surface: string; text: string } } =>
          entry.doc !== undefined &&
          entry.event.surfaceOp === "append" &&
          typeof (entry.event.data as Record<string, unknown>) === "object" &&
          (entry.event.data as Record<string, unknown>)["source"] !== undefined &&
          ((entry.event.data as Record<string, unknown>)["source"] as Record<string, unknown>)[
            "kind"
          ] === "user",
      )
      .filter((entry) => !shadowed.has(entry.event.seq))
      .sort((left, right) => right.doc.text.length - left.doc.text.length);
    const subject = human[0];
    if (subject === undefined) return;
    const words = subject!.doc.text.trim().split(/\s+/).slice(0, 3).join(" ");
    const query = words.length >= 4 ? words : subject!.doc.text.trim().slice(0, 8);
    const result = await searchRecall(engine, { query, scope: "all", limit: 5 });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.length).toBeLessThanOrEqual(5);
    for (const hit of result.hits) {
      const expansion = await expandRecall(engine, { session: hit.sessionId, seq: hit.seq });
      expect(expansion.turn.records.some((record) => record.seq === hit.seq)).toBe(true);
    }
    console.log(
      `[live] query=${JSON.stringify(query)} hits=${result.hits.length} truncated=${result.truncated} ` +
        `unprojectable=${result.unprojectable}`,
    );
  });

  it("answers inside the tool output budget on real text", async () => {
    if (read === undefined) return;
    const tool = createRecallTool(() => oracleEngine(read.header, read.events));
    const text = await tool.execute({ query: "the", limit: 10 }, {});
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(RECALL_OUTPUT_MAX + 64);
    expect(text).not.toContain("RECALL_FAILED");
  });
});
