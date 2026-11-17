// nolan: not upstream — silent collection is a local addition (SPEC.md; PROVENANCE.md).
/**
 * Silent collection: what a room said when it was not talking to the bot.
 *
 * A group message the transport refuses for `no_mention` is the configured
 * steady state — the bot is in the room but nobody addressed it — and it is
 * also most of what the room says. Nothing else in this channel sees those
 * messages: the transport reports the refusal and drops the event, so the
 * `message` handler never runs for them. This module is the one place they are
 * kept, in a local SQLite file, for a later memory pass to mine. Keeping a row
 * answers nobody and starts no turn — a row is a record, not a reply.
 *
 * The file is written through `node:sqlite`, the driver the host's own session
 * store uses, so there is no dependency to add. That driver is resolved when
 * the first {@link ObserveStore} opens, never at module scope: it is a plain
 * builtin only from Node 24 on, and on Node 22 it sits behind
 * `--experimental-sqlite`, so an import at the top of this module would deny
 * the plugin to every Node 22 process, collecting or not — which is not what
 * upstream does (SPEC.md A1). `content` gets an FTS5 index with the `trigram`
 * tokenizer because Chinese has no spaces to tokenize on: a person looking for
 * a conversation types 灰度方案, which is a substring of the message rather
 * than a word in it, and only a trigram index can answer that kind of query.
 * The same tokenizer sets the one limit worth knowing about — a query shorter
 * than three characters matches nothing, so a two-character word finds
 * nothing and the caller should search with more than that.
 * @module dsh-lark-channel/observe
 */

import { chmodSync } from "node:fs";
import { createRequire } from "node:module";
import type { MentionInfo } from "@larksuite/channel";

/**
 * Resolver for the driver, anchored to this module's own URL so the bundle
 * resolves it wherever it is installed.
 */
const requireFromHere = createRequire(import.meta.url);

/** Content budget a store keeps when a deployment names none. */
export const DEFAULT_MAX_CONTENT_CHARS = 4000;

/**
 * How much of a room's tail {@link ObserveStore.recent} reads when a caller
 * names no budget: enough of a conversation to answer from, and a number the
 * read can stop at rather than a filter it applies after walking the room. The
 * room's rows are reached through `observed_room`, which carries `chat_id`
 * first, so this budget is the whole of what one read costs: a file collected
 * for months — other rooms, and this room's older messages — is never walked to
 * answer a turn.
 */
const DEFAULT_RECENT_LIMIT = 50;

/**
 * How many rooms {@link ObserveStore.rooms} lists when a caller names no
 * budget.
 *
 * More than {@link DEFAULT_RECENT_LIMIT} on purpose: what that read is handed
 * is one conversation, while what this one answers is the list a reporting pass
 * works from — a room missing from it is a room nobody reports on — and each
 * room the pass then reads is bounded on its own.
 */
const DEFAULT_ROOMS_LIMIT = 200;

/** Which way one stored message went: into the room, or out of it as a delivery. */
export type MessageDirection = "in" | "out";

/**
 * One collected message, as the store hands it back.
 *
 * The columns are the storage's spelling of a {@link NormalizedMessage}: every
 * optional field of the transport's shape becomes nullable here, because a
 * column that was never written and one written as NULL are the same thing to
 * SQLite, and a reader should not have to tell those apart.
 */
export interface ObservedRecord {
  /** The platform's message id; the primary key, so a redelivery cannot double a row. */
  messageId: string;
  chatId: string;
  chatType: string | null;
  threadId: string | null;
  rootId: string | null;
  /** The message this one replies to; `replyToMessageId` on the way in. */
  parentId: string | null;
  senderId: string | null;
  senderName: string | null;
  senderType: string | null;
  /** When the message was sent, as the platform reported it (`createTime`). */
  createTime: number;
  /** The text as collected, already cut to the store's budget. */
  content: string;
  /** The message's raw content type (`text`, `post`, …) as the transport named it. */
  rawType: string | null;
  /** One entry per mention: the open id when the platform sent one, else a name or a key. */
  mentions: string[];
  /**
   * `'in'` when a person or another bot sent it into the room, `'out'` when
   * this assistant delivered it. What tells a merged transcript's directions
   * apart without either reader inferring it from the room.
   */
  direction: MessageDirection;
  /**
   * Inbound only: the message asked this bot something rather than being
   * collected beside it. Meaning "admitted to a turn", never "contained an
   * `@`" — a direct message and a group mention are the same thing here.
   */
  addressed: boolean;
  /**
   * The message was sent by a bot rather than a person.
   *
   * This assistant's own deliveries are the `direction === 'out'` rows; an
   * inbound row with this flag is another bot's message in the room, kept
   * distinguishable so the memory pass can leave machine talk out.
   */
  senderIsBot: boolean;
  /** When THIS process wrote the row — the message's own clock is {@link ObservedRecord.createTime}. */
  ingestedAt: number;
  /** When a memory pass took the row, or null while it is still pending. */
  processedAt: number | null;
  /** The batch that took the row, when one did. */
  batchId: string | null;
}

/**
 * One message the store can keep: the fields it reads, plus the three that
 * describe the row rather than the message.
 *
 * Narrower than a {@link NormalizedMessage} on purpose. An outbound row is a
 * delivery, not an inbound event — it has a text and a platform id and nothing
 * else a transport normalized — and a store that demanded `resources` and
 * `mentionAll` of it would force every recorder to invent them. Every field
 * this shape names is one a column holds, so no caller is asked for something
 * the store cannot keep. A caller may hand over more than it names: the
 * admitted-message path persists a whole `NormalizedMessage`, and the fields
 * that have no column here — `resources`, `mentionAll`, `mentionedBot` — are
 * never read rather than quietly written somewhere they do not belong.
 */
export interface PersistedMessage {
  /** The platform's message id. */
  readonly messageId: string;
  readonly chatId: string;
  /** The message's own text: for a delivery, what the room received. */
  readonly content: string;
  /** When the message was sent: the platform's clock inbound, this process's outbound. */
  readonly createTime: number;
  readonly chatType?: string | undefined;
  readonly threadId?: string | undefined;
  readonly rootId?: string | undefined;
  /** The message this one replies to; `replyToMessageId` on the way in. */
  readonly replyToMessageId?: string | undefined;
  readonly senderId?: string | undefined;
  readonly senderName?: string | undefined;
  readonly senderType?: string | undefined;
  readonly rawContentType?: string | undefined;
  readonly mentions?: readonly MentionInfo[] | undefined;
  /** Absent means the message came in, which is what every row meant before the column existed. */
  readonly direction?: MessageDirection | undefined;
  /** Absent means nobody addressed the bot. Inbound only; an outbound row is never addressed. */
  readonly addressed?: boolean | undefined;
  /** Absent means the row is not this assistant's delivery. */
  readonly senderIsBot?: boolean | undefined;
  /**
   * The platform's own JSON for this message, kept verbatim
   * (`docs/m5-ingest-queue-spec.md` §4.1). Absent when the transport did not
   * attach it — the resulting row is still a transcript row, just a poorer one.
   */
  readonly rawPayload?: string | undefined;
}

/**
 * The claim owner used when a caller does not name one.
 *
 * It carries this process's id: a claim outlives the process that took it (the
 * lease is minutes), and an owner name that two boots share would let the older
 * process report on the newer one's claim.
 */
export const DEFAULT_CLAIM_OWNER = `dsh-lark-channel:${process.pid}`;

/** What {@link ObserveStore.persist} did with one message. */
export type PersistOutcome = "inserted" | "duplicate" | "skipped";

