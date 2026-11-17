/**
 * The recovery pass, end to end through the bridge: a message that was recorded
 * and never answered is picked up, run through the same handler the transport
 * uses, and recorded as done — once.
 *
 * The grace and the interval are configuration here rather than constants, which
 * is what makes the pass testable at all: a test cannot wait two minutes.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObserveStore } from "../src/observe.ts";
import { fakeMessage, mountChannel } from "./harness.ts";

/** Directories these cases wrote a store into, removed after each one. */
const directories: string[] = [];
/** Mounts these cases started, disposed after each one. */
const mounted: { dispose(): Promise<void> }[] = [];

afterEach(async () => {
  for (const harness of mounted.splice(0)) await harness.dispose();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** Rows one query answers, read through a second connection (never a claim). */
function sqliteRows(path: string, sql: string, ...params: string[]): Record<string, unknown>[] {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (path: string) => {
      prepare(sql: string): { all(...values: string[]): Record<string, unknown>[] };
      close(): void;
    };
  };
  const database = new DatabaseSync(path);
  try {
    return database.prepare(sql).all(...params);
  } finally {
    database.close();
  }
}

/** A fresh store path under the OS temp directory. */
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-recovery-"));
  directories.push(directory);
  return join(directory, "observe.db");
}

describe("recovery through the bridge", () => {
  it("returns a failed dispatch to the queue instead of calling it done", async () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      store.persist({
        messageId: "om_backlog_fail",
        chatId: "oc_chat_1",
        chatType: "p2p",
        content: "第一次会失败的这条",
        createTime: Date.now() - 600_000,
        direction: "in",
        addressed: true,
      });
    } finally {
      store.close();
    }

    const harness = await mountChannel({
      observe: { enabled: true, dbPath: path },
      // A slow interval so the failure is installed before the first pass
      // fires; otherwise a pass that wins the race would let this case pass
      // without ever exercising the retry.
      catchUp: { recoveryIntervalMs: 500, recoveryGraceMs: 0 },
    });
    mounted.push(harness);

    // The first dispatch fails the way a host outage does. Without the failure
    // being reported under the recovery claim's own owner it comes back
    // `not-held`, the pass then records success, and the message is never run.
    const service = harness.agents.service as { create: (...args: unknown[]) => Promise<unknown> };
    const realCreate = service.create.bind(service);
    let failures = 1;
    let failuresSeen = 0;
    service.create = async (...args: unknown[]) => {
      if (failures > 0) {
        failures -= 1;
        failuresSeen += 1;
        throw new Error("agent creation failed (test)");
      }
      return realCreate(...args);
    };

    await vi.waitFor(
      () => {
        expect(harness.agents.created).toHaveLength(1);
        expect(harness.agents.created[0]!.agent.followup).toHaveBeenCalledTimes(1);
      },
      { timeout: 5_000 },
    );
    // The failure this case is about actually happened before the retry.
    expect(failuresSeen).toBe(1);
  });

  it("re-runs a pending message nobody holds, exactly once", async () => {
    const path = databasePath();
    // A message recorded ten minutes ago that never reached a turn: the shape a
    // crash between the write and the dispatch leaves behind.
    const store = new ObserveStore({ path });
    try {
      expect(
        store.persist({
          messageId: "om_backlog",
          chatId: "oc_chat_1",
          chatType: "p2p",
          content: "停机期间问的问题",
          createTime: Date.now() - 600_000,
          direction: "in",
          addressed: true,
        }),
      ).toBe("inserted");
    } finally {
      store.close();
    }

    const harness = await mountChannel({
      observe: { enabled: true, dbPath: path },
      catchUp: { recoveryIntervalMs: 20, recoveryGraceMs: 0 },
    });
    mounted.push(harness);

    await vi.waitFor(
      () => {
        expect(harness.agents.created).toHaveLength(1);
      },
      { timeout: 3_000 },
    );
    const agent = harness.agents.created[0]!.agent;
    await vi.waitFor(
      () => {
        expect(agent.followup).toHaveBeenCalledTimes(1);
      },
      { timeout: 3_000 },
    );
    // The text the row kept is what the turn receives.
    expect(agent.followup.mock.calls[0]![0].content).toEqual([
      { type: "text", text: "停机期间问的问题" },
    ]);

    // Several more passes must not run it again: the row is done.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(agent.followup).toHaveBeenCalledTimes(1);

    const after = new ObserveStore({ path });
    try {
      expect(after.claimWork({ limit: 10, olderThanMs: 0 })).toEqual([]);
    } finally {
      after.close();
    }
  });
});

