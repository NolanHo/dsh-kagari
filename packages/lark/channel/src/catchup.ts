/**
 * Gap recovery: what the long connection did not deliver, read back from the
 * platform's own history.
 *
 * The transport has no replay. A process that was down, or a socket that
 * dropped, leaves a hole in the transcript that no later event repairs — and
 * the owner's rule is that the transcript is the record of what the room said,
 * whoever was listening. So the hole is filled from the one place that still
 * has the messages: the history API, read with this deployment's own app
 * credentials.
 *
 * Two pieces, deliberately separate:
 *
 * - {@link createHistoryClient} speaks HTTP and nothing else. It owns the tenant
 *   token, its expiry, and the platform's paging, so a test can drive the
 *   worker with a fake client and the client with a fake `fetch`.
 * - {@link runCatchUp} decides *where* to resume and *what* to keep. It reads
 *   one cursor per room, pages forward from it, and writes every message it
 *   sees through the same insert path the live events use — so a message both
 *   paths saw is one row, and a message only the history has is a row the live
 *   path missed.
 *
 * @module dsh-lark-channel/catchup
 */

import { isCommandLine } from "./commands.ts";
import type { PersistedMessage } from "./observe.ts";

/** One message as the history API returns it (the fields this module reads). */
export interface HistoryItem {
  readonly message_id?: string;
  readonly chat_id?: string;
  readonly chat_type?: string;
  readonly msg_type?: string;
  readonly create_time?: string;
  readonly body?: { readonly content?: string } | undefined;
  readonly sender?: { readonly id?: string; readonly sender_type?: string } | undefined;
  /**
   * The people a message mentions.
   *
   * The platform's own shape, which is not the SDK's normalized one: `id` is
   * the open id **as a string** (with `id_type: 'open_id'` beside it). Older
   * payloads and fixtures may still carry `{ open_id }`, so both are read.
   */
  readonly mentions?:
    | readonly {
        readonly key?: string;
        readonly name?: string;
        readonly id?: string | { readonly open_id?: string };
      }[]
    | undefined;
  readonly thread_id?: string | undefined;
  readonly root_id?: string | undefined;
  readonly parent_id?: string | undefined;
  readonly deleted?: boolean | undefined;
}

/** One page of a room's history. */
export interface HistoryPage {
  readonly items: readonly HistoryItem[];
  readonly hasMore: boolean;
  readonly pageToken?: string | undefined;
}

/** What one page request names. Times are the platform's own seconds. */
export interface HistoryRequest {
  readonly chatId: string;
  readonly startTimeSec: number;
  readonly endTimeSec: number;
  readonly pageToken?: string | undefined;
  readonly pageSize?: number | undefined;
}

/** The slice of the history API this module needs. */
export interface HistoryClient {
  page(request: HistoryRequest): Promise<HistoryPage>;
}

/** Where the client reaches the open platform. */
export interface HistoryClientOptions {
  readonly appId: string;
  readonly appSecret: string;
  /** `https://open.feishu.cn` (default) or `https://open.larksuite.com`. */
  readonly domain?: string | undefined;
  /** Injected for tests; defaults to the global `fetch`. */
  readonly fetchImpl?: typeof fetch | undefined;
  /** Injected clock, in milliseconds; defaults to `Date.now`. */
  readonly now?: (() => number) | undefined;
  /**
   * Deadline for one HTTP request, in milliseconds (default 15 s).
   *
   * A catch-up pass walks rooms in sequence, so a request that never answers
   * holds the whole pass — and, through the runner's in-flight guard, every
   * later pass too. A bounded request fails the room instead, and the next pass
   * retries the same window because the cursor never moved.
   */
  readonly timeoutMs?: number | undefined;
}

/** A tenant token and the moment it stops being usable. */
interface CachedToken {
  readonly value: string;
  readonly refreshAt: number;
}

/** How long before its stated expiry a token is replaced. */
const TOKEN_MARGIN_MS = 60_000;

/** The platform refuses a page above 50 messages. */
export const MAX_PAGE_SIZE = 50;