/**
 * The store's tables and the two indexes its own reads need. `IF NOT EXISTS`
 * throughout, because a second boot reuses the file rather than starting one —
 * a file written before an index existed is the same case, and gains it on the
 * next open. Each index answers one read: `observed_pending` leads with
 * `processed_at`, which is what `pending()` constrains, and `observed_room`
 * leads with `chat_id`, which is what `recent()` constrains and what `rooms()`
 * groups by. Without the second one `recent()` has no usable index at all — the
 * first index leads with a column the statement never names — so every turn
 * would scan the whole store and sort it to keep the newest few rows of one
 * room. The FTS rows are written
 * by this module in the same transaction as their base row, never by triggers:
 * one transaction is what keeps a search hit and the row it names from
 * disagreeing.
 *
 * The transcript's three columns sit at the END of the table, which is where
 * {@link TRANSCRIPT_COLUMNS} appends them to a file written before they
 * existed: a fresh file and a migrated one then hold the same columns in the
 * same order, and a reader who opens either sees one shape.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS observed (
  message_id    TEXT PRIMARY KEY,
  chat_id       TEXT NOT NULL,
  chat_type     TEXT,
  thread_id     TEXT,
  root_id       TEXT,
  parent_id     TEXT,
  sender_id     TEXT,
  sender_name   TEXT,
  sender_type   TEXT,
  create_time   INTEGER,
  content       TEXT NOT NULL,
  raw_type      TEXT,
  mentions      TEXT,
  ingested_at   INTEGER NOT NULL,
  processed_at  INTEGER,
  batch_id      TEXT,
  direction     TEXT NOT NULL DEFAULT 'in',
  addressed     INTEGER NOT NULL DEFAULT 0,
  sender_is_bot INTEGER NOT NULL DEFAULT 0,
  raw_payload   TEXT,
  state         TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  claimed_at    INTEGER,
  claimed_by    TEXT,
  decided_at    INTEGER,
  reply_kind    TEXT,
  reply_reason  TEXT,
  reply_message_id TEXT
);
CREATE INDEX IF NOT EXISTS observed_pending
  ON observed(processed_at, chat_id, create_time);
CREATE INDEX IF NOT EXISTS observed_room
  ON observed(chat_id, create_time, message_id);
CREATE VIRTUAL TABLE IF NOT EXISTS observed_fts
  USING fts5(message_id UNINDEXED, chat_id UNINDEXED, content, tokenize='trigram');
CREATE TABLE IF NOT EXISTS seen (
  message_id TEXT PRIMARY KEY,
  chat_id    TEXT NOT NULL,
  reason     TEXT,
  seen_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cursors (
  chat_id          TEXT PRIMARY KEY,
  last_create_time INTEGER NOT NULL,
  last_message_id  TEXT,
  page_token       TEXT,
  window_start     INTEGER,
  updated_at       INTEGER NOT NULL
);
`;

/**
 * The columns the transcript adds to a file written before it existed, in the
 * order `docs/m4-transcript-spec.md` §4.1 lists them.
 *
 * Each default is what every row already on disk means: a message that came in,
 * that nobody addressed the bot in, and that this assistant did not send. The
 * declarations are spelled as DDL because that is what the migration runs; the
 * fresh `CREATE TABLE` above carries the same three.
 */
const TRANSCRIPT_COLUMNS: readonly { readonly name: string; readonly declaration: string }[] = [
  { name: "direction", declaration: "TEXT NOT NULL DEFAULT 'in'" },
  { name: "addressed", declaration: "INTEGER NOT NULL DEFAULT 0" },
  { name: "sender_is_bot", declaration: "INTEGER NOT NULL DEFAULT 0" },
];

/**
 * The columns M5 adds on top of the transcript, in the order
 * `docs/m5-ingest-queue-spec.md` §4.1 lists them.
 *
 * `raw_payload` is the platform's own JSON, kept untouched: a transcript that
 * keeps only what the normalizer happened to extract cannot answer a question
 * about what the room actually sent. `state` is the queue's own column and is
 * NULL for every row nobody addressed — unaddressed chatter is transcript, not
 * work. The rest describe one claim attempt.
 */
const CAPTURE_COLUMNS: readonly { readonly name: string; readonly declaration: string }[] = [
  { name: "raw_payload", declaration: "TEXT" },
  { name: "state", declaration: "TEXT" },
  { name: "attempts", declaration: "INTEGER NOT NULL DEFAULT 0" },
  { name: "claimed_at", declaration: "INTEGER" },
  { name: "claimed_by", declaration: "TEXT" },
  { name: "decided_at", declaration: "INTEGER" },
  { name: "reply_kind", declaration: "TEXT" },
  { name: "reply_reason", declaration: "TEXT" },
  { name: "reply_message_id", declaration: "TEXT" },
];

/**
 * The columns M5 added to `cursors` after the table first shipped.
 *
 * The table itself is older than these two, so a file written by that version
 * has the row it was created with and no place for a page continuation. Without
 * this migration the first query that names them refuses to open the file, and
 * a store that cannot open takes the whole bridge with it.
 */
const CURSOR_COLUMNS: readonly { readonly name: string; readonly declaration: string }[] = [
  { name: "page_token", declaration: "TEXT" },
  { name: "window_start", declaration: "INTEGER" },
];

/** Every column of a record, in the order the statements below bind them. */
const COLUMNS =
  "message_id, chat_id, chat_type, thread_id, root_id, parent_id, sender_id, " +
  "sender_name, sender_type, create_time, content, raw_type, mentions, ingested_at, " +
  "processed_at, batch_id, direction, addressed, sender_is_bot, raw_payload, state";

/** Where one room's last catch-up pass stopped, including an unfinished page walk. */
const SELECT_CURSOR =
  "SELECT last_create_time, last_message_id, page_token, window_start FROM cursors WHERE chat_id = ?";
/**
 * Record a room's newest processed message.
 *
 * Monotonic on purpose: two passes can overlap (a reconnect while the interval
 * pass is running), and the older of the two finishing last must not move the
 * cursor back over messages the newer one already stored.
 */
const UPSERT_CURSOR = `INSERT INTO cursors
    (chat_id, last_create_time, last_message_id, page_token, window_start, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(chat_id) DO UPDATE SET
    last_message_id = CASE
      WHEN excluded.last_create_time >= cursors.last_create_time THEN excluded.last_message_id
      ELSE cursors.last_message_id
    END,
    last_create_time = MAX(cursors.last_create_time, excluded.last_create_time),
    -- A continuation always wins: it describes where the scan actually is, and a
    -- pass that stopped mid-window has read further than any cursor time alone
    -- can say.
    page_token = COALESCE(excluded.page_token, CASE WHEN excluded.last_create_time >= cursors.last_create_time THEN NULL ELSE cursors.page_token END),
    window_start = CASE WHEN excluded.page_token IS NOT NULL THEN excluded.window_start ELSE NULL END,
    updated_at = excluded.updated_at`;

/**
 * Give one stored row the raw payload a later pass recovered.
 *
 * Only a row that has none: the live path's payload is the event as it arrived,
 * and a history item is a different shape of the same message — replacing one
 * with the other would make the column's meaning depend on which pass ran last.
 */
const UPDATE_RAW =
  "UPDATE observed SET raw_payload = ? WHERE message_id = ? AND raw_payload IS NULL";

/** Work rows old enough to claim, oldest first. */
const SELECT_WORK = `SELECT * FROM observed
  WHERE state = 'pending' AND create_time < COALESCE(?, 9223372036854775807)
  ORDER BY create_time ASC, message_id ASC
  LIMIT ?`;

/**
 * A claim whose owner stopped reporting is not a claim any more.
 *
 * The attempt was charged when the row was claimed, so requeueing charges
 * nothing further: one claim is one attempt, whether it ended in a record or in
 * silence. The lease is what tells "still working" from "gone" — an
 * at-least-once queue has no other witness.
 */
