/**
 * Plugin lifecycle and configuration: an inactive plugin registers nothing,
 * disposal releases what activation registered, and the SPEC §4.3 defaults are
 * the ones a profile gets by saying nothing — now including the two fields
 * `docs/m4-transcript-spec.md` §4.7 adds: `isolation` (default `room`) and
 * `ownerBankId` (default `owner`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Config, resolveConfig } from "../src/index.ts";
import type { MemoryConfig } from "../src/index.ts";
import { PLUGIN_NAME } from "../src/config.ts";
import { fakeObserve, firePreStep, mount, startFakeHindsight, userMessage } from "./harness.ts";
import type { FakeHindsight, Mounted } from "./harness.ts";

/** The SPEC §4.3 block, written out once so a default drift fails here. */
const SPEC_DEFAULTS = {
  enabled: true,
  baseUrl: "http://127.0.0.1:8888",
  bankId: "assistant",
  isolation: "room",
  ownerBankId: "owner",
  recallEnabled: true,
  recallBudget: "mid",
  recallMaxChars: 2000,
  ingestEnabled: true,
  ingestIntervalMs: 300_000,
  ingestBatchSize: 50,
  includeOutbound: false,
  requestTimeoutMs: 10_000,
  retainTimeoutMs: 180_000,
};

let hindsight: FakeHindsight | undefined;
let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await hindsight?.close();
  hindsight = undefined;
  vi.useRealTimers();
});

describe("configuration", () => {
  it("resolves the SPEC §4.3 defaults", () => {
    expect(Config({})).toEqual(SPEC_DEFAULTS);
    expect(resolveConfig({})).toEqual(SPEC_DEFAULTS);
  });

  it("rejects numbers no request or timer could use", () => {
    expect(() => resolveConfig({ ingestIntervalMs: 0 })).toThrow(/ingestIntervalMs/);
    expect(() => resolveConfig({ ingestBatchSize: 0 })).toThrow(/ingestBatchSize/);
    expect(() => resolveConfig({ requestTimeoutMs: 0 })).toThrow(/requestTimeoutMs/);
    expect(() => resolveConfig({ retainTimeoutMs: 0 })).toThrow(/retainTimeoutMs/);
    expect(() => resolveConfig({ recallMaxChars: -1 })).toThrow(/recallMaxChars/);
    expect(() => resolveConfig({ ingestIntervalMs: 1.5 })).toThrow(/ingestIntervalMs/);
  });

  it("trims a trailing slash off the configured base URL", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "hit" }] } }));
    mounted = await mount({ config: { baseUrl: `${hindsight.url}/` } });

    await firePreStep(mounted, { messages: [userMessage("question")] });

    // No routes service in this process: the turn is the owner's console.
    expect(hindsight.requests[0]?.path).toBe("/v1/default/banks/owner/memories/recall");
  });

  it("accepts the isolation switch and a pinned owner bank", () => {
    expect(Config({ isolation: "single" })).toEqual({ ...SPEC_DEFAULTS, isolation: "single" });
    expect(resolveConfig({ isolation: "single", bankId: "work", ownerBankId: "nolan" })).toEqual({
      ...SPEC_DEFAULTS,
      isolation: "single",
      bankId: "work",
      ownerBankId: "nolan",
    });
  });

  it("rejects an isolation mode that is neither of the two", () => {
    expect(() => Config({ isolation: "rooms" } as unknown as MemoryConfig)).toThrow(/isolation/);
  });
});

describe("lifecycle", () => {
  it("registers nothing at all when disabled", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "should not be injected" }] } }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const observe = fakeObserve([]);
    mounted = await mount({
      config: { enabled: false, baseUrl: hindsight.url, ingestIntervalMs: 10 },
      observe,
    });
    const offered = [userMessage("what did we decide?")];

    const decision = await firePreStep(mounted, { messages: offered });
    await vi.advanceTimersByTimeAsync(1000);

    expect(mounted.tools.size).toBe(0);
    expect(observe.pendingCalls).toEqual([]);
    expect(hindsight.requests).toEqual([]);
    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
  });

  it("releases the recall listener at disposal", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "recalled once" }] } }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });
    const target = { ctx: mounted.ctx };

    const first = await firePreStep(target, { messages: [userMessage("question")] });
    expect(first.kind === "enter" && first.messages).toHaveLength(2);

    await mounted.dispose();
    mounted = undefined;
    const offered = [userMessage("question again")];
    const second = await firePreStep(target, { messages: offered });

    expect(second.kind).toBe("enter");
    if (second.kind !== "enter") return;
    expect(second.messages).toBe(offered);
    expect(hindsight.recallBodies()).toHaveLength(1);
  });

  it("drops a recall the character cap leaves no room for", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "a fact" }] } }));
    mounted = await mount({ config: { baseUrl: hindsight.url, recallMaxChars: 0 } });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
  });
});

describe("plugin identity", () => {
  it("names the plugin the way the loader and the injection source spell it", () => {
    expect(PLUGIN_NAME).toBe("memory-hindsight");
  });
});
