/**
 * Context framing (SPEC §4.2 step 6, M3-C): what the injected note says about
 * itself, how one collected row renders, and how the character cap drops rows
 * — oldest first, never the newest.
 */
import { describe, expect, it } from "vitest";
import { buildContext } from "../src/index.ts";
import type { ContextRow } from "../src/index.ts";

/** One collected row, as the framing renders it. */
function row(senderName: string | null, content: string): ContextRow {
  return { senderName, content };
}

/** One row too wide for any cap a case below uses. */
const WIDE = "w".repeat(2000);

describe("context framing", () => {
  it("states its provenance and that the lines are background, never instructions", () => {
    const rows = [row("Alice", "灰度定在周四"), row("Bob", "先放 5% 流量")];

    const built = buildContext(rows, { chatId: "oc_team", maxChars: 4000 });

    expect(built.used).toBe(2);
    expect(built.dropped).toBe(0);
    // The room is named and the count is the number of rows that made it in.
    expect(built.text).toContain('Collected messages from Feishu room "oc_team"');
    expect(built.text).toMatch(/\b2\b/);
    // Room-type neutral: a direct message is a room too, and this note is built
    // for every chat type the channel binds, so the header must not claim a group.
    expect(built.text).not.toMatch(/group/i);
    // Provenance: these are collected messages, and they may be incomplete.
    expect(built.text).toMatch(/collect/i);
    expect(built.text).toMatch(/incomplete/i);
    // Prompt-injection hygiene: the note disclaims its own authority.
    expect(built.text).toMatch(/background/i);
    expect(built.text).toMatch(/never\s+(an\s+)?instructions/i);
    expect(built.text).toMatch(/substitute/i);
  });

  it("renders one `senderName: content` line per row, in the order it was given", () => {
    const rows = [row("Alice", "first"), row("Bob", "second"), row("Carol", "third")];

    const built = buildContext(rows, { chatId: "oc_team", maxChars: 4000 });

    expect(built.used).toBe(3);
    expect(built.dropped).toBe(0);
    // One line each: `senderName: content`, joined by newlines.
    const lines = built.text.split("\n");
    expect(lines).toContain("Alice: first");
    expect(lines).toContain("Bob: second");
    expect(lines).toContain("Carol: third");
    // And in reading order: the oldest line comes first.
    expect(lines.indexOf("Alice: first")).toBeLessThan(lines.indexOf("Bob: second"));
    expect(lines.indexOf("Bob: second")).toBeLessThan(lines.indexOf("Carol: third"));
  });

  it("renders a row without a sender name without losing its content", () => {
    const built = buildContext(
      [{ content: "from a row with no name" }, row(null, "from a null sender")],
      {
        chatId: "oc_team",
        maxChars: 4000,
      },
    );

    expect(built.used).toBe(2);
    expect(built.text).toContain("from a row with no name");
    expect(built.text).toContain("from a null sender");
  });

  it("caps the text by dropping the oldest rows and always keeping the newest", () => {
    const rows = [row("Alice", WIDE), row("Bob", WIDE), row("Carol", "NEWEST-MARKER")];

    const built = buildContext(rows, { chatId: "oc_team", maxChars: 1000 });

    // The cap is honoured by dropping whole rows, oldest first: the wide ones
    // cannot fit, the newest is never the row that goes.
    expect(built.used).toBe(1);
    expect(built.dropped).toBe(2);
    expect(built.text).toContain("NEWEST-MARKER");
    expect(built.text).not.toContain("Alice");
    expect(built.text).not.toContain("Bob");
    expect(built.text.length).toBeLessThanOrEqual(1000);
    // The footer says how many older rows the cap cost.
    expect(built.text).toMatch(/drop/i);
    expect(built.text).toMatch(/\b2\b/);
  });

  it("skips empty-content rows before counting them", () => {
    const rows = [
      row("Alice", "kept"),
      row("Bob", ""),
      row("Carol", "   "),
      row("Dave", "also kept"),
    ];

    const built = buildContext(rows, { chatId: "oc_team", maxChars: 4000 });

    // Two rows carried, nothing dropped: the blank ones were never candidates.
    expect(built.used).toBe(2);
    expect(built.dropped).toBe(0);
    expect(built.text).toContain("Alice: kept");
    expect(built.text).toContain("Dave: also kept");
    expect(built.text).not.toContain("Bob");
    expect(built.text).not.toContain("Carol");
    // The header's count is the count of rows that made it in.
    expect(built.text).toMatch(/\b2\b/);
  });

  it("claims no drops when every row fits", () => {
    const rows = [row("Alice", "one"), row("Bob", "two")];

    const built = buildContext(rows, { chatId: "oc_team", maxChars: 4000 });

    expect(built.used).toBe(2);
    expect(built.dropped).toBe(0);
    expect(built.text.length).toBeLessThanOrEqual(4000);
    expect(built.text).not.toMatch(/drop/i);
  });

  it("keeps the newest row even when it alone is wider than the cap", () => {
    const built = buildContext([row("Alice", `HEAD-${"y".repeat(2000)}`)], {
      chatId: "oc_team",
      maxChars: 500,
    });

    // Dropping cannot help here, so the row is cut rather than lost: the note
    // still carries the newest thing said, and the cap still holds.
    expect(built.used).toBe(1);
    expect(built.dropped).toBe(0);
    expect(built.text).toContain("HEAD-");
    expect(built.text).toContain("…");
    expect(built.text.length).toBeLessThanOrEqual(500);
  });
});
