/**
 * Bank resolution: the one exported pure function that decides which Hindsight
 * bank a turn — and therefore a recall injection, an ingest pass, or a tool
 * call — may address.
 *
 * The rule these cases pin (`docs/m4-transcript-spec.md` §4.7, owner-confirmed):
 * a bank is *derived*, never chosen. A routed session reads `room-<chatId>`; a
 * session with no route reads the configured owner bank; a deployment pinned to
 * `isolation: 'single'` reads the one configured `bankId`. Nothing else is
 * reachable, which is the whole point of putting the boundary in a bank instead
 * of a tag filter.
 *
 * A chat id that is not a safe token is **rejected**, not escaped: an escaped
 * name is a bank nobody named, and the design's premise is that real chat ids
 * (`oc_…`/`ou_…`) are already safe, so anything else is a bug worth surfacing
 * rather than a name worth inventing.
 */
import { describe, expect, it } from "vitest";
import { bankForTurn, resolveConfig } from "../src/index.ts";
import { fakeRoutes, route } from "./harness.ts";

describe("bankForTurn", () => {
  it("gives a routed session its own room bank", () => {
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    const config = resolveConfig({ bankId: "work", ownerBankId: "nolan" });

    expect(bankForTurn(routes, "session-alpha", config)).toBe("room-oc_alpha");
  });

  it("derives the bank from the chat id verbatim, for p2p rooms too", () => {
    const routes = fakeRoutes({
      "session-p2p": route("ou_9f8e7d", "p2p"),
      "session-dashed": route("oc_1a2b-3C_4"),
    });
    const config = resolveConfig({});

    expect(bankForTurn(routes, "session-p2p", config)).toBe("room-ou_9f8e7d");
    expect(bankForTurn(routes, "session-dashed", config)).toBe("room-oc_1a2b-3C_4");
  });

  it("gives a session with no route the configured owner bank", () => {
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });

    expect(bankForTurn(routes, "session-console", resolveConfig({}))).toBe("owner");
    expect(bankForTurn(routes, "session-console", resolveConfig({ ownerBankId: "nolan" }))).toBe(
      "nolan",
    );
    // The room bank of another session is not a fallback, and neither is `bankId`.
    expect(
      bankForTurn(
        routes,
        "session-console",
        resolveConfig({ ownerBankId: "nolan", bankId: "work" }),
      ),
    ).toBe("nolan");
  });

  it("gives a session the owner bank when no routes service exists at all", () => {
    const config = resolveConfig({});

    expect(bankForTurn(undefined, "session-console", config)).toBe("owner");
    expect(bankForTurn(undefined, "", config)).toBe("owner");
  });

  it("gives an unbound session id the owner bank", () => {
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });

    expect(bankForTurn(routes, "", resolveConfig({}))).toBe("owner");
  });

  it("always gives the configured bank under single-bank isolation", () => {
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });
    const config = resolveConfig({ isolation: "single", bankId: "work", ownerBankId: "nolan" });

    // The route is not consulted for the answer: in this mode no room has a bank.
    expect(bankForTurn(routes, "session-alpha", config)).toBe("work");
    expect(bankForTurn(routes, "session-console", config)).toBe("work");
    expect(bankForTurn(undefined, "session-console", config)).toBe("work");
  });

  it("defaults to room isolation with `owner` as the owner bank", () => {
    const config = resolveConfig({});
    const routes = fakeRoutes({ "session-alpha": route("oc_alpha") });

    expect(config.isolation).toBe("room");
    expect(config.ownerBankId).toBe("owner");
    expect(bankForTurn(routes, "session-alpha", config)).toBe("room-oc_alpha");
    expect(bankForTurn(routes, "session-console", config)).toBe("owner");
  });

  it("rejects a chat id that is not a safe bank token instead of escaping it", () => {
    const config = resolveConfig({});
    // Each of these would either change the meaning of the URL path or invent a
    // bank name no room's id spells: a separator, a space, a traversal, a
    // pre-escaped separator, a non-ASCII name.
    for (const chatId of [
      "oc_alpha/beta",
      "oc_alpha beta",
      "../owner",
      "oc_alpha%2Fbeta",
      "oc_中文",
    ]) {
      const routes = fakeRoutes({ "session-alpha": route(chatId) });
      expect(() => bankForTurn(routes, "session-alpha", config)).toThrow(/unsafe chat id/);
      // The message has to name the offender, or the skip is unattributable.
      expect(() => bankForTurn(routes, "session-alpha", config)).toThrow(chatId);
    }
  });

  it("rejects a route whose chat id is empty", () => {
    const routes = fakeRoutes({ "session-alpha": route("") });

    expect(() => bankForTurn(routes, "session-alpha", resolveConfig({}))).toThrow(/unsafe chat id/);
  });
});
