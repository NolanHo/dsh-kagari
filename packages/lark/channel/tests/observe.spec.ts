/**
 * Silent collection: what the store keeps and what it refuses to keep, the
 * reject path that feeds it, and the two configuration mistakes that must stop
 * a deployment at startup instead of quietly collecting nothing.
 *
 * Covers the store round trip (A8), a message Feishu delivers twice (A3), the
 * chat allowlist (A5), Chinese substring search (A9), truncation on a
 * character boundary (A10), the startup interlocks (A6, A7) — including the
 * two of them a deployment may leave to its settings document alone — and the
 * deferred service the store is exposed as, which exists on exactly the
 * deployments that collect. What the reject path does while collection is OFF
 * stays in `inbound-policy.spec.ts`, next to the upstream behaviour it must not
 * change (A1).
 *
 * Every case drives the real plugin through the fake transport and reads rows
 * back through the store's own public surface, so a passing case means the row
 * was written — not that the code reads as if it would.
 */

import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { NormalizedMessage, RejectEvent } from "@larksuite/channel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { internals } from "../src/runtime.ts";
import { ObserveStore } from "../src/observe.ts";
import type { ObservedRecord } from "../src/observe.ts";
// Typed from the package root, which is the only path a sibling plugin has to
// it — the point of exporting it at all.
import type { LarkObserve } from "../src/index.ts";
import { createFakeSettings, fakeMessage, INBOUND_SUBSCRIPTIONS, mountChannel } from "./harness.ts";
import type { LoggedLine } from "./harness.ts";

/** Directories these tests wrote a database into, removed after each one. */
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

/** A fresh database path under the OS temp directory; never a machine path. */
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-observe-"));
  directories.push(directory);
  return join(directory, "observe.db");
}

/** A rejection carrying one reason, with the other fields filled in. */
function rejection(
  reason: RejectEvent["reason"],
  overrides: Partial<RejectEvent> = {},
): RejectEvent {
  return { messageId: "om_r1", chatId: "oc_chat_1", senderId: "ou_sender_1", reason, ...overrides };
}

/** The unprocessed rows one path holds, read through a second connection. */
function rows(path: string): ObservedRecord[] {
  const store = new ObserveStore({ path });
  try {
    return store.pending();
  } finally {
    store.close();
  }
}

/** One row of a raw `SELECT`, read by column name. */
interface RawRow {
  [column: string]: unknown;
}

/** The slice of the raw driver this file needs: seed, count, plan, write, release. */
interface RawDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): RawRow | undefined;
    all(...params: unknown[]): RawRow[];
    run(...params: unknown[]): { changes: number | bigint };
  };
  close(): void;
}

/**
 * The driver the store itself resolves.
 *
 * `node:sqlite` is a builtin, so this is the same module instance — and the
 * same `DatabaseSync.prototype` — that {@link ObserveStore} opens through.
 * @returns the constructor, with the prototype a spy can be put on.
 */
function sqliteDriver(): {
  DatabaseSync: { new (path: string): RawDatabase; prototype: RawDatabase };
} {
  return createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: { new (path: string): RawDatabase; prototype: RawDatabase };
  };
}

/**
 * How many index rows one file holds for a message, read through a second
 * connection.
 *
 * `search()` cannot answer this. Its `WHERE message_id IN (SELECT … FROM
 * observed_fts …)` subquery reports one hit per **message**, so an index row
 * written twice still reads as one hit there; the table itself is the only
 * place the difference shows.
 * @param path - the collection file.
 * @param messageId - the message whose index rows to count.
 * @returns the number of `observed_fts` rows carrying that id.
 */
function indexRowCount(path: string, messageId: string): number {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    const row = database
      .prepare("SELECT count(*) AS total FROM observed_fts WHERE message_id = ?")
      .get(messageId);
    return Number(row?.total);
  } finally {
    database.close();
  }
}

/** The indexes one connection reports on `observed`, by name. */
function indexNames(database: RawDatabase): string[] {
  return database
    .prepare("PRAGMA index_list(observed)")
    .all()
    .map((row) => String(row.name));
}

/** One line of SQLite's plan: the step, and the step it hangs under. */
interface PlanLine {
  parent: number;
  detail: string;
}

/**
 * What SQLite's planner will do for one statement, as the plan's own lines.
 *
 * The statement asked about is the one the store actually prepared, never a
 * copy kept here: a copy pins the copy. `EXPLAIN QUERY PLAN` is a prefix on the
 * same SQL, so the planner reading it is the SQLite behind `node:sqlite` — the
 * one that runs the statement in production.
 * @param path - the collection file to plan against.
 * @param sql - the statement as the store prepared it.
 * @param params - the values the store binds, in the same order.
 * @returns one entry per plan line.
 */
function queryPlan(path: string, sql: string, params: readonly unknown[]): PlanLine[] {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    return database
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((row) => ({ parent: Number(row.parent), detail: String(row.detail) }));
  } finally {
    database.close();
  }
}

/** Let a fire-and-forget persist settle; the reject handler never awaits it. */
function settle(): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, 30);
  });
}

/**
 * One message as the SDK's `fetchMessage` hands it back, not as it arrived.
 *
 * The fetch goes through `im.v1.message.get`, and that response carries no
 * `chat_id`: the SDK fills the field with the empty string and states only
 * `chat_type: 'group'` (`@larksuite/channel` `dist/index.mjs`, `fetchMessage`).
 * A fake that invented a room the response never held would make every
 * stored-room assertion below pass for the wrong reason, so the stub returns
 * exactly what the real one does and the room has to come from the refusal.
 */
function fetchedMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return fakeMessage({ chatId: "", chatType: "group", ...overrides });
}

/**
 * How many debug lines a rejection added, having first held everything it
 * logged to that level: a fetch that cannot answer is the steady state of a
 * group, not an incident an operator must be pulled into.
 */
function debugOnlyCount(mark: number, logs: readonly LoggedLine[]): number {
  const added = logs.slice(mark);
  expect(added.filter((line) => line.type !== "debug")).toEqual([]);
  return added.filter((line) => line.type === "debug").length;
}

/**
 * Apply the plugin through its real entry and report what stopped it, or `''`
 * when it installed after all. It mounts over the fake transport, so an
 * interlock that fires too late fails this case instead of dialling a real
 * client — and one that never fires is disposed rather than left running.
 */
async function mountFailure(
  config: Parameters<typeof mountChannel>[0],
  services?: Parameters<typeof mountChannel>[1],
): Promise<string> {
  // A mount that never installed has no fiber to dispose, so the seams
  // `mountChannel` swapped out are put back here.
  const seams = {
    createPort: internals.createPort,
    notify: internals.notify,
    registerApp: internals.registerApp,
  };
  try {
    const harness = await mountChannel(config, services);
    await harness.dispose();
    return "";
  } catch (error) {
    internals.createPort = seams.createPort;
    internals.notify = seams.notify;
    internals.registerApp = seams.registerApp;
    delete internals.reissueFloorMs;
    return error instanceof Error ? error.message : String(error);
  }
}

