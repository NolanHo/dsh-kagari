/**
 * The settle window: a finished turn reaches the inbox only after the Session
 * has been quiet for the window and owns no live background job.
 *
 * The timer is a double, so "ten seconds later" is one call here.
 */
import { describe, expect, it } from "vitest";
import { CompletionQueue, type SettleTimer } from "../src/session/settle.ts";
import type { EntryInput } from "../src/session/map.ts";

/** A timer the test advances by hand. */
function fakeTimer(): SettleTimer & {
  advance(): void;
  armed(): number;
  cleared(): number;
  lastDelay(): number;
} {
  const callbacks = new Map<number, () => void>();
  let next = 0;
  let cleared = 0;
  let lastDelay = 0;
  return {
    set(callback, ms) {
      next += 1;
      lastDelay = ms;
      callbacks.set(next, callback);
      return next;
    },
    clear(handle) {
      if (callbacks.delete(handle as number)) cleared += 1;
    },
    advance() {
      const pending = [...callbacks.entries()];
      callbacks.clear();
      for (const [, callback] of pending) callback();
    },
    armed() {
      return callbacks.size;
    },
    cleared() {
      return cleared;
    },
    lastDelay() {
      return lastDelay;
    },
  };
}

/** One completion entry, as the mapper produces it. */
function entry(title: string): EntryInput {
  return {
    kind: "session.completed",
    source: "dsh",
    externalId: "session-1",
    title,
    severity: "info",
    notify: "push",
    link: { sessionId: "session-1" },
    upsert: true,
  };
}

/** A queue over one fake timer and one job answer. */
function queueWith(runningJobs: () => boolean): {
  queue: CompletionQueue;
  delivered: EntryInput[];
  timer: ReturnType<typeof fakeTimer>;
} {
  const timer = fakeTimer();
  const delivered: EntryInput[] = [];
  const queue = new CompletionQueue(timer, 10_000, (next) => delivered.push(next), {
    hasRunningJobs: runningJobs,
  });
  return { queue, delivered, timer };
}

describe("CompletionQueue", () => {
  it("delivers once the window passes with nothing running", () => {
    const { queue, delivered, timer } = queueWith(() => false);
    queue.arm("session-1", entry("跑完了"));
    // The window itself is part of the contract: a zero delay would deliver
    // the moment a turn ends, which is the behaviour this replaced.
    expect(timer.lastDelay()).toBe(10_000);
    expect(delivered).toHaveLength(0);
    expect(queue.pending("session-1")).toBe(true);

    timer.advance();
    expect(delivered.map((item) => item.title)).toEqual(["跑完了"]);
    expect(queue.pending("session-1")).toBe(false);
  });

  it("drops the completion when the Session gets busy again", () => {
    const { queue, delivered, timer } = queueWith(() => false);
    queue.arm("session-1", entry("跑完了"));
    // A turn started before the window elapsed.
    queue.cancel("session-1");

    timer.advance();
    expect(delivered).toHaveLength(0);
    expect(queue.pending("session-1")).toBe(false);
  });

  it("replaces an earlier completion instead of stacking a second one", () => {
    const { queue, delivered, timer } = queueWith(() => false);
    queue.arm("session-1", entry("第一次"));
    queue.arm("session-1", entry("第二次"));

    timer.advance();
    expect(delivered.map((item) => item.title)).toEqual(["第二次"]);
    expect(timer.cleared()).toBe(1);
  });

  it("keeps waiting while a background job is still running", () => {
    let running = true;
    const { queue, delivered, timer } = queueWith(() => running);
    queue.arm("session-1", entry("跑完了"));

    timer.advance();
    expect(delivered).toHaveLength(0);
    expect(queue.pending("session-1")).toBe(true);

    running = false;
    timer.advance();
    expect(delivered.map((item) => item.title)).toEqual(["跑完了"]);
  });

  it("sequences two Sessions independently", () => {
    const { queue, delivered, timer } = queueWith(() => false);
    queue.arm("session-1", entry("一"));
    queue.arm("session-2", { ...entry("二"), externalId: "session-2" });

    timer.advance();
    expect(delivered.map((item) => item.title)).toEqual(["一", "二"]);
  });

  it("drops every waiting completion on dispose", () => {
    const { queue, delivered, timer } = queueWith(() => false);
    queue.arm("session-1", entry("跑完了"));
    queue.dispose();

    timer.advance();
    expect(delivered).toHaveLength(0);
    expect(queue.pending("session-1")).toBe(false);
  });
});