/** The default page size for a catch-up read. */
export const DEFAULT_PAGE_SIZE = 50;

/** Where the tenant token comes from. */
const TOKEN_PATH = "/open-apis/auth/v3/tenant_access_token/internal";

/** Where a room's history comes from. */
const MESSAGES_PATH = "/open-apis/im/v1/messages";

/**
 * One HTTP client for the history API.
 *
 * The token is cached per client and refreshed a minute before it expires; a
 * failed refresh is not cached, so the next pass retries instead of holding a
 * dead token for the rest of the process's life.
 * @param options - credentials, domain, and the injectable seams.
 * @returns the client the worker drives.
 */
export function createHistoryClient(options: HistoryClientOptions): HistoryClient {
  const domain = (options.domain ?? "https://open.feishu.cn").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 15_000;
  let cached: CachedToken | undefined;

  const token = async (): Promise<string> => {
    if (cached !== undefined && now() < cached.refreshAt) return cached.value;
    const response = await fetchImpl(`${domain}${TOKEN_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: options.appId, app_secret: options.appSecret }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`tenant token request failed: HTTP ${response.status}`);
    const body = (await response.json()) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    if (
      body.code !== 0 ||
      typeof body.tenant_access_token !== "string" ||
      body.tenant_access_token === ""
    ) {
      throw new Error(`tenant token rejected: ${body.code ?? "unknown"} ${body.msg ?? ""}`.trim());
    }
    const lifetimeMs =
      (typeof body.expire === "number" && body.expire > 0 ? body.expire : 3600) * 1000;
    cached = {
      value: body.tenant_access_token,
      refreshAt: now() + Math.max(lifetimeMs - TOKEN_MARGIN_MS, 0),
    };
    return cached.value;
  };

  return {
    async page(request: HistoryRequest): Promise<HistoryPage> {
      const params = new URLSearchParams({
        container_id_type: "chat",
        container_id: request.chatId,
        start_time: String(request.startTimeSec),
        end_time: String(request.endTimeSec),
        sort_type: "ByCreateTimeAsc",
        page_size: String(Math.min(request.pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)),
      });
      if (request.pageToken !== undefined && request.pageToken !== "")
        params.set("page_token", request.pageToken);
      const response = await fetchImpl(`${domain}${MESSAGES_PATH}?${params.toString()}`, {
        headers: { Authorization: `Bearer ${await token()}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`message history request failed: HTTP ${response.status}`);
      const body = (await response.json()) as {
        code?: number;
        msg?: string;
        data?: { items?: HistoryItem[]; has_more?: boolean; page_token?: string };
      };
      if (body.code !== 0) {
        throw new Error(
          `message history rejected: ${body.code ?? "unknown"} ${body.msg ?? ""}`.trim(),
        );
      }
      const data = body.data ?? {};
      return {
        items: Array.isArray(data.items) ? data.items : [],
        hasMore: data.has_more === true,
        ...(typeof data.page_token === "string" && data.page_token !== ""
          ? { pageToken: data.page_token }
          : {}),
      };
    },
  };
}

/** The store surface the worker reads and writes. */
export interface CatchUpStore {
  /** Rooms this deployment already holds rows for, newest activity first. */
  rooms(options?: { limit?: number }): { chatId: string }[];
  /** Where the last completed pass stopped, in platform milliseconds. */
  cursor(chatId: string):
    | {
        lastCreateTime: number;
        lastMessageId?: string | undefined;
        pageToken?: string | undefined;
        windowStart?: number | undefined;
      }
    | undefined;
  /** Record where the next pass resumes. */
  saveCursor(
    chatId: string,
    lastCreateTime: number,
    lastMessageId?: string | undefined,
    continuation?: { readonly pageToken: string; readonly windowStart: number },
  ): void;
  /** Keep one message; the live path's own insert, with its dedupe. */
  persist(message: PersistedMessage): "inserted" | "duplicate" | "skipped";
  /** Give an already stored row the raw payload a later pass recovered. */
  backfillRaw(messageId: string, rawPayload: string): number;
  /**
   * Whether the live path already saw this message and deliberately kept
   * nothing. Optional so a fake without the record behaves as it always did.
   */
  wasSeen?(messageId: string): boolean;
  /** Remember a message this pass must not queue, for the same reason. */
  markSeen?(messageId: string, chatId: string, reason: string): void;
}