/** A UTF-16 unit that is half of a surrogate pair: unreadable once stored. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

describe("observe store", () => {
  it("round-trips a persisted message through pending, search, and processing", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      const ingestedAt = Date.now();
      expect(
        store.persist(
          fakeMessage({
            messageId: "om_keep",
            chatId: "oc_team",
            chatType: "group",
            threadId: "omt_1",
            rootId: "om_root",
            replyToMessageId: "om_quoted",
            senderId: "ou_alice",
            senderName: "Alice",
            senderType: "user",
            content: "讨论一下灰度方案",
            rawContentType: "text",
            createTime: 1_700_000_000_000,
            mentions: [{ key: "@_user_1", openId: "ou_bob" }],
          }),
        ),
      ).toBe("inserted");

      const pending = store.pending();
      expect(pending).toHaveLength(1);
      const record = pending[0]!;
      expect(record).toMatchObject({
        messageId: "om_keep",
        chatId: "oc_team",
        chatType: "group",
        threadId: "omt_1",
        rootId: "om_root",
        // The normalized message calls it `replyToMessageId`; the column is
        // `parent_id`, and one message has at most one parent.
        parentId: "om_quoted",
        senderId: "ou_alice",
        senderName: "Alice",
        senderType: "user",
        createTime: 1_700_000_000_000,
        content: "讨论一下灰度方案",
        rawType: "text",
        processedAt: null,
        batchId: null,
      });
      // How a mention is spelled as a string is the store's business; how many
      // were on the message is not.
      expect(record.mentions).toHaveLength(1);
      // Ingest is stamped by this process's clock, never by the message's own:
      // a fetched message carries the time it was originally sent.
      expect(record.ingestedAt).toBeGreaterThanOrEqual(ingestedAt);
      expect(record.ingestedAt).toBeLessThanOrEqual(Date.now());
      expect(store.status()).toMatchObject({
        total: 1,
        pending: 1,
        lastIngestedAt: record.ingestedAt,
      });
      expect(store.search("灰度方").map((row) => row.messageId)).toEqual(["om_keep"]);

      // Processing is what takes a row out of the memory pass's queue. It does
      // not delete what was collected: only a human deletes.
      expect(store.markProcessed(["om_keep"], "batch_1")).toBe(1);
      expect(store.pending()).toEqual([]);
      expect(store.status()).toMatchObject({ total: 1, pending: 0 });
      const processed = store.search("灰度方");
      expect(processed).toHaveLength(1);
      expect(processed[0]!.batchId).toBe("batch_1");
      expect(processed[0]!.processedAt).not.toBeNull();
      expect(processed[0]!.processedAt!).toBeGreaterThanOrEqual(ingestedAt);
    } finally {
      store.close();
    }
  });

  it("keeps one row when Feishu redelivers the same message", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      const message = fakeMessage({
        messageId: "om_twice",
        chatId: "oc_team",
        content: "同一条消息",
      });
      expect(store.persist(message)).toBe("inserted");
      expect(indexRowCount(path, "om_twice")).toBe(1);
      // Delivery is at-least-once, so the second copy is the ordinary case:
      // a duplicate is reported, not written again.
      expect(store.persist(message)).toBe("duplicate");
      expect(store.status()).toMatchObject({ total: 1, pending: 1 });
      expect(store.pending()).toHaveLength(1);
      // And no second index row: one stored message is one search hit. Counted
      // in the table rather than through `search()`, which deduplicates and so
      // stayed green while a duplicate wrote a second row.
      expect(indexRowCount(path, "om_twice")).toBe(1);
      expect(store.search("同一条消息")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("keeps no row without a room", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      // A row with no room is the shape of the last review's blocking finding.
      // The sink stores the chat the refusal named, so this is the store's own
      // half of that invariant: a message that arrives without a room is
      // skipped, never kept as a row no chat filter could find.
      expect(
        store.persist(
          fakeMessage({
            messageId: "om_no_room",
            chatId: "",
            content: "有内容但没有房间",
          }),
        ),
      ).toBe("skipped");
      expect(store.status()).toMatchObject({ total: 0, pending: 0 });
      expect(store.pending()).toEqual([]);
      expect(store.search("有内容但")).toEqual([]);

      // The room is what was missing, not the text: the same message with one
      // is kept.
      expect(
        store.persist(
          fakeMessage({
            messageId: "om_no_room",
            chatId: "oc_team",
            content: "有内容但没有房间",
          }),
        ),
      ).toBe("inserted");
      expect(store.pending()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("finds a Chinese substring inside persisted content", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      store.persist(
        fakeMessage({
          messageId: "om_a",
          chatId: "oc_team",
          content: "下午三点开个短会，讨论灰度方案和回滚",
        }),
      );
      store.persist(
        fakeMessage({ messageId: "om_b", chatId: "oc_other", content: "周报我已经发到邮箱了" }),
      );

      // A memory pass searches with the words a person wrote, and Chinese has
      // no spaces to tokenize on: a substring query is the only kind there is.
      expect(store.search("灰度方案").map((row) => row.messageId)).toEqual(["om_a"]);
      expect(store.search("发到邮箱").map((row) => row.messageId)).toEqual(["om_b"]);
      expect(store.search("完全不相干的内容")).toEqual([]);
      // The trigram index has a floor of its own, stated in the module's JSDoc
      // and in A9: two characters are below it and match nothing — while the
      // same text at three characters matches. The pair is the point.
      expect(store.search("灰度")).toEqual([]);
      expect(store.search("灰度方").map((row) => row.messageId)).toEqual(["om_a"]);
      // One room at a time, when the caller names it.
      expect(store.search("灰度方案", { chatId: "oc_other" })).toEqual([]);
      expect(store.search("灰度方案", { chatId: "oc_team" }).map((row) => row.messageId)).toEqual([
        "om_a",
      ]);
    } finally {
      store.close();
    }
  });

  it("truncates over-long content on a character boundary", () => {
    const store = new ObserveStore({ path: databasePath(), maxContentChars: 5 });
    try {
      const content = "一二三😀四五";
      store.persist(fakeMessage({ messageId: "om_emoji", content }));
      const kept = store.pending()[0]!.content;

      // A prefix, never a rewrite — and as much of the budget as a boundary
      // allows. The emoji straddles the limit: cutting five UTF-16 units would
      // keep half a surrogate pair, which nothing downstream can read back.
      // Five code points is the whole budget and the emoji is one of them, so
      // the exact prefix is the assertion rather than a range around it.
      expect(kept).toBe("一二三😀四");
      expect([...kept].length).toBe(5);
      expect(content.startsWith(kept)).toBe(true);
      expect(LONE_SURROGATE.test(kept)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("keeps the provenance of the batch that took a row first", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      store.persist(
        fakeMessage({ messageId: "om_claimed", chatId: "oc_team", content: "同一条消息" }),
      );
      expect(store.markProcessed(["om_claimed"], "batch_1")).toBe(1);
      const first = store.search("同一条消息")[0]!;

      // A row already taken keeps the batch that took it first. Re-marking is
      // not a second processing, and provenance a later mark could rewrite
      // would say the row was taken by whoever asked last.
      expect(store.markProcessed(["om_claimed"], "batch_2")).toBe(1);
      const again = store.search("同一条消息")[0]!;
      expect(again.batchId).toBe("batch_1");
      expect(again.processedAt).toBe(first.processedAt);
      expect(store.pending()).toEqual([]);
      expect(store.status()).toMatchObject({ total: 1, pending: 0 });
    } finally {
      store.close();
    }
  });

  it("spends the whole character budget on content that has no boundary to mind", () => {
    const store = new ObserveStore({ path: databasePath(), maxContentChars: 8 });
    try {
      store.persist(fakeMessage({ messageId: "om_ascii", content: "abcdefghijkl" }));
      expect(store.pending()[0]!.content).toBe("abcdefgh");
    } finally {
      store.close();
    }
  });

  it("searches text a person can type, including what SQLite cannot carry", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      store.persist(
        fakeMessage({ messageId: "om_nul", chatId: "oc_team", content: "讨论灰度方案" }),
      );

      // FTS5 reads the phrase as a C string, so one NUL ends it early and
      // leaves the opening quote unbalanced: the whole query fails as
      // `unterminated string`, which `search()` promises never to do. A NUL is
      // not text anyone searches for, so dropping it costs no match and the
      // rest of the phrase still searches — stripping is not a rewrite.
      expect(store.search("讨论\u0000灰度方案").map((row) => row.messageId)).toEqual(["om_nul"]);
      expect(store.search("灰度\u0000方案").map((row) => row.messageId)).toEqual(["om_nul"]);
      expect(store.search("灰度方案\u0000").map((row) => row.messageId)).toEqual(["om_nul"]);

      // Everything else a query could carry is either a substring that finds
      // nothing or FTS5 syntax made literal by the quoting. None of it throws.
      const queries = [
        "\u0000",
        "\u0000\u0000",
        "a\u0000b",
        "",
        '"',
        '""',
        '灰度"方案',
        '"灰度方案"',
        "灰度方案*",
        "*",
        "AND",
        "OR",
        "NOT",
        "NEAR(灰度方案)",
        "(灰度方案)",
        "^灰度方案",
        "灰度方案:team",
      ];
      for (const query of queries) {
        expect(() => store.search(query), `search(${JSON.stringify(query)})`).not.toThrow();
      }

      // A NUL alone is not a search: nothing is asked for, so nothing matches.
      expect(store.search("\u0000")).toEqual([]);
      // The quotes are literal characters, so a quoted phrase is not a phrase.
      expect(store.search('"灰度方案"')).toEqual([]);
      expect(store.search('灰度"方案')).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("returns nothing for a negative budget instead of every row", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      store.persist(fakeMessage({ messageId: "om_1", chatId: "oc_team", content: "讨论灰度方案" }));
      store.persist(
        fakeMessage({ messageId: "om_2", chatId: "oc_team", content: "再讨论一次灰度方案" }),
      );

      // SQLite reads a negative LIMIT as "no limit" — the opposite of what the
      // caller asked for — so a negative or zero budget is answered with no
      // rows rather than handed through.
      expect(store.pending(-1)).toEqual([]);
      expect(store.pending(0)).toEqual([]);
      expect(store.search("灰度方案", { limit: -1 })).toEqual([]);
      // A budget bounds one read, not the file: both rows are still there.
      expect(store.pending()).toHaveLength(2);
      expect(store.search("灰度方案")).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("refuses a content budget that would keep nothing", () => {
    // A budget below one truncates every message to the empty string, so the
    // store would open, collect nothing, and have no error to read. It is a
    // configuration mistake, and it stops the store where A6 can report it.
    expect(() => new ObserveStore({ path: databasePath(), maxContentChars: 0 })).toThrow(
      /maxContentChars/,
    );
  });

  it("keeps the collection file readable by its owner alone", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      // A fresh SQLite file takes the umask's mode — 0644 under the usual 022,
      // readable by every account on the machine — so owner-only has to be set
      // explicitly. This runs as root, where the call is still the only reason
      // the mode is what the next line asserts: without it the file would carry
      // the umask's mode, which is the same rule the assertion below states and
      // is 0644 on this machine rather than 0600.
      //
      // Where the umask already withholds the group and other bits (077) this
      // line loses its teeth: a fresh file is 0600 there with or without the
      // store's `chmodSync`, so it cannot tell a store that sets the mode from
      // one that does not. The bare file beside it is the same answer under that
      // umask — which is exactly why the two lines cannot be told apart there.
      // The case discriminates under the usual 022, which is what it is written
      // against.
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const bare = join(dirname(path), "bare");
      writeFileSync(bare, "");
      expect(statSync(bare).mode & 0o777).toBe(0o666 & ~process.umask());
    } finally {
      store.close();
    }
  });

  it("releases the file when a statement is refused after the database is open", () => {
    const path = databasePath();
    // A regular table wearing the index's name: SQLite takes the schema's
    // `CREATE VIRTUAL TABLE IF NOT EXISTS` and then refuses the statement that
    // reads it, so the constructor fails with the database already open — the
    // one shape of failure that can leak a handle.
    const { DatabaseSync } = sqliteDriver();
    const seed = new DatabaseSync(path);
    seed.exec("CREATE TABLE observed_fts (message_id TEXT, chat_id TEXT)");
    seed.close();

    const releases: string[] = [];
    const original = DatabaseSync.prototype.close;
    DatabaseSync.prototype.close = function (this: RawDatabase) {
      releases.push("close");
      return original.call(this);
    };
    try {
      expect(() => new ObserveStore({ path })).toThrow();
    } finally {
      DatabaseSync.prototype.close = original;
    }
    // Released exactly once by the failed constructor. Left open, the handle
    // would hold the file — and its lock — for the life of a process that never
    // got a store.
    expect(releases).toHaveLength(1);
  });
});

/**
 * The three columns the transcript adds, in the order SPEC.md §4.1 lists them.
 * Spelled as the columns themselves are, because these strings are the storage
 * contract: a reader opening the file with `sqlite3` sees exactly these names.
 */
const TRANSCRIPT_COLUMNS = ["direction", "addressed", "sender_is_bot"] as const;

/** The sixteen columns of `observed` as the previous version wrote them. */
const LEGACY_COLUMNS =
  "message_id, chat_id, chat_type, thread_id, root_id, parent_id, sender_id," +
  " sender_name, sender_type, create_time, content, raw_type, mentions, ingested_at, processed_at, batch_id";

/** Those columns as names, for a check that has to answer with them. */
const LEGACY_COLUMN_NAMES = LEGACY_COLUMNS.split(",").map((name) => name.trim());

/**
 * The schema the previous version shipped: the table, its two indexes, and the
 * FTS table, written out here by hand rather than imported from `observe.ts`.
 * The case has to open the file that version left behind, and a copy taken from
 * the code under test would move with it.
 */
const LEGACY_SCHEMA = `
CREATE TABLE observed (
  message_id   TEXT PRIMARY KEY,
  chat_id      TEXT NOT NULL,
  chat_type    TEXT,
  thread_id    TEXT,
  root_id      TEXT,
  parent_id    TEXT,
  sender_id    TEXT,
  sender_name  TEXT,
  sender_type  TEXT,
  create_time  INTEGER,
  content      TEXT NOT NULL,
  raw_type     TEXT,
  mentions     TEXT,
  ingested_at  INTEGER NOT NULL,
  processed_at INTEGER,
  batch_id     TEXT
);
CREATE INDEX observed_pending ON observed(processed_at, chat_id, create_time);
CREATE INDEX observed_room ON observed(chat_id, create_time, message_id);
CREATE VIRTUAL TABLE observed_fts
  USING fts5(message_id UNINDEXED, chat_id UNINDEXED, content, tokenize='trigram');
`;

/** One column of `observed`, as `PRAGMA table_info` reports it. */
interface ColumnInfo {
  name: string;
  /** The declared type, upper-cased by the caller that compares it. */
  type: string;
  /** 1 when the column is `NOT NULL`. */
  notnull: number;
  /** The declared default, as SQLite echoes it back, or null when there is none. */
  dflt: string | null;
}

/** The columns of `observed`, read from the file with a second connection. */
function tableColumns(path: string): ColumnInfo[] {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    return database
      .prepare("PRAGMA table_info(observed)")
      .all()
      .map((row) => ({
        name: String(row.name),
        type: String(row.type).toUpperCase(),
        notnull: Number(row.notnull),
        dflt:
          row.dflt_value === null || row.dflt_value === undefined ? null : String(row.dflt_value),
      }));
  } finally {
    database.close();
  }
}

/** The `CREATE TABLE` statement the file holds, as SQLite stored it. */
function tableSql(path: string): string {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    const row = database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'observed'")
      .get();
    return row === undefined || row.sql === null ? "" : String(row.sql);
  } finally {
    database.close();
  }
}