describe("catch-up while the transport is not connected", () => {
  it("defers the pass instead of throwing, and resumes once the identity is known", async () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      // A room the pass can scan, so a run is observable.
      store.persist({
        messageId: "om_seed",
        chatId: "oc_chat_1",
        chatType: "group",
        content: "seed",
        createTime: Date.now() - 1_000,
        direction: "in",
      });
    } finally {
      store.close();
    }

    let fetches = 0;
    const counting = (async () => {
      fetches += 1;
      return new Response(JSON.stringify({ code: 0, data: { items: [], has_more: false } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const harness = await mountChannel(
      {
        observe: { enabled: true, dbPath: path },
        catchUp: { intervalMs: 20, recoveryIntervalMs: 0, lookbackMs: 60_000 },
      },
      { fetchImpl: counting },
    );
    mounted.push(harness);

    // `getBotIdentity` throws until the transport has connected — the state a
    // boot without network leaves behind for a while. The pass must wait for it
    // rather than read the room with an unknown identity: a mention stored as
    // unaddressed is permanent, because the row already exists.
    let connected = false;
    const port = harness.fake.port as { getBotIdentity?: () => { openId: string } };
    port.getBotIdentity = () => {
      if (!connected) throw new Error("not connected (test)");
      return { openId: "ou_bot" };
    };

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fetches).toBe(0);
    expect(harness.notices.filter((line) => line.includes("uncaught"))).toEqual([]);

    connected = true;
    await vi.waitFor(
      () => {
        expect(fetches).toBeGreaterThan(0);
      },
      { timeout: 3_000 },
    );
  });
});

describe("messages the live path does not keep", () => {
  it("notes a policy rejection, so a replay cannot bypass the transport policy", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    mounted.push(harness);

    // Refused for a policy the transcript row cannot carry (`mentionAll` is not
    // a column), so the refusal itself has to be remembered.
    harness.fake.emitReject({
      messageId: "om_all",
      chatId: "oc_chat_1",
      senderId: "ou_sender_1",
      reason: "mention_all_blocked",
    });
    await vi.waitFor(
      () => {
        const store = new ObserveStore({ path });
        try {
          expect(store.wasSeen("om_all")).toBe(true);
          expect(store.pending()).toEqual([]);
        } finally {
          store.close();
        }
      },
      { timeout: 3_000 },
    );
  });

  it("records a control line as seen, so the gap pass cannot queue it", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    mounted.push(harness);

    await harness.fake.emitMessage(fakeMessage({ messageId: "om_status", content: "/status" }));
    await vi.waitFor(
      () => {
        const store = new ObserveStore({ path });
        try {
          expect(store.wasSeen("om_status")).toBe(true);
          // Seen, not stored: a control line is not a room message.
          expect(store.pending()).toEqual([]);
        } finally {
          store.close();
        }
      },
      { timeout: 3_000 },
    );
  });
});

describe("a row queued before the live path refused it", () => {
  it("is finished as skipped instead of being dispatched", async () => {
    const path = databasePath();
    const store = new ObserveStore({ path });
    try {
      store.persist({
        messageId: "om_late",
        chatId: "oc_chat_1",
        chatType: "group",
        content: "@_user_1 @_all 大家看下",
        createTime: Date.now() - 600_000,
        direction: "in",
        addressed: true,
      });
    } finally {
      store.close();
    }

    // A slow pass so the mark below lands after the row exists but before the
    // recovery pass looks at it — the ordering this case is about.
    const harness = await mountChannel({
      observe: { enabled: true, dbPath: path },
      catchUp: { recoveryIntervalMs: 400, recoveryGraceMs: 0, intervalMs: 0 },
    });
    mounted.push(harness);

    const marker = new ObserveStore({ path });
    try {
      marker.markSeen("om_late", "oc_chat_1", "rejected:mention_all_blocked");
    } finally {
      marker.close();
    }

    await vi.waitFor(
      () => {
        const check = sqliteRows(
          path,
          "select state, reply_kind from observed where message_id = ?",
          "om_late",
        );
        expect(check).toEqual([{ state: "done", reply_kind: "skipped" }]);
      },
      { timeout: 4_000 },
    );
    // Read-only above on purpose: claiming inside the poll would take the row
    // away and let this case pass without the recovery pass ever running.
    expect(harness.agents.created).toHaveLength(0);
  });
});