const REQUEUE_EXPIRED = `UPDATE observed
  SET state = 'pending', claimed_at = NULL, claimed_by = NULL
  WHERE state = 'claimed' AND claimed_at IS NOT NULL AND claimed_at < ?`;

/** A requeued row that has spent its attempts is a failure, not more work. */
const EXPIRE_ATTEMPTS = `UPDATE observed
  SET state = 'failed', reply_reason = COALESCE(reply_reason, 'lease expired')
  WHERE state = 'pending' AND attempts >= ?`;

/** Take one row for this owner. */
const CLAIM_ROW = `UPDATE observed
  SET state = 'claimed', claimed_at = ?, claimed_by = ?, attempts = attempts + 1
  WHERE message_id = ? AND state = 'pending'`;

/** Record the outcome of a claim: the agent looked at it. */
const COMPLETE_ROW = `UPDATE observed
  SET state = 'done', decided_at = ?, reply_kind = ?, reply_reason = ?, reply_message_id = ?
  WHERE message_id = ? AND state = 'claimed' AND claimed_by = ?`;

/** Give a claim back, or end it after the last attempt. */
const FAIL_ROW = `UPDATE observed
  SET state = ?, claimed_at = NULL, claimed_by = NULL, reply_reason = ?
  WHERE message_id = ? AND state = 'claimed' AND claimed_by = ?`;

/** Record one message the live path deliberately did not store. */
const INSERT_SEEN =
  "INSERT OR IGNORE INTO seen (message_id, chat_id, reason, seen_at) VALUES (?, ?, ?, ?)";

/** Whether the live path already dealt with one message. */
const SELECT_SEEN = "SELECT 1 AS hit FROM seen WHERE message_id = ?";

/** Forget the seen records of messages older than a cutoff. */
const PRUNE_SEEN = "DELETE FROM seen WHERE seen_at < ?";

/** The anchor message, when it belongs to the room being read. */
const SELECT_ANCHOR =
  "SELECT create_time, message_id FROM observed WHERE chat_id = ? AND message_id = ?";

/** The messages a room said before one message, newest last. */
const SELECT_AROUND_BEFORE = `SELECT * FROM observed
  WHERE chat_id = ?
    AND (create_time < COALESCE((SELECT create_time FROM observed WHERE chat_id = ? AND message_id = ?), 0)
      OR (create_time = COALESCE((SELECT create_time FROM observed WHERE chat_id = ? AND message_id = ?), 0)
        AND message_id <= ?))
  ORDER BY create_time DESC, message_id DESC LIMIT ?`;

/** The messages a room said after one message, oldest first. */
const SELECT_AROUND_AFTER = `SELECT * FROM observed
  WHERE chat_id = ?
    AND (create_time > COALESCE((SELECT create_time FROM observed WHERE chat_id = ? AND message_id = ?), 0)
      OR (create_time = COALESCE((SELECT create_time FROM observed WHERE chat_id = ? AND message_id = ?), 0)
        AND message_id > ?))
  ORDER BY create_time ASC, message_id ASC LIMIT ?`;

/**
 * Claim one named row: the reply path already holds this message in hand and
 * must not race the recovery pass for it.
 */
const CLAIM_ONE = `UPDATE observed
  SET state = 'claimed', claimed_at = ?, claimed_by = ?, attempts = attempts + 1
  WHERE message_id = ? AND state = 'pending'`;

/** Drop the raw payloads older than a cutoff; the rows and their text stay. */
const PRUNE_RAW = `UPDATE observed SET raw_payload = NULL
  WHERE raw_payload IS NOT NULL AND create_time < ?`;

/**
 * A redelivered message is the ordinary case rather than an error: Feishu
 * delivers at least once, so the insert that loses the race reports zero
 * changes and the caller hears `duplicate` instead of a constraint failure.
 */
const INSERT_ROW =
  `INSERT OR IGNORE INTO observed (${COLUMNS})` +
  " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)";

/** The index entry for one row; only ever written together with the row. */
const INSERT_INDEX = "INSERT INTO observed_fts(message_id, chat_id, content) VALUES (?, ?, ?)";

/**
 * What a memory pass has not taken yet, oldest arrival first: the queue's
 * order is when this process heard the message, which is the order a batch
 * wants to work through.
 */
const SELECT_PENDING =
  `SELECT ${COLUMNS} FROM observed WHERE processed_at IS NULL` +
  " ORDER BY ingested_at, message_id LIMIT ?";

/**
 * A substring of what was collected, newest message first. The FTS table is
 * reached through a subquery rather than a join because the two tables share
 * `message_id`, `chat_id`, and `content`, and an unqualified join would make
 * every one of those an ambiguous column.
 */
const SELECT_SEARCH =
  `SELECT ${COLUMNS} FROM observed WHERE message_id IN` +
  " (SELECT message_id FROM observed_fts WHERE observed_fts MATCH ?)" +
  " AND (? IS NULL OR chat_id = ?)" +
  " ORDER BY create_time DESC, message_id LIMIT ?";

/**
 * One room's newest rows, the way a reader wants them.
 *
 * Selected newest first so a budget keeps the END of a room's talk — the lines
 * nearest whatever is being answered — and read back oldest first so a caller
 * can join them in the order the room spoke. The bound is inside the subquery
 * and the order outside it: putting both in one statement would sort the rows
 * the budget kept rather than keep the rows at the end of the conversation.
 *
 * The exclusion sits inside the same subquery, before its `LIMIT`: a caller
 * leaves ids OUT of the selection rather than striking them from the answer, so
 * exclusions spend none of the budget. The ids arrive as one JSON array rather
 * than as a placeholder per id — the statement is prepared once, at open — and
 * `json_each` walks it; an empty array walks nothing and excludes nothing.
 * `exclusion()` is what keeps a non-string out of that array, because a JSON
 * null would make `NOT IN` answer NULL for every row and empty the room.
 */
const SELECT_RECENT =
  `SELECT ${COLUMNS} FROM (SELECT ${COLUMNS} FROM observed` +
  " WHERE chat_id = ? AND (? IS NULL OR create_time >= ?)" +
  " AND message_id NOT IN (SELECT value FROM json_each(?))" +
  " ORDER BY create_time DESC, message_id DESC LIMIT ?)" +
  " ORDER BY create_time, message_id";

/**
 * The rooms the store has rows for, the way a reporting pass lists them.
 *
 * Grouped by `chat_id`, which is what `observed_room` leads with, so the walk
 * hands SQLite the rooms already in their own order and only the answer itself
 * — never more than the budget — needs sorting. The kind is read back from the
 * room's own newest row: the row that decides when the room last spoke is the
 * row that describes it, and a bare `chat_type` beside `MAX()` would leave
 * which of two rows sharing a millisecond described the room to SQLite. The
 * bound sits in the `WHERE`, so a room whose rows are all older than it leaves
 * the answer altogether — which is not the same as a room with a zero count.
 */
const SELECT_ROOMS =
  "SELECT observed.chat_id AS chat_id, COUNT(*) AS row_count," +
  " MAX(observed.create_time) AS last_at," +
  " (SELECT newest.chat_type FROM observed AS newest" +
  " WHERE newest.chat_id = observed.chat_id" +
  " ORDER BY newest.create_time DESC, newest.message_id DESC LIMIT 1) AS chat_type" +
  " FROM observed WHERE (? IS NULL OR observed.create_time >= ?)" +
  " GROUP BY observed.chat_id ORDER BY last_at DESC, observed.chat_id LIMIT ?";

/** One row of aggregates, so the three counters cannot disagree about the file. */
const SELECT_STATUS =
  "SELECT (SELECT COUNT(*) FROM observed) AS total," +
  " (SELECT COUNT(*) FROM observed WHERE processed_at IS NULL) AS pending," +
  " (SELECT MAX(ingested_at) FROM observed) AS last_ingested_at";