/** What one catch-up run did. */
export interface CatchUpResult {
  readonly chats: number;
  readonly pages: number;
  readonly inserted: number;
  readonly filled: number;
  readonly failed: number;
}

/** How one run is bounded and driven. */
export interface CatchUpOptions {
  readonly store: CatchUpStore;
  readonly client: HistoryClient;
  /** This bot's open id, used to decide whether a recovered message addressed it. */
  readonly botOpenId?: string | undefined;
  /** The app's own id, which is how its own messages come back from the history API. */
  readonly appId?: string | undefined;
  /** Rooms to scan; defaults to every room the store already holds. */
  readonly chatIds?: readonly string[] | undefined;
  /** Injected clock, in milliseconds. */
  readonly now?: (() => number) | undefined;
  readonly pageSize?: number | undefined;
  /** Pages one room may cost in a single pass. */
  readonly pagesPerChat?: number | undefined;
  /** How far back a room with no cursor starts; defaults to 0 (from now). */
  readonly lookbackMs?: number | undefined;
  /** How many rooms one pass visits; defaults to 50, and it bounds `chatIds` too. */
  readonly maxChats?: number | undefined;
  /**
   * Wall-clock budget for the whole pass, in milliseconds (default 60 s).
   *
   * Per-request deadlines bound one request; this bounds the pass, so a long
   * outage cannot hold the runner for one room after another. A pass that runs
   * out of budget stops between rooms (or between pages) and leaves the cursors
   * it reached for the next one.
   */
  readonly deadlineMs?: number | undefined;
  readonly onError?: ((error: unknown, chatId: string) => void) | undefined;
}

/**
 * How far back a room with no cursor starts looking.
 *
 * Zero on purpose: the first pass after this feature ships must not re-read a
 * day of history and turn yesterday's mentions into today's work. A room gains
 * history from the moment its cursor exists; older gaps are the platform's
 * retention to serve, not this default's to replay.
 */
const DEFAULT_LOOKBACK_MS = 0;

/** Pages one room may cost in a single pass, unless the caller says otherwise. */
const DEFAULT_PAGES_PER_CHAT = 10;

/** Rooms one pass visits, unless the caller says otherwise. */
const DEFAULT_MAX_CHATS = 50;

/**
 * Fill the holes one room at a time, forward from each room's cursor.
 *
 * A room's pass is all-or-nothing for its cursor: the cursor moves only after
 * the page that named the newest message was persisted, so a failure part-way
 * leaves the cursor where it was and the next pass re-reads the same window.
 * Every message goes through the same insert the live path uses, so a message
 * both paths saw is one row and a message only the history has is a row the
 * live path missed.
 * @param options - store, client, and the bounds of one pass.
 * @returns what the pass did, for the caller's log line.
 */
