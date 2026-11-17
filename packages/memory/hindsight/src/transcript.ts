/**
 * `lark_transcript` — the room's own words, on demand.
 *
 * The queue wakes this assistant for a message that addresses it; what the room
 * was saying around that message is a question only the turn can ask. This tool
 * is that question: the room's tail, the messages around one anchor, or a
 * substring search — always in the room the calling turn belongs to.
 *
 * It lives here rather than in `lark-channel` because the channel deliberately
 * carries no dependency on the host's tool schema runtime: declaring one
 * version-skews the `schemastery` types its config schema builds on. The data
 * comes through `larkObserve`, the surface the channel already publishes.
 * @module dsh-memory-hindsight/transcript
 */

import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { LarkRoutes } from "./banks.ts";
import { PLUGIN_NAME } from "./config.ts";

/** Characters of rendered transcript one call may return. */
export const TRANSCRIPT_MAX_CHARS = 8_000;

/** One stored message, as the observe surface answers it. */
export interface TranscriptRow {
  readonly messageId: string;
  readonly chatId: string;
  readonly createTime: number;
  readonly content: string;
  readonly direction: string;
  readonly senderId: string | null;
  readonly senderName: string | null;
}

/** The transcript reads `larkObserve` offers beside its queue calls. */
export interface TranscriptSource {
  recent(chatId: string, options?: { limit?: number }): readonly TranscriptRow[];
  around(chatId: string, messageId: string, limit?: number): readonly TranscriptRow[];
  search(query: string, options: { chatId: string; limit?: number }): readonly TranscriptRow[];
}

/**
 * Render rows as transcript lines within a character budget.
 *
 * The newest lines survive a tight budget: a question about "what were we
 * saying" is answered by the end of the conversation.
 * @param rows - rows in reading order.
 * @param maxChars - how much text the call may return.
 * @returns the rendered transcript, oldest line first.
 */
export function formatTranscript(
  rows: readonly TranscriptRow[],
  maxChars = TRANSCRIPT_MAX_CHARS,
): string {
  const lines = rows.map((row) => {
    const when = new Date(row.createTime).toISOString().replace("T", " ").slice(0, 16);
    const who =
      row.direction === "out" ? "assistant" : (row.senderName ?? row.senderId ?? "someone");
    return `[${when}] ${who}: ${row.content.replace(/\s+/g, " ").trim()}`;
  });
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const raw = lines[index]!;
    // One long message can exceed the whole budget by itself; the cap is a cap,
    // so it is cut rather than allowed to define the output size.
    const candidate = raw.length > maxChars ? `${raw.slice(0, Math.max(maxChars - 1, 0))}…` : raw;
    if (kept.length > 0 && used + candidate.length + 1 > maxChars) break;
    kept.unshift(candidate);
    used += candidate.length + 1;
  }
  return kept.join("\n");
}

/**
 * Resolve the room one tool call may read.
 *
 * Read from the execution's own agent through `larkRoutes` per call: a model
 * cannot name a room it is not in, and a turn with no route has no transcript
 * to read rather than every room's.
 * @param ctx - plugin context carrying the channel's route surface.
 * @param exec - the execution the registry handed the tool body.
 * @returns the room and, when known, the message this turn answers.
 * @throws naming why the room cannot be established.
 */
function callingRoom(ctx: Context, exec: ToolRunContext): { chatId: string; messageId?: string } {
  const sessionId = exec.agent?.id;
  if (sessionId === undefined) {
    throw new Error(`${PLUGIN_NAME}: lark_transcript needs an agent, and this call carries none`);
  }
  const routes = ctx.get("larkRoutes") as LarkRoutes | undefined;
  const room = routes?.chatOfSession(sessionId);
  if (room === undefined) {
    throw new Error(
      `${PLUGIN_NAME}: session "${sessionId}" is not bound to a room, so there is no transcript to read`,
    );
  }
  return room;
}

/**
 * Register `lark_transcript` for the lifetime of `ctx`.
 * @param ctx - plugin context; the registration is disposed with it.
 */
export function installTranscriptTool(ctx: Context): void {
  ctx.tools.register(
    defineTool({
      name: "lark_transcript",
      description:
        "Read this room's own transcript: what people said before the message that addressed you. " +
        "Scoped to the calling turn's room — no other room is reachable. Use it when the question " +
        "depends on the surrounding conversation rather than on this message alone.",
      parameters: {
        mode: {
          type: "string",
          enum: ["recent", "around", "search"],
          description:
            "recent = the tail of the room; around = the anchor message and its neighbours; " +
            "search = substring match inside this room.",
        },
        query: {
          type: "string",
          description: "For mode=search: the text to look for (three characters or more).",
        },
        message_id: {
          type: "string",
          description:
            "For mode=around: the anchor message; defaults to the message this turn answers.",
        },
        limit: {
          type: "integer",
          description: "How many messages to read (default 20, at most 100).",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            count: { type: "integer", required: true },
            text: { type: "string", required: true },
          },
        },
        render: (_args, value) => [{ type: "text", text: value.text }],
      },
      async execute(args, exec) {
        const room = callingRoom(ctx, exec);
        const source = ctx.get("larkObserve") as TranscriptSource | undefined;
        if (source === undefined) {
          throw new Error(
            `${PLUGIN_NAME}: this deployment collects no transcript, so there is nothing to read`,
          );
        }
        const limit = Math.min(Math.max(Math.floor(args.limit ?? 20), 1), 100);
        const mode = args.mode ?? "recent";
        let rows: readonly TranscriptRow[];
        if (mode === "search") {
          const query = (args.query ?? "").trim();
          if (query === "")
            throw new Error(`${PLUGIN_NAME}: lark_transcript mode=search needs a query`);
          // `search` answers newest-first; a transcript reads oldest-first, and a
          // budget that trims the tail must trim the oldest matches, not the newest.
          rows = [...source.search(query, { chatId: room.chatId, limit })].sort(
            (left, right) => left.createTime - right.createTime,
          );
        } else if (mode === "around") {
          const anchor = (args.message_id ?? room.messageId ?? "").trim();
          if (anchor === "")
            throw new Error(`${PLUGIN_NAME}: lark_transcript mode=around needs a message id`);
          rows = source.around(room.chatId, anchor, limit);
        } else {
          rows = source.recent(room.chatId, { limit });
        }
        const text = formatTranscript(rows);
        return {
          count: rows.length,
          text: text === "" ? "This room has no collected messages matching that read." : text,
        };
      },
    }),
  );
}
