/**
 * What finishes a queued message, end to end through the bridge.
 *
 * `replied` is written when the answer actually reaches the room — with the
 * platform id it landed under — and `skipped` when the turn ends having sent
 * nothing. Neither is written when the message is merely handed to the agent,
 * which is the case a crash inside a turn used to hide.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountChannel } from "./harness.ts";
import { fakeMessage } from "./harness.ts";

/** Directories these cases wrote a store into, removed after each one. */
const directories: string[] = [];
const mounted: { dispose(): Promise<void> }[] = [];

afterEach(async () => {
  for (const harness of mounted.splice(0)) await harness.dispose();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** A fresh store path under the OS temp directory. */
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-completion-"));
  directories.push(directory);
  return join(directory, "observe.db");
}

/** Rows one query answers, read through a second connection. */
function rows(path: string, messageId: string): Record<string, unknown>[] {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (path: string) => {
      prepare(sql: string): { all(...values: string[]): Record<string, unknown>[] };
      close(): void;
    };
  };
  const database = new DatabaseSync(path);
  try {
    return database
      .prepare(
        "select state, reply_kind, reply_reason, reply_message_id from observed where message_id = ?",
      )
      .all(messageId);
  } finally {
    database.close();
  }
}

/** Mount a collecting channel and deliver one message that addresses it. */
async function startedTurn(path: string) {
  const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
  mounted.push(harness);
  await harness.fake.emitMessage(fakeMessage({ messageId: "om_q", content: "这个问题" }));
  await vi.waitFor(() => {
    expect(harness.agents.created).toHaveLength(1);
  });
  const created = harness.agents.created[0]!;
  const session = { id: created.sessionId };
  const emit = (type: string, data: unknown) => {
    (harness.ctx.emit as unknown as (name: string, ...args: unknown[]) => void)(
      "session/event",
      session,
      { type, data },
    );
  };
  emit("turn/start", { turn: 1 });
  const hostMessageId = created.agent.followup.mock.calls[0]![0].id;
  (harness.ctx.emit as unknown as (name: string, payload: unknown) => void)("agent/inbox/claimed", {
    agent: created.agent,
    message: { id: hostMessageId },
  });
  return { harness, emit };
}

describe("queue completion", () => {
  it("records replied with the id the answer landed under", async () => {
    const path = databasePath();
    const { emit } = await startedTurn(path);
    emit("assistant/message", { turn: 1, message: { content: [{ type: "text", text: "答案" }] } });
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    await vi.waitFor(
      () => {
        expect(rows(path, "om_q")).toEqual([
          {
            state: "done",
            reply_kind: "replied",
            reply_reason: null,
            reply_message_id: "om_sent_1",
          },
        ]);
      },
      { timeout: 3_000 },
    );
  });

  it("does not treat a notice sent into the room as the answer", async () => {
    const path = databasePath();
    const { harness, emit } = await startedTurn(path);
    // A sibling plugin's send goes through the same recording port, but it is
    // not the turn's answer: completing on it would report a reply that the
    // model never made.
    const send = harness.ctx.get("larkSend") as {
      send(chatId: string, input: { text: string }): Promise<unknown>;
    };
    await send.send("oc_chat_1", { text: "一条通知" });
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    await vi.waitFor(
      () => {
        expect(rows(path, "om_q")).toEqual([
          {
            state: "done",
            reply_kind: "skipped",
            reply_reason: "turn ended without a reply",
            reply_message_id: null,
          },
        ]);
      },
      { timeout: 3_000 },
    );
  });

  it("records skipped when the turn ends having sent nothing", async () => {
    const path = databasePath();
    const { emit } = await startedTurn(path);
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    await vi.waitFor(
      () => {
        expect(rows(path, "om_q")).toEqual([
          {
            state: "done",
            reply_kind: "skipped",
            reply_reason: "turn ended without a reply",
            reply_message_id: null,
          },
        ]);
      },
      { timeout: 3_000 },
    );
  });
});