export async function runCatchUp(options: CatchUpOptions): Promise<CatchUpResult> {
  const now = options.now ?? Date.now;
  const endMs = now();
  const endTimeSec = Math.floor(endMs / 1000);
  const lookbackMs = options.lookbackMs ?? DEFAULT_LOOKBACK_MS;
  const pagesPerChat = options.pagesPerChat ?? DEFAULT_PAGES_PER_CHAT;
  const maxChats = options.maxChats ?? DEFAULT_MAX_CHATS;
  const chatIds =
    options.chatIds ?? options.store.rooms({ limit: maxChats }).map((room) => room.chatId);
  const deadlineMs = options.deadlineMs ?? 60_000;
  const startedAt = now();
  const outOfTime = (): boolean => now() - startedAt >= deadlineMs;
  let pages = 0;
  let inserted = 0;
  let filled = 0;
  let failed = 0;

  for (const chatId of chatIds.slice(0, maxChats)) {
    if (outOfTime()) break;
    const cursor = options.store.cursor(chatId);
    // A pass that ran out of budget mid-window left the token and the window it
    // belongs to; resuming without them re-reads the same page forever when the
    // whole budget falls inside one second.
    const resumed =
      cursor?.pageToken === undefined
        ? undefined
        : {
            pageToken: cursor.pageToken,
            windowStart: cursor.windowStart ?? Math.floor(cursor.lastCreateTime / 1000),
          };
    const startTimeSec =
      cursor === undefined
        ? Math.floor((endMs - lookbackMs) / 1000)
        : resumed === undefined
          ? Math.floor(cursor.lastCreateTime / 1000)
          : resumed.windowStart;
    let pageToken: string | undefined = resumed?.pageToken;
    let openPage: { pageToken: string; windowStart: number } | undefined;
    let newest = cursor?.lastCreateTime ?? 0;
    let newestId: string | undefined = cursor?.lastMessageId;
    try {
      for (let page = 0; page < pagesPerChat; page += 1) {
        if (outOfTime()) break;
        const result = await options.client.page({
          chatId,
          startTimeSec,
          endTimeSec,
          ...(pageToken === undefined ? {} : { pageToken }),
          ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
        });
        pages += 1;
        for (const item of result.items) {
          const itemId = typeof item.message_id === "string" ? item.message_id : "";
          const itemTime = Number(item.create_time);
          // The cursor tracks how far the scan has read, not what it stored: a
          // message the live path already handled (or one this mapper drops) is
          // still read, and a window whose budget was spent on those must move
          // the cursor forward or the next pass re-reads it forever.
          const advanced = Number.isFinite(itemTime) && itemTime > newest;
          if (advanced) {
            newest = itemTime;
            newestId = itemId === "" ? newestId : itemId;
          }
          // A message the live path saw and chose not to keep (a control line, a
          // consumed answer, a mention with no text) must not come back as work.
          if (itemId !== "" && options.store.wasSeen?.(itemId) === true) continue;
          // The transport refuses a group message that mentions `@all` as well
          // as this bot (`mention_all_blocked`), and a recovered row cannot carry
          // that fact — the queue would dispatch a broadcast the live path keeps
          // silent. Record the refusal instead of queueing it.
          if (itemId !== "" && blocksMentionAll(item, options.botOpenId)) {
            options.store.markSeen?.(itemId, chatId, "rejected:mention_all_blocked");
            continue;
          }
          const message = historyToPersisted(item, options.botOpenId, options.appId);
          if (message === undefined) continue;
          const outcome = options.store.persist(message);
          if (outcome === "inserted") inserted += 1;
          else if (outcome === "duplicate") {
            // A row the live path already kept, and one whose raw payload the
            // live path could not attach: the history copy is the better one.
            if (message.rawPayload !== undefined)
              filled += options.store.backfillRaw(message.messageId, message.rawPayload);
          }
        }
        if (!result.hasMore || result.pageToken === undefined || result.pageToken === "") {
          openPage = undefined;
          break;
        }
        pageToken = result.pageToken;
        // Set only while pages remain; reaching the head clears it.
        openPage = { pageToken: result.pageToken, windowStart: startTimeSec };
      }
      // The cursor is what makes the next pass continuous, so a room gains one
      // even when this window held nothing: without it every pass starts at a
      // fresh `now` and the gap between two passes is never read again.
      const next = newest > 0 ? newest : endMs;
      // Reaching the head must be written even when the last page moved no
      // timestamp: a tail whose messages share a millisecond, or an empty one,
      // would otherwise leave the old token in place and the next pass would
      // resume a walk that is already finished.
      const spentContinuation = resumed !== undefined && openPage === undefined;
      if (
        cursor === undefined ||
        next > cursor.lastCreateTime ||
        openPage !== undefined ||
        spentContinuation
      ) {
        options.store.saveCursor(chatId, next, newestId, openPage);
      }
    } catch (error) {
      failed += 1;
      options.onError?.(error, chatId);
    }
  }

  return { chats: chatIds.length, pages, inserted, filled, failed };
}

