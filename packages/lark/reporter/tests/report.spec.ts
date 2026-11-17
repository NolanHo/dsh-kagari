/**
 * M4-B2 / M4-B4 — one report per room, composed from that room's rows alone,
 * and the structure a person reads.
 *
 * Every case here seeds **two rooms**: the report under test is composed with
 * the second room's rows handed to it in the same call, and the assertions run
 * over every line of the answer. A composer that reads whatever it is given
 * passes the structure cases and fails the isolation ones.
 *
 * The counts are asserted on the same line as their label (`inbound 3`,
 * `outbound 1`, `capped … 3`), so a label with no number behind it is not
 * evidence: the cases look for a line carrying both.
 */
import { describe, expect, it } from "vitest";
import { composeReport } from "../src/index.ts";
import { HOUR, local, localDate, localStamp, observedRow } from "./harness.ts";
import type { ReportRow } from "../src/index.ts";

/** The room under test, and the room whose text must never appear in its report. */
const ROOM = "oc_alpha";
const OTHER = "oc_beta";

/** The window every case composes: the local day that ends at 09:00 on 2026-09-16. */
const WINDOW_START = local(2026, 9, 15, 9, 0);
const WINDOW_END = local(2026, 9, 16, 9, 0);

/** A row of the window's own day, at a local time inside it. */
function at(hour: number, minute: number): number {
  return local(2026, 9, 16, hour, minute);
}

/** The four rows a structured report is built from: three in, one answer out. */
function ownRows(): ReportRow[] {
  return [
    observedRow({
      chatId: ROOM,
      senderName: "Alice",
      content: "Q-1 can we ship on Friday?",
      createTime: at(8, 0),
      addressed: true,
    }),
    observedRow({
      chatId: ROOM,
      senderName: "Assistant",
      content: "A-1 yes, Friday works.",
      createTime: at(8, 5),
      direction: "out",
    }),
    observedRow({
      chatId: ROOM,
      senderName: "Bob",
      content: "B-1 the notes are ready.",
      createTime: at(8, 30),
    }),
    observedRow({
      chatId: ROOM,
      senderName: "Alice",
      content: "C-1 thanks.",
      createTime: at(8, 40),
    }),
  ];
}

/** The second room's rows, seeded into every call: none of this may be read. */
function foreignRows(): ReportRow[] {
  return [
    observedRow({
      chatId: OTHER,
      senderName: "Mallory",
      content: "FOREIGN-QUESTION what about the other room?",
      createTime: at(8, 10),
      addressed: true,
    }),
    observedRow({
      chatId: OTHER,
      senderName: "Assistant",
      content: "FOREIGN-ANSWER nothing you need to know.",
      createTime: at(8, 12),
      direction: "out",
    }),
    observedRow({
      chatId: OTHER,
      senderName: "Trudy",
      content: "FOREIGN-NOTE me too.",
      createTime: at(8, 15),
    }),
  ];
}

/**
 * The one line of the report that carries every needle, or `undefined`.
 *
 * This is how a label is tied to its number: "inbound" somewhere and "3"
 * somewhere else are two facts, not one, and only a line carrying both says
 * what the report claims.
 * @param text - the report.
 * @param needles - text every one of which must appear on the same line.
 * @returns the line, when one carries them all.
 */
function lineWith(text: string, ...needles: string[]): string | undefined {
  return text.split("\n").find((line) => needles.every((needle) => line.includes(needle)));
}

/** Every line of one room's report, for a per-line isolation assertion. */
function lines(text: string): string[] {
  return text.split("\n");
}