/** Every row of the file, in the sixteen columns the previous version wrote. */
function legacyColumnRows(path: string): RawRow[] {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    return database.prepare(`SELECT ${LEGACY_COLUMNS} FROM observed ORDER BY message_id`).all();
  } finally {
    database.close();
  }
}

/**
 * Build the collection file the previous version would leave behind: its
 * schema, two stored messages, and one of them already taken by a memory pass.
 * @param path - the file to create; it must not exist yet.
 */
function seedLegacyFile(path: string): void {
  const { DatabaseSync } = sqliteDriver();
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(LEGACY_SCHEMA);
    legacy.exec(
      `INSERT INTO observed (${LEGACY_COLUMNS}) VALUES
      ('om_legacy_1','oc_old','group','omt_1','om_root','om_parent','ou_alice','Alice','user',1000,` +
        `'旧版本收的第一条','text','["ou_bob"]',1100,NULL,NULL),
      ('om_legacy_2','oc_old','group',NULL,NULL,NULL,'ou_bob','Bob','user',2000,` +
        `'旧版本收的第二条','text','[]',2100,2200,'batch_old')`,
    );
  } finally {
    legacy.close();
  }
}

/**
 * Make the store's own `table_info` read answer with an older schema.
 *
 * A process that passes the column check and then loses the `ALTER` to another
 * opener sees exactly this: the file already has the column, and the check that
 * was supposed to prevent a duplicate says it does not. SQLite has no
 * `ADD COLUMN IF NOT EXISTS`, so the statement runs and fails.
 * @param names - the columns the check reports as present.
 * @returns a function that puts the real driver back.
 */
function lieAboutColumns(names: readonly string[]): () => void {
  const { DatabaseSync } = sqliteDriver();
  const original = DatabaseSync.prototype.prepare;
  const stale = names.map((name) => ({ name }));
  DatabaseSync.prototype.prepare = function (this: RawDatabase, sql: string) {
    if (/table_info/i.test(sql)) {
      return {
        all: () => stale,
        get: () => stale[0],
        run: () => ({ changes: 0 }),
      } as unknown as ReturnType<RawDatabase["prepare"]>;
    }
    return original.call(this, sql);
  };
  return () => {
    DatabaseSync.prototype.prepare = original;
  };
}

/**
 * Fail every `ALTER TABLE` the migration runs, with one error of the caller's
 * choosing. The store swallows the duplicate-column error and nothing else: a
 * schema the driver refuses for another reason has to reach the caller, because
 * a store that cannot have its columns is a deployment an operator must hear
 * about.
 * @param message - the error the driver reports instead.
 * @returns a function that puts the real driver back.
 */
function failMigration(message: string): () => void {
  const { DatabaseSync } = sqliteDriver();
  const originalPrepare = DatabaseSync.prototype.prepare;
  const originalExec = DatabaseSync.prototype.exec;
  const refuse = (sql: string): void => {
    if (/alter\s+table/i.test(sql)) throw new Error(message);
  };
  DatabaseSync.prototype.prepare = function (this: RawDatabase, sql: string) {
    refuse(sql);
    return originalPrepare.call(this, sql);
  };
  DatabaseSync.prototype.exec = function (this: RawDatabase, sql: string) {
    refuse(sql);
    return originalExec.call(this, sql);
  };
  return () => {
    DatabaseSync.prototype.prepare = originalPrepare;
    DatabaseSync.prototype.exec = originalExec;
  };
}

/**
 * The store's own shape, and the file the previous version left behind.
 *
 * The three columns are added to a live file by a guarded migration: the schema
 * block runs on every open, and each `ALTER TABLE` is taken only when
 * `PRAGMA table_info(observed)` says its column is missing
 * (`docs/m4-transcript-spec.md` §4.1; criteria M4-A1 and M4-A8). What a
 * deployment has on disk is a file rather than a DDL string, so these cases
 * build the old file by hand and open it with the store.
 */
describe("transcript columns on a live file", () => {
  it("adds the three columns to a file from the previous version, keeping every row", () => {
    const path = databasePath();
    seedLegacyFile(path);
    const before = legacyColumnRows(path);
    expect(before).toHaveLength(2);

    const store = new ObserveStore({ path });
    try {
      const columns = tableColumns(path);
      for (const column of TRANSCRIPT_COLUMNS) {
        expect(columns.map((entry) => entry.name)).toContain(column);
      }
      // Type, nullability, and default are the column contract: a reader
      // compares `direction` to a string and the two flags to a number, and a
      // row written before the columns existed is described by the default.
      expect(columns).toContainEqual({ name: "direction", type: "TEXT", notnull: 1, dflt: "'in'" });
      expect(columns).toContainEqual({ name: "addressed", type: "INTEGER", notnull: 1, dflt: "0" });
      expect(columns).toContainEqual({
        name: "sender_is_bot",
        type: "INTEGER",
        notnull: 1,
        dflt: "0",
      });

      // Every row the old version wrote is still there, unchanged, and the
      // defaults describe all of them: a migrated file's history reads exactly
      // as it did before the columns existed.
      expect(legacyColumnRows(path)).toEqual(before);
      const records = store.recent("oc_old");
      expect(records.map((record) => record.messageId)).toEqual(["om_legacy_1", "om_legacy_2"]);
      for (const record of records) {
        expect(record).toMatchObject({
          chatId: "oc_old",
          chatType: "group",
          direction: "in",
          addressed: false,
          senderIsBot: false,
        });
      }
      // The migration touches no queue state: the row a memory pass had taken
      // is still taken, and the one it had not is still waiting.
      expect(store.pending().map((record) => record.messageId)).toEqual(["om_legacy_1"]);
      expect(store.status()).toMatchObject({ total: 2, pending: 1 });
    } finally {
      store.close();
    }
  });

  it("re-opening a migrated file is a no-op", () => {
    const path = databasePath();
    seedLegacyFile(path);
    const first = new ObserveStore({ path });
    first.close();
    // The open is what migrates, so the columns have to be there before the
    // no-op below can mean anything.
    expect(tableColumns(path).map((column) => column.name)).toEqual(
      expect.arrayContaining([...TRANSCRIPT_COLUMNS]),
    );
    const ddl = tableSql(path);
    const columns = tableColumns(path);
    const stored = legacyColumnRows(path);

    const second = new ObserveStore({ path });
    second.close();

    // Nothing is added and nothing is rewritten: the second open finds all
    // three columns and leaves the file exactly as the first one left it. The
    // `CREATE TABLE` is compared too, because a migration that rebuilt the
    // table would show up there and nowhere else.
    expect(tableSql(path)).toBe(ddl);
    expect(tableColumns(path)).toEqual(columns);
    expect(legacyColumnRows(path)).toEqual(stored);
  });

  it("creates a fresh file with the columns already in its schema", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      const names = tableColumns(path).map((column) => column.name);
      for (const column of TRANSCRIPT_COLUMNS) expect(names).toContain(column);
      // In the `CREATE TABLE` itself, not appended by the migration afterwards:
      // that is what "a fresh store has the columns from creation" means on
      // disk, and only the schema SQL can tell the two apart.
      const ddl = tableSql(path);
      for (const column of TRANSCRIPT_COLUMNS) expect(ddl).toContain(column);
    } finally {
      store.close();
    }
  });

  it("survives a lost race to add a column", () => {
    const path = databasePath();
    // The file as the other opener left it: the old rows, and all three columns
    // already added.
    seedLegacyFile(path);
    const opener = new ObserveStore({ path });
    opener.close();
    const before = legacyColumnRows(path);

    const restore = lieAboutColumns(LEGACY_COLUMN_NAMES);
    let reopened: ObserveStore;
    try {
      // The check inside the store reads the file as it was BEFORE the other
      // opener's ALTER landed, which is exactly the state two processes reach
      // when both pass `table_info` before either runs its DDL. The ALTER then
      // loses with `duplicate column name`, and that error — and only it — is
      // swallowed: without the catch the constructor throws,
      // `openInstalledStore` refuses, and the bot goes completely silent on a
      // race that changed nothing.
      reopened = new ObserveStore({ path });
    } finally {
      restore();
    }
    try {
      expect(tableColumns(path).map((column) => column.name)).toEqual(
        expect.arrayContaining([...TRANSCRIPT_COLUMNS]),
      );
      expect(legacyColumnRows(path)).toEqual(before);
      // Usable, not merely non-throwing: the store the race produced still
      // writes and reads the new columns.
      expect(
        reopened.persist(
          fakeMessage({
            messageId: "om_after_race",
            chatId: "oc_old",
            content: "赛后的新消息",
            createTime: 3_000,
          }),
        ),
      ).toBe("inserted");
      const rows = reopened.recent("oc_old");
      expect(rows.map((record) => record.messageId)).toEqual([
        "om_legacy_1",
        "om_legacy_2",
        "om_after_race",
      ]);
      expect(rows.at(-1)!.direction).toBe("in");
    } finally {
      reopened.close();
    }
  });

  it("does not swallow a schema failure that is not the duplicate column", () => {
    const path = databasePath();
    seedLegacyFile(path);
    // The columns are missing, so the migration runs — and fails for a reason
    // that is nobody's race.
    const restore = failMigration("database is locked (test)");
    try {
      expect(() => new ObserveStore({ path })).toThrow(/database is locked/);
    } finally {
      restore();
    }
    // The refusal is the whole outcome: the file keeps the schema it had.
    expect(tableColumns(path).map((column) => column.name)).not.toContain("direction");
  });
});

/**
 * The three fields `persist()` now carries, and what their absence means.
 *
 * They describe the row rather than the transport's message: which direction it
 * went, whether the bot was addressed, and whether this assistant is the one
 * that sent it. A caller that names none of them gets today's meaning — an
 * inbound message nobody addressed (`docs/m4-transcript-spec.md` §4.1).
 */
