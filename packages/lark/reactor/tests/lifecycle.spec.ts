/**
 * Plugin lifecycle and configuration (SPEC §4.2 config table and refusal
 * rules): the defaults a profile gets by saying nothing, the numbers no
 * runtime can use, and the three deployments this plugin must refuse to
 * install — nowhere to write, a file it must not write, and a role this
 * process does not hold.
 */
import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import * as plugin from "../src/index.ts";
import { Config, PLUGIN_NAME, resolveConfig } from "../src/index.ts";
import type { ReactorConfig } from "../src/index.ts";
import {
  auditPath,
  cleanupTempDirs,
  fakeObserve,
  fakeRoutes,
  firePreStep,
  isFile,
  mount,
  observedRow,
  reactorMessages,
  readAuditFile,
  route,
  seedDatabase,
  SESSION_ID,
  userMessage,
} from "./harness.ts";
import type { Mounted } from "./harness.ts";

/** The room every case below binds the session to. */
const ROOM = "oc_team";

/** The SPEC §4.2 block, written out once so a default drift fails here. */
const SPEC_DEFAULTS = {
  enabled: true,
  dbPath: "",
  requireRole: "",
  inject: true,
  contextLimit: 20,
  contextMaxChars: 4000,
  contextWindowMs: 21_600_000,
};

const NOISE = "SENTINEL room said something";

let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await cleanupTempDirs();
});

/** The rooms this process bound for the session under test. */
function bound() {
  return fakeRoutes({ [SESSION_ID]: route(ROOM) });
}

/** The messages a decision admitted; a case that expects one is a case that says so. */
function admitted(decision: PreStepDecision): UserMessage[] {
  if (decision.kind !== "enter")
    throw new Error(`expected an enter decision, got "${decision.kind}"`);
  return decision.messages;
}

describe("configuration", () => {
  it("resolves the SPEC §4.2 defaults", () => {
    expect(Config({})).toEqual(SPEC_DEFAULTS);
    expect(resolveConfig({})).toEqual(SPEC_DEFAULTS);
  });

  it("keeps what a deployment configured and defaults the rest", () => {
    const path = auditPath();
    expect(
      resolveConfig({ contextLimit: 3, inject: false, dbPath: path, requireRole: "assistant" }),
    ).toEqual({
      ...SPEC_DEFAULTS,
      contextLimit: 3,
      inject: false,
      dbPath: path,
      requireRole: "assistant",
    });
  });

  it("rejects numbers the runtime cannot use, naming the field", () => {
    expect(() => resolveConfig({ contextLimit: 0 })).toThrow(/contextLimit/);
    expect(() => resolveConfig({ contextLimit: -1 })).toThrow(/contextLimit/);
    expect(() => resolveConfig({ contextLimit: 1.5 })).toThrow(/contextLimit/);
    expect(() => resolveConfig({ contextMaxChars: 0 })).toThrow(/contextMaxChars/);
    expect(() => resolveConfig({ contextMaxChars: -1 })).toThrow(/contextMaxChars/);
    expect(() => resolveConfig({ contextWindowMs: 0 })).toThrow(/contextWindowMs/);
    expect(() => resolveConfig({ contextWindowMs: 1.5 })).toThrow(/contextWindowMs/);
    // The loader's own schema refuses the same values before a plugin is built.
    expect(() => Config({ contextLimit: -1 })).toThrow(/contextLimit/);
    expect(() => Config({ contextWindowMs: -1 })).toThrow(/contextWindowMs/);
  });
});

