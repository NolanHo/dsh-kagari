import { describe, expect, it } from "vitest";
import type { RecallEntryLike } from "../src/shared/events.ts";
import {
  countReviewPairs,
  createIncrementalRecallProjector,
  projectRecall,
  type RecallTurn,
} from "../src/shared/projection.ts";

/** Surface placement a durable message event may carry. */
type SurfaceOpLike =
  | "append"
  | { readonly op: "replace"; readonly startSeq: number; readonly endSeq: number };

/** Build one durable window entry; `null` omits the surface field entirely. */
function event(
  seq: number,
  type: string,
  data: unknown,
  surfaceOp?: SurfaceOpLike | null,
): RecallEntryLike {
  return {
    type: "event",
    event: {
      type,
      seq,
      ...(surfaceOp === undefined || surfaceOp === null ? {} : { surfaceOp }),
      data,
    },
  };
}

/** Build one appended `turn/start` entry. */
function turnStart(seq: number, turn: number): RecallEntryLike {
  return event(seq, "turn/start", { turn });
}

/** Build one direct or injected user message. */
function user(
  seq: number,
  text: string,
  kind = "user",
  surfaceOp: SurfaceOpLike | null = "append",
): RecallEntryLike {
  return event(
    seq,
    "user/message",
    {
      role: "user",
      id: `user-${seq}`,
      content: [{ type: "text", text }],
      source: { kind },
    },
    surfaceOp,
  );
}

/** Build one assistant step message from raw content blocks. */
function assistant(
  seq: number,
  turn: number,
  content: readonly unknown[],
  surfaceOp: SurfaceOpLike | null = "append",
  interrupted = false,
): RecallEntryLike {
  return event(
    seq,
    "assistant/message",
    {
      turn,
      step: 1,
      message: { role: "assistant", id: `assistant-${seq}`, content, source: { kind: "model" } },
      stream: [],
      ...(interrupted ? { interrupted: true } : {}),
    },
    surfaceOp,
  );
}

/** Build one transient live assistant text chunk; `step: null` omits the field. */
function liveChunk(
  seq: number,
  attemptId: string,
  turn: number,
  chunk: unknown,
  step: number | null = 1,
): RecallEntryLike {
  return {
    type: "transient",
    event: {
      type: "assistant/live-chunk",
      seq,
      data: { attemptId, turn, ...(step === null ? {} : { step }), chunk },
    },
  };
}

/** Build one present delivery event. */
function presented(seq: number, turn: number, files: readonly unknown[]): RecallEntryLike {
  return event(seq, "deliverables/presented", { turn, callId: "call-9", files });
}