describe("transcript fields on persist", () => {
  it("stores the direction, the addressed flag, and the bot flag a caller names", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      expect(
        store.persist({
          ...fakeMessage({
            messageId: "om_out",
            chatId: "oc_team",
            content: "机器人答的这条",
            createTime: 2_000,
          }),
          direction: "out",
          senderIsBot: true,
        }),
      ).toBe("inserted");
      expect(
        store.persist({
          ...fakeMessage({
            messageId: "om_in",
            chatId: "oc_team",
            content: "点名机器人的这条",
            createTime: 3_000,
          }),
          direction: "in",
          addressed: true,
        }),
      ).toBe("inserted");

      const byId = new Map(store.recent("oc_team").map((record) => [record.messageId, record]));
      expect(byId.get("om_out")).toMatchObject({
        direction: "out",
        senderIsBot: true,
        // Outbound is never "addressed": the flag answers who the bot was asked
        // by, and the bot did not ask itself.
        addressed: false,
      });
      expect(byId.get("om_in")).toMatchObject({
        direction: "in",
        addressed: true,
        senderIsBot: false,
      });
    } finally {
      store.close();
    }
  });

  it("reads an absent field as today's meaning", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      // The shape every pre-M4 caller passes: a message, and nothing else.
      // Collected chatter was inbound and unaddressed, and that is what a row
      // with no field written means now.
      store.persist(
        fakeMessage({ messageId: "om_plain", chatId: "oc_team", content: "没有新字段的这条" }),
      );
      expect(store.recent("oc_team")[0]).toMatchObject({
        direction: "in",
        addressed: false,
        senderIsBot: false,
      });
    } finally {
      store.close();
    }
  });

  it("keeps its idempotence by message id when the fields are carried", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      const message = fakeMessage({
        messageId: "om_same",
        chatId: "oc_team",
        content: "同一条消息",
      });
      expect(store.persist({ ...message, direction: "out", senderIsBot: true })).toBe("inserted");
      expect(indexRowCount(path, "om_same")).toBe(1);

      // A redelivery — or a second report of the same delivery — is still one
      // row, still one index row, and the flags the first write carried are the
      // ones kept: a later report is not a rewrite.
      expect(store.persist({ ...message, direction: "in", addressed: true })).toBe("duplicate");
      expect(store.status()).toMatchObject({ total: 1, pending: 1 });
      expect(store.pending()).toHaveLength(1);
      expect(indexRowCount(path, "om_same")).toBe(1);
      expect(store.pending()[0]).toMatchObject({
        direction: "out",
        senderIsBot: true,
        addressed: false,
      });
    } finally {
      store.close();
    }
  });

  it("finds inbound and outbound rows alike", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      store.persist(
        fakeMessage({
          messageId: "om_in",
          chatId: "oc_team",
          content: "甲说方案灰度",
          createTime: 1_000,
        }),
      );
      store.persist({
        ...fakeMessage({
          messageId: "om_out",
          chatId: "oc_team",
          content: "乙答方案灰度",
          createTime: 2_000,
        }),
        direction: "out",
        senderIsBot: true,
      });

      // Both directions are in the index and the newest is answered first: a
      // transcript that cannot be searched is half a transcript (§4.1).
      expect(
        store.search("方案灰度", { chatId: "oc_team" }).map((record) => record.messageId),
      ).toEqual(["om_out", "om_in"]);
      // Three characters or more: the index is trigram, so a two-character
      // Chinese word matches nothing by construction (SPEC A9), and the point
      // here is direction, not the tokenizer.
      expect(store.search("甲说方案").map((record) => record.messageId)).toEqual(["om_in"]);
      expect(store.search("乙答方案").map((record) => record.messageId)).toEqual(["om_out"]);
      // And a row's own shape says which it was, without the reader inferring
      // it from the room.
      expect(store.search("乙答方案")[0]).toMatchObject({ direction: "out", senderIsBot: true });
    } finally {
      store.close();
    }
  });
});

/**
 * One room's last few messages, in the order a conversation reads.
 *
 * The newest rows the store holds for one room, selected newest-first and
 * returned oldest-first, so a caller can join them and hand them on as the
 * room's own history (`packages/lark-reactor/SPEC.md` §4.1, M3-B). The rows
 * are written through the store's own `persist()`, as above, and read back
 * through `recent()` alone: what SQLite returns for a `LIMIT` and an `ORDER BY`
 * is what a reader gets, so a passing case means the rows and their order are
 * real.
 */
describe("recent rows for one room", () => {
  /** Keep one message, naming the fields `recent()` scopes and orders on. */
  function keep(store: ObserveStore, messageId: string, chatId: string, createTime: number): void {
    expect(
      store.persist(
        fakeMessage({
          messageId,
          chatId,
          content: `内容 ${messageId}`,
          createTime,
        }),
      ),
    ).toBe("inserted");
  }

  it("selects the newest rows of one room, and returns them oldest first", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      // Arrival order deliberately differs from the platform's own: a fetched
      // message is collected whenever the refusal reaches this process, while
      // the order of the conversation is the time the platform put on it.
      keep(store, "om_a4", "oc_team", 3_000);
      keep(store, "om_b1", "oc_other", 1_500);
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_b3", "oc_other", 3_500);
      keep(store, "om_a3", "oc_team", 3_000);
      keep(store, "om_b2", "oc_other", 2_500);
      keep(store, "om_a2", "oc_team", 2_000);

      // One room's rows only: the other room's interleaved messages are not in
      // the answer, and each room reads in its own order.
      expect(store.recent("oc_team").map((row) => row.messageId)).toEqual([
        "om_a1",
        "om_a2",
        "om_a3",
        "om_a4",
      ]);
      expect(store.recent("oc_other").map((row) => row.messageId)).toEqual([
        "om_b1",
        "om_b2",
        "om_b3",
      ]);

      // A budget takes the NEWEST rows and still returns them oldest first, so
      // a caller joins them in reading order. `om_a3` and `om_a4` share a time
      // and are ordered by message id: `om_a4` arrived first, and arrival order
      // is not what orders a conversation.
      expect(store.recent("oc_team", { limit: 2 }).map((row) => row.messageId)).toEqual([
        "om_a3",
        "om_a4",
      ]);

      // A row comes back as stored: no new fields, no reshaping.
      const first = store.recent("oc_team")[0]!;
      expect(Object.keys(first).sort()).toEqual(Object.keys(store.pending()[0]!).sort());
      expect(first).toMatchObject({
        messageId: "om_a1",
        chatId: "oc_team",
        createTime: 1_000,
        content: "内容 om_a1",
        processedAt: null,
      });
    } finally {
      store.close();
    }
  });

  it("answers nothing, and throws nothing, for a room that never said anything", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);

      // A room nothing was ever collected from, and an id that names no room at
      // all. Neither is an error, and an empty id matches nothing rather than
      // every row.
      expect(store.recent("oc_nowhere")).toEqual([]);
      expect(store.recent("")).toEqual([]);
      // And the room that did speak is still readable: the two misses above are
      // misses, not an empty store.
      expect(store.recent("oc_team").map((row) => row.messageId)).toEqual(["om_a1"]);
    } finally {
      store.close();
    }
  });

  it("takes a lower bound, and reads a non-finite one as no bound at all", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_a3", "oc_team", 3_000);

      // Absent is no lower bound at all — the three rows above are the whole
      // room — and a bound leaves the rows from it onward.
      expect(store.recent("oc_team").map((row) => row.messageId)).toEqual([
        "om_a1",
        "om_a2",
        "om_a3",
      ]);
      expect(store.recent("oc_team", { sinceMs: 1_500 }).map((row) => row.messageId)).toEqual([
        "om_a2",
        "om_a3",
      ]);

      // A bound that is not a number cannot be honoured, and reading it as
      // "before everything" would empty the window instead of widening it: both
      // of these read as no bound.
      expect(store.recent("oc_team", { sinceMs: Number.NaN }).map((row) => row.messageId)).toEqual([
        "om_a1",
        "om_a2",
        "om_a3",
      ]);
      expect(
        store.recent("oc_team", { sinceMs: Number.POSITIVE_INFINITY }).map((row) => row.messageId),
      ).toEqual(["om_a1", "om_a2", "om_a3"]);
    } finally {
      store.close();
    }
  });

  it("answers no rows for a budget it cannot honour", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);

      // SQLite reads a negative LIMIT as "no limit" — the opposite of what was
      // asked — so a budget below one is answered with no rows rather than
      // handed through, exactly as `pending()` and `search()` refuse one. A
      // non-finite budget names no number of rows, which is the same refusal.
      expect(store.recent("oc_team", { limit: 0 })).toEqual([]);
      expect(store.recent("oc_team", { limit: -1 })).toEqual([]);
      expect(store.recent("oc_team", { limit: Number.NaN })).toEqual([]);
      expect(store.recent("oc_team", { limit: Number.POSITIVE_INFINITY })).toEqual([]);

      // A budget bounds one read, not the file.
      expect(store.recent("oc_team")).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("answers the newest fifty rows when no budget is named", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      // Fifty-five stored, so the default is visible in the answer: the newest
      // fifty, which is every row but the five oldest.
      for (let index = 0; index < 55; index += 1) {
        keep(store, `om_n${String(index).padStart(2, "0")}`, "oc_team", 1_000 + index);
      }

      const rows = store.recent("oc_team");
      expect(rows).toHaveLength(50);
      expect(rows[0]!.messageId).toBe("om_n05");
      expect(rows.at(-1)!.messageId).toBe("om_n54");
      // Oldest first throughout, with no gap and nothing out of order.
      expect(rows.map((row) => row.createTime)).toEqual(
        Array.from({ length: 50 }, (_, index) => 1_005 + index),
      );
    } finally {
      store.close();
    }
  });

  it("walks the room index for the read, on a file that predates the index", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_b1", "oc_other", 3_000);
    } finally {
      store.close();
    }

    // A file from before this index existed is a file holding these rows and no
    // `observed_room`. Stripping it is exactly that state, and it is what a
    // deployment upgrading into this change opens. `IF EXISTS` because the row
    // that writes the index is the one under test: with it gone from the schema
    // there is nothing to strip, and the assertions below are what must say so.
    const { DatabaseSync } = sqliteDriver();
    const legacy = new DatabaseSync(path);
    legacy.exec("DROP INDEX IF EXISTS observed_room");
    expect(indexNames(legacy)).not.toContain("observed_room");
    legacy.close();

    // The reopen is watched for the statement `recent()` runs, so the plan
    // below is asked of the store's own SQL rather than of a copy of it.
    const prepared: string[] = [];
    const originalPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (this: RawDatabase, sql: string) {
      prepared.push(sql);
      return originalPrepare.call(this, sql);
    };
    let reopened: ObserveStore;
    try {
      reopened = new ObserveStore({ path });
    } finally {
      DatabaseSync.prototype.prepare = originalPrepare;
    }

    try {
      // The rows outlived the index being taken off the file, and one open put
      // it back: an index added here reaches the stores already written.
      expect(reopened.recent("oc_team").map((row) => row.messageId)).toEqual(["om_a1", "om_a2"]);
      const after = new DatabaseSync(path);
      try {
        expect(indexNames(after)).toContain("observed_room");
      } finally {
        after.close();
      }

      // The statement `recent()` runs, picked out of the prepared set by the
      // read that is its own: one room's newest rows under a budget, newest
      // first. Asked of that text because a copy kept here pins the copy.
      const roomRead = prepared.find((sql) =>
        sql.includes("ORDER BY create_time DESC, message_id DESC LIMIT ?"),
      );
      expect(roomRead).toBeDefined();

      // Planned against the room's own index, seeked by the room the caller
      // named. `observed_pending` leads with `processed_at`, a column this
      // statement never constrains, so a plan naming it would be this read
      // walking every row in the file — which is the finding this case pins.
      const plan = queryPlan(path, roomRead!, ["oc_team", null, null, 50]);
      expect(plan.map((line) => line.detail)).toContain(
        "SEARCH observed USING INDEX observed_room (chat_id=?)",
      );
      expect(plan.filter((line) => line.detail.includes("observed_pending"))).toEqual([]);

      // No part of it scans the store: `SCAN observed` would be the whole file
      // read to answer one room's tail, however large the file has grown.
      expect(plan.filter((line) => /^SCAN observed\b/.test(line.detail))).toEqual([]);

      // The one sort left belongs to the outer statement (parent 0), which
      // re-orders what the inner `LIMIT` already cut to the budget — at most
      // fifty rows. A sort under the subquery would be the room read sorting
      // the rows it had to walk for first.
      expect(
        plan
          .filter((line) => line.detail.includes("TEMP B-TREE"))
          .every((line) => line.parent === 0),
      ).toBe(true);
    } finally {
      reopened.close();
    }
  });

  it("is a read-only observer: the pending queue and its marks are untouched", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_b1", "oc_other", 3_000);
      expect(store.markProcessed(["om_a1"], "batch_1")).toBe(1);
      const queue = store.pending();
      const counters = store.status();
      expect(queue.map((row) => row.messageId)).toEqual(["om_a2", "om_b1"]);

      expect(store.recent("oc_team")).toHaveLength(2);
      expect(store.recent("oc_other")).toHaveLength(1);

      // Nothing a reader does takes a row out of the memory pass's queue, and
      // nothing it does rewrites whose batch took one. Reading is not
      // processing: the reactor observes this store and never consumes it.
      expect(store.pending()).toEqual(queue);
      expect(store.status()).toEqual(counters);
      expect(store.search("内容 om_a1")[0]).toMatchObject({ batchId: "batch_1" });
    } finally {
      store.close();
    }
  });

  it("still reads a row a memory pass has already taken", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      expect(store.markProcessed(["om_a1"], "batch_1")).toBe(1);

      // `pending()` is one consumer's queue; a room's recent rows are the
      // room's, taken or not. A reader that went blind to what another pass had
      // already mined would lose the beginning of every conversation it is
      // supposed to have in hand.
      expect(store.recent("oc_team").map((row) => row.messageId)).toEqual(["om_a1", "om_a2"]);
      expect(store.recent("oc_team").map((row) => row.batchId)).toEqual(["batch_1", null]);
    } finally {
      store.close();
    }
  });

  it("leaves the excluded ids out of the newest rows a budget keeps", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_a3", "oc_team", 3_000);
      keep(store, "om_a4", "oc_team", 4_000);

      // The exclusion is applied to the SELECTION, before the budget: the
      // newest two of what is left are `om_a2` and `om_a3`, not the newest two
      // of the room with `om_a4` struck out afterwards — which would answer one
      // row where the caller asked for two.
      expect(
        store.recent("oc_team", { limit: 2, exclude: ["om_a4"] }).map((row) => row.messageId),
      ).toEqual(["om_a2", "om_a3"]);
      // Excluding the newest alone reaches exactly one row further back…
      expect(
        store.recent("oc_team", { limit: 1, exclude: ["om_a4"] }).map((row) => row.messageId),
      ).toEqual(["om_a3"]);
      // …and excluding several of the newest still spends the whole budget
      // rather than widening the read past it.
      expect(
        store
          .recent("oc_team", { limit: 1, exclude: ["om_a4", "om_a3"] })
          .map((row) => row.messageId),
      ).toEqual(["om_a2"]);
      // A window with nothing left in it answers nothing.
      expect(
        store.recent("oc_team", { limit: 1, exclude: ["om_a1", "om_a2", "om_a3", "om_a4"] }),
      ).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("ignores excluded ids that are not in the room", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_b1", "oc_other", 3_000);

      // A room id really does leave the selection, which is what makes the
      // lines below about ids that do NOT belong to this room mean something.
      expect(store.recent("oc_team", { exclude: ["om_a1"] }).map((row) => row.messageId)).toEqual([
        "om_a2",
      ]);
      // Another room's message id names nothing this read could have returned,
      // so it removes nothing; the same goes for an id no row ever carried.
      expect(store.recent("oc_team", { exclude: ["om_b1"] }).map((row) => row.messageId)).toEqual([
        "om_a1",
        "om_a2",
      ]);
      expect(
        store.recent("oc_team", { exclude: ["om_never_stored"] }).map((row) => row.messageId),
      ).toEqual(["om_a1", "om_a2"]);
      // And the other room still reads its own rows: an exclusion is scoped to
      // the room being read, like every other part of the call.
      expect(store.recent("oc_other", { exclude: ["om_a2"] }).map((row) => row.messageId)).toEqual([
        "om_b1",
      ]);
    } finally {
      store.close();
    }
  });

  it("excludes nothing by default, and composes with the other options", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_a3", "oc_team", 3_000);

      // A caller that names no exclusion gets the whole room, exactly as it did
      // before the option existed — and an empty list is the same read.
      expect(store.recent("oc_team").map((row) => row.messageId)).toEqual([
        "om_a1",
        "om_a2",
        "om_a3",
      ]);
      expect(store.recent("oc_team", { exclude: [] }).map((row) => row.messageId)).toEqual([
        "om_a1",
        "om_a2",
        "om_a3",
      ]);
      // The options are one read: the bound and the budget decide what is a
      // candidate, and the exclusion is taken out of that.
      expect(
        store
          .recent("oc_team", { sinceMs: 2_000, limit: 2, exclude: ["om_a3"] })
          .map((row) => row.messageId),
      ).toEqual(["om_a2"]);
    } finally {
      store.close();
    }
  });
});

