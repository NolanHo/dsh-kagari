/**
 * The notice gate: a card is withheld for the Session the main view is holding,
 * because that Session is the one being read.
 *
 * The gate is the only place that decides this, so it is tested directly with a
 * retain double. The double applies the selector to a real retain value — the
 * shell's hook does the same thing — which is what makes the "no Session" case
 * meaningful.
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

/** A retain hook like the shell's: it hands the selector a retain value. */
const retainOf =
  (mainView: boolean): RetainHook =>
  (_sessionId, selector) =>
    selector(mainView ? { retainedBy: { mainView: 1 } } : undefined);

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

  it("asks the shell even for a notice that names no Session", () => {
    // The seat hook is stateful: it must be called on every render, so the
    // empty identity goes to the shell instead of short-circuiting before it.
    let calls = 0;
    const retain: RetainHook = (_sessionId, selector) => {
      calls += 1;
      return selector({ retainedBy: { mainView: 1 } });
    };
    expect(noticeSuppressed(notice(), retain)).toBe(false);
    expect(calls).toBe(1);
  });
});