describe("projectRecall", () => {
  it("keeps direct user messages and assistant text, dropping injected context and tool traffic", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "hello"),
      user(2, "AGENTS.md injected context", "agent"),
      assistant(3, 1, [
        { type: "reasoning", text: "private thinking" },
        { type: "text", text: "answer" },
        { type: "tool-call", id: "call-1", name: "bash", arguments: "{}" },
      ]),
      event(4, "tool/call", { turn: 1, step: 1, callId: "call-1", name: "bash", arguments: "{}" }),
      event(5, "tool/result", {
        turn: 1,
        step: 1,
        message: {
          role: "tool",
          id: "tool-1",
          content: [{ type: "text", text: "secret tool output" }],
          source: { kind: "tool" },
          toolCallId: "call-1",
        },
      }),
    ]);

    expect(projected).toEqual([
      {
        turn: 1,
        records: [
          { kind: "user", seq: 1, text: "hello" },
          { kind: "assistant", seq: 3, text: "answer" },
        ],
      },
    ]);
    const serialized = JSON.stringify(projected);
    for (const forbidden of [
      "bash",
      "secret tool output",
      "private thinking",
      "AGENTS.md",
      "tool/call",
      "tool/result",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("keeps presented files with their original list indexes", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      presented(1, 1, [
        { path: "/tmp/report.md", description: "Final report" },
        { description: "no path" },
        { path: "notes.txt", description: "" },
      ]),
    ]);

    expect(projected).toEqual([
      {
        turn: 1,
        records: [
          {
            kind: "presented",
            seq: 1,
            files: [
              { path: "/tmp/report.md", description: "Final report", index: 0 },
              { path: "notes.txt", index: 2 },
            ],
          },
        ],
      },
    ]);
  });

  it("keeps only append-origin user and assistant events", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "original prompt"),
      assistant(2, 1, [{ type: "text", text: "original answer" }]),
      user(3, "compaction copy of the prompt", "user", null),
      assistant(4, 1, [{ type: "text", text: "compaction copy of the answer" }], null),
      event(
        5,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: { role: "assistant", content: [{ type: "text", text: "replacement copy" }] },
          stream: [],
        },
        null,
      ),
      // Surface replacements arrive as a replace op, which is not 'append'.
      event(
        6,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: { role: "assistant", content: [{ type: "text", text: "replace op copy" }] },
          stream: [],
        },
        { op: "replace", startSeq: 1, endSeq: 2 },
      ),
    ]);

    expect(projected).toEqual([
      {
        turn: 1,
        records: [
          { kind: "user", seq: 1, text: "original prompt" },
          { kind: "assistant", seq: 2, text: "original answer" },
        ],
      },
    ]);
  });

  it("keeps human replies and drops harness narration sources", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "typed prompt"),
      user(2, "answer to ask_user_question", "user-question-reply"),
      user(3, "working directory changed", "working-directory"),
      user(4, "goal continuation round", "goal"),
      user(5, "skill context", "skill"),
      event(
        6,
        "user/message",
        {
          role: "user",
          id: "user-6",
          content: [{ type: "text", text: "no source at all" }],
        },
        "append",
      ),
    ]);

    expect(
      projected[0]?.records.map((record) => (record.kind === "presented" ? "" : record.text)),
    ).toEqual(["typed prompt", "answer to ask_user_question"]);
  });

  it("projects appended assistant text as a live record while the step streams", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "question"),
      liveChunk(2, "attempt-1", 1, { type: "text-delta", index: 0, text: "Hel" }),
      liveChunk(3, "attempt-1", 1, { type: "text-delta", index: 0, text: "lo" }),
    ]);

    expect(projected).toEqual([
      {
        turn: 1,
        records: [
          { kind: "user", seq: 1, text: "question" },
          { kind: "assistant-live", seq: 3, attemptId: "attempt-1", text: "Hello" },
        ],
      },
    ]);
  });

  it("prefers the durable message while its transient rows are still retained", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "question"),
      liveChunk(2, "attempt-1", 1, { type: "text-delta", index: 0, text: "Hel" }),
      liveChunk(3, "attempt-1", 1, { type: "text-delta", index: 0, text: "lo" }),
      // The successful settlement publishes before step/end retires the
      // attempt's transient rows; the durable record wins for this step.
      assistant(4, 1, [{ type: "text", text: "Hello" }]),
    ]);

    expect(projected[0]?.records).toEqual([
      { kind: "user", seq: 1, text: "question" },
      { kind: "assistant", seq: 4, text: "Hello" },
    ]);
  });

  it("ignores non-text stream chunks", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      liveChunk(1, "attempt-1", 1, { type: "reasoning-delta", index: 0, text: "thinking" }),
      liveChunk(2, "attempt-1", 1, {
        type: "tool-call-delta",
        index: 1,
        id: "c1",
        argumentsDelta: "{}",
      }),
      liveChunk(3, "attempt-1", 1, { type: "text-delta", index: 0, text: "visible" }),
    ]);

    expect(projected[0]?.records).toEqual([
      { kind: "assistant-live", seq: 3, attemptId: "attempt-1", text: "visible" },
    ]);
  });

  it("groups records by turn and orders the groups ascending", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "first"),
      assistant(2, 1, [{ type: "text", text: "first answer" }]),
      event(3, "turn/end", { turn: 1, reason: "success" }),
      turnStart(4, 2),
      user(5, "second"),
      assistant(6, 2, [{ type: "text", text: "second answer" }]),
    ]);

    expect(projected.map((turn) => turn.turn)).toEqual([1, 2]);
    expect(projected.map((turn) => turn.records.map((record) => record.kind))).toEqual([
      ["user", "assistant"],
      ["user", "assistant"],
    ]);
  });

  it("orders records by sequence inside a turn", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      assistant(5, 1, [{ type: "text", text: "later" }]),
      user(3, "earlier"),
    ]);

    expect(projected[0]?.records.map((record) => record.seq)).toEqual([3, 5]);
  });

  it("groups records that predate the window before numbered turns", () => {
    const projected = projectRecall([
      user(1, "before the first turn/start"),
      assistant(2, 3, [{ type: "text", text: "third turn answer" }]),
    ]);

    expect(projected.map((turn) => turn.turn)).toEqual([null, 3]);
  });

  it("joins non-empty text blocks and skips images", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      event(
        1,
        "user/message",
        {
          role: "user",
          id: "user-1",
          content: [
            { type: "text", text: "first paragraph" },
            { type: "image", attachment: { id: "img-1" } },
            { type: "text", text: "second paragraph" },
          ],
          source: { kind: "user" },
        },
        "append",
      ),
    ]);

    expect(projected[0]?.records[0]).toEqual({
      kind: "user",
      seq: 1,
      text: "first paragraph\nsecond paragraph",
      attachments: 1,
    });
  });

  it("drops assistant steps with no text", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "run the tool"),
      assistant(2, 1, [
        { type: "reasoning", text: "thinking" },
        { type: "tool-call", id: "call-1", name: "bash", arguments: "{}" },
      ]),
    ]);

    expect(projected).toEqual([
      { turn: 1, records: [{ kind: "user", seq: 1, text: "run the tool" }] },
    ]);
  });

  it("does not duplicate a step when retried attempts settle into one durable message", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "question"),
      liveChunk(2, "attempt-a", 1, { type: "text-delta", index: 0, text: "partial attempt" }),
      liveChunk(3, "attempt-b", 1, { type: "text-delta", index: 0, text: "final attempt" }),
      assistant(4, 1, [{ type: "text", text: "final attempt" }]),
    ]);

    expect(projected[0]?.records).toEqual([
      { kind: "user", seq: 1, text: "question" },
      { kind: "assistant", seq: 4, text: "final attempt" },
    ]);
  });

  it("keeps an interrupted assistant message", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "long task"),
      assistant(2, 1, [{ type: "text", text: "partial answer" }], "append", true),
    ]);

    expect(projected[0]?.records).toEqual([
      { kind: "user", seq: 1, text: "long task" },
      { kind: "assistant", seq: 2, text: "partial answer" },
    ]);
  });

  it("suppresses a live chunk with no step when a later durable message owns the turn", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "question"),
      liveChunk(2, "attempt-1", 1, { type: "text-delta", index: 0, text: "streamed text" }, null),
      assistant(5, 1, [{ type: "text", text: "final text" }]),
    ]);

    expect(projected[0]?.records).toEqual([
      { kind: "user", seq: 1, text: "question" },
      { kind: "assistant", seq: 5, text: "final text" },
    ]);
  });

  it("renders an ask_user_question reply batch as question and answer text", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      event(
        1,
        "user/message",
        {
          role: "user",
          id: "reply-1",
          source: { kind: "user-question-reply" },
          content: [
            {
              type: "text",
              text: JSON.stringify({
                kind: "answer_to_pending_question",
                tool: "ask_user_question",
                callId: "call-1",
                questions: [
                  { id: "q1", question: "Which database?" },
                  { id: "q2", question: "Which region?" },
                ],
                answers: [
                  { id: "q1", selected: ["Postgres"], custom: "with pgvector" },
                  { id: "q2", selected: ["eu-west"] },
                ],
              }),
            },
          ],
        },
        "append",
      ),
    ]);

    expect(projected[0]?.records).toEqual([
      {
        kind: "user",
        seq: 1,
        text: "",
        qa: [
          { question: "Which database?", answer: "Postgres（with pgvector）" },
          { question: "Which region?", answer: "eu-west" },
        ],
      },
    ]);
  });

  it("falls back to the raw text when a question reply is not the structured batch", () => {
    const malformed = '{"kind":"answer_to_pending_question","questions":';
    const differentKind = JSON.stringify({ kind: "something_else", text: "raw reply" });
    const projected = projectRecall([
      turnStart(0, 1),
      event(
        1,
        "user/message",
        {
          role: "user",
          id: "reply-1",
          source: { kind: "user-question-reply" },
          content: [{ type: "text", text: malformed }],
        },
        "append",
      ),
      event(
        2,
        "user/message",
        {
          role: "user",
          id: "reply-2",
          source: { kind: "user-question-reply" },
          content: [{ type: "text", text: differentKind }],
        },
        "append",
      ),
    ]);

    expect(projected[0]?.records).toEqual([
      { kind: "user", seq: 1, text: malformed },
      { kind: "user", seq: 2, text: differentKind },
    ]);
  });

  it("keeps an attachment-only user message with its non-text block count", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      event(
        1,
        "user/message",
        {
          role: "user",
          id: "user-1",
          source: { kind: "user" },
          content: [
            { type: "image", attachment: { id: "image-1" } },
            { type: "file", attachment: { id: "file-1" } },
          ],
        },
        "append",
      ),
    ]);

    expect(projected[0]?.records).toEqual([{ kind: "user", seq: 1, text: "", attachments: 2 }]);
  });

  it("keeps text alongside attachment blocks and counts the attachments", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      event(
        1,
        "user/message",
        {
          role: "user",
          id: "user-1",
          source: { kind: "user" },
          content: [
            { type: "text", text: "look at this" },
            { type: "image", attachment: { id: "image-1" } },
          ],
        },
        "append",
      ),
    ]);

    expect(projected[0]?.records).toEqual([
      { kind: "user", seq: 1, text: "look at this", attachments: 1 },
    ]);
  });

  it("keeps only the turn final assistant text, dropping step narration", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "run it"),
      assistant(2, 1, [{ type: "text", text: "starting now" }]),
      event(3, "tool/call", { turn: 1, step: 1, callId: "call-1", name: "bash", arguments: "{}" }),
      assistant(4, 1, [{ type: "text", text: "halfway there" }]),
      assistant(6, 1, [{ type: "text", text: "done: here is the summary" }]),
    ]);

    expect(projected).toEqual([
      {
        turn: 1,
        records: [
          { kind: "user", seq: 1, text: "run it" },
          { kind: "assistant", seq: 6, text: "done: here is the summary" },
        ],
      },
    ]);
  });

  it("keeps one assistant record per turn across turns", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "a"),
      assistant(2, 1, [{ type: "text", text: "first narration" }]),
      assistant(3, 1, [{ type: "text", text: "first final" }]),
      turnStart(4, 2),
      user(5, "b"),
      assistant(6, 2, [{ type: "text", text: "second final" }]),
    ]);

    expect(
      projected.map((turn) => turn.records.filter((record) => record.kind === "assistant")),
    ).toEqual([
      [{ kind: "assistant", seq: 3, text: "first final" }],
      [{ kind: "assistant", seq: 6, text: "second final" }],
    ]);
  });

  it("lets the streaming step supersede earlier narration in the same turn", () => {
    const projected = projectRecall([
      turnStart(0, 1),
      user(1, "a"),
      assistant(2, 1, [{ type: "text", text: "narration" }]),
      liveChunk(3, "attempt-2", 1, { type: "text-delta", text: "streaming answer" }, 2),
    ]);

    expect(projected[0]?.records).toEqual([
      { kind: "user", seq: 1, text: "a" },
      { kind: "assistant-live", seq: 3, attemptId: "attempt-2", text: "streaming answer" },
    ]);
  });

  it("tolerates malformed payloads without throwing", () => {
    const malformed = [
      event(0, "turn/start", null),
      event(1, "turn/start", { turn: "not a number" }),
      event(2, "user/message", null, "append"),
      event(3, "user/message", { source: { kind: "user" }, content: "not an array" }, "append"),
      event(4, "assistant/message", { turn: 1, message: null }, "append"),
      event(
        5,
        "assistant/message",
        { turn: 1, message: { content: [null, 42, { type: "text", text: 7 }] } },
        "append",
      ),
      event(6, "deliverables/presented", { turn: 1, files: "nope" }),
      event(7, "deliverables/presented", { turn: 1, files: [null, { path: 42 }] }),
      liveChunk(8, "", 1, { type: "text-delta", text: "no attempt id" }),
      liveChunk(9, "attempt-1", 1, { type: "text-delta" }),
      liveChunk(10, "attempt-1", 1, "not a chunk"),
      event(11, "unknown/event", { anything: true }),
    ];

    expect(() => projectRecall(malformed)).not.toThrow();
    expect(projectRecall(malformed)).toEqual([]);
  });
});