describe("the report structure", () => {
  it("names the room and the window it covers", () => {
    const report = composeReport(ownRows(), {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
    });

    expect(report.used).toBe(4);
    expect(report.capped).toBe(false);
    expect(report.text).toContain(ROOM);
    // The window is named as the local calendar days it spans, not as a count
    // of milliseconds: the report has to be readable without arithmetic.
    expect(report.text).toContain(localDate(WINDOW_START));
    expect(report.text).toContain(localDate(WINDOW_END));
  });

  it("groups by participant and lists every message of the window", () => {
    const report = composeReport(ownRows(), {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
    });

    for (const content of ["Q-1", "A-1", "B-1", "C-1"]) expect(report.text).toContain(content);
    // Each participant is named on a line that also carries their own count:
    // Alice spoke twice (the question and the thank-you), Bob once.
    expect(lineWith(report.text, "Alice", "2")).toBeDefined();
    expect(lineWith(report.text, "Bob", "1")).toBeDefined();
  });

  it("lists the messages addressed to the assistant with the answers they got", () => {
    const report = composeReport(ownRows(), {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
    });

    const question = report.text.indexOf("Q-1");
    const answer = report.text.indexOf("A-1");
    expect(question).toBeGreaterThanOrEqual(0);
    expect(answer).toBeGreaterThanOrEqual(0);
    // An answer below the message it answers, not merely somewhere in the file.
    expect(answer).toBeGreaterThan(question);
    expect(lineWith(report.text, "Q-1", "A-1")).toBeDefined();
  });

  it("states the counts per direction", () => {
    const report = composeReport(ownRows(), {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
    });

    // Three inbound rows (Alice twice, Bob once) and the assistant's one answer.
    expect(lineWith(report.text, "inbound", "3")).toBeDefined();
    expect(lineWith(report.text, "outbound", "1")).toBeDefined();
  });

  it("does not claim a cap that did not bite", () => {
    const report = composeReport(ownRows(), {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 4,
    });

    expect(report.capped).toBe(false);
    expect(report.used).toBe(4);
    expect(report.text.toLowerCase()).not.toContain("capped");
  });
});

describe("the row cap", () => {
  /** Five rows inside the window, so a cap of two leaves three behind. */
  function crowded(): ReportRow[] {
    return [
      observedRow({ chatId: ROOM, senderName: "Alice", content: "CAP-1", createTime: at(8, 0) }),
      observedRow({ chatId: ROOM, senderName: "Alice", content: "CAP-2", createTime: at(8, 5) }),
      observedRow({ chatId: ROOM, senderName: "Bob", content: "CAP-3", createTime: at(8, 10) }),
      observedRow({ chatId: ROOM, senderName: "Bob", content: "CAP-4", createTime: at(8, 20) }),
      observedRow({ chatId: ROOM, senderName: "Alice", content: "CAP-5", createTime: at(8, 30) }),
    ];
  }

  it("keeps the newest rows of the window and says how many it dropped", () => {
    const report = composeReport(crowded(), {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 2,
    });

    expect(report.used).toBe(2);
    expect(report.capped).toBe(true);
    // The end of the conversation is what a capped report keeps.
    expect(report.text).toContain("CAP-4");
    expect(report.text).toContain("CAP-5");
    expect(report.text).not.toContain("CAP-1");
    expect(report.text).not.toContain("CAP-2");
    expect(report.text).not.toContain("CAP-3");
    // The cap is stated, with the number of rows it cut: 5 - 2 = 3.
    expect(lineWith(report.text, "capped", "3")).toBeDefined();
  });

  it("counts the rows it covers, not the rows it was offered", () => {
    const offered = [...ownRows(), ...crowded(), ...foreignRows()];
    const report = composeReport(offered, {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 3,
    });

    expect(report.used).toBe(3);
    expect(report.capped).toBe(true);
  });

  it("answers the rows it covered, so a digest cannot be asked about others", () => {
    const report = composeReport([...ownRows(), ...foreignRows()], {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 2,
    });

    // The capped, this-room-only array the text was built from: a caller that
    // digests exactly this cannot describe a conversation the text does not.
    expect(report.covered.map((row) => row.content)).toEqual([
      "B-1 the notes are ready.",
      "C-1 thanks.",
    ]);
    expect(report.covered).toHaveLength(report.used);
  });
});