describe("lifecycle", () => {
  it("installs nothing at all when disabled", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: NOISE })]);
    mounted = await mount({ config: { enabled: false, dbPath: path }, routes: bound(), observe });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(admitted(decision)).toBe(offered);
    expect(mounted.tools.size).toBe(0);
    expect(mounted.service()).toBeUndefined();
    expect(observe.calls).toEqual([]);
    expect(mounted.logs.error).toEqual([]);
    expect(mounted.notices).toEqual([]);
    // No hook, no store: a disabled plugin leaves no file where one would go.
    expect(isFile(path)).toBe(false);
  });

  it("refuses to install when it is enabled with nowhere to write", async () => {
    const refuse: ReactorConfig[] = [{ enabled: true }, { enabled: true, dbPath: "" }];
    for (const config of refuse) {
      const observe = fakeObserve([observedRow({ chatId: ROOM, content: NOISE })]);
      mounted = await mount({ config, routes: bound(), observe });

      expect(mounted.service()).toBeUndefined();
      expect(mounted.tools.size).toBe(0);
      // Reportable, and not as a channel that simply saw no turns.
      expect(mounted.logs.error).toHaveLength(1);
      expect(mounted.logs.error[0]).toContain("dbPath");
      expect(mounted.notices).toHaveLength(1);
      expect(mounted.notices[0]).toContain("dbPath");

      const offered = [userMessage("question")];
      const decision = await firePreStep(mounted, { messages: offered });
      expect(admitted(decision)).toBe(offered);
      expect(observe.calls).toEqual([]);

      await mounted.dispose();
      mounted = undefined;
    }
  });

  it("refuses to install when the audit store will not open", async () => {
    const path = auditPath();
    // A directory where the database should be: SQLite cannot open it, which is
    // what an operator's path typo looks like.
    mkdirSync(path);
    mounted = await mount({ config: { dbPath: path }, routes: bound() });

    expect(mounted.service()).toBeUndefined();
    expect(mounted.tools.size).toBe(0);
    expect(mounted.logs.error).toHaveLength(1);
    expect(mounted.notices).toHaveLength(1);
  });

  it("refuses a dbPath pointing at the observe store's file", async () => {
    const path = auditPath();
    // SPEC §6: the collected conversation is the observe store's to own, and a
    // second writer on it is exactly what this plugin's file exists to prevent.
    seedDatabase(
      path,
      "CREATE TABLE observed (message_id TEXT PRIMARY KEY, content TEXT NOT NULL)",
    );
    mounted = await mount({ config: { dbPath: path }, routes: bound() });

    expect(mounted.service()).toBeUndefined();
    expect(mounted.tools.size).toBe(0);
    expect(mounted.logs.error).toHaveLength(1);
    expect(mounted.logs.error[0]).toContain("observed");
    expect(mounted.notices).toHaveLength(1);
    // The foreign file was not initialised as an audit store.
    expect(readAuditFile(path).columns).toEqual([]);
  });

  it("refuses to serve a deployment role this process does not hold", async () => {
    const previous = process.env.DSH_ROLE;
    try {
      process.env.DSH_ROLE = "dev";
      mounted = await mount({
        config: { dbPath: auditPath(), requireRole: "assistant" },
        routes: bound(),
      });

      expect(mounted.service()).toBeUndefined();
      expect(mounted.tools.size).toBe(0);
      // Both sides of the mismatch: a message naming one of them cannot say
      // which deployment and which process disagreed.
      expect(mounted.logs.error).toHaveLength(1);
      expect(mounted.logs.error[0]).toContain("assistant");
      expect(mounted.logs.error[0]).toContain("dev");
      expect(mounted.notices).toHaveLength(1);
      await mounted.dispose();
      mounted = undefined;

      // And the matching role is served: an interlock that refuses everything
      // is not an interlock.
      process.env.DSH_ROLE = "assistant";
      mounted = await mount({
        config: { dbPath: auditPath(), requireRole: "assistant" },
        routes: bound(),
      });
      expect(mounted.service()).toBeDefined();
    } finally {
      if (previous === undefined) delete process.env.DSH_ROLE;
      else process.env.DSH_ROLE = previous;
    }
  });

  it("logs one boot line naming the path, the limit and the window — and no content", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: NOISE })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    await firePreStep(mounted, { messages: [userMessage("question")] });

    // One line announces the deployment — on whichever console an operator
    // reads it — and it names the store, the cap and the window it will use.
    const boot = [...mounted.logs.lines.map((line) => line.text), ...mounted.notices].filter(
      (line) => line.includes(path),
    );
    expect(boot).toHaveLength(1);
    const line = boot[0] ?? "";
    expect(line).toMatch(/limit/i);
    expect(line).toMatch(/\b20\b/);
    expect(line).toMatch(/window/i);
    expect(line).toMatch(/\b21600000\b/);
    // Private data: no message content in a log line or a notice, at any level.
    expect(JSON.stringify(mounted.logs.lines)).not.toContain("SENTINEL");
    expect(JSON.stringify(mounted.notices)).not.toContain("SENTINEL");
  });

  it("releases the hook and the store at disposal", async () => {
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: auditPath() }, routes: bound(), observe });
    const target = { ctx: mounted.ctx };

    const first = await firePreStep(target, { messages: [userMessage("first question")] });
    if (first.kind !== "enter") throw new Error("expected an enter decision");
    expect(reactorMessages(first.messages)).toHaveLength(1);

    await mounted.dispose();
    // The service goes with the fiber, like every registration it backed.
    expect(mounted.service()).toBeUndefined();
    mounted = undefined;

    const offered = [userMessage("second question")];
    const second = await firePreStep(target, { messages: offered });
    expect(admitted(second)).toBe(offered);
  });
});

describe("plugin identity", () => {
  it("names the plugin the way the loader and the injection source spell it", () => {
    expect(PLUGIN_NAME).toBe("dsh-lark-reactor");
    expect(plugin.name).toBe(PLUGIN_NAME);
    expect(plugin.inject).toContain("tools");
  });
});