describe("countReviewPairs", () => {
  it("counts only turns that carry both speakers", () => {
    const turns: RecallTurn[] = [
      {
        turn: 1,
        records: [
          { kind: "user", seq: 1, text: "q" },
          { kind: "assistant", seq: 2, text: "a" },
        ],
      },
      {
        turn: 2,
        records: [
          { kind: "user", seq: 3, text: "q" },
          { kind: "assistant", seq: 4, text: "a" },
        ],
      },
      { turn: 3, records: [{ kind: "user", seq: 5, text: "q" }] },
    ];
    expect(countReviewPairs(turns)).toBe(2);
  });

  it("is empty for a window without exchanges", () => {
    expect(countReviewPairs([])).toBe(0);
  });
});

describe("createIncrementalRecallProjector", () => {
  it("reuses durable projection across streaming live chunks without full recomputation", () => {
    const projector = createIncrementalRecallProjector();
    const durable: RecallEntryLike[] = [
      turnStart(0, 1),
      user(1, "first question"),
      assistant(2, 1, [{ type: "text", text: "first answer" }]),
      turnStart(3, 2),
      user(4, "streaming question"),
    ];

    const initial = projector.project(durable);
    expect(initial).toEqual(projectRecall(durable));
    expect(projector.durableRecomputes).toBe(1);

    // Append 50 streaming deltas: durable base must NOT be recomputed.
    const liveEntries: RecallEntryLike[] = [...durable];
    for (let i = 0; i < 50; i += 1) {
      liveEntries.push(
        liveChunk(5 + i, "attempt-stream", 2, { type: "text-delta", text: `tok${i} ` }, 1),
      );
      const projected = projector.project(liveEntries.slice());
      expect(projector.durableRecomputes).toBe(1);
      if (i === 49) {
        expect(projected).toEqual(projectRecall(liveEntries));
        // Unchanged earlier turn keeps its exact reference.
        expect(projected[0]).toBe(initial[0]);
      }
    }

    // Settling with a durable assistant message recomputes once and replaces live text.
    const settledEntries: RecallEntryLike[] = [
      ...liveEntries,
      assistant(100, 2, [{ type: "text", text: "final settled answer" }]),
    ];
    const settled = projector.project(settledEntries);
    expect(projector.durableRecomputes).toBe(2);
    expect(settled).toEqual(projectRecall(settledEntries));
    expect(settled[1]?.records).toEqual([
      { kind: "user", seq: 4, text: "streaming question" },
      { kind: "assistant", seq: 100, text: "final settled answer" },
    ]);
  });

  it("does not resurrect discarded live-stream chunks after transient tail clears", () => {
    const projector = createIncrementalRecallProjector();
    const d0 = turnStart(0, 1);
    const d1 = user(1, "retry prompt");
    const live1 = liveChunk(2, "attempt-1", 1, { type: "text-delta", text: "aborted prose" }, 1);
    const live2 = liveChunk(3, "attempt-2", 1, { type: "text-delta", text: "fresh prose" }, 1);

    // 1. Live attempt streams transient chunk.
    const withLive1 = projector.project([d0, d1, live1]);
    expect(withLive1).toEqual(projectRecall([d0, d1, live1]));
    expect(withLive1[0]?.records).toEqual([
      { kind: "user", seq: 1, text: "retry prompt" },
      { kind: "assistant-live", seq: 2, attemptId: "attempt-1", text: "aborted prose" },
    ]);

    // 2. Attempt aborts and its transient tail clears without adding a durable entry.
    const cleared = projector.project([d0, d1]);
    expect(cleared).toEqual(projectRecall([d0, d1]));
    expect(cleared[0]?.records).toEqual([{ kind: "user", seq: 1, text: "retry prompt" }]);

    // 3. Next attempt streams; aborted prose from live1 must NOT be resurrected.
    const withLive2 = projector.project([d0, d1, live2]);
    expect(withLive2).toEqual(projectRecall([d0, d1, live2]));
    expect(withLive2[0]?.records).toEqual([
      { kind: "user", seq: 1, text: "retry prompt" },
      { kind: "assistant-live", seq: 3, attemptId: "attempt-2", text: "fresh prose" },
    ]);
    expect(JSON.stringify(withLive2)).not.toContain("aborted prose");
  });
});