/**
 * Every row's processing marks, read raw through a second connection.
 *
 * `pending()` says which rows are still in the queue; the columns themselves say
 * what was written to them. A read-only case compares these before and after a
 * call, so a mark that call rewrote cannot hide behind a queue of the same
 * length.
 * @param path - the collection file.
 * @returns one entry per stored row, ordered by message id.
 */
function processingMarks(path: string): RawRow[] {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    return database
      .prepare("SELECT message_id, processed_at, batch_id FROM observed ORDER BY message_id")
      .all();
  } finally {
    database.close();
  }
}

/**
 * Take the kind off one stored row, through a second connection.
 *
 * The store's own writer cannot be asked for this: `persist()` is typed
 * `'p2p' | 'group'`, while the column is nullable and a caller reaching that
 * method from JavaScript can hand the runtime an empty kind. A row that named
 * none is therefore a state the file can really hold, and writing one raw is
 * how it is made without widening the store's own surface.
 * @param path - the collection file.
 * @param messageId - the row to strip of its kind.
 */
function blankChatType(path: string, messageId: string): void {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    database.prepare("UPDATE observed SET chat_type = NULL WHERE message_id = ?").run(messageId);
  } finally {
    database.close();
  }
}

/**
 * The rooms the store holds, as an aggregate rather than as rows.
 *
 * What a reporting pass needs before it reads any room: which rooms have rows,
 * when each last spoke, and how many rows it would be reading — never what was
 * said (`docs/m4b-reporting-spec.md` §4.2). The answer is an aggregate over the
 * store, so the rooms are seeded here through `persist()` and read back through
 * `rooms()` alone: nothing below counts for itself by opening the file.
 */
describe("rooms the store holds", () => {
  /** Keep one message, naming the fields the aggregate reads. */
  function keep(
    store: ObserveStore,
    messageId: string,
    chatId: string,
    createTime: number,
    chatType: NormalizedMessage["chatType"] = "group",
  ): void {
    expect(
      store.persist(
        fakeMessage({
          messageId,
          chatId,
          chatType,
          content: `内容 ${messageId}`,
          createTime,
        }),
      ),
    ).toBe("inserted");
  }

  it("lists the rooms newest activity first, with each room's own count and last time", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      // Arrival order deliberately crosses the rooms: what orders the answer is
      // the platform's own `create_time`, not the order the messages reached
      // this process.
      keep(store, "om_a3", "oc_team", 3_000);
      keep(store, "om_b1", "oc_other", 1_500);
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_d1", "oc_dm", 2_000, "p2p");
      keep(store, "om_b3", "oc_other", 3_500);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_b2", "oc_other", 2_500);

      // One entry per room, newest activity first, each carrying only that
      // room's own rows: the interleaved arrivals never merge into one room.
      expect(store.rooms()).toEqual([
        { chatId: "oc_other", chatType: "group", lastAt: 3_500, rows: 3 },
        { chatId: "oc_team", chatType: "group", lastAt: 3_000, rows: 3 },
        { chatId: "oc_dm", chatType: "p2p", lastAt: 2_000, rows: 1 },
      ]);
      // Both fields, as properties of the whole answer rather than of the one
      // room whose numbers happen to be first.
      expect(store.rooms().map((room) => room.lastAt)).toEqual([3_500, 3_000, 2_000]);
      expect(store.rooms().map((room) => room.rows)).toEqual([3, 3, 1]);
    } finally {
      store.close();
    }
  });

  it("names a room as its newest row carried it, and answers no null", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      // A room is named by the kind its NEWEST row carried, not by the newest
      // kind any of its rows carried: the row that decides when the room last
      // spoke is the row that describes it.
      keep(store, "om_a1", "oc_team", 1_000, "group");
      keep(store, "om_a2", "oc_team", 2_000, "p2p");
      // And the column is nullable, so a room whose newest row named no kind at
      // all answers the empty string rather than `null`: the field is declared
      // a string, and a caller that had to test for both would be reading a
      // shape the interface does not have.
      keep(store, "om_b1", "oc_blank", 3_000, "group");
      keep(store, "om_b2", "oc_blank", 4_000, "group");
      blankChatType(path, "om_b2");

      expect(store.rooms()).toEqual([
        { chatId: "oc_blank", chatType: "", lastAt: 4_000, rows: 2 },
        { chatId: "oc_team", chatType: "p2p", lastAt: 2_000, rows: 2 },
      ]);
    } finally {
      store.close();
    }
  });

  it("answers an aggregate only: four fields, and nothing the rooms said", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_b1", "oc_other", 3_000, "p2p");

      const answer = store.rooms();
      expect(answer).toHaveLength(2);
      // Exactly the four fields §4.2 declares — on every room, not just the
      // first: an answer that grew a message id, a sender, or a slice of
      // content would be the leak every other read here is scoped to prevent.
      const aggregateKeys = ["chatId", "chatType", "lastAt", "rows"];
      expect(answer.map((room) => Object.keys(room).sort())).toEqual([
        aggregateKeys,
        aggregateKeys,
      ]);
      // And the two fields a caller computes with are numbers rather than
      // whichever integer shape the driver reported.
      const newest = answer[0]!;
      expect([
        typeof newest.chatId,
        typeof newest.chatType,
        typeof newest.lastAt,
        typeof newest.rows,
      ]).toEqual(["string", "string", "number", "number"]);
      // Nothing a room said survives into the answer: no message id, no
      // content, no sender.
      const serialized = JSON.stringify(answer);
      expect(serialized).not.toContain("om_");
      expect(serialized).not.toContain("内容");
      expect(serialized).not.toContain("ou_");
    } finally {
      store.close();
    }
  });

  it("drops a room with nothing inside the lower bound, and counts only what is inside", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_a3", "oc_team", 3_000);
      keep(store, "om_q1", "oc_quiet", 500);

      // Absent is no lower bound at all: both rooms, each with all of its rows.
      expect(store.rooms()).toEqual([
        { chatId: "oc_team", chatType: "group", lastAt: 3_000, rows: 3 },
        { chatId: "oc_quiet", chatType: "group", lastAt: 500, rows: 1 },
      ]);
      // The bound is inclusive, as it is on `recent()`: a row exactly at it is
      // inside the window, and the count drops to what is left.
      expect(store.rooms({ sinceMs: 2_000 })).toEqual([
        { chatId: "oc_team", chatType: "group", lastAt: 3_000, rows: 2 },
      ]);
      // A room with rows but none inside the bound is not a room with zero
      // rows: it is absent from the answer, and nothing in the answer says it
      // exists at all.
      const bound = store.rooms({ sinceMs: 1_000 });
      expect(bound).toEqual([{ chatId: "oc_team", chatType: "group", lastAt: 3_000, rows: 3 }]);
      expect(bound.some((room) => room.chatId === "oc_quiet")).toBe(false);
      // A bound past every stored row leaves nothing, rather than one empty
      // entry per room.
      expect(store.rooms({ sinceMs: 4_000 })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("reads a bound that is not a number as no lower bound at all", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_q1", "oc_quiet", 500);
      const unbounded = store.rooms();

      // A bound that cannot be honoured widens to no bound instead of narrowing
      // to none — "before everything" is not what a caller asking without a
      // usable number meant, exactly as `recent()` reads one.
      expect(unbounded).toHaveLength(2);
      expect(store.rooms({ sinceMs: Number.NaN })).toEqual(unbounded);
      expect(store.rooms({ sinceMs: Number.POSITIVE_INFINITY })).toEqual(unbounded);
      expect(store.rooms({ sinceMs: Number.NEGATIVE_INFINITY })).toEqual(unbounded);
    } finally {
      store.close();
    }
  });

  it("keeps the newest rooms a budget names, and two hundred when none is", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      // Enough rooms that the default budget is visible as the answer's own
      // length rather than as a number in a comment. Each room last spoke at
      // its own millisecond, so "newest activity first" is a total order here.
      const total = 205;
      for (let index = 0; index < total; index += 1) {
        const suffix = String(index).padStart(3, "0");
        keep(store, `om_r${suffix}`, `oc_room_${suffix}`, 1_000 + index);
      }

      // A budget names that many rooms, and the newest ones: the room that last
      // spoke earliest of all is the one a budget of two leaves out.
      expect(store.rooms({ limit: 2 }).map((room) => room.chatId)).toEqual([
        "oc_room_204",
        "oc_room_203",
      ]);
      // A fractional budget is cut down the way the store's own row budget cuts
      // one, rather than handed to SQLite to refuse.
      expect(store.rooms({ limit: 2.5 }).map((room) => room.chatId)).toEqual([
        "oc_room_204",
        "oc_room_203",
      ]);

      // Absent is this read's own default: two hundred rooms, more than
      // `recent()`'s fifty because a pass lists the rooms before it reads any
      // of them.
      const rooms = store.rooms();
      expect(rooms).toHaveLength(200);
      expect(rooms[0]!.chatId).toBe("oc_room_204");
      expect(rooms.at(-1)!.chatId).toBe("oc_room_005");
      expect(rooms.map((room) => room.lastAt)).toEqual(
        Array.from({ length: 200 }, (_, index) => 1_000 + 204 - index),
      );
      // The five rooms that last spoke earliest are the ones the budget left
      // out — left out entirely, not answered with a zero count.
      const kept = new Set(rooms.map((room) => room.chatId));
      for (let index = 0; index < 5; index += 1) {
        expect(kept.has(`oc_room_${String(index).padStart(3, "0")}`)).toBe(false);
      }
    } finally {
      store.close();
    }
  });

  it("answers no rooms for a budget it cannot honour", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_b1", "oc_other", 2_000);

      // SQLite reads a negative LIMIT as "no limit" — the opposite of what was
      // asked — so a budget below one is answered with no rooms rather than
      // handed through, exactly as `pending()`, `search()`, and `recent()`
      // refuse one. A non-finite budget names no number of rooms, which is the
      // same refusal.
      expect(store.rooms({ limit: 0 })).toEqual([]);
      expect(store.rooms({ limit: -1 })).toEqual([]);
      expect(store.rooms({ limit: Number.NaN })).toEqual([]);
      expect(store.rooms({ limit: Number.POSITIVE_INFINITY })).toEqual([]);

      // A budget bounds one read, not the file.
      expect(store.rooms()).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("answers nothing, and throws nothing, for a store that has collected nothing", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      // No rows at all: no rooms. Not an error, and not one entry per room the
      // store has never heard of — the answer is the empty list, the shape
      // every other answer here has.
      expect(store.rooms()).toEqual([]);
      expect(store.rooms({ limit: 5 })).toEqual([]);
      expect(store.rooms({ sinceMs: 1_000 })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("orders rooms that last spoke at the same moment by their id", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      // Two rooms can last speak in the same millisecond, and "newest activity
      // first" alone leaves their order to whatever SQLite happens to do. The
      // tie is broken by `chat_id`, so the answer is a total order and reading
      // it twice answers the same list.
      keep(store, "om_b1", "oc_b", 5_000);
      keep(store, "om_a1", "oc_a", 5_000);
      keep(store, "om_c1", "oc_c", 4_000);

      expect(store.rooms().map((room) => room.chatId)).toEqual(["oc_a", "oc_b", "oc_c"]);
      expect(store.rooms().map((room) => room.chatId)).toEqual(["oc_a", "oc_b", "oc_c"]);
    } finally {
      store.close();
    }
  });

  it("is a read-only observer: the pending queue and its marks are untouched", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      keep(store, "om_a1", "oc_team", 1_000);
      keep(store, "om_a2", "oc_team", 2_000);
      keep(store, "om_b1", "oc_other", 3_000);
      expect(store.markProcessed(["om_a1"], "batch_1")).toBe(1);
      const queue = store.pending();
      const counters = store.status();
      const marks = processingMarks(path);
      expect(queue.map((row) => row.messageId)).toEqual(["om_a2", "om_b1"]);

      expect(store.rooms()).toHaveLength(2);
      expect(store.rooms({ sinceMs: 1_500, limit: 5 })).toHaveLength(2);

      // A room's rows are the room's, taken or not: the count is every stored
      // row, which is what makes this the aggregate over the same file
      // `recent()` reads one room of.
      expect(store.rooms()).toContainEqual({
        chatId: "oc_team",
        chatType: "group",
        lastAt: 2_000,
        rows: 2,
      });

      // Nothing a reader does takes a row out of the memory pass's queue,
      // rewrites whose batch took one, or moves a `processed_at`: listing rooms
      // is a read, not a pass over the queue.
      expect(store.pending()).toEqual(queue);
      expect(store.status()).toEqual(counters);
      expect(processingMarks(path)).toEqual(marks);
    } finally {
      store.close();
    }
  });
});

