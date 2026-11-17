/**
 * The pending queue: which rows become work, how a claim is taken, and what
 * happens to a claim whose owner never reported back.
 *
 * The queue is the M5 answer to a lost turn — the transport's `message` handler
 * is already on the path that answers a room, so a process that dies inside it
 * leaves nothing behind but the row. These cases drive the store directly;
 * `docs/m5-ingest-queue-spec.md` §4.4 is the contract.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ObserveStore } from "../src/observe.ts";

/** Directories these tests wrote a database into, removed after each one. */
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** A fresh database path under the OS temp directory. */
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-queue-"));
  directories.push(directory);
  return join(directory, "observe.db");
}

/** One addressed inbound message, which is the only shape that becomes work. */
function addressed(store: ObserveStore, messageId: string, createTime = 1_700_000_000_000): void {
  expect(
    store.persist({
      messageId,
      chatId: "oc_room",
      content: `message ${messageId}`,
      createTime,
      direction: "in",
      addressed: true,
    }),
  ).toBe("inserted");
}

/** One unaddressed inbound message: transcript, never work. */
function chatter(store: ObserveStore, messageId: string): void {
  expect(
    store.persist({
      messageId,
      chatId: "oc_room",
      content: `chatter ${messageId}`,
      createTime: 1_700_000_000_001,
      direction: "in",
    }),
  ).toBe("inserted");
}

