import { describe, expect, it } from "vitest";
import { EventQueue } from "../src/event-queue.ts";

describe("EventQueue", () => {
  it("rejects a reader already waiting when the producer fails", async () => {
    const queue = new EventQueue();
    const waiting = queue.next();
    const failure = new Error("producer failed");
    queue.fail(failure);

    await expect(waiting).rejects.toBe(failure);
    await expect(queue.next()).rejects.toBe(failure);
  });

  it("delivers queued values before failure", async () => {
    const queue = new EventQueue();
    const first = queue.next();
    queue.push({ kind: "text_delta", text: "working" });
    await expect(first).resolves.toEqual({
      done: false,
      value: { kind: "text_delta", text: "working" },
    });

    const waiting = queue.next();
    queue.fail(new Error("after output"));
    await expect(waiting).rejects.toThrow("after output");
  });
});