/**
 * One history item as the transcript stores it.
 *
 * Deleted messages and items without the two identifiers the store keys on are
 * not rows: a tombstone has nothing to keep, and a row without a message id or
 * a room cannot be deduplicated or found again.
 * @param item - one message from the history API.
 * @param botOpenId - this bot's open id, when the transport has resolved it.
 * @returns the row to persist, or undefined when the item earns none.
 */
export function historyToPersisted(
  item: HistoryItem,
  botOpenId?: string,
  appId?: string,
): PersistedMessage | undefined {
  if (item.deleted === true) return undefined;
  const messageId = item.message_id;
  const chatId = item.chat_id;
  if (typeof messageId !== "string" || messageId === "") return undefined;
  if (typeof chatId !== "string" || chatId === "") return undefined;
  const createTime = Number(item.create_time);
  // The transport strips this bot's own mention before the live path sees the
  // text; the history copy still carries the placeholder (`@_user_1`), so it is
  // removed here too. Without that, "@_user_1 /status" is not a control line and
  // "@_user_1" alone is not an empty message — both would be queued and run.
  const stripped = stripBotMentions(historyText(item), item, botOpenId);
  const content = stripped.trim();
  if (content === "") return undefined;
  // The live path answers a slash line as a control rather than recording it
  // (`docs/m4-transcript-spec.md` §4.2), so a recovered copy must not become a
  // queue row either: replaying `/clear` would run it a second time.
  if (isCommandLine(content)) return undefined;
  const mentions = (item.mentions ?? []).flatMap((mention) => {
    const openId = typeof mention.id === "string" ? mention.id : mention.id?.open_id;
    if (typeof openId !== "string" || openId === "") return [];
    // The store's mention shape is the transport's (`key` is required there),
    // and the history API does not always send one — the open id names the
    // person just as well when it is missing.
    return [
      {
        key: typeof mention.key === "string" && mention.key !== "" ? mention.key : openId,
        openId,
        ...(typeof mention.name === "string" && mention.name !== "" ? { name: mention.name } : {}),
      },
    ];
  });
  const senderId = item.sender?.id;
  const senderType = item.sender?.sender_type;
  // The history API names the room's kind and the sender's open id, which is
  // everything needed to answer two questions the live path answers for free:
  // did this address the bot (a mention, or any direct message), and is this the
  // bot's own reply coming back (the bot's own id as the sender).
  // A message the app itself sent comes back with `sender.id` = the app id and
  // `sender_type` = 'app'; a human or another bot carries an open id. Both are
  // checked because the live path and the history API name the sender
  // differently for the same message.
  const ownMessage =
    (appId !== undefined && senderId === appId) ||
    (botOpenId !== undefined && senderId === botOpenId);
  const direct = item.chat_type === "p2p";
  const addressed =
    !ownMessage &&
    (direct ||
      (botOpenId !== undefined && mentions.some((mention) => mention.openId === botOpenId)));
  return {
    messageId,
    chatId,
    content,
    createTime: Number.isFinite(createTime) ? createTime : Date.now(),
    ...(item.chat_type === undefined ? {} : { chatType: item.chat_type }),
    ...(item.msg_type === undefined ? {} : { rawContentType: item.msg_type }),
    ...(item.thread_id === undefined ? {} : { threadId: item.thread_id }),
    ...(item.root_id === undefined ? {} : { rootId: item.root_id }),
    ...(item.parent_id === undefined ? {} : { replyToMessageId: item.parent_id }),
    ...(senderId === undefined ? {} : { senderId }),
    ...(senderType === undefined ? {} : { senderType }),
    ...(senderType === "app" || senderType === "bot" || ownMessage ? { senderIsBot: true } : {}),
    ...(mentions.length === 0 ? {} : { mentions }),
    direction: ownMessage ? "out" : "in",
    addressed,
    rawPayload: JSON.stringify(item),
  };
}

/**
 * Whether a group message is one the live transport would have refused because
 * it mentions everyone as well as this bot.
 *
 * The platform marks that with the mention key `@_all`; older payloads spell it
 * in the text. Either way a recovered copy cannot carry the refusal, so the
 * pass has to recognise it before it becomes work.
 * @param item - one history message.
 * @param botOpenId - this bot's open id, when known.
 * @returns whether this bot is mentioned together with everyone.
 */
