/**
 * The audit store (SPEC §4.2 audit table, M3-E): one row per addressed turn,
 * owner-only file mode, WAL with a busy timeout, the refuse-to-open check that
 * keeps this plugin off the observe store's file, and the privacy contract —
 * identities, counts and sizes, never a character of what was said.
 */
import { statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { AuditStore } from "../src/index.ts";
import type { AuditEntry } from "../src/index.ts";
import {
  auditPath,
  cleanupTempDirs,
  holdWriteLock,
  pragmaValue,
  readAuditFile,
  seedDatabase,
} from "./harness.ts";

afterEach(async () => {
  await cleanupTempDirs();
});

/** One addressed turn, as the pre-step hook records it. */
function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    at: 1_756_000_000_000,
    sessionId: "lark-oc_team",
    chatId: "oc_team",
    messageId: "msg-1",
    outcome: "injected",
    rowsUsed: 3,
    chars: 128,
    ...overrides,
  };
}

describe("audit store", () => {
  it("records a turn and answers has/recent/status from the file", () => {
    const path = auditPath();
    const store = new AuditStore({ path });
    try {
      const first = entry({ messageId: "msg-1", at: 1000 });
      const second = entry({
        messageId: "msg-2",
        at: 2000,
        chatId: "oc_other",
        outcome: "empty",
        rowsUsed: 0,
        chars: 0,
      });
      store.record(first);
      store.record(second);

      // The dedupe key is the pair, not either half.
      expect(store.has("lark-oc_team", "msg-1")).toBe(true);
      expect(store.has("lark-oc_team", "msg-2")).toBe(true);
      expect(store.has("lark-oc_team", "msg-3")).toBe(false);
      expect(store.has("lark-oc_other", "msg-1")).toBe(false);

      const rows = store.recent();
      expect(rows.map((row) => row.messageId)).toEqual(["msg-2", "msg-1"]);
      // A row is the entry plus the table's identity — nothing else.
      expect(rows[0]).toEqual({ id: expect.any(Number), ...second });
      expect(store.recent(1).map((row) => row.messageId)).toEqual(["msg-2"]);
      // A budget the store cannot honour returns none, never everything.
      expect(store.recent(0)).toEqual([]);

      expect(store.status()).toEqual({
        rows: 2,
        lastAt: 2000,
        lastOutcome: "empty",
        lastChatId: "oc_other",
      });
    } finally {
      store.close();
    }
  });

  it("answers an empty table without inventing a row", () => {
    const store = new AuditStore({ path: auditPath() });
    try {
      expect(store.recent()).toEqual([]);
      expect(store.has("lark-oc_team", "msg-1")).toBe(false);
      expect(store.status()).toEqual({ rows: 0 });
    } finally {
      store.close();
    }
  });

  it("keeps one row per (session, message) however often the turn is recorded", () => {
    const path = auditPath();
    const store = new AuditStore({ path });
    try {
      store.record(entry({ messageId: "msg-1" }));
      // A second write for the same turn is ignored, not applied: the record of
      // what happened does not get rewritten by a later sighting of it.
      store.record(
        entry({ messageId: "msg-1", at: 9_999_999, outcome: "empty", rowsUsed: 0, chars: 0 }),
      );

      expect(store.recent()).toHaveLength(1);
      expect(store.recent()[0]?.outcome).toBe("injected");
      expect(store.recent()[0]?.at).toBe(1_756_000_000_000);
      expect(store.status().rows).toBe(1);
      expect(readAuditFile(path).rows).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("reuses a file a second boot opens, without double-writing", () => {
    const path = auditPath();
    const first = new AuditStore({ path });
    first.record(entry({ messageId: "msg-1" }));
    first.close();

    const second = new AuditStore({ path });
    try {
      expect(second.status().rows).toBe(1);
      // The row a previous process wrote is the row this process dedupes on.
      expect(second.has("lark-oc_team", "msg-1")).toBe(true);
      second.record(entry({ messageId: "msg-1" }));
      expect(second.status().rows).toBe(1);
    } finally {
      second.close();
    }
  });

  it("releases the file handle at close", () => {
    const path = auditPath();
    const store = new AuditStore({ path });
    store.record(entry());
    store.close();

    // A closed store is not a store: a later write fails loudly instead of
    // being accepted and dropped, and the rows a new store reads are the ones
    // that were actually committed.
    expect(() => store.record(entry({ messageId: "msg-2" }))).toThrow();
    const reopened = new AuditStore({ path });
    try {
      expect(reopened.recent().map((row) => row.messageId)).toEqual(["msg-1"]);
    } finally {
      reopened.close();
    }
  });

  it("keeps the audit file readable by its owner alone", () => {
    const path = auditPath();
    const store = new AuditStore({ path });
    try {
      store.record(entry());
      // A fresh SQLite file takes the umask's mode — 0644 under the usual 022,
      // readable by every account on the machine — so owner-only has to be set
      // explicitly. This runs as root, where the call is still the only reason
      // the mode is what the next line asserts.
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      store.close();
    }
  });

  it("runs the file in WAL", () => {
    const path = auditPath();
    const store = new AuditStore({ path });
    try {
      store.record(entry());
    } finally {
      store.close();
    }

    // `journal_mode` lives in the file, so a second connection can read it back.
    expect(pragmaValue(path, "PRAGMA journal_mode")).toMatchObject({ journal_mode: "wal" });
  });

  it("waits out a competing writer instead of losing the row", async () => {
    const path = auditPath();
    const store = new AuditStore({ path });
    const lock = holdWriteLock(path, 150);
    try {
      await lock.locked;
      // A busy timeout is a property of the store's own connection and cannot
      // be read back from another one, so the evidence is contention: while the
      // lock is held this insert has to wait. Without a timeout it is the write
      // SQLITE_BUSY costs — the audit row for a turn nobody could replay.
      expect(() => store.record(entry({ messageId: "msg-locked" }))).not.toThrow();
      await lock.released;
      expect(store.recent().map((row) => row.messageId)).toEqual(["msg-locked"]);
    } finally {
      await lock.stop();
      store.close();
    }
  });

  it("refuses a path that already holds the observe store's schema", () => {
    const path = auditPath();
    // The file lark-channel collects the whole room into. A second writer on it
    // is exactly what this plugin's own file exists to prevent (SPEC §6).
    seedDatabase(
      path,
      "CREATE TABLE observed (message_id TEXT PRIMARY KEY, chat_id TEXT, content TEXT NOT NULL)",
    );

    expect(() => new AuditStore({ path })).toThrow(/observed/i);
    // And the refusal leaves the foreign file as it found it: no audit schema
    // was initialised inside the collected conversation.
    expect(readAuditFile(path).columns).toEqual([]);
  });

  it("stores the SPEC's columns and nothing the caller hands it", () => {
    const path = auditPath();
    const store = new AuditStore({ path });
    try {
      const secret = `SECRET-${"s".repeat(400)}`;
      // A caller that hands over content by mistake must not get it stored:
      // the table has no column for it and the insert binds none.
      store.record({ ...entry(), content: secret, text: secret } as AuditEntry);

      const file = readAuditFile(path);
      expect([...file.columns].sort()).toEqual([
        "at",
        "chars",
        "chat_id",
        "id",
        "message_id",
        "outcome",
        "rows_used",
        "session_id",
      ]);
      expect(file.rows).toHaveLength(1);

      const row = store.recent()[0];
      expect(Object.keys(row ?? {}).sort()).toEqual([
        "at",
        "chars",
        "chatId",
        "id",
        "messageId",
        "outcome",
        "rowsUsed",
        "sessionId",
      ]);
      expect(JSON.stringify(row)).not.toContain("SECRET");
      expect(JSON.stringify(file.rows)).not.toContain("SECRET");
    } finally {
      store.close();
    }
  });
});
