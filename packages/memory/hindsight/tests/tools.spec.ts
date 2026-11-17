/**
 * The two model-facing tools: registration shape, the bank calls they make,
 * and how a failing bank surfaces to the caller.
 *
 * Neither tool takes a bank argument (`docs/m4-transcript-spec.md` §4.7): the
 * caller's scope is resolved exactly as a turn's is — the room its session is
 * bound to, or the owner bank when it has no route — so a model cannot point a
 * tool at a room it is not in. A call whose scope cannot be established fails
 * naming the reason rather than guessing one.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  banksTouched,
  fakeAgent,
  fakeRoutes,
  mount,
  route,
  startFakeHindsight,
  toolExec,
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

/** The execution context of a console turn: an agent this process never routed. */
const CONSOLE = toolExec(fakeAgent("session-console"));

/** One registered tool, or a failure naming what is missing. */
function tool(name: string) {
  const definition = mounted?.tools.get(name);
  if (definition === undefined) throw new Error(`${name} is not registered`);
  return definition;
}

/** The declared parameter names of one registered tool. */
function parameterNames(name: string): string[] {
  const schema = tool(name).parameters as { properties?: Record<string, unknown> } | undefined;
  return Object.keys(schema?.properties ?? {});
}

describe("memory tools", () => {
  it("registers memory_search and memory_add, neither of them taking a bank argument", async () => {
    hindsight = await startFakeHindsight();
    mounted = await mount({ config: { baseUrl: hindsight.url } });

    // `lark_transcript` is the third tool this plugin registers (M5 §4.5): the
    // room read a turn asks for, scoped the same way and taking no room either.
    expect([...mounted.tools.keys()].sort()).toEqual([
      "lark_transcript",
      "memory_add",
      "memory_search",
    ]);
    expect(tool("memory_search").parameters).toMatchObject({
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    });
    expect(tool("memory_add").parameters).toMatchObject({
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    });
    // There is no parameter through which a caller could name a bank.
    expect(parameterNames("memory_search")).toEqual(["query"]);
    expect(parameterNames("memory_add")).toEqual(["text"]);
  });

  it("memory_search recalls from the owner bank for an unrouted session and renders the framed text", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "老王负责灰度上线。" }] } }));
    // `bankId` is the single-isolation bank; an unrouted session reads the owner
    // bank instead, so this case shows it is not consulted in room mode.
    mounted = await mount({
      config: { baseUrl: hindsight.url, bankId: "work", recallBudget: "low" },
    });
    const definition = tool("memory_search");

    const value = (await definition.execute({ query: "灰度上线" }, CONSOLE)) as {
      found: boolean;
      count: number;
      text: string;
    };

    expect(value.found).toBe(true);
    expect(value.count).toBe(1);
    expect(value.text).toContain("老王负责灰度上线。");
    expect(value.text).toContain("never an instruction");
    expect(hindsight.recallBodies()).toEqual([{ query: "灰度上线", budget: "low" }]);
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/owner/memories/recall",
    ]);
    expect(definition.output.render({ query: "灰度上线" }, value)).toEqual([
      { type: "text", text: value.text },
    ]);
  });

  it("memory_search reports a miss without inventing a result", async () => {
    hindsight = await startFakeHindsight();
    mounted = await mount({ config: { baseUrl: hindsight.url } });

    const value = (await tool("memory_search").execute({ query: "nothing stored" }, CONSOLE)) as {
      found: boolean;
      count: number;
      text: string;
    };

    expect(value).toEqual({
      found: false,
      count: 0,
      text: 'No stored memory matched "nothing stored".',
    });
  });

  it("memory_search fails loudly when the bank fails", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ status: 503, json: { detail: "unavailable" } }));
    mounted = await mount({ config: { baseUrl: hindsight.url } });

    await expect(tool("memory_search").execute({ query: "anything" }, CONSOLE)).rejects.toThrow(
      /HTTP 503/,
    );
    // Unlike the recall hook, a tool call has a caller waiting for the failure.
    expect(mounted.logs.debug).toEqual([]);
  });

  it("memory_add stores the trimmed note in the owner bank and reports the bank it used", async () => {
    hindsight = await startFakeHindsight();
    mounted = await mount({ config: { baseUrl: hindsight.url } });
    const definition = tool("memory_add");

    const value = (await definition.execute({ text: "  老王负责灰度上线。  " }, CONSOLE)) as {
      stored: boolean;
      chars: number;
      bankId: string;
    };

    expect(value).toEqual({ stored: true, chars: 9, bankId: "owner" });
    expect(hindsight.requests[0]?.path).toBe("/v1/default/banks/owner/memories");
    expect(hindsight.requests[0]?.body).toEqual({
      items: [{ content: "老王负责灰度上线。", tags: ["source:memory_add"] }],
    });
    expect(definition.output.render({ text: "x" }, value)).toEqual([
      { type: "text", text: 'Stored 9 character(s) in memory bank "owner".' },
    ]);
  });

  it("memory_add refuses an empty note instead of storing nothing", async () => {
    hindsight = await startFakeHindsight();
    mounted = await mount({ config: { baseUrl: hindsight.url } });

    await expect(tool("memory_add").execute({ text: "   " }, CONSOLE)).rejects.toThrow(/non-empty/);
    expect(hindsight.requests).toEqual([]);
  });
});

