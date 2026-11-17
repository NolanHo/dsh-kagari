/**
 * The Hindsight client is no longer bound to a bank at construction: every call
 * names the bank it addresses, and the fake server's recorded paths are the
 * evidence that no other bank was touched.
 *
 * This is the mechanical half of the isolation rule (`docs/m4-transcript-spec.md`
 * §4.7): a client that still held a bank would be a place where one could be
 * addressed without the caller ever naming it, and the boundary would then
 * depend on every call site remembering to pass the right one.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHindsightClient } from "../src/hindsight.ts";
import type { HindsightClient } from "../src/hindsight.ts";
import { bankOfPath, banksTouched, startFakeHindsight } from "./harness.ts";
import type { FakeHindsight } from "./harness.ts";

let hindsight: FakeHindsight | undefined;

afterEach(async () => {
  await hindsight?.close();
  hindsight = undefined;
});

/**
 * A client over the running fake server. Nothing here names a bank: that is
 * the point of the constructor's shape.
 * @returns the client every case below drives.
 */
function client(): HindsightClient {
  if (hindsight === undefined) throw new Error("fake Hindsight is not running");
  return createHindsightClient({
    baseUrl: hindsight.url,
    recallBudget: "mid",
    requestTimeoutMs: 2000,
    retainTimeoutMs: 2000,
  });
}

describe("per-call bank addressing", () => {
  it("recalls from the bank named at the call", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "老王负责灰度上线。" }] } }));

    await expect(client().recall("room-oc_alpha", "灰度上线谁负责？")).resolves.toEqual([
      "老王负责灰度上线。",
    ]);

    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories/recall",
    ]);
    expect(hindsight.recallBodies()).toEqual([{ query: "灰度上线谁负责？", budget: "mid" }]);
    expect(banksTouched(hindsight)).toEqual(["room-oc_alpha"]);
  });

  it("retains into the bank named at the call", async () => {
    hindsight = await startFakeHindsight();

    await client().retain("room-oc_beta", [{ content: "周报改到周一。", tags: ["chat:oc_beta"] }]);

    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_beta/memories",
    ]);
    expect(hindsight.requests[0]?.body).toEqual({
      items: [{ content: "周报改到周一。", tags: ["chat:oc_beta"] }],
    });
    expect(banksTouched(hindsight)).toEqual(["room-oc_beta"]);
  });

  it("addresses two banks from one client as two paths", async () => {
    hindsight = await startFakeHindsight();
    const shared = client();

    await shared.recall("room-oc_alpha", "alpha question");
    await shared.retain("room-oc_beta", [{ content: "beta note" }]);
    await shared.recall("owner", "owner question");

    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories/recall",
      "/v1/default/banks/room-oc_beta/memories",
      "/v1/default/banks/owner/memories/recall",
    ]);
    expect(banksTouched(hindsight)).toEqual(["room-oc_alpha", "room-oc_beta", "owner"]);
  });

  it("issues nothing until a call names a bank", async () => {
    hindsight = await startFakeHindsight();
    const untouched = client();

    // Constructing a client over a live server reaches no bank on its own,
    // and an empty retain is not a request to nowhere.
    expect(hindsight.requests).toEqual([]);
    await untouched.retain("room-oc_alpha", []);
    expect(hindsight.requests).toEqual([]);
  });

  it("never addresses a bank the caller did not name", async () => {
    hindsight = await startFakeHindsight();
    const shared = client();
    const named = ["room-oc_alpha", "owner"];

    await shared.recall("room-oc_alpha", "one");
    await shared.retain("owner", [{ content: "two" }]);
    await shared.recall("room-oc_alpha", "three");

    expect(banksTouched(hindsight)).toEqual(["room-oc_alpha", "owner", "room-oc_alpha"]);
    expect(banksTouched(hindsight).every((bank) => named.includes(bank))).toBe(true);
  });

  it("never lets an unsafe bank name widen the path", async () => {
    hindsight = await startFakeHindsight();
    const unsafe = "room-a/b";
    const escaped = `/v1/default/banks/${encodeURIComponent(unsafe)}/memories/recall`;
    let failure: unknown;

    await client()
      .recall(unsafe, "question")
      .catch((error: unknown) => {
        failure = error;
      });

    const paths = hindsight.requests.map((request) => request.path);
    if (failure === undefined) {
      // Escaped into one segment: the request stays inside the bank the caller
      // named instead of turning the separator into a second path piece.
      expect(paths).toEqual([escaped]);
      expect(bankOfPath(paths[0] ?? "")).toBe(encodeURIComponent(unsafe));
    } else {
      // Or refused before the wire — but refused *for this reason*, not because
      // the call never got as far as building a URL.
      expect(paths).toEqual([]);
      expect(String(failure)).toMatch(/bank|unsafe/i);
    }
  });
});
