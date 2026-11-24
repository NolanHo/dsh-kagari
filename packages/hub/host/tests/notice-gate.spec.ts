/**
 * The notice gate: a card is withheld for the Session the main view is holding,
 * because that Session is the one being read.
 *
 * The decision is a pure function of what the shell reports about that Session,
 * which is what lets the component call the seat's stateful hook on a straight
 * line — hook order must not depend on what a notice happens to name.
 */
import { describe, expect, it } from "vitest";
import { noticeWithheld } from "../src/client/index.tsx";
import type { HubNotice } from "../src/client/stream.ts";

function notice(sessionId?: string): HubNotice {
  return {
    id: "n1",
    title: "one",
    severity: "info",
    at: 1,
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

describe("noticeWithheld", () => {
  it("withholds the notice for the Session the main view is holding", () => {
    expect(noticeWithheld(notice("s1"), true)).toBe(true);
  });

  it("shows it when that Session is not on screen", () => {
    expect(noticeWithheld(notice("s1"), false)).toBe(false);
  });

  it("never withholds a notice that names no Session", () => {
    expect(noticeWithheld(notice(), true)).toBe(false);
    expect(noticeWithheld(notice(""), true)).toBe(false);
  });
});
