/**
 * The client's two deadlines, against a fake Hindsight server that holds
 * requests open: recall is bounded by `requestTimeoutMs`, retain by
 * `retainTimeoutMs`. Retain is synchronous server-side (it answers only once
 * the extraction model has read the batch), so bounding it with the recall
 * deadline aborts a request the service still completes — the stored facts
 * land, the caller sees a failure, and the next pass hands the same rows over
 * again. These cases pin that retain outlives the recall deadline.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHindsightClient } from "../src/hindsight.ts";
import { startFakeHindsight } from "./harness.ts";
import type { FakeHindsight } from "./harness.ts";

let hindsight: FakeHindsight | undefined;

afterEach(async () => {
  await hindsight?.close();
  hindsight = undefined;
});

/** The `timeout` of a rejection, or `undefined` when it settled in time. */
const outcomeOf = async (
  work: Promise<void>,
  withinMs: number,
): Promise<"settled" | "aborted" | "pending"> =>
  await Promise.race([
    work.then(
      () => "settled" as const,
      () => "aborted" as const,
    ),
    new Promise<"pending">((resolve) => {
      setTimeout(() => {
        resolve("pending");
      }, withinMs);
    }),
  ]);

describe("client deadlines", () => {
  it("lets retain outlive requestTimeoutMs when retainTimeoutMs is longer", async () => {
    hindsight = await startFakeHindsight();
    hindsight.retain(() => ({ hang: true }));
    const client = createHindsightClient({
      baseUrl: hindsight.url,
      recallBudget: "mid",
      requestTimeoutMs: 60,
      retainTimeoutMs: 5000,
    });
    const work = client.retain("room-oc_alpha", [{ content: "紫罗兰在多伦多" }]);
    work.catch(() => {
      /* the server closes this request in afterEach */
    });
    // Well past the recall deadline: a retain still bounded by it would already
    // have rejected with `The operation was aborted due to timeout`.
    expect(await outcomeOf(work, 400)).toBe("pending");
    expect(hindsight.requests.map((entry) => entry.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories",
    ]);
  });

  it("still aborts retain at its own deadline", async () => {
    hindsight = await startFakeHindsight();
    hindsight.retain(() => ({ hang: true }));
    const client = createHindsightClient({
      baseUrl: hindsight.url,
      recallBudget: "mid",
      requestTimeoutMs: 60_000,
      retainTimeoutMs: 80,
    });
    const started = Date.now();
    await expect(client.retain("owner", [{ content: "天蝎座" }])).rejects.toThrow(/aborted/i);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("bounds recall by requestTimeoutMs regardless of retainTimeoutMs", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ hang: true }));
    const client = createHindsightClient({
      baseUrl: hindsight.url,
      recallBudget: "mid",
      requestTimeoutMs: 80,
      retainTimeoutMs: 60_000,
    });
    const started = Date.now();
    await expect(client.recall("room-oc_alpha", "紫罗兰在哪个国家")).rejects.toThrow(/aborted/i);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
