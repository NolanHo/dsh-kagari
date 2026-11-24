/**
 * The notice gate: a card is withheld for the Session the main view is holding,
 * because that Session is the one being read.
 *
 * The gate is the only place that decides this, so it is tested directly with a
 * fake retain hook — the shell's real hook only ever answers the same question.
 */
import { describe, expect, it } from "vitest";
import { noticeSuppressed } from "../src/client/index.tsx";
import type { RetainHook } from "../src/client/watcher.tsx";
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

/** A retain hook that reports every Session as held (or as not held). */
const retainOf =
  (mainView: boolean): RetainHook =>
  () =>
    mainView;

describe("noticeSuppressed", () => {
  it("withholds the notice for the Session the main view is holding", () => {
    expect(noticeSuppressed(notice("s1"), retainOf(true))).toBe(true);
  });

  it("shows it when that Session is not on screen", () => {
    expect(noticeSuppressed(notice("s1"), retainOf(false))).toBe(false);
  });

  it("never withholds a notice that names no Session", () => {
    expect(noticeSuppressed(notice(), retainOf(true))).toBe(false);
  });
});