/**
 * Put one message out of the queue, naming the batch that took it. The first
 * batch to take a row is the one it keeps: re-marking an already processed
 * message is not a second processing, and provenance that a later mark could
 * rewrite would say the row was taken by whoever asked last.
 */
const MARK_PROCESSED =
  "UPDATE observed SET processed_at = COALESCE(processed_at, ?)," +
  " batch_id = COALESCE(batch_id, ?) WHERE message_id = ?";

/** A value one SQLite column holds, as the driver reports it. */
type SqlValue = null | number | bigint | string | Uint8Array;

/** One row of `observed`, as {@link COLUMNS} selects it. */
type ObservedRow = Record<string, SqlValue>;

/**
 * The slice of `node:sqlite`'s `DatabaseSync` this module uses.
 *
 * The driver types are declared here rather than imported. An `import type`
 * would be erased and cost nothing at runtime, but a module that has to stay
 * loadable where the builtin is absent (it is plain only from Node 24 on) is
 * easier to audit when `node:sqlite` is named in it exactly once — at the
 * require below. Only the calls this store makes are declared.
 */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

/** The slice of `node:sqlite`'s `StatementSync` this module uses. */
interface SqliteStatement {
  run(...params: SqlValue[]): { changes: number | bigint };
  all(...params: SqlValue[]): ObservedRow[];
  get(...params: SqlValue[]): ObservedRow | undefined;
}

/**
 * Resolve the SQLite driver at the moment a store is opened.
 *
 * `node:sqlite` is a builtin from Node 24 on; on Node 22 it is behind
 * `--experimental-sqlite`, and requiring it without that flag throws
 * `ERR_UNKNOWN_BUILTIN_MODULE`. Both this package and DSH accept Node 22, so
 * the driver is fetched here — the one call site that actually needs a
 * database — rather than by a module-scope import that would deny the plugin
 * to every Node 22 process, collection enabled or not.
 * @returns the driver's `DatabaseSync` constructor.
 * @throws when the running Node cannot supply the module, naming the way out.
 */
function loadDriver(): new (path: string) => SqliteDatabase {
  try {
    const driver = requireFromHere("node:sqlite") as {
      DatabaseSync?: new (path: string) => SqliteDatabase;
    };
    if (driver.DatabaseSync === undefined)
      throw new Error("the module carries no DatabaseSync export");
    return driver.DatabaseSync;
  } catch (error) {
    // Wrapped, never swallowed: an operator who asked for collection needs to
    // hear which runtime provides the driver, not that a module was missing.
    throw new Error(
      "lark-channel: observe mode needs the node:sqlite driver, which this Node runtime does not provide. " +
        `Run Node 24 or newer, or Node 22 with --experimental-sqlite (${reason(error)}).`,
      { cause: error },
    );
  }
}

/**
 * A local collection of messages the transport refused to deliver.
 *
 * One instance owns one SQLite file for the life of a plugin fiber. Writes
 * commit before their call returns — `persist()` and `markProcessed()` never
 * leave a transaction open — so a reader in another process (a memory pass, or
 * a test holding a second connection) sees what has been collected, and no
 * lock outlives the call that took it.
 */
export class ObserveStore {
  private readonly db: SqliteDatabase;
  /** Content budget in code points; see {@link truncate}. */
  private readonly maxContentChars: number;
  private readonly insertSeen: SqliteStatement;
  private readonly selectSeen: SqliteStatement;
  private readonly pruneSeen: SqliteStatement;
  private readonly selectAnchor: SqliteStatement;
  private readonly selectAroundBefore: SqliteStatement;
  private readonly selectAroundAfter: SqliteStatement;
  private readonly pruneRawPayloads: SqliteStatement;
  private readonly claimOne: SqliteStatement;
  private readonly selectWork: SqliteStatement;
  private readonly requeueExpired: SqliteStatement;
  private readonly expireAttempts: SqliteStatement;
  private readonly claimRow: SqliteStatement;
  private readonly completeRow: SqliteStatement;
  private readonly failRow: SqliteStatement;
  private readonly selectCursor: SqliteStatement;
  private readonly upsertCursor: SqliteStatement;
  private readonly updateRaw: SqliteStatement;
  private readonly insertRow: SqliteStatement;
  private readonly insertIndex: SqliteStatement;
  private readonly selectPending: SqliteStatement;
  private readonly selectSearch: SqliteStatement;
  private readonly selectRecent: SqliteStatement;
  private readonly selectRooms: SqliteStatement;
  private readonly selectStatus: SqliteStatement;
  private readonly markRow: SqliteStatement;
  /** `close()` is asked for twice in practice: once by the fiber, once by a caller unwinding. */
  private closed = false;

  /**
   * Open (or create) one collection file.
   * @param options - `path` names the SQLite file; `maxContentChars` bounds what one row keeps.
   */
  constructor(options: { path: string; maxContentChars?: number }) {
    this.maxContentChars = contentBudget(options.maxContentChars);
    const Database = loadDriver();
    // Opening is what can fail without a handle to release; everything after it
    // runs under the catch below, because from here on there IS one.
    const db = new Database(options.path);
    this.db = db;
    try {
      // Tightened before anything is written, so the WAL sidecar this next
      // pragma may create inherits the same mode rather than the process umask's.
      restrictToOwner(options.path);
      // Two operators of one file are ordinary here — a memory pass reads through
      // its own connection while this one writes, and a second bot process may
      // collect into the same file. Without a busy timeout the losing writer
      // raises SQLITE_BUSY at once and the message it was carrying is lost
      // silently; with one it waits for the other writer to commit.
      db.exec("PRAGMA busy_timeout = 5000");
      try {
        // Readers never block this writer and a crash cannot leave a half-written
        // file behind. Best effort: a filesystem that cannot host a WAL — some
        // network mounts — keeps the rollback journal it already had, which is
        // slower under concurrency and no reason to refuse to collect.
        db.exec("PRAGMA journal_mode = WAL");
      } catch {
        // Left in the journal mode the file already uses.
      }
      db.exec(SCHEMA);
      // Between the schema and the statements: a file written by an older
      // version has the table but not its transcript columns, and every
      // statement below names all three. `SCHEMA` itself is idempotent — the
      // `CREATE TABLE IF NOT EXISTS` cannot add a column to a table that
      // already exists — so this is the only place the file is brought forward.
      migrateTranscriptColumns(db);
      migrateCaptureColumns(db);
      migrateCursors(db);
      // After the migration, never before it: on a file written by an older
      // version the column this index names does not exist until the ALTERs
      // above have run, and `SCHEMA` is executed first.
      db.exec("CREATE INDEX IF NOT EXISTS observed_claim ON observed(state, create_time)");
      // A sidecar left behind by a boot that predates the line above is not
      // covered by it, and it carries the same messages the file does.
      restrictToOwner(`${options.path}-wal`);
      restrictToOwner(`${options.path}-shm`);
      this.insertSeen = db.prepare(INSERT_SEEN);
      this.selectSeen = db.prepare(SELECT_SEEN);
      this.pruneSeen = db.prepare(PRUNE_SEEN);
      this.selectAnchor = db.prepare(SELECT_ANCHOR);
      this.selectAroundBefore = db.prepare(SELECT_AROUND_BEFORE);
      this.selectAroundAfter = db.prepare(SELECT_AROUND_AFTER);
      this.pruneRawPayloads = db.prepare(PRUNE_RAW);
      this.claimOne = db.prepare(CLAIM_ONE);
      this.selectWork = db.prepare(SELECT_WORK);
      this.requeueExpired = db.prepare(REQUEUE_EXPIRED);
      this.expireAttempts = db.prepare(EXPIRE_ATTEMPTS);
      this.claimRow = db.prepare(CLAIM_ROW);
      this.completeRow = db.prepare(COMPLETE_ROW);
      this.failRow = db.prepare(FAIL_ROW);
      this.selectCursor = db.prepare(SELECT_CURSOR);
      this.upsertCursor = db.prepare(UPSERT_CURSOR);
      this.updateRaw = db.prepare(UPDATE_RAW);
      this.insertRow = db.prepare(INSERT_ROW);
      this.insertIndex = db.prepare(INSERT_INDEX);
      this.selectPending = db.prepare(SELECT_PENDING);
      this.selectSearch = db.prepare(SELECT_SEARCH);
      this.selectRecent = db.prepare(SELECT_RECENT);
      this.selectRooms = db.prepare(SELECT_ROOMS);
      this.selectStatus = db.prepare(SELECT_STATUS);
      this.markRow = db.prepare(MARK_PROCESSED);
    } catch (error) {
      // A half-built store holds an open file: its schema or one of its
      // statements was refused, so nothing here is usable and the caller is
      // about to be told why. Left open, the handle would hold the file — and
      // its lock — for the life of a process that never got a store.
      db.close();
      throw error;
    }
  }