describe("reject path", () => {
  it("stores a message the transport refused for a missing mention", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const fetched: string[] = [];
      const fetchedMessages: NormalizedMessage[] = [];
      harness.fake.port.fetchMessage = async (messageId) => {
        fetched.push(messageId);
        const message = fetchedMessage({
          messageId,
          senderId: "ou_sender_1",
          senderName: "Alice",
          senderType: "user",
          content: "这句话没有 @ 机器人",
        });
        fetchedMessages.push(message);
        return message;
      };
      harness.fake.emitReject(rejection("no_mention", { messageId: "om_quiet" }));
      await vi.waitFor(() => {
        expect(rows(path)).toHaveLength(1);
      });

      const record = rows(path)[0]!;
      expect(record.messageId).toBe("om_quiet");
      // The fetched copy names no room at all — the SDK reads it off a response
      // that has no `chat_id` and fills the field with `''`. A row under
      // `oc_chat_1` therefore cannot have taken its room from the message: it
      // came from the refusal, where the allowlist had already read it. Stored
      // as fetched, this row would belong to no room.
      expect(fetchedMessages[0]!.chatId).toBe("");
      expect(record.chatId).toBe("oc_chat_1");
      expect(record.content).toBe("这句话没有 @ 机器人");
      expect(record.processedAt).toBeNull();
      expect(fetched).toEqual(["om_quiet"]);

      // The transport reports the same refusal again rather than pretending it
      // was delivered once: still one row, still one message.
      harness.fake.emitReject(rejection("no_mention", { messageId: "om_quiet" }));
      await settle();
      expect(rows(path)).toHaveLength(1);

      // Collecting is not answering. No turn was started, the room heard
      // nothing, and nobody learned that this message was kept.
      expect(harness.agents.created).toHaveLength(0);
      expect(harness.fake.sent).toHaveLength(0);
      expect(harness.fake.cots).toHaveLength(0);
    } finally {
      await harness.dispose();
    }
  });

  it("collects only the chats the deployment listed", async () => {
    const path = databasePath();
    const harness = await mountChannel({
      observe: { enabled: true, dbPath: path, chats: ["oc_allowed"] },
    });
    try {
      const fetched: string[] = [];
      harness.fake.port.fetchMessage = async (messageId) => {
        fetched.push(messageId);
        // The fetch cannot name a room either, so both halves of this case —
        // the allowlist gate and the stored row — are reading `oc_allowed` off
        // the refusal.
        return fetchedMessage({ messageId, content: "收集这一条" });
      };
      harness.fake.emitReject(
        rejection("no_mention", { messageId: "om_other", chatId: "oc_other" }),
      );
      harness.fake.emitReject(
        rejection("no_mention", { messageId: "om_allowed", chatId: "oc_allowed" }),
      );
      await vi.waitFor(() => {
        expect(rows(path).map((row) => row.messageId)).toEqual(["om_allowed"]);
      });
      expect(rows(path)[0]!.chatId).toBe("oc_allowed");
      // The gate sits where the room is already known: an unlisted chat costs
      // no remote read at all.
      expect(fetched).toEqual(["om_allowed"]);
    } finally {
      await harness.dispose();
    }
  });

  it("collects nothing when the port cannot fetch a message at all", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const mark = harness.logs.length;
      // A fake port, or an older channel implementation, need not offer the
      // fetch. The refusal is then exactly as unobservable as it was upstream.
      expect(() =>
        harness.fake.emitReject(rejection("no_mention", { messageId: "om_no_fetch" })),
      ).not.toThrow();
      await settle();
      expect(rows(path)).toHaveLength(0);
      // The line the refusal already wrote, plus exactly one from the
      // observe path — and nothing louder than debug for either.
      expect(debugOnlyCount(mark, harness.logs)).toBe(2);
    } finally {
      await harness.dispose();
    }
  });

  it("collects nothing when the fetch fails", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const mark = harness.logs.length;
      harness.fake.port.fetchMessage = async () => {
        throw new Error("im.v1.message.get failed (fake)");
      };
      expect(() =>
        harness.fake.emitReject(rejection("no_mention", { messageId: "om_fetch_threw" })),
      ).not.toThrow();
      await settle();
      expect(rows(path)).toHaveLength(0);
      // The line the refusal already wrote, plus exactly one from the
      // observe path — and nothing louder than debug for either.
      expect(debugOnlyCount(mark, harness.logs)).toBe(2);
    } finally {
      await harness.dispose();
    }
  });

  it("collects nothing when the fetch finds no message", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const mark = harness.logs.length;
      harness.fake.port.fetchMessage = async () => undefined;
      expect(() =>
        harness.fake.emitReject(rejection("no_mention", { messageId: "om_fetch_empty" })),
      ).not.toThrow();
      await settle();
      expect(rows(path)).toHaveLength(0);
      // The line the refusal already wrote, plus exactly one from the
      // observe path — and nothing louder than debug for either.
      expect(debugOnlyCount(mark, harness.logs)).toBe(2);
    } finally {
      await harness.dispose();
    }
  });
});

/**
 * The store as a sibling plugin in this process reads it.
 *
 * The service is the whole of what a memory pass gets: it exists on the
 * deployments that collect and on no others, and each of its calls answers what
 * the store answers. These cases drive a real refusal through the fake
 * transport and read the row back through the provided service, so what they
 * prove is that a consumer sees the messages a room actually sent — not that
 * the code reads as if it would.
 */