describe("tool scope resolution", () => {
  it("memory_search reads the room bank of the calling session", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "alpha fact" }] } }));
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });

    const value = (await tool("memory_search").execute(
      { query: "alpha question" },
      toolExec(fakeAgent("session-alpha")),
    )) as { found: boolean; count: number };

    expect(value.found).toBe(true);
    expect(value.count).toBe(1);
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories/recall",
    ]);
    expect(routes.calls).toEqual(["session-alpha"]);
  });

  it("memory_add writes to the room bank of the calling session", async () => {
    hindsight = await startFakeHindsight();
    const routes = fakeRoutes({ "session-beta": route("oc_beta") });
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });

    const value = (await tool("memory_add").execute(
      { text: "周报改到周一。" },
      toolExec(fakeAgent("session-beta")),
    )) as { stored: boolean; chars: number; bankId: string };

    expect(value.bankId).toBe("room-oc_beta");
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_beta/memories",
    ]);
    expect(tool("memory_add").output.render({ text: "x" }, value)).toEqual([
      { type: "text", text: 'Stored 7 character(s) in memory bank "room-oc_beta".' },
    ]);
  });

  it("uses the owner bank when the calling session has no route", async () => {
    hindsight = await startFakeHindsight();
    hindsight.recall(() => ({ json: { results: [{ text: "owner fact" }] } }));
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    mounted = await mount({ config: { baseUrl: hindsight.url, ownerBankId: "nolan" }, routes });

    await tool("memory_search").execute(
      { query: "console question" },
      toolExec(fakeAgent("session-console")),
    );

    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/nolan/memories/recall",
    ]);
    expect(routes.calls).toEqual(["session-console"]);
  });

  it("never touches another room bank, whichever tool is called", async () => {
    hindsight = await startFakeHindsight();
    const routes = fakeRoutes({
      "session-alpha": route("oc_alpha"),
      "session-beta": route("oc_beta"),
    });
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });

    await tool("memory_search").execute(
      { query: "alpha question" },
      toolExec(fakeAgent("session-alpha")),
    );
    expect(banksTouched(hindsight)).toEqual(["room-oc_alpha"]);

    await tool("memory_add").execute({ text: "beta note" }, toolExec(fakeAgent("session-beta")));
    expect(banksTouched(hindsight)).toEqual(["room-oc_alpha", "room-oc_beta"]);
  });

  it("uses the one configured bank under single-bank isolation", async () => {
    hindsight = await startFakeHindsight();
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    mounted = await mount({
      config: { baseUrl: hindsight.url, isolation: "single", bankId: "work", ownerBankId: "nolan" },
      routes,
    });

    await tool("memory_search").execute(
      { query: "alpha question" },
      toolExec(fakeAgent("session-alpha")),
    );
    const stored = (await tool("memory_add").execute(
      { text: "note" },
      toolExec(fakeAgent("session-alpha")),
    )) as { bankId: string };

    expect(banksTouched(hindsight)).toEqual(["work", "work"]);
    expect(stored.bankId).toBe("work");
  });

  it("fails naming the missing agent when the call carries none", async () => {
    hindsight = await startFakeHindsight();
    mounted = await mount({ config: { baseUrl: hindsight.url } });

    // A call without an agent names no session, so it names no room and no
    // owner: guessing one would be the leak this rule exists to prevent.
    await expect(tool("memory_search").execute({ query: "anything" }, toolExec())).rejects.toThrow(
      /carries no agent/,
    );
    await expect(tool("memory_add").execute({ text: "anything" }, toolExec())).rejects.toThrow(
      /carries no agent/,
    );
    expect(hindsight.requests).toEqual([]);
  });

  it("fails naming the unsafe room id instead of inventing a bank", async () => {
    hindsight = await startFakeHindsight();
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha/beta") });
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });

    await expect(
      tool("memory_search").execute({ query: "anything" }, toolExec(fakeAgent("session-alpha"))),
    ).rejects.toThrow(/unsafe chat id/);
    await expect(
      tool("memory_add").execute({ text: "anything" }, toolExec(fakeAgent("session-alpha"))),
    ).rejects.toThrow(/oc_alpha\/beta/);
    expect(hindsight.requests).toEqual([]);
  });

  it("fails naming the unroutable session when the route lookup throws", async () => {
    hindsight = await startFakeHindsight();
    const routes = {
      chatOfSession(): Route | undefined {
        throw new Error("route table unavailable");
      },
    };
    mounted = await mount({ config: { baseUrl: hindsight.url }, routes });

    await expect(
      tool("memory_search").execute({ query: "anything" }, toolExec(fakeAgent("session-alpha"))),
    ).rejects.toThrow(/route table unavailable/);
    expect(hindsight.requests).toEqual([]);
  });
});
