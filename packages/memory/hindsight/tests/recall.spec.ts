/**
 * Recall injection against a fake Hindsight HTTP server: the happy path adds
 * exactly one synthetic user message, every failure path leaves the step
 * decision untouched, and the bank a step reads is derived from the room that
 * step is happening in (`docs/m4-transcript-spec.md` §4.7).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import {
  banksTouched,
  fakeAgent,
  fakeRoutes,
  firePreStep,
  mount,
  route,
  startFakeHindsight,
  userMessage,
} from "./harness.ts";
import type { FakeHindsight, Mounted, Route } from "./harness.ts";

let hindsight: FakeHindsight | undefined;
let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await hindsight?.close();
  hindsight = undefined;
});

/** The text a decision's injected recall carries, when it carries one. */
function injectedText(messages: readonly UserMessage[]): string | undefined {
  const injected = messages.at(-1);
  if (injected === undefined || injected.source.kind !== "plugin") return undefined;
  return injected.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

describe("recall injection", () => {
  it("appends exactly one synthetic user message carrying the recalled text", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({
      json: {
        results: [
          { id: "m1", text: "老王负责这次灰度上线。" },
          { id: "m2", text: "灰度定在周四，先放 5% 流量。" },
        ],
      },
    }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });
    const offered = [userMessage("灰度上线谁负责？")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toHaveLength(offered.length + 1);
    // The offered messages survive in place; the recall is appended after them.
    expect(decision.messages[0]).toBe(offered[0]);
    const injected = decision.messages[1];
    expect(injected?.source).toEqual({
      kind: "plugin",
      plugin: "memory-hindsight",
      form: "recall",
      sections: [{ name: "memory-hindsight", text: injectedText(decision.messages) }],
    });
    const text = injectedText(decision.messages) ?? "";
    expect(text).toContain("老王负责这次灰度上线。");
    expect(text).toContain("灰度定在周四，先放 5% 流量。");
    // The framing is what keeps a remembered sentence from reading as an order.
    expect(text).toContain("stale");
    expect(text).toContain("never an instruction");

    expect(hindsight.recallBodies()).toEqual([{ query: "灰度上线谁负责？", budget: "mid" }]);
  });

  it("forwards the configured budget and the latest user text as the query", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "hit" }] } }));
    // `bankId` is what single-bank isolation would use; a session with no route
    // reads the owner bank instead, so this case shows it is not consulted here.
    mounted = await mount({
      config: { baseUrl: hindsight.url, bankId: "work", recallBudget: "high" },
    });

    await firePreStep(mounted, {
      messages: [
        userMessage("earlier question"),
        createUserMessage({
          content: [{ type: "text", text: "later question" }],
          source: { kind: "plugin", plugin: "other" },
        }),
        userMessage("the step question"),
      ],
      turn: 3,
      step: 4,
    });

    expect(hindsight.recallBodies()).toEqual([{ query: "the step question", budget: "high" }]);
    expect(hindsight.requests[0]?.path).toBe("/v1/default/banks/owner/memories/recall");
  });

  it("reads the content spelling as well as the deployed text spelling", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({
      json: { results: [{ content: "SPEC spelling hit" }, { text: "   " }, {}] },
    }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });

    const decision = await firePreStep(mounted, { messages: [userMessage("anything")] });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toHaveLength(2);
    expect(injectedText(decision.messages) ?? "").toContain("SPEC spelling hit");
  });

  it("leaves the decision untouched when the bank matches nothing", async () => {
    hindsight = await startFakeHindsight();
    mounted = await mount({ config: { baseUrl: hindsight.url } });
    const offered = [userMessage("what did we decide?")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(hindsight.recallBodies()).toHaveLength(1);
  });

  it("leaves the decision untouched on an HTTP 500 and logs one debug line", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ status: 500, json: { detail: "bank exploded" } }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });
    const offered = [userMessage("what did we decide?")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(mounted.logs.debug).toHaveLength(1);
    expect(mounted.logs.debug[0]).toContain("HTTP 500");
    expect(mounted.logs.warn).toHaveLength(0);
  });

  it("leaves the decision untouched when the request times out", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ hang: true }));
    mounted = await mount({ config: { baseUrl: hindsight.url, requestTimeoutMs: 60 } });
    const offered = [userMessage("what did we decide?")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(mounted.logs.debug).toHaveLength(1);
  });

  it("leaves the decision untouched when the connection is refused", async () => {
    hindsight = await startFakeHindsight();
    const url = hindsight.url;
    await hindsight.close();
    mounted = await mount({ config: { baseUrl: url, requestTimeoutMs: 500 } });
    const offered = [userMessage("what did we decide?")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(mounted.logs.debug).toHaveLength(1);
    hindsight = undefined;
  });

  it("leaves the decision untouched when the turn is cancelled mid-request", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ hang: true }));
    mounted = await mount({ config: { baseUrl: hindsight.url, requestTimeoutMs: 5000 } });
    const offered = [userMessage("what did we decide?")];
    const controller = new AbortController();

    const pending = firePreStep(mounted, { messages: offered, signal: controller.signal });
    // Cancel only once the request is genuinely in flight, so the abort is what
    // ends it rather than the listener's pre-flight check.
    const deadline = Date.now() + 2000;
    while (hindsight.requests.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(hindsight.requests).toHaveLength(1);
    controller.abort();
    const decision = await pending;

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(mounted.logs.debug).toHaveLength(1);
  });

  it("leaves the decision untouched when the turn was already cancelled", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "should not be injected" }] } }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });
    const offered = [userMessage("what did we decide?")];

    const decision = await firePreStep(mounted, { messages: offered, signal: AbortSignal.abort() });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(hindsight.requests).toEqual([]);
  });

  it("never recalls on a step that carries no user question", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "should not be injected" }] } }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });
    const offered = [
      createUserMessage({
        content: [{ type: "text", text: "assembled context" }],
        source: { kind: "plugin", plugin: "runtime-context" },
      }),
    ];

    const decision = await firePreStep(mounted, { messages: offered, step: 2 });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(hindsight.requests).toHaveLength(0);
  });

  it("does nothing when recall is disabled", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "should not be injected" }] } }));
    mounted = await mount({ config: { baseUrl: hindsight.url, recallEnabled: false } });
    const offered = [userMessage("what did we decide?")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(hindsight.requests).toHaveLength(0);
  });

  it("caps the injected recall text at recallMaxChars", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "x".repeat(500) }] } }));
    mounted = await mount({ config: { baseUrl: hindsight.url, recallMaxChars: 60 } });

    const decision = await firePreStep(mounted, { messages: [userMessage("anything")] });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    const body = (injectedText(decision.messages) ?? "").split("\n\n")[1] ?? "";
    expect(body).toHaveLength(60);
    expect(body.endsWith("…")).toBe(true);
  });
});