describe("larkObserve service", () => {
  it("reads the collected rows through the service, and marks them processed", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      // Typed the way a consumer types it: the interface from the package root,
      // asserted onto the untyped service name.
      const service = harness.ctx.get("larkObserve") as LarkObserve | undefined;
      expect(service).toBeDefined();
      // The calls a consumer reads and nothing else: the store itself — with
      // `persist` and `close` on it — is not what was handed over. `recent` is
      // the fifth, the one a reactor reads a room's last few messages through,
      // `rooms` the sixth (the aggregate a reporting pass lists rooms from), and
      // `around` the seventh — the anchor read a transcript tool uses to see the
      // message it answers inside its own conversation (M5 §4.5).
      expect(Object.keys(service!).sort()).toEqual([
        "around",
        "markProcessed",
        "pending",
        "recent",
        "rooms",
        "search",
        "status",
      ]);

      harness.fake.port.fetchMessage = async (messageId) =>
        fetchedMessage({
          messageId,
          content: "服务里能读到的这条",
        });
      harness.fake.emitReject(rejection("no_mention", { messageId: "om_service" }));
      // The row the rejection just wrote, read through the service rather than
      // through a second connection to the file.
      await vi.waitFor(() => {
        expect(service!.pending()).toHaveLength(1);
      });
      expect(service!.pending()[0]).toMatchObject({
        messageId: "om_service",
        // The fetch names no room; the row carries the one the refusal did.
        chatId: "oc_chat_1",
        content: "服务里能读到的这条",
        processedAt: null,
      });
      expect(service!.status()).toMatchObject({ total: 1, pending: 1 });
      // The room is named, because the exposed read cannot be made without one
      // (M4-A9, §4.7): a sibling plugin reads one room, never the file.
      expect(
        service!.search("服务里能", { chatId: "oc_chat_1" }).map((row) => row.messageId),
      ).toEqual(["om_service"]);

      // Processing through the service is the store's own processing, with the
      // store's own semantics: the row leaves the queue and stays findable with
      // the batch that took it.
      expect(service!.markProcessed(["om_service"], "batch_service")).toBe(1);
      expect(service!.pending()).toEqual([]);
      expect(service!.status()).toMatchObject({ total: 1, pending: 0 });
      const processed = service!.search("服务里能", { chatId: "oc_chat_1" });
      expect(processed).toHaveLength(1);
      expect(processed[0]!.batchId).toBe("batch_service");
      expect(processed[0]!.processedAt).not.toBeNull();
    } finally {
      await harness.dispose();
    }
    // The service is the fiber's, like the store it reads: disposed with the
    // channel, so nothing is left holding a closed file.
    expect(harness.ctx.get("larkObserve")).toBeUndefined();
  });

  it("reads one room's recent rows through the service", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const service = harness.ctx.get("larkObserve") as LarkObserve | undefined;
      expect(service).toBeDefined();

      harness.fake.port.fetchMessage = async (messageId) =>
        fetchedMessage({
          messageId,
          content: `服务里能读到的 ${messageId}`,
          createTime: messageId === "om_recent_1" ? 1_000 : 2_000,
        });
      harness.fake.emitReject(
        rejection("no_mention", { messageId: "om_recent_1", chatId: "oc_room_a" }),
      );
      harness.fake.emitReject(
        rejection("no_mention", { messageId: "om_recent_2", chatId: "oc_room_a" }),
      );
      harness.fake.emitReject(
        rejection("no_mention", { messageId: "om_recent_3", chatId: "oc_room_b" }),
      );
      await vi.waitFor(() => {
        expect(service!.status().total).toBe(3);
      });

      // Scoped to the room the refusal named and returned oldest first, exactly
      // as a reader of the file gets it — through the door a sibling plugin has.
      expect(service!.recent("oc_room_a").map((row) => row.messageId)).toEqual([
        "om_recent_1",
        "om_recent_2",
      ]);
      expect(service!.recent("oc_room_b").map((row) => row.messageId)).toEqual(["om_recent_3"]);
      expect(service!.recent("oc_room_a", { limit: 1 }).map((row) => row.messageId)).toEqual([
        "om_recent_2",
      ]);
      expect(service!.recent("oc_nowhere")).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it("lists the rooms the store holds through the service", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const service = harness.ctx.get("larkObserve") as LarkObserve | undefined;
      expect(service).toBeDefined();

      harness.fake.port.fetchMessage = async (messageId) =>
        fetchedMessage({
          messageId,
          content: `服务里能读到的 ${messageId}`,
          createTime: messageId === "om_rooms_2" ? 2_000 : 1_000,
        });
      harness.fake.emitReject(
        rejection("no_mention", { messageId: "om_rooms_1", chatId: "oc_service_a" }),
      );
      harness.fake.emitReject(
        rejection("no_mention", { messageId: "om_rooms_2", chatId: "oc_service_b" }),
      );
      await vi.waitFor(() => {
        expect(service!.status().total).toBe(2);
      });

      // The aggregate a sibling plugin lists rooms from, read through the door
      // it already has rather than by opening the file: newest activity first,
      // with the room's kind and its own count.
      expect(service!.rooms()).toEqual([
        { chatId: "oc_service_b", chatType: "group", lastAt: 2_000, rows: 1 },
        { chatId: "oc_service_a", chatType: "group", lastAt: 1_000, rows: 1 },
      ]);
      // The two options the store's read takes, answered the same way through
      // the service: a budget keeps the newest rooms, a bound drops the rooms
      // that said nothing inside it.
      expect(service!.rooms({ limit: 1 }).map((room) => room.chatId)).toEqual(["oc_service_b"]);
      expect(service!.rooms({ sinceMs: 1_500 }).map((room) => room.chatId)).toEqual([
        "oc_service_b",
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("provides no service while collection is off", async () => {
    const path = databasePath();
    // Collection off with a path named anyway: this deployment has somewhere to
    // write and still writes nothing. No store, so nothing on the context —
    // which is how a consumer tells "not collecting" from "no traffic yet".
    const harness = await mountChannel({ observe: { enabled: false, dbPath: path } });
    try {
      expect(harness.ctx.get("larkObserve")).toBeUndefined();
      expect(existsSync(path)).toBe(false);
    } finally {
      await harness.dispose();
    }
  });

  it("provides the service when only the settings document turns collection on", async () => {
    const path = databasePath();
    // The entry config says nothing about collection, so the store — and with
    // it the service — can only come from the document read during bootstrap.
    const store = createFakeSettings({ observe: { enabled: true, dbPath: path } });
    const harness = await mountChannel({}, { settings: store.settings });
    try {
      await vi.waitFor(() => {
        expect(harness.ctx.get("larkObserve")).toBeDefined();
      });
      const service = harness.ctx.get("larkObserve") as LarkObserve | undefined;
      expect(existsSync(path)).toBe(true);

      harness.fake.port.fetchMessage = async (messageId) =>
        fetchedMessage({
          messageId,
          content: "设置里打开的收集",
        });
      harness.fake.emitReject(rejection("no_mention", { messageId: "om_settings_service" }));
      await vi.waitFor(() => {
        expect(service!.pending().map((row) => row.messageId)).toEqual(["om_settings_service"]);
      });
    } finally {
      await harness.dispose();
    }
  });

  it("refuses an unscoped read, and answers only the room it names", async () => {
    const path = databasePath();
    // Two rooms, seeded into the very file this deployment opens. The service
    // has no write path — a sibling plugin only ever reads — so the fixture
    // goes through the store's own writer.
    const seed = new ObserveStore({ path });
    try {
      expect(
        seed.persist(
          fakeMessage({
            messageId: "om_room_a",
            chatId: "oc_room_a",
            content: "甲群的灰度方案",
          }),
        ),
      ).toBe("inserted");
      expect(
        seed.persist(
          fakeMessage({
            messageId: "om_room_b",
            chatId: "oc_room_b",
            content: "乙群的灰度方案",
          }),
        ),
      ).toBe("inserted");
    } finally {
      seed.close();
    }

    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const service = harness.ctx.get("larkObserve") as LarkObserve | undefined;
      expect(service).toBeDefined();

      // The room is part of the call rather than an option a caller may forget:
      // an unscoped read over every room the bot sits in is the bug §4.7
      // removes, so it is not a call this service offers…
      // @ts-expect-error — `search(query)` with no room is not on the surface
      expect(() => service!.search("灰度方案")).toThrow(/chat|room/i);
      // …and a caller that reaches it from JavaScript anyway is refused rather
      // than handed both rooms.
      expect(() => (service!.search as (query: string) => unknown)("灰度方案")).toThrow(
        /chat|room/i,
      );

      // One room at a time, and only that room: neither read can answer with
      // the other's rows however the query is phrased.
      expect(
        service!.search("灰度方案", { chatId: "oc_room_a" }).map((row) => row.messageId),
      ).toEqual(["om_room_a"]);
      expect(
        service!.search("灰度方案", { chatId: "oc_room_b" }).map((row) => row.messageId),
      ).toEqual(["om_room_b"]);
      expect(service!.recent("oc_room_a").map((row) => row.messageId)).toEqual(["om_room_a"]);
      expect(service!.recent("oc_room_b").map((row) => row.messageId)).toEqual(["om_room_b"]);
      expect(service!.recent("oc_room_a").every((row) => row.chatId === "oc_room_a")).toBe(true);
      // A room the store never heard of answers nothing rather than everything.
      expect(service!.recent("oc_nowhere")).toEqual([]);
      expect(service!.search("灰度方案", { chatId: "oc_nowhere" })).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it("provides no service when the store could not be opened", async () => {
    // Collection on with nowhere to write. `bootstrap` reports it and installs
    // nothing; a service here would hand a consumer an empty queue that reads
    // like a room nobody spoke in.
    const store = createFakeSettings({ observe: { enabled: true, dbPath: "" } });
    const harness = await mountChannel({}, { settings: store.settings });
    try {
      await vi.waitFor(() => {
        expect(harness.notices.some((line) => line.includes("not installing"))).toBe(true);
      });
      expect(harness.ctx.get("larkObserve")).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });
});

describe("startup interlocks", () => {
  it("collects nothing unless a deployment turns it on", () => {
    // Always-on collection would be a silent change to every existing
    // deployment, so the resolved default is the whole of A1.
    expect(resolveConfig({}).observe).toMatchObject({
      enabled: false,
      chats: [],
      dbPath: "",
      maxContentChars: 4000,
    });
  });

  it("refuses to start when silent collection has nowhere to write", async () => {
    // Enabled with no path is a misconfiguration, not a runtime condition:
    // refusing to install is what keeps it from looking like a deployment that
    // simply collects nothing.
    expect(await mountFailure({ observe: { enabled: true, dbPath: "" } })).toContain("dbPath");
  });

  it("refuses an entry-config path problem the settings document could have answered", async () => {
    // The settings document would complete the block with a path, but the entry
    // config is checked before that document is read and cannot see it. That is
    // fail-loud on purpose (A6): a row asking for collection while saying
    // nothing about where it goes is a mistake, not a value to fill in later.
    const path = databasePath();
    const store = createFakeSettings({ observe: { enabled: true, dbPath: path } });
    expect(
      await mountFailure({ observe: { enabled: true, dbPath: "" } }, { settings: store.settings }),
    ).toContain("dbPath");
    // And nothing exists at the path the settings named: `apply()` threw before
    // `bootstrap()` was called, so no store was ever opened — the refusal is
    // the whole outcome, not a store that came up beside it.
    expect(existsSync(path)).toBe(false);
  });

  it("refuses to serve another deployment role, naming both", async () => {
    const previous = process.env.DSH_ROLE;
    try {
      process.env.DSH_ROLE = "dev";
      // Both sides of the mismatch: a message naming one of them cannot say
      // which deployment and which process disagreed.
      const refusal = await mountFailure({ requireRole: "ops" });
      expect(refusal).toContain("ops");
      expect(refusal).toContain("dev");

      // And the matching role is served: an interlock that refuses everything
      // is not an interlock. Reaching the bridge is the proof.
      process.env.DSH_ROLE = "ops";
      const harness = await mountChannel({ requireRole: "ops" });
      await harness.dispose();
    } finally {
      if (previous === undefined) delete process.env.DSH_ROLE;
      else process.env.DSH_ROLE = previous;
    }
  });
});

/**
 * The same two interlocks, asked of the configuration that actually applies.
 *
 * A deployment may keep its whole `observe` block, or its role, in the settings
 * document rather than the entry config — that document is read after
 * `apply()` returned, so neither check can be decided from the entry config
 * alone. An entry-config row is what every other case here mounts; these mount
 * with nothing but the settings.
 */
describe("settings-only configuration", () => {
  it("collects when only the settings document turns collection on", async () => {
    const path = databasePath();
    // The entry config says nothing about collection. The store is built where
    // the settings-aware configuration is known, and it is built at all: a
    // deployment that asked for collection on the only surface it has must not
    // come up with no store, no rows, and no error to read.
    const store = createFakeSettings({ observe: { enabled: true, dbPath: path } });
    const harness = await mountChannel({}, { settings: store.settings });
    try {
      await vi.waitFor(() => {
        expect(harness.fake.state.subscriptions).toBe(INBOUND_SUBSCRIPTIONS);
      });
      expect(store.registered[0]!.ns).toBe("lark-channel");
      // The file the settings named is the file that was opened — and the row
      // below is read back through a second connection to that exact path.
      expect(existsSync(path)).toBe(true);

      harness.fake.port.fetchMessage = async (messageId) =>
        fetchedMessage({
          messageId,
          content: "设置里打开的收集",
        });
      harness.fake.emitReject(rejection("no_mention", { messageId: "om_settings" }));
      await vi.waitFor(() => {
        expect(rows(path)).toHaveLength(1);
      });

      const record = rows(path)[0]!;
      expect(record.messageId).toBe("om_settings");
      // Room and content both survived the same round trip as above: the fetch
      // names no room, so this one came from the refusal.
      expect(record.chatId).toBe("oc_chat_1");
      expect(record.content).toBe("设置里打开的收集");
    } finally {
      await harness.dispose();
    }
  });

  it("refuses a role only the settings document asks for, installing no bridge", async () => {
    const previous = process.env.DSH_ROLE;
    try {
      process.env.DSH_ROLE = "dev";
      const store = createFakeSettings({ requireRole: "ops" });
      const harness = await mountChannel({}, { settings: store.settings });
      try {
        // Fail closed means fail visibly: an error line and an operator line,
        // both naming the mismatch, are what keep a channel switched off on
        // purpose from reading as a bot nobody talks to.
        await vi.waitFor(() => {
          expect(
            harness.logs.some((line) => line.type === "error" && line.text.includes("requireRole")),
          ).toBe(true);
        });
        const refusal = harness.logs.find(
          (line) => line.type === "error" && line.text.includes("requireRole"),
        )!;
        expect(refusal.text).toContain("ops");
        expect(refusal.text).toContain("dev");
        expect(harness.notices.some((line) => line.includes("not installing"))).toBe(true);

        // And install nothing: no transport was constructed, nothing is
        // subscribed, answered, collected, or onboarded.
        expect(harness.portConfigs).toHaveLength(0);
        expect(harness.fake.state.connects).toBe(0);
        expect(harness.fake.state.subscriptions).toBe(0);
        expect(harness.fake.sent).toHaveLength(0);
      } finally {
        await harness.dispose();
      }
    } finally {
      if (previous === undefined) delete process.env.DSH_ROLE;
      else process.env.DSH_ROLE = previous;
    }
  });

  it("refuses a database path only the settings document asks for, installing no bridge", async () => {
    // Collection turned on in the settings document with nowhere to write. The
    // entry config carries no observe block at all, so `apply()` had nothing to
    // refuse and the refusal can only happen in `bootstrap()` — after a throw no
    // longer reaches the loader. It has to be reported, and it has to fail
    // closed: an error line and an operator notice are what keep a channel
    // switched off on purpose from reading as a bot nobody talks to.
    const store = createFakeSettings({ observe: { enabled: true, dbPath: "" } });
    const harness = await mountChannel({}, { settings: store.settings });
    try {
      await vi.waitFor(() => {
        expect(harness.notices.some((line) => line.includes("not installing"))).toBe(true);
      });
      const errors = harness.logs.filter((line) => line.type === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]!.text).toContain("dbPath");

      // And install nothing: no transport was constructed, nothing is
      // subscribed, answered, collected, or onboarded.
      expect(harness.portConfigs).toHaveLength(0);
      expect(harness.fake.state.connects).toBe(0);
      expect(harness.fake.state.subscriptions).toBe(0);
    } finally {
      await harness.dispose();
    }
  });

  it("serves a role only the settings document asks for", async () => {
    const previous = process.env.DSH_ROLE;
    try {
      process.env.DSH_ROLE = "ops";
      const store = createFakeSettings({ requireRole: "ops" });
      const harness = await mountChannel({}, { settings: store.settings });
      try {
        // An interlock that refuses everything is not an interlock: a matching
        // stored role reaches the transport.
        await vi.waitFor(() => {
          expect(harness.fake.state.subscriptions).toBe(INBOUND_SUBSCRIPTIONS);
        });
        expect(harness.portConfigs).toHaveLength(1);
        expect(harness.fake.state.connects).toBe(1);
      } finally {
        await harness.dispose();
      }
    } finally {
      if (previous === undefined) delete process.env.DSH_ROLE;
      else process.env.DSH_ROLE = previous;
    }
  });
});

/**
 * The M5 capture columns of every row, read through a second connection.
 *
 * The store's own reads answer the memory pass and the room queries; nothing it
 * exposes today reports the queue state or the raw payload, and a test that
 * asked it to would be testing a reader that does not exist yet. The columns are
 * the contract, so the table is the honest place to read them.
 * @param path - the collection file.
 * @returns one entry per row, oldest first.
 */
function captureRows(
  path: string,
): { messageId: string; state: string | null; rawPayload: string | null }[] {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    return database
      .prepare("SELECT message_id, state, raw_payload FROM observed ORDER BY rowid")
      .all()
      .map((row) => ({
        messageId: String(row.message_id),
        state: row.state === null || row.state === undefined ? null : String(row.state),
        rawPayload:
          row.raw_payload === null || row.raw_payload === undefined
            ? null
            : String(row.raw_payload),
      }));
  } finally {
    database.close();
  }
}

/** The columns `docs/m5-ingest-queue-spec.md` §4.1 adds on top of the transcript. */
const CAPTURE_COLUMNS = [
  "raw_payload",
  "state",
  "attempts",
  "claimed_at",
  "claimed_by",
  "decided_at",
  "reply_kind",
  "reply_reason",
] as const;

describe("M5 capture columns", () => {
  it("keeps the platform JSON and queues only the messages that address the bot", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    const raw = '{"schema":"2.0","event":{"message":{"message_id":"om_addressed"}}}';
    try {
      expect(
        store.persist({
          ...fakeMessage({ messageId: "om_addressed", chatId: "oc_a", content: "看下这个" }),
          addressed: true,
          direction: "in",
          rawPayload: raw,
        }),
      ).toBe("inserted");
      expect(
        store.persist({
          ...fakeMessage({ messageId: "om_chatter", chatId: "oc_a", content: "闲聊" }),
          direction: "in",
        }),
      ).toBe("inserted");
      expect(
        store.persist({
          ...fakeMessage({ messageId: "om_delivery", chatId: "oc_a", content: "回答" }),
          direction: "out",
        }),
      ).toBe("inserted");
    } finally {
      store.close();
    }
    // Addressed inbound is the only shape that becomes work; chatter is
    // transcript, and a delivery never asks the bot anything (§4.4).
    expect(captureRows(path)).toEqual([
      { messageId: "om_addressed", state: "pending", rawPayload: raw },
      { messageId: "om_chatter", state: null, rawPayload: null },
      { messageId: "om_delivery", state: null, rawPayload: null },
    ]);
  });

  it("brings an older file forward and leaves its rows as transcript", () => {
    const path = databasePath();
    seedLegacyFile(path);
    expect(legacyColumnRows(path)).toHaveLength(2);
    // Two opens: the migration has to be idempotent, and the second one must not
    // duplicate, drop, or re-queue a row the first one brought forward.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = new ObserveStore({ path });
      store.close();
    }
    const columns = tableColumns(path);
    for (const name of CAPTURE_COLUMNS) expect(columns.map((entry) => entry.name)).toContain(name);
    expect(columns).toContainEqual({ name: "state", type: "TEXT", notnull: 0, dflt: null });
    expect(columns).toContainEqual({ name: "attempts", type: "INTEGER", notnull: 1, dflt: "0" });
    expect(captureRows(path)).toEqual([
      { messageId: "om_legacy_1", state: null, rawPayload: null },
      { messageId: "om_legacy_2", state: null, rawPayload: null },
    ]);
  });
});

describe("M5 raw retention", () => {
  it("drops only the payloads older than the cutoff, keeping the rows and the index", () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      expect(
        store.persist({
          ...fakeMessage({
            messageId: "om_old",
            chatId: "oc_a",
            content: "旧的灰度讨论",
            createTime: 1_000,
          }),
          direction: "in",
          rawPayload: '{"old":1}',
        }),
      ).toBe("inserted");
      expect(
        store.persist({
          ...fakeMessage({
            messageId: "om_new",
            chatId: "oc_a",
            content: "新的灰度讨论",
            createTime: 9_000,
          }),
          direction: "in",
          rawPayload: '{"new":1}',
        }),
      ).toBe("inserted");

      expect(store.pruneRawPayloadsBefore(5_000)).toBe(1);
      // The transcript is what a later read needs, and it is untouched: the row,
      // its text, and the trigram hit that finds it.
      expect(
        store
          .search("灰度讨论", { chatId: "oc_a" })
          .map((row) => row.messageId)
          .sort(),
      ).toEqual(["om_new", "om_old"]);
    } finally {
      store.close();
    }

    expect(captureRows(path)).toEqual([
      { messageId: "om_old", state: null, rawPayload: null },
      { messageId: "om_new", state: null, rawPayload: '{"new":1}' },
    ]);
  });
});