  /**
   * Keep one collected message.
   *
   * A message with no text has nothing for a memory pass to mine, one with no
   * id cannot be keyed, and one with no room cannot be looked up by room nor
   * counted against the allowlist that let it in: none of the three earns a
   * row, and all three report `skipped` without touching the file. A message
   * already stored reports `duplicate` and writes no second index row, which is
   * what makes an at-least-once delivery safe to collect.
   * @param message - the message as the transport normalized it, or a delivery
   *   as its recorder named it, with the row's own three fields.
   * @returns what happened to it.
   */
  persist(message: PersistedMessage): PersistOutcome {
    const content = truncate(message.content, this.maxContentChars);
    // Every stored row belongs to a room. The collector hands over the chat the
    // refusal named rather than the one the fetch reported, so this is never
    // the SDK's `''` in practice — but "in practice" is not an invariant, and a
    // row that slipped in without a room would be invisible to the chat filter
    // and unattributable in the file.
    if (content === "" || message.messageId === "" || message.chatId === "") return "skipped";
    const mentions = JSON.stringify(
      (message.mentions ?? []).map((mention) => mention.openId ?? mention.name ?? mention.key),
    );
    // The two flags of a row are decided here rather than trusted from the
    // caller, because only one of the two directions can mean either of them.
    // `addressed` is who the bot was asked by, and a delivery did not ask
    // itself (SPEC.md §4.1). `sender_is_bot` describes the sender: an outbound
    // row always has one, and an inbound row only when the platform says the
    // sender is a bot — another bot in the room, which `direction` alone would
    // report as a person.
    const outbound = message.direction === "out";
    const addressed = !outbound && message.addressed === true;
    // A delivery of ours is a bot message by construction. An inbound message
    // is one only when the platform says so — another bot in the room — and
    // keeping that flag is what lets the memory pass leave it out.
    const fromBot = message.senderIsBot === true || (outbound && message.senderIsBot !== false);
    this.db.exec("BEGIN");
    try {
      const outcome: PersistOutcome =
        changed(
          this.insertRow.run(
            message.messageId,
            message.chatId,
            textOrNull(message.chatType),
            textOrNull(message.threadId),
            textOrNull(message.rootId),
            textOrNull(message.replyToMessageId),
            textOrNull(message.senderId),
            textOrNull(message.senderName),
            textOrNull(message.senderType),
            message.createTime,
            content,
            textOrNull(message.rawContentType),
            mentions,
            Date.now(),
            outbound ? "out" : "in",
            addressed ? 1 : 0,
            fromBot ? 1 : 0,
            message.rawPayload === undefined ? null : message.rawPayload,
            // Only an addressed inbound message becomes work: unaddressed chatter
            // is transcript, and a delivery never asks the bot anything
            // (`docs/m5-ingest-queue-spec.md` §4.4).
            !outbound && addressed ? "pending" : null,
          ),
        ) === 0
          ? "duplicate"
          : "inserted";
      // Committed together: a search hit whose row is missing would be a lie,
      // and a row nobody can find is a message the memory pass never sees.
      if (outcome === "inserted") this.insertIndex.run(message.messageId, message.chatId, content);
      this.db.exec("COMMIT");
      return outcome;
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /**
   * The messages no memory pass has taken yet.
   * @param limit - how many to return; absent returns every pending row, and a
   *   negative or non-finite budget returns none rather than every one.
   * @returns pending records, oldest arrival first.
   */
  pending(limit?: number): ObservedRecord[] {
    return this.selectPending.all(rowBudget(limit)).map(toRecord);
  }

  /**
   * Messages whose content contains `query`.
   *
   * The query is matched as a substring, which is the only kind of search
   * Chinese offers, and it needs at least three characters: that is the
   * trigram index's own limit, and a shorter query returns nothing rather
   * than failing.
   * @param query - text to look for inside collected content.
   * @param options - `chatId` narrows to one room, `limit` bounds the result
   *   (absent is unbounded, a negative or non-finite budget returns nothing).
   * @returns matching records, newest message first.
   */
  search(query: string, options: { chatId?: string; limit?: number } = {}): ObservedRecord[] {
    const chatId = options.chatId ?? null;
    return this.selectSearch
      .all(phrase(query), chatId, chatId, rowBudget(options.limit))
      .map(toRecord);
  }

  /**
   * One room's last few messages, in the order the conversation reads.
   *
   * The rows are the newest this store holds for the room, selected newest
   * first so a budget keeps the end of the talk, and returned oldest first so a
   * caller can join them and hand them on as the room's own history. What
   * orders them is the platform's `create_time`, not when this process heard
   * the message: collection is driven by refusals, so arrival order puts a
   * message that had to be fetched behind everything that arrived while the
   * fetch ran, and a transcript in that order says the room spoke in an order
   * it did not. Two messages can share a millisecond, so `message_id` breaks
   * the tie and the answer is a total order.
   *
   * A reader, and only a reader. Nothing here marks a row or names a batch: a
   * row some memory pass has already taken is still part of what the room said,
   * and a caller that went blind to those would lose the beginning of every
   * conversation it is supposed to have in hand.
   * @param chatId - the room to read. An id nothing was ever collected from
   *   matches nothing, and so does an empty one, rather than every row.
   * @param options - `limit` keeps that many of the newest rows (absent keeps
   *   {@link DEFAULT_RECENT_LIMIT}; a budget below one or a non-finite one
   *   keeps none, as `pending()` and `search()` refuse a budget they cannot
   *   honour), `sinceMs` drops what is older (absent, or a value that is not
   *   a number, is no lower bound at all rather than an empty window), and
   *   `exclude` names message ids to leave out of the selection BEFORE the
   *   budget spends itself — the message being answered is already in the
   *   store by the time a reader asks for the room around it, and an id no row
   *   in this room carries removes nothing.
   * @returns the records as stored, oldest message first.
   */
  recent(
    chatId: string,
    options: { limit?: number; sinceMs?: number; exclude?: readonly string[] } = {},
  ): ObservedRecord[] {
    const since = options.sinceMs;
    // A bound that cannot be honoured widens to no bound instead of narrowing
    // to none: "before everything" is not what a caller asking without a usable
    // number meant. The `? IS NULL` test is what carries that absence into SQL.
    const bound = since === undefined || !Number.isFinite(since) ? null : since;
    return this.selectRecent
      .all(
        chatId,
        bound,
        bound,
        exclusion(options.exclude),
        rowBudget(options.limit ?? DEFAULT_RECENT_LIMIT),
      )
      .map(toRecord);
  }

  /**
   * Which rooms the store has rows for, newest activity first.
   *
   * What a reporting pass asks before it reads any room: which rooms there are,
   * when each last spoke, and how much of each one a read would return — never
   * what was said. The count is every stored row of the room, taken by a memory
   * pass or not, because a room's rows are the room's; the time is the
   * platform's own `create_time`, as it is on `recent()`. A room with nothing
   * inside `sinceMs` is absent rather than answered with a zero: "said nothing
   * in this window" is not a room a report has anything to write about.
   * @param options - `limit` keeps that many of the newest rooms (absent keeps
   *   {@link DEFAULT_ROOMS_LIMIT}; a budget below one or a non-finite one keeps
   *   none, as `pending()`, `search()` and `recent()` refuse one they cannot
   *   honour), and `sinceMs` drops what is older (absent, or a value that is not
   *   a number, is no lower bound at all rather than an empty window).
   * @returns one aggregate per room, newest first, ties broken by room id.
   */
  rooms(
    options: { limit?: number; sinceMs?: number } = {},
  ): { chatId: string; chatType: string; lastAt: number; rows: number }[] {
    const since = options.sinceMs;
    // Read exactly as `recent()` reads one: a bound that cannot be honoured
    // widens to no bound instead of narrowing to none, and a budget the store
    // cannot honour is answered with no rooms rather than handed to SQLite,
    // whose own reading of a negative `LIMIT` is "every room".
    const bound = since === undefined || !Number.isFinite(since) ? null : since;
    const limit = options.limit === undefined ? DEFAULT_ROOMS_LIMIT : rowBudget(options.limit);
    return this.selectRooms.all(bound, bound, limit).map(toRoomAggregate);
  }

  /**
   * Put messages out of the pending queue, naming the batch that took them.
   * The rows are kept: only a human deletes what was collected.
   * @param ids - message ids to mark.
   * @param batchId - what to record on each row.
   * @returns how many ids named a stored row. A row already taken keeps the
   *   `processed_at` and `batch_id` of the batch that took it first.
   */
  markProcessed(ids: readonly string[], batchId: string): number {
    if (ids.length === 0) return 0;
    const processedAt = Date.now();
    this.db.exec("BEGIN");
    try {
      let marked = 0;
      for (const id of ids) marked += changed(this.markRow.run(processedAt, batchId, id));
      this.db.exec("COMMIT");
      return marked;
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /**
   * The messages around one message, in reading order.
   *
   * Half the budget goes to what came before and half to what came after, so a
   * question about "what were we saying" sees the message it asks about in the
   * middle of its own conversation rather than at the end of a tail.
   * @param chatId - the room to read; a message from another room is not a hit.
   * @param messageId - the anchor message.
   * @param limit - how many rows to return in total.
   * @returns the rows, oldest first.
   */
  around(chatId: string, messageId: string, limit = 20): ObservedRecord[] {
    // An anchor from another room is not a hit, and neither is one this store
    // never collected: answering with the room's tail would be a different read
    // than the caller asked for, dressed as the one it wanted.
    if (this.selectAnchor.get(chatId, messageId) === undefined) return [];
    const budget = Math.max(Math.floor(limit), 1);
    const before = Math.ceil(budget / 2);
    const after = Math.max(budget - before, 0);
    // Both windows are split on (create_time, message_id): a room where several
    // messages share a millisecond is ordinary, and splitting on time alone both
    // dropped the anchor and repeated or reversed its neighbours.
    const older = this.selectAroundBefore
      .all(chatId, chatId, messageId, chatId, messageId, messageId, before)
      .map(toRecord);
    const newer = this.selectAroundAfter
      .all(chatId, chatId, messageId, chatId, messageId, messageId, after)
      .map(toRecord);
    return [...older.reverse(), ...newer];
  }

  /**
   * Remember a message the live path saw and deliberately did not keep.
   *
   * Some inbound messages are not part of the transcript on purpose — a control
   * line, an answer to an open question, a mention with no text. Catch-up cannot
   * tell those from messages that never arrived, so without this record it
   * queues them and the recovery pass runs them as new turns
   * (`docs/m5-ingest-queue-spec.md` §4.3).
   * @param messageId - the platform message id.
   * @param chatId - the room it came from.
   * @param reason - why it was not kept, for an operator reading the file.
   */
  markSeen(messageId: string, chatId: string, reason: string): void {
    if (messageId === "" || chatId === "") return;
    this.insertSeen.run(messageId, chatId, reason, Date.now());
  }

  /**
   * Whether the live path already dealt with one message.
   * @param messageId - the platform message id.
   * @returns whether it was recorded as deliberately unkept.
   */
  wasSeen(messageId: string): boolean {
    if (messageId === "") return false;
    return this.selectSeen.get(messageId) !== undefined;
  }

  /**
   * Claim one named message for the caller that already holds it.
   *
   * The reply path records a message and then dispatches it in the same turn;
   * claiming by id keeps the recovery pass from taking a message that is about
   * to be answered, without making the inline path wait for a scan.
   * @param messageId - the row to claim.
   * @param options - who is claiming and when.
   * @returns whether the row was still pending and is now this caller's.
   */
  claimMessage(
    messageId: string,
    options: { leaseMs?: number; owner?: string; now?: number } = {},
  ): boolean {
    if (messageId === "") return false;
    return (
      changed(
        this.claimOne.run(
          options.now ?? Date.now(),
          options.owner ?? DEFAULT_CLAIM_OWNER,
          messageId,
        ),
      ) > 0
    );
  }

  /**
   * Take the oldest addressed messages nobody has looked at yet.
   *
   * One transaction for the whole claim: `BEGIN IMMEDIATE` is what makes two
   * workers — the inline reply path and the recovery pass — hand out disjoint
   * work instead of both reading the same `pending` rows. Expired claims are
   * collected first, so a process that died holding one does not park that
   * message forever.
   * @param options - how many to take, how long a claim lasts, and who is claiming.
   * @returns the rows this caller now owns, oldest first.
   */
  claimWork(
    options: {
      limit?: number;
      leaseMs?: number;
      owner?: string;
      now?: number;
      maxAttempts?: number;
      /** Only rows older than this are work; a turn still running is not stale. */
      olderThanMs?: number;
    } = {},
  ): ObservedRecord[] {
    const now = options.now ?? Date.now();
    const leaseMs = Math.max(options.leaseMs ?? 120_000, 0);
    const limit = Math.max(Math.floor(options.limit ?? 1), 1);
    const owner = options.owner ?? DEFAULT_CLAIM_OWNER;
    const maxAttempts = Math.max(Math.floor(options.maxAttempts ?? 3), 1);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.requeueExpired.run(now - leaseMs);
      this.expireAttempts.run(maxAttempts);
      const cutoff =
        options.olderThanMs === undefined ? null : now - Math.max(options.olderThanMs, 0);
      const rows = this.selectWork.all(cutoff, limit);
      const claimed: ObservedRecord[] = [];
      for (const row of rows) {
        const messageId = typeof row.message_id === "string" ? row.message_id : "";
        if (messageId === "") continue;
        if (changed(this.claimRow.run(now, owner, messageId)) === 0) continue;
        claimed.push(toRecord(row));
      }
      this.db.exec("COMMIT");
      return claimed;
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /**
   * Record that the agent has finished with one claimed message.
   *
   * `reply` answers a different question than `state` does: a turn that read the
   * room and chose silence is `done` with `skipped`, not a failure
   * (`docs/m5-ingest-queue-spec.md` §4.4).
   * @param messageId - the claimed row.
   * @param outcome - whether the turn spoke, and why not when it did not.
   * @returns whether the row was still claimed by this pass.
   */
  completeWork(
    messageId: string,
    outcome: { replied: boolean; reason?: string; replyMessageId?: string },
    owner: string = DEFAULT_CLAIM_OWNER,
  ): boolean {
    if (messageId === "") return false;
    return (
      changed(
        this.completeRow.run(
          Date.now(),
          outcome.replied ? "replied" : "skipped",
          outcome.reason ?? null,
          outcome.replyMessageId ?? null,
          messageId,
          owner,
        ),
      ) > 0
    );
  }

  /**
   * End a claim that could not finish, with the attempt the claim already charged.
   * @param messageId - the claimed row.
   * @param options - the last attempt it may spend, and the message as plain text.
   * @returns `pending` when it will be retried, `failed` when it will not.
   */
  failWork(
    messageId: string,
    options: { maxAttempts?: number; error?: string; owner?: string } = {},
  ): "pending" | "failed" | "not-held" {
    if (messageId === "") return "failed";
    const owner = options.owner ?? DEFAULT_CLAIM_OWNER;
    const maxAttempts = Math.max(Math.floor(options.maxAttempts ?? 3), 1);
    // Read and write in one transaction: the read decides whether this claim is
    // the last attempt, and another worker's release between the two would make
    // that decision describe a row nobody holds.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT attempts FROM observed WHERE message_id = ? AND state = 'claimed' AND claimed_by = ?",
        )
        .get(messageId, owner);
      const attempts = Number(row?.attempts ?? maxAttempts);
      const next = attempts >= maxAttempts ? "failed" : "pending";
      const written = changed(this.failRow.run(next, options.error ?? null, messageId, owner));
      this.db.exec("COMMIT");
      // A row this owner does not hold is not this caller's to end; reporting a
      // state nobody wrote would be the same lie the ownership check removes.
      return written > 0 ? next : "not-held";
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /**
   * Drop the platform payloads of messages older than a cutoff.
   *
   * `raw_payload` is the largest thing this store keeps and the only column
   * whose value a later pass can no longer need: the text, who said it, where
   * and when are columns of their own, and the search index is built on the
   * text. A pruned row is still a transcript row — and still a row a catch-up
   * pass can refill if the platform still serves it.
   * @param beforeMs - platform time; payloads older than this are dropped.
   * @returns how many rows lost their payload.
   */
  pruneRawPayloadsBefore(beforeMs: number): number {
    if (!Number.isFinite(beforeMs)) return 0;
    // The seen records age out with the payloads: an id only matters while the
    // platform could still hand that message back through the history API.
    changed(this.pruneSeen.run(Math.floor(beforeMs)));
    return changed(this.pruneRawPayloads.run(Math.floor(beforeMs)));
  }

  /**
   * Where a room's last completed catch-up pass stopped.
   * @param chatId - the room.
   * @returns its cursor, or undefined when no pass has completed for it.
   */
  cursor(chatId: string):
    | {
        lastCreateTime: number;
        lastMessageId?: string | undefined;
        pageToken?: string | undefined;
        windowStart?: number | undefined;
      }
    | undefined {
    const row = this.selectCursor.get(chatId);
    if (row === undefined) return undefined;
    const lastCreateTime = Number(row.last_create_time);
    if (!Number.isFinite(lastCreateTime)) return undefined;
    const lastMessageId = row.last_message_id;
    const pageToken = row.page_token;
    const windowStart = Number(row.window_start);
    return {
      lastCreateTime,
      ...(typeof lastMessageId === "string" && lastMessageId !== "" ? { lastMessageId } : {}),
      ...(typeof pageToken === "string" && pageToken !== "" ? { pageToken } : {}),
      ...(Number.isFinite(windowStart) && windowStart > 0 ? { windowStart } : {}),
    };
  }

  /**
   * Record where the next catch-up pass for one room resumes.
   * @param chatId - the room.
   * @param lastCreateTime - newest message time the pass completed, in platform ms.
   * @param lastMessageId - that message's id, when the pass knows it.
   */
  saveCursor(
    chatId: string,
    lastCreateTime: number,
    lastMessageId?: string | undefined,
    continuation?: { readonly pageToken: string; readonly windowStart: number },
  ): void {
    if (chatId === "" || !Number.isFinite(lastCreateTime)) return;
    this.upsertCursor.run(
      chatId,
      Math.floor(lastCreateTime),
      lastMessageId ?? null,
      continuation?.pageToken ?? null,
      continuation === undefined ? null : Math.floor(continuation.windowStart),
      Date.now(),
    );
  }

  /**
   * Keep the raw payload a later pass recovered for a row that had none.
   * @param messageId - the stored message.
   * @param rawPayload - the platform JSON the history API returned for it.
   * @returns how many rows gained a payload (0 when it already had one).
   */
  backfillRaw(messageId: string, rawPayload: string): number {
    if (messageId === "" || rawPayload === "") return 0;
    return changed(this.updateRaw.run(rawPayload, messageId));
  }

  /**
   * How much has been collected and how much is still waiting for a pass.
   * @returns the counters, read in one statement so they agree with each other.
   */
  status(): { total: number; pending: number; lastIngestedAt: number | null } {
    const row = this.selectStatus.get();
    const last = row?.last_ingested_at;
    return {
      total: Number(row?.total ?? 0),
      pending: Number(row?.pending ?? 0),
      lastIngestedAt: last === null || last === undefined ? null : Number(last),
    };
  }

  /** Release the file. Safe to call twice; nothing is written after it. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Undo the open transaction, without hiding why the caller was unwinding. */
  private rollback(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // The statement that failed may already have ended the transaction; the
      // original error is the one worth reporting.
    }
  }
}

/**
 * Read one row back.
 *
 * The assertions only restate the schema: the SELECT names exactly these
 * columns, and SQLite reports an unwritten column as NULL rather than as a
 * missing key, so a cast to the column's own type is the whole of the mapping.
 * @param row - one row as the driver returned it.
 * @returns the record it holds.
 */
function toRecord(row: ObservedRow): ObservedRecord {
  return {
    messageId: row.message_id as string,
    chatId: row.chat_id as string,
    chatType: row.chat_type as string | null,
    threadId: row.thread_id as string | null,
    rootId: row.root_id as string | null,
    parentId: row.parent_id as string | null,
    senderId: row.sender_id as string | null,
    senderName: row.sender_name as string | null,
    senderType: row.sender_type as string | null,
    createTime: (row.create_time as number | null) ?? 0,
    content: row.content as string,
    rawType: row.raw_type as string | null,
    mentions: mentionsOf(row.mentions as string | null),
    direction: row.direction as MessageDirection,
    // SQLite holds a flag as 0/1, and the driver may report the integer as a
    // bigint; `Number()` reads both without a comparison that only knows one.
    addressed: Number(row.addressed ?? 0) !== 0,
    senderIsBot: Number(row.sender_is_bot ?? 0) !== 0,
    ingestedAt: row.ingested_at as number,
    processedAt: row.processed_at as number | null,
    batchId: row.batch_id as string | null,
  };
}

/**
 * Read one room aggregate back.
 *
 * The assertions restate the SELECT's own aliases, and the count and the time
 * are read through `Number()` because SQLite may report its integers as
 * bigints. A kind
 * that was never written answers the empty string rather than NULL: the answer
 * is declared a string, and a caller with a room to report on has nothing to do
 * with the difference between the two ways SQLite spells "unknown".
 * @param row - one aggregate row as the driver returned it.
 * @returns the aggregate it holds.
 */
function toRoomAggregate(row: ObservedRow): {
  chatId: string;
  chatType: string;
  lastAt: number;
  rows: number;
} {
  return {
    chatId: row.chat_id as string,
    chatType: (row.chat_type as string | null) ?? "",
    lastAt: Number(row.last_at ?? 0),
    rows: Number(row.row_count ?? 0),
  };
}

/**
 * Bring one open file up to the transcript's schema.
 *
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, so each column is read for first
 * and added only when the file lacks it; re-opening a migrated file takes no
 * DDL at all. Two processes can still both pass that read — this one and a
 * second bot, or a second boot of the same one — and the loser's `ALTER` fails
 * with `duplicate column name`. That failure, and only it, is swallowed:
 * without the catch the loser's constructor throws, `openInstalledStore`
 * refuses, and a lost DDL race takes the bot completely silent, which is the
 * right failure for a database that cannot be opened and the wrong one for a
 * race that changed nothing. Any other refusal is rethrown so the operator
 * hears about a store that cannot have its columns (SPEC.md §4.1, A13).
 * @param db - the open file, before any statement is prepared on it.
 */
function migrateTranscriptColumns(db: SqliteDatabase): void {
  migrateColumns(db, TRANSCRIPT_COLUMNS);
}

/** Bring one older file forward to the M5 capture columns (`m5` §4.1). */
function migrateCaptureColumns(db: SqliteDatabase): void {
  migrateColumns(db, CAPTURE_COLUMNS);
}

/** Bring a `cursors` table written before the continuation columns up to date. */
function migrateCursors(db: SqliteDatabase): void {
  const present = new Set(
    db
      .prepare("PRAGMA table_info(cursors)")
      .all()
      .map((row) => String(row.name)),
  );
  for (const column of CURSOR_COLUMNS) {
    if (present.has(column.name)) continue;
    try {
      db.exec(`ALTER TABLE cursors ADD COLUMN ${column.name} ${column.declaration}`);
    } catch (error) {
      if (!isDuplicateColumn(error)) throw error;
    }
  }
}

/** Add the named columns that one older file does not yet carry. */
function migrateColumns(
  db: SqliteDatabase,
  columns: readonly { readonly name: string; readonly declaration: string }[],
): void {
  const present = new Set(
    db
      .prepare("PRAGMA table_info(observed)")
      .all()
      .map((row) => String(row.name)),
  );
  for (const column of columns) {
    if (present.has(column.name)) continue;
    try {
      db.exec(`ALTER TABLE observed ADD COLUMN ${column.name} ${column.declaration}`);
    } catch (error) {
      if (!isDuplicateColumn(error)) throw error;
    }
  }
}

/**
 * Whether one failure is SQLite refusing a column that already exists.
 *
 * Both halves are required: the driver's own `code` proves this came from
 * SQLite rather than from something wrapping the call, and the message names
 * the one condition that is nobody's fault. A predicate that matched the
 * message alone would swallow an unrelated failure that happened to quote it.
 * @param error - what the `ALTER` threw.
 * @returns whether the column is simply already there.
 */
function isDuplicateColumn(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === "ERR_SQLITE_ERROR" &&
    /duplicate column name/i.test(error.message)
  );
}

/**
 * The message ids one `recent()` read leaves out, as the JSON array the
 * statement walks.
 *
 * Only strings are kept: a JSON null inside the array makes `NOT IN` answer
 * NULL for every row, so a caller's junk would silently read as an empty room
 * instead of as no exclusion at all.
 * @param exclude - the ids the caller named, if any.
 * @returns a JSON array, empty when nothing is excluded.
 */
function exclusion(exclude: readonly string[] | undefined): string {
  return JSON.stringify((exclude ?? []).filter((id): id is string => typeof id === "string"));
}

/**
 * Cut content down to a budget of characters, never through one.
 *
 * The budget counts CODE POINTS rather than UTF-16 units: cutting five units
 * out of `一二三😀四五` would keep half a surrogate pair, which no reader can
 * put back together and no JSON encoder will accept. Cutting five code points
 * keeps the emoji whole, and a prefix of what was said is still what was said.
 * @param content - the message text as the transport normalized it.
 * @param max - the budget, in code points.
 * @returns `content` itself when it fits, else the longest prefix within budget.
 */
function truncate(content: string, max: number): string {
  const budget = Math.max(0, Math.trunc(max));
  // A string never has more code points than UTF-16 units, so content within
  // budget is returned untouched without walking it.
  if (content.length <= budget) return content;
  const points = [...content];
  return points.length <= budget ? content : points.slice(0, budget).join("");
}

/**
 * The content budget a store runs with, refusing one that would keep nothing.
 *
 * A budget below one truncates every message to the empty string, and
 * {@link ObserveStore.persist} then reports `skipped` for each of them: a
 * deployment that turned collection on would collect silently nothing, with no
 * error to read. That is a configuration mistake rather than a runtime
 * condition, so it stops the store from opening, where the plugin install can
 * report it (SPEC.md A6). Exported because the plugin's own startup check asks
 * the same question of a configuration no store has been opened for yet.
 * @param value - the configured budget; absent takes the default.
 * @returns the budget as a whole number of code points.
 * @throws when the budget is not a finite number of at least one character.
 */
export function contentBudget(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CONTENT_CHARS;
  if (!Number.isFinite(value) || value < 1) {
    throw new Error(
      `lark-channel: observe.maxContentChars must be a number of at least 1 (got ${String(value)})`,
    );
  }
  return Math.trunc(value);
}

/**
 * Make one collection file readable by its owner alone.
 *
 * The store holds what everyone in a collected room said, and a fresh SQLite
 * file otherwise takes the process umask's mode — typically 0644, readable by
 * every account on the machine. Best effort on purpose: Windows has no POSIX
 * mode and a filesystem may refuse the call, neither of which is a reason to
 * stop collecting.
 * @param path - the file to tighten; one that does not exist yet is ignored.
 */
function restrictToOwner(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    // No POSIX mode to set here, or no file by that name yet.
  }
}

/**
 * How many rows a `LIMIT` clause should take.
 *
 * Absent is SQLite's own "no limit". A caller that names a budget gets that
 * many rows at most, and a negative or non-finite one gets none: handing those
 * to SQLite unchanged would return every row — the opposite of what was asked.
 * @param limit - the caller's budget, when it named one.
 * @returns the `LIMIT` parameter.
 */
function rowBudget(limit: number | undefined): number {
  if (limit === undefined) return -1;
  if (!Number.isFinite(limit)) return 0;
  return Math.max(0, Math.trunc(limit));
}

/**
 * An FTS5 phrase: the query as one quoted string, so a stray quote or a
 * `*`-shaped word is searched for rather than parsed as syntax.
 *
 * A NUL is dropped first. FTS5 reads the phrase as a C string, so one NUL ends
 * it early and the unbalanced quote left behind fails the whole query as
 * `unterminated string` — which `search()` promises not to do. A NUL is not
 * text anyone searches for, so dropping it costs no match.
 * @param query - what the caller typed.
 * @returns the phrase to match.
 */
function phrase(query: string): string {
  return `"${query.replaceAll("\u0000", "").replaceAll('"', '""')}"`;
}

/**
 * The mention list as stored.
 * @param value - the `mentions` column.
 * @returns the entries, or none when the column was empty or unreadable.
 */
function mentionsOf(value: string | null): string[] {
  if (value === null || value === "") return [];
  const parsed: unknown = JSON.parse(value);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === "string")
    : [];
}

/** An absent string and an empty one mean the same thing in a column: unknown. */
function textOrNull(value: string | undefined): string | null {
  return value === undefined || value === "" ? null : value;
}

/**
 * How many rows a statement touched.
 * @param result - what `run()` reported.
 * @returns the count, whichever numeric type the driver used.
 */
function changed(result: { changes: number | bigint }): number {
  return Number(result.changes);
}

/**
 * The underlying failure as one line, so a wrapper can keep it visible.
 * @param error - what was caught.
 * @returns the error's message, or the value itself when it is not an `Error`.
 */
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