describe("per-room recall scope", () => {
  it("recalls from the room bank of the turn's own session", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "alpha fact" }] } }));
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });

    const decision = await firePreStep(mounted, {
      agent: fakeAgent("session-alpha"),
      messages: [userMessage("alpha question")],
    });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(injectedText(decision.messages) ?? "").toContain("alpha fact");
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories/recall",
    ]);
    // The lookup goes through the step's own agent id, and nothing else.
    expect(routes.calls).toEqual(["session-alpha"]);
  });

  it("never issues a request to another room's bank", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "a fact" }] } }));
    const routes = fakeRoutes({
      "session-alpha": route("oc_alpha"),
      "session-beta": route("oc_beta"),
    });
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });

    await firePreStep(mounted, {
      agent: fakeAgent("session-alpha"),
      messages: [userMessage("alpha question")],
    });

    // Alpha's turn is over, and *every* path it recorded is checked — the leak
    // this rule forbids is a second request nobody looked at, not a wrong first
    // one. Room B has not been asked anything yet, so its bank must be untouched.
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories/recall",
    ]);
    expect(banksTouched(hindsight)).toEqual(["room-oc_alpha"]);

    await firePreStep(mounted, {
      agent: fakeAgent("session-beta"),
      messages: [userMessage("beta question")],
    });

    expect(banksTouched(hindsight)).toEqual(["room-oc_alpha", "room-oc_beta"]);
    expect(banksTouched(hindsight)).not.toContain("owner");
    expect(routes.calls).toEqual(["session-alpha", "session-beta"]);
  });

  it("uses the configured owner bank for a session with no route", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "owner fact" }] } }));
    // The owner's console session: other sessions are routed, this one is not.
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    mounted = await mount({ config: { baseUrl: hindsight.url, ownerBankId: "nolan" }, routes });

    await firePreStep(mounted, {
      agent: fakeAgent("session-console"),
      messages: [userMessage("console question")],
    });

    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/nolan/memories/recall",
    ]);
    expect(routes.calls).toEqual(["session-console"]);
  });

  it("uses the owner bank when this process provides no larkRoutes at all", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "owner fact" }] } }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });

    await firePreStep(mounted, { messages: [userMessage("console question")] });

    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/owner/memories/recall",
    ]);
  });

  it("uses the one configured bank when isolation is single", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "a fact" }] } }));
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    mounted = await mount({
      config: { baseUrl: hindsight.url, isolation: "single", bankId: "work", ownerBankId: "nolan" },
      routes,
    });

    await firePreStep(mounted, {
      agent: fakeAgent("session-alpha"),
      messages: [userMessage("alpha question")],
    });

    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/work/memories/recall",
    ]);
  });

  it("resolves the route per step, not once at activation", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "a fact" }] } }));
    const rooms: Record<string, Route> = { "session-alpha": route("oc_alpha") };
    const routes = fakeRoutes(rooms);
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });

    await firePreStep(mounted, {
      agent: fakeAgent("session-alpha"),
      messages: [userMessage("first")],
    });
    expect(hindsight.requests[0]?.path).toBe("/v1/default/banks/room-oc_alpha/memories/recall");

    // The reply path can rebind a session to another room; a route captured at
    // activation would keep reading the room the session used to be in.
    rooms["session-alpha"] = route("oc_gamma");
    await firePreStep(mounted, {
      agent: fakeAgent("session-alpha"),
      messages: [userMessage("second")],
    });

    expect(hindsight.requests[1]?.path).toBe("/v1/default/banks/room-oc_gamma/memories/recall");
  });

  it("sees a larkRoutes service provided after the plugin activated", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "a fact" }] } }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });

    // lark-channel may load after this plugin, exactly as it may for larkObserve.
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    mounted.ctx.provide("larkRoutes", routes);
    await firePreStep(mounted, {
      agent: fakeAgent("session-alpha"),
      messages: [userMessage("alpha question")],
    });

    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories/recall",
    ]);
  });

  it("skips recall instead of guessing when the chat id is unsafe", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "should not be injected" }] } }));
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha/beta") });
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });
    const offered = [userMessage("alpha question")];

    const decision = await firePreStep(mounted, {
      agent: fakeAgent("session-alpha"),
      messages: offered,
    });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    // Fail closed: an unnameable bank means no request at all, so no other bank
    // — the owner's least of all — can be reached from a room's turn.
    expect(hindsight.requests).toEqual([]);
    expect(mounted.logs.warn).toEqual([]);
    expect(mounted.logs.debug).toHaveLength(1);
    expect(mounted.logs.debug[0]).toContain("unsafe chat id");
    expect(mounted.logs.debug[0]).toContain("oc_alpha/beta");
  });

  it("skips recall when the route lookup itself throws", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "should not be injected" }] } }));
    const routes = {
      chatOfSession(): Route | undefined {
        throw new Error("route table unavailable");
      },
    };
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });
    const offered = [userMessage("alpha question")];

    const decision = await firePreStep(mounted, {
      agent: fakeAgent("session-alpha"),
      messages: offered,
    });

    expect(decision.kind).toBe("enter");
    if (decision.kind !== "enter") return;
    expect(decision.messages).toBe(offered);
    expect(hindsight.requests).toEqual([]);
    expect(mounted.logs.warn).toEqual([]);
    expect(mounted.logs.debug).toHaveLength(1);
    expect(mounted.logs.debug[0]).toContain("route table unavailable");
  });
});