describe("M5 cursors on a file written before the continuation columns", () => {
  it("opens, keeps the stored cursor, and gains the two columns", () => {
    const path = databasePath();
    const { DatabaseSync } = sqliteDriver();
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec(`CREATE TABLE cursors (
        chat_id TEXT PRIMARY KEY,
        last_create_time INTEGER NOT NULL,
        last_message_id TEXT,
        updated_at INTEGER NOT NULL
      )`);
      legacy.exec(`INSERT INTO cursors VALUES ('oc_old', 1700000000000, 'om_old', 1700000000000)`);
    } finally {
      legacy.close();
    }

    // Opening is what used to fail: the first statement names the two columns
    // the old table does not have, and a store that cannot open stops the bridge.
    const store = new ObserveStore({ path });
    try {
      expect(store.cursor("oc_old")).toEqual({
        lastCreateTime: 1_700_000_000_000,
        lastMessageId: "om_old",
      });
    } finally {
      store.close();
    }

    const columns = (() => {
      const database = new DatabaseSync(path);
      try {
        return database
          .prepare("PRAGMA table_info(cursors)")
          .all()
          .map((row) => String(row.name));
      } finally {
        database.close();
      }
    })();
    expect(columns).toEqual(expect.arrayContaining(["page_token", "window_start"]));
  });
});