describe("the reading horizon", () => {
  it("names the instant it read through when that is past the window end", () => {
    const until = WINDOW_END + 2 * HOUR;
    const report = composeReport(
      [
        ...ownRows(),
        observedRow({
          chatId: ROOM,
          senderName: "Alice",
          content: "LATE-1 after the window closed",
          createTime: WINDOW_END + 30 * 60_000,
        }),
      ],
      {
        chatId: ROOM,
        kind: "daily",
        windowStart: WINDOW_START,
        windowEnd: WINDOW_END,
        maxRows: 400,
        until,
      },
    );

    expect(report.used).toBe(5);
    // The line names the instant, so a reader can place the overlap with the next
    // window rather than guessing at it.
    expect(lineWith(report.text, "Read through", localStamp(until))).toBeDefined();
    expect(report.text).toContain("LATE-1");
  });

  it("says nothing about a horizon it never went past", () => {
    const onTime = composeReport(ownRows(), {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
    });
    const atTheEnd = composeReport(ownRows(), {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
      until: WINDOW_END,
    });

    expect(onTime.text).not.toContain("Read through");
    expect(atTheEnd.text).not.toContain("Read through");
  });
});

describe("the window", () => {
  it("covers [windowStart, windowEnd) and nothing outside it", () => {
    const report = composeReport(
      [
        observedRow({ chatId: ROOM, content: "W-BEFORE", createTime: WINDOW_START - 1 }),
        observedRow({ chatId: ROOM, content: "W-START", createTime: WINDOW_START }),
        observedRow({ chatId: ROOM, content: "W-INSIDE", createTime: at(8, 30) }),
        observedRow({ chatId: ROOM, content: "W-END", createTime: WINDOW_END }),
        observedRow({ chatId: ROOM, content: "W-AFTER", createTime: WINDOW_END + 1 }),
      ],
      {
        chatId: ROOM,
        kind: "daily",
        windowStart: WINDOW_START,
        windowEnd: WINDOW_END,
        maxRows: 400,
      },
    );

    expect(report.used).toBe(2);
    expect(report.text).toContain("W-START");
    expect(report.text).toContain("W-INSIDE");
    expect(report.text).not.toContain("W-BEFORE");
    expect(report.text).not.toContain("W-END");
    expect(report.text).not.toContain("W-AFTER");
  });
});

describe("room isolation", () => {
  it("never reads another room s rows, even when they are handed to it", () => {
    const report = composeReport([...ownRows(), ...foreignRows()], {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
    });

    expect(report.used).toBe(4);
    for (const line of lines(report.text)) {
      expect(line).not.toContain(OTHER);
      expect(line).not.toContain("FOREIGN-QUESTION");
      expect(line).not.toContain("FOREIGN-ANSWER");
      expect(line).not.toContain("FOREIGN-NOTE");
      expect(line).not.toContain("Mallory");
      expect(line).not.toContain("Trudy");
    }
  });

  it("does not let another room s rows spend the cap", () => {
    const report = composeReport([...ownRows(), ...foreignRows()], {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 2,
    });

    expect(report.used).toBe(2);
    expect(report.capped).toBe(true);
    // The two newest rows of THIS room, which is what the budget was for.
    expect(report.text).toContain("B-1");
    expect(report.text).toContain("C-1");
    expect(report.text).not.toContain("FOREIGN");
  });

  it("composes the other room s own report from its own rows", () => {
    const offered = [...ownRows(), ...foreignRows()];
    const alpha = composeReport(offered, {
      chatId: ROOM,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
    });
    const beta = composeReport(offered, {
      chatId: OTHER,
      kind: "daily",
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      maxRows: 400,
    });

    expect(beta.used).toBe(3);
    expect(beta.text).toContain(OTHER);
    expect(beta.text).toContain("FOREIGN-QUESTION");
    for (const line of lines(beta.text)) {
      expect(line).not.toContain(ROOM);
      expect(line).not.toContain("Q-1 ");
      expect(line).not.toContain("B-1 ");
    }
    for (const line of lines(alpha.text)) expect(line).not.toContain(OTHER);
  });

  it("names the week it covers for a weekly report", () => {
    const report = composeReport(ownRows(), {
      chatId: ROOM,
      kind: "weekly",
      windowStart: local(2026, 9, 9, 9, 0),
      windowEnd: WINDOW_END,
      maxRows: 400,
    });

    // Both ends of the window on the line that names it: a weekly report covers
    // seven local days, not the day a daily report covers.
    expect(lineWith(report.text, "2026-09-09", "2026-09-16")).toBeDefined();
  });
});