export function blocksMentionAll(item: HistoryItem, botOpenId?: string): boolean {
  if (botOpenId === undefined) return false;
  if (item.chat_type === "p2p") return false;
  const mentions = item.mentions ?? [];
  const mentionsBot = mentions.some(
    (mention) => (typeof mention.id === "string" ? mention.id : mention.id?.open_id) === botOpenId,
  );
  if (!mentionsBot) return false;
  if (mentions.some((mention) => mention.key === "@_all")) return true;
  // The placeholder can sit inside a post's nested node array, which the text
  // extractor drops — the transport matches the raw body for exactly that
  // reason, so this does too.
  const rawBody = item.body?.content;
  return typeof rawBody === "string" && /@_all\b/.test(rawBody);
}

/**
 * Remove the placeholders that name this bot from a recovered message's text.
 *
 * The transport normalizer does this for live traffic (`stripBotMentions`), and
 * every rule that runs afterwards — "is this a control line", "is this empty" —
 * depends on it. The history API hands back the platform's raw text instead, so
 * the same removal has to happen here or those rules see a different message.
 * @param text - the message text as the history API returns it.
 * @param item - the item, for its mention keys.
 * @param botOpenId - this bot's open id, when known.
 * @returns the text with this bot's mention keys removed.
 */
export function stripBotMentions(text: string, item: HistoryItem, botOpenId?: string): string {
  if (botOpenId === undefined || text === "") return text;
  const keys = (item.mentions ?? [])
    .filter(
      (mention) =>
        (typeof mention.id === "string" ? mention.id : mention.id?.open_id) === botOpenId,
    )
    .map((mention) => mention.key)
    .filter((key): key is string => typeof key === "string" && key !== "");
  let result = text;
  for (const key of keys) result = result.split(key).join(" ");
  return result;
}

/**
 * The text one history item carries, in the shape the live path stores.
 *
 * The live path gets its text from the transport's normalizer; the history API
 * hands back the platform's raw `body.content` instead. A message type this
 * module does not know keeps a bracketed marker rather than an empty string, so
 * the row survives the store's "no text, no row" rule and the raw payload is
 * still there for anyone who needs the original.
 * @param item - one history message.
 * @returns the text to store, or an empty string for an item with nothing.
 */
export function historyText(item: HistoryItem): string {
  const raw = item.body?.content;
  if (typeof raw !== "string" || raw === "") return "";
  const type = item.msg_type ?? "text";
  if (type === "text") {
    const parsed = parseJson(raw);
    if (isRecord(parsed) && typeof parsed.text === "string") return parsed.text;
    return "";
  }
  const parsed = parseJson(raw);
  if (type === "post" && isRecord(parsed)) return postText(parsed);
  if (type === "image" && isRecord(parsed) && typeof parsed.image_key === "string") {
    return `![image](${parsed.image_key})`;
  }
  if (type === "file" && isRecord(parsed) && typeof parsed.file_key === "string") {
    return `[file](${parsed.file_key})${typeof parsed.file_name === "string" ? ` ${parsed.file_name}` : ""}`;
  }
  return `[${type}]`;
}

/** The readable runs of a rich-text (post) body, in the order they appear. */
function postText(parsed: Record<string, unknown>): string {
  const content = parsed.content;
  if (!Array.isArray(content)) return "[post]";
  const lines: string[] = [];
  for (const paragraph of content) {
    if (!Array.isArray(paragraph)) continue;
    const parts: string[] = [];
    for (const node of paragraph) {
      if (!isRecord(node)) continue;
      if (typeof node.text === "string") parts.push(node.text);
      else if (node.tag === "img" && typeof node.image_key === "string")
        parts.push(`![image](${node.image_key})`);
      else if (node.tag === "a" && typeof node.href === "string") parts.push(node.href);
    }
    if (parts.length > 0) lines.push(parts.join(""));
  }
  return lines.join("\n");
}

/** Parse JSON text without throwing; a body that is not JSON is simply unreadable. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether a parsed value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