describe("pending queue", () => {
  it("never hands out a message nobody addressed", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      chatter(store, "om_chatter");
      expect(store.claimWork({ limit: 10 })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("takes the oldest pending row, once, and charges it an attempt", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_1", 1_700_000_000_000);
      addressed(store, "om_2", 1_700_000_000_500);
      const first = store.claimWork({ limit: 1, owner: "a" });
      expect(first.map((row) => row.messageId)).toEqual(["om_1"]);
      // A second worker starts now: the row is claimed, so it gets the next one.
      const second = store.claimWork({ limit: 1, owner: "b" });
      expect(second.map((row) => row.messageId)).toEqual(["om_2"]);
      expect(store.claimWork({ limit: 1, owner: "c" })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("returns an expired claim to the queue and charges the attempt it spent", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_1");
      const claimedAt = 1_700_000_000_000;
      expect(
        store.claimWork({ limit: 1, leaseMs: 1_000, now: claimedAt, owner: "dead" }),
      ).toHaveLength(1);
      // Still alive: nobody else may take it.
      expect(store.claimWork({ limit: 1, leaseMs: 1_000, now: claimedAt + 500 })).toEqual([]);
      // Past the lease: the same message is work again, under a new owner.
      const again = store.claimWork({
        limit: 1,
        leaseMs: 1_000,
        now: claimedAt + 2_000,
        owner: "alive",
      });
      expect(again.map((row) => row.messageId)).toEqual(["om_1"]);
      expect(again[0]?.content).toBe("message om_1");
    } finally {
      store.close();
    }
  });

  it("stops retrying after the last attempt", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_1");
      let clock = 1_700_000_000_000;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(
          store.claimWork({ limit: 1, leaseMs: 1_000, maxAttempts: 2, now: clock }),
        ).toHaveLength(1);
        clock += 2_000;
      }
      // The second claim's lease expires, the row reaches maxAttempts and turns
      // into a failure instead of another turn.
      expect(store.claimWork({ limit: 1, leaseMs: 1_000, maxAttempts: 2, now: clock })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("records silence as an outcome, not a failure", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_1");
      expect(store.claimWork({ limit: 1 })).toHaveLength(1);
      expect(store.completeWork("om_1", { replied: false, reason: "not for me" })).toBe(true);
      expect(store.claimWork({ limit: 1 })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("gives a failed claim back until its last attempt", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_1");
      expect(store.claimWork({ limit: 1, maxAttempts: 2 })).toHaveLength(1);
      expect(store.failWork("om_1", { maxAttempts: 2, error: "boom" })).toBe("pending");
      expect(store.claimWork({ limit: 1, maxAttempts: 2 })).toHaveLength(1);
      expect(store.failWork("om_1", { maxAttempts: 2, error: "boom" })).toBe("failed");
      expect(store.claimWork({ limit: 1, maxAttempts: 2 })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("will not complete a row this pass does not hold", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_1");
      expect(store.completeWork("om_1", { replied: true })).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("targeted claim and age cutoff", () => {
  it("claims one named row, and only once", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_1");
      addressed(store, "om_2");
      expect(store.claimMessage("om_1")).toBe(true);
      // The inline path holds it now; the recovery pass must not take it.
      expect(store.claimMessage("om_1")).toBe(false);
      expect(store.claimWork({ limit: 10 }).map((row) => row.messageId)).toEqual(["om_2"]);
    } finally {
      store.close();
    }
  });

  it("leaves a turn that is still young alone", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      const now = 1_700_000_000_000;
      addressed(store, "om_young", now - 1_000);
      addressed(store, "om_old", now - 600_000);
      const claimed = store.claimWork({ limit: 10, olderThanMs: 120_000, now });
      expect(claimed.map((row) => row.messageId)).toEqual(["om_old"]);
    } finally {
      store.close();
    }
  });
});

describe("the anchor read", () => {
  it("reads half its budget each way, oldest first", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      for (let index = 1; index <= 5; index += 1) {
        expect(
          store.persist({
            messageId: `om_${index}`,
            chatId: "oc_room",
            content: `m${index}`,
            createTime: 1_700_000_000_000 + index,
            direction: "in",
            addressed: index === 3,
          }),
        ).toBe("inserted");
      }
      const around = store.around("oc_room", "om_3", 4);
      expect(around.map((row) => row.messageId)).toEqual(["om_2", "om_3", "om_4", "om_5"]);
    } finally {
      store.close();
    }
  });

  it("answers nothing for an anchor from another room", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_here");
      expect(store.around("oc_other", "om_here", 5)).toEqual([]);
      expect(store.around("oc_room", "om_missing", 5)).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("claim ownership", () => {
  it("refuses to complete or fail a claim another owner took over", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      addressed(store, "om_1");
      const t0 = 1_700_000_000_000;
      expect(store.claimWork({ limit: 1, leaseMs: 1_000, now: t0, owner: "a" })).toHaveLength(1);
      // The lease expires and a second worker takes the row over.
      expect(
        store.claimWork({ limit: 1, leaseMs: 1_000, now: t0 + 2_000, owner: "b" }),
      ).toHaveLength(1);
      // The first worker waking up must not report on the second's claim.
      expect(store.completeWork("om_1", { replied: true }, "a")).toBe(false);
      expect(store.failWork("om_1", { maxAttempts: 5, owner: "a" })).toBe("not-held");
      // The row is still the second worker's, and still pending.
      expect(store.completeWork("om_1", { replied: false, reason: "not mine" }, "b")).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("seen records", () => {
  it("remembers a message the live path did not keep, idempotently", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      store.markSeen("om_cmd", "oc_room", "control");
      store.markSeen("om_cmd", "oc_room", "control");
      expect(store.wasSeen("om_cmd")).toBe(true);
      expect(store.wasSeen("om_other")).toBe(false);
      // A seen message is not a transcript row.
      expect(store.pending()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("forgets seen records with the payload retention window", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      store.markSeen("om_old", "oc_room", "control");
      store.pruneRawPayloadsBefore(Date.now() + 1_000);
      expect(store.wasSeen("om_old")).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("the anchor read when timestamps tie", () => {
  it("keeps the anchor and its neighbours in order", () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      for (const id of ["om_a", "om_b", "om_c", "om_d", "om_e"]) {
        store.persist({
          messageId: id,
          chatId: "oc_room",
          content: `message ${id}`,
          createTime: 1_700_000_000_000,
          direction: "in",
          addressed: true,
        });
      }
      // Splitting on time alone dropped the anchor (everything shared its
      // millisecond) and reversed the neighbours the read did return.
      expect(store.around("oc_room", "om_d", 4).map((row) => row.messageId)).toEqual([
        "om_c",
        "om_d",
        "om_e",
      ]);
      expect(store.around("oc_room", "om_a", 4).map((row) => row.messageId)).toEqual([
        "om_a",
        "om_b",
        "om_c",
      ]);
    } finally {
      store.close();
    }
  });
});
