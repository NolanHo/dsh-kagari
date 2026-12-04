// Differential test: the windowed opening must produce the same page the
// whole-log `paginate` rule produces, and restore projections from the
// checkpoint floor rather than from event zero.
import { appendFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import type { Context } from "@deepseek-ai/cordis";
import { SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import { pageRecords, paginate } from "@deepseek-ai/dsh-api-session-controller/src/history.ts";
import { afterEach, describe, expect, it } from "vitest";
import { FrameIndex } from "../src/frames.ts";
import {
  apply as applyHistory,
  slimOpeningProjections,
  slimSessionListItems,
  slimWireRecords,
  trimRecordsToBudget,
} from "../src/history.ts";
import { HistoryWindow, paginateSuffix } from "../src/window.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface Fixture {
  readonly root: string;
  readonly logPath: string;
  readonly cacheRoot: string;
  readonly header: Record<string, unknown>;
  readonly events: readonly Record<string, unknown>[];
  readonly lastSeq: number;
}

async function fixture(options: { seeded?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "session-optimize-"));
  roots.push(root);
  const logPath = join(root, "session.v4.jsonl.zstd");
  const cacheRoot = join(root, "cache");
  await mkdir(cacheRoot, { recursive: true });
  const id = "session-test";
  const header = {
    type: "session",
    version: 4,
    id,
    createdAt: 1,
    cwd: "/tmp/work",
    isSeeded: options.seeded ?? false,
    delegationDepth: 0,
  };
  const events: Record<string, unknown>[] = [];
  let seq = 0;
  for (let turn = 0; turn < 12; turn += 1) {
    events.push({ type: "turn/start", seq: seq++, time: seq, data: { turn } });
    events.push({
      type: "user/message",
      seq: seq++,
      time: seq,
      surfaceOp: "append",
      data: { role: "user", content: [] },
    });
    events.push({
      type: "assistant/message",
      seq: seq++,
      time: seq,
      surfaceOp: "append",
      data: { role: "assistant", content: [] },
    });
    events.push({ type: "turn/end", seq: seq++, time: seq, data: { turn } });
  }
  const frames: Buffer[] = [zstdCompressSync(`${JSON.stringify(header)}\n`)];
  for (let index = 0; index < events.length; index += 3) {
    const lines = events
      .slice(index, index + 3)
      .map((event) => `${JSON.stringify(event)}\n`)
      .join("");
    frames.push(zstdCompressSync(lines));
  }
  await writeFile(logPath, Buffer.concat(frames));

  const floor = seq - 6;
  const document = {
    version: 7,
    record: {
      identity: {
        formatVersion: 4,
        createdAt: 1,
        cwd: "/tmp/work",
        isSeeded: false,
        inheritedEventCount: 0,
      },
      rows: {
        tokenUsage: { ver: 1, seq: floor, val: {} },
      },
    },
  };
  await writeFile(join(cacheRoot, `${id}.json`), JSON.stringify(document));
  return { root, logPath, cacheRoot, header, events, lastSeq: seq - 1 };
}

function fakeContext(
  file: Fixture,
  calls: Array<{ baseSeq: number; first: number | undefined; last: number | undefined }>,
  options: { readonly failRestore?: boolean } = {},
): Context {
  return {
    get(name: string) {
      if (name === "sessionPersistence") {
        return {
          async stat() {
            return {
              header: file.header,
              formatStatus: "current",
              revision: "test",
              location: { kind: "jsonl", path: file.logPath },
            };
          },
        };
      }
      if (name === "sessionProjections") {
        return {
          restore(_rows: unknown, events: readonly { seq: number }[], baseSeq: number) {
            if (options.failRestore === true) throw new Error("missing unit row");
            calls.push({ baseSeq, first: events[0]?.seq, last: events.at(-1)?.seq });
            return {
              snapshot: {
                asOfSeq: events.at(-1)?.seq ?? -1,
                values: {},
              },
              checkpoint: {},
            };
          },
          viewCheckpoint() {
            return { tokenUsage: {} };
          },
        };
      }
      return undefined;
    },
    logger: { warn() {}, debug() {} },
  } as unknown as Context;
}

describe("HistoryWindow", () => {
  it("serves the same page as the whole-log rule", async () => {
    const file = await fixture();
    const calls: Array<{ baseSeq: number; first: number | undefined; last: number | undefined }> =
      [];
    const window = new HistoryWindow(fakeContext(file, calls), { cacheRoot: file.cacheRoot });
    const opening = await window.open(
      {
        sessionId: SessionId("session-test"),
        maxMessages: 2,
        turnWindow: { minMessages: 1, minTurns: 1 },
        needProjections: true,
      },
      new AbortController().signal,
    );

    const indexed: SessionEvent[] = [];
    indexed.length = file.lastSeq + 1;
    // Fixture envelopes carry the fields `paginate` reads; the production cast
    // happens once at the validated JSONL boundary.
    for (const event of file.events)
      indexed[event.seq as number] = event as unknown as SessionEvent;
    const expected = paginate(indexed, undefined, 2, SessionSeq(file.lastSeq), {
      minMessages: 1,
      minTurns: 1,
    });

    expect(opening).toBeDefined();
    expect(opening?.records).toEqual(pageRecords(expected.events));
    expect(opening?.cursor).toBe(file.lastSeq);
    expect(opening?.hasMore).toBe(expected.hasMore);
    expect(calls[0]?.baseSeq).toBe(file.lastSeq - 5);
    expect(calls[0]?.first).toBe(file.lastSeq - 5);
  });

  it("falls back to the durable checkpoint block when a unit row is missing", async () => {
    const file = await fixture();
    const window = new HistoryWindow(fakeContext(file, [], { failRestore: true }), {
      cacheRoot: file.cacheRoot,
    });
    const opening = await window.open(
      {
        sessionId: SessionId("session-test"),
        maxMessages: 2,
        needProjections: true,
      },
      new AbortController().signal,
    );
    expect(opening).toBeDefined();
    expect(opening?.projections).toEqual({
      asOfSeq: file.lastSeq - 5,
      values: { tokenUsage: {} },
    });
  });

  it("serves the same page from persisted frame spans", async () => {
    const file = await fixture();
    const bytes = await readFile(file.logPath);
    const info = await stat(file.logPath);
    const indexPath = join(file.root, "index.sqlite");
    await new FrameIndex(indexPath).build(
      SessionId("session-test"),
      4,
      bytes,
      info.size,
      info.mtimeMs,
    );
    const window = new HistoryWindow(fakeContext(file, []), {
      cacheRoot: file.cacheRoot,
      indexPath,
    });
    const opening = await window.open(
      {
        sessionId: SessionId("session-test"),
        maxMessages: 2,
        turnWindow: { minMessages: 1, minTurns: 1 },
        needProjections: false,
      },
      new AbortController().signal,
    );
    const indexed: SessionEvent[] = [];
    indexed.length = file.lastSeq + 1;
    for (const event of file.events)
      indexed[event.seq as number] = event as unknown as SessionEvent;
    const expected = paginate(indexed, undefined, 2, SessionSeq(file.lastSeq), {
      minMessages: 1,
      minTurns: 1,
    });
    expect(opening?.records).toEqual(pageRecords(expected.events));
    expect(opening?.cursor).toBe(file.lastSeq);
  });

  it("declines a window above the decoded byte bound", async () => {
    const file = await fixture();
    const window = new HistoryWindow(fakeContext(file, []), {
      cacheRoot: file.cacheRoot,
      maxWindowBytes: 1,
    });
    await expect(
      window.page(
        {
          sessionId: SessionId("session-test"),
          maxMessages: 2,
          needProjections: false,
        },
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });

  it("declines a seeded Session and a missing checkpoint", async () => {
    const seeded = await fixture({ seeded: true });
    const calls: Array<{ baseSeq: number; first: number | undefined; last: number | undefined }> =
      [];
    const window = new HistoryWindow(fakeContext(seeded, calls), { cacheRoot: seeded.cacheRoot });
    await expect(
      window.open(
        {
          sessionId: SessionId("session-test"),
          maxMessages: 2,
          needProjections: true,
        },
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();

    const plain = await fixture();
    const noCache = new HistoryWindow(fakeContext(plain, []), {});
    await expect(
      noCache.open(
        {
          sessionId: SessionId("session-test"),
          maxMessages: 2,
          needProjections: true,
        },
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });

  it("incrementally extends FrameIndex when new frames are appended past meta.size", async () => {
    const file = await fixture();
    const bytes = await readFile(file.logPath);
    const info1 = await stat(file.logPath);
    const indexPath = join(file.root, "index.sqlite");
    const frameIndex = new FrameIndex(indexPath);
    await frameIndex.build(SessionId("session-test"), 4, bytes, info1.size, info1.mtimeMs);

    // Append one new turn (4 events) in a new Zstandard frame.
    let nextSeq = file.lastSeq + 1;
    const appendedEvents = [
      { type: "turn/start", seq: nextSeq++, time: nextSeq, data: { turn: 99 } },
      {
        type: "user/message",
        seq: nextSeq++,
        time: nextSeq,
        surfaceOp: "append",
        data: { role: "user", content: [] },
      },
      {
        type: "assistant/message",
        seq: nextSeq++,
        time: nextSeq,
        surfaceOp: "append",
        data: { role: "assistant", content: [] },
      },
      { type: "turn/end", seq: nextSeq++, time: nextSeq, data: { turn: 99 } },
    ];
    const extraFrame = zstdCompressSync(
      appendedEvents.map((e) => `${JSON.stringify(e)}\n`).join(""),
    );
    await appendFile(file.logPath, extraFrame);
    const info2 = await stat(file.logPath);
    expect(info2.size).toBeGreaterThan(info1.size);

    // Exact lookup misses, while lookupOrExtend reuses existing rows + appends only the new frame.
    expect(
      frameIndex.lookup(SessionId("session-test"), 4, info2.size, info2.mtimeMs),
    ).toBeUndefined();
    const extended = await frameIndex.lookupOrExtend(
      SessionId("session-test"),
      4,
      file.logPath,
      info2.size,
      info2.mtimeMs,
    );
    expect(extended).toBeDefined();
    expect(extended?.at(-1)?.lastSeq).toBe(nextSeq - 1);
    // Subsequent exact lookup now hits the updated frame_meta directly.
    expect(frameIndex.lookup(SessionId("session-test"), 4, info2.size, info2.mtimeMs)?.length).toBe(
      extended?.length,
    );
  });

  it("serves seeded Sessions and zero-I/O in-memory projection cache hits", async () => {
    const seeded = await fixture({ seeded: true });
    // Overwrite checkpoint with matching `isSeeded: true` identity.
    const doc = {
      version: 7,
      record: {
        identity: {
          formatVersion: 4,
          createdAt: 1,
          cwd: "/tmp/work",
          isSeeded: true,
          inheritedEventCount: 4,
        },
        rows: { tokenUsage: { ver: 1, seq: seeded.lastSeq, val: { total: 42 } } },
      },
    };
    await writeFile(join(seeded.cacheRoot, "session-test.json"), JSON.stringify(doc));

    const memCtx = {
      get(name: string) {
        if (name === "sessionPersistence") {
          return {
            async stat() {
              return {
                header: seeded.header,
                formatStatus: "current",
                revision: "test",
                location: { kind: "jsonl", path: seeded.logPath },
              };
            },
          };
        }
        if (name === "sessionProjectionCache") {
          return {
            cachedSnapshot() {
              return { asOfSeq: seeded.lastSeq, values: { tokenUsage: { total: 42 } } };
            },
          };
        }
        return undefined;
      },
      logger: { warn() {}, debug() {} },
    } as unknown as Context;

    // Works even with NO cacheRoot configured because in-memory cache covers cursor.
    const win = new HistoryWindow(memCtx, { buildFramesOnOpen: false });
    const opening = await win.open(
      { sessionId: SessionId("session-test"), maxMessages: 4, needProjections: true },
      new AbortController().signal,
    );
    expect(opening).toBeDefined();
    expect(opening?.cursor).toBe(seeded.lastSeq);
    expect(opening?.projections).toEqual({
      asOfSeq: seeded.lastSeq,
      values: { tokenUsage: { total: 42 } },
    });
  });

  it("matches upstream paginate() bit-for-bit via paginateSuffix without sparse arrays", async () => {
    const file = await fixture();
    const typed = file.events as unknown as SessionEvent[];
    const suffixStart = 20;
    const suffix = typed.slice(suffixStart);
    const expected = paginate(typed, undefined, 4, SessionSeq(file.lastSeq), {
      minMessages: 2,
      minTurns: 2,
    });
    const actual = paginateSuffix(suffix, suffixStart, undefined, 4, SessionSeq(file.lastSeq), {
      minMessages: 2,
      minTurns: 2,
    });
    expect(actual).toEqual(expected);
  });

  it("accelerates cold skills/list and commands/list without activating the Agent", async () => {
    const file = await fixture();
    let originalSkillsCalls = 0;
    let originalGatewayCalls = 0;
    let acquiredPreset: string | undefined;
    let leasedDisposed = false;
    const presetScopeKey = { preset: "kagari" };

    const skillCatalog = {
      async list() {
        originalSkillsCalls += 1;
        return { skills: [] };
      },
    };
    const gateway = {
      async invokeRpc() {
        originalGatewayCalls += 1;
        return { ok: true, value: ["fallback"] };
      },
    };
    const services: Record<string, unknown> = {
      sessionPersistence: {
        async stat(id: string) {
          if (id !== "session-test") return undefined;
          return {
            header: file.header,
            formatStatus: "current",
            revision: "rev",
            location: { kind: "jsonl", path: file.logPath },
          };
        },
      },
      sessions: { get: () => undefined },
      agents: { get: () => undefined },
      workingDirectory: { defaultDirectory: "/default" },
      sessionProjectionCache: {
        cachedSnapshot() {
          return {
            asOfSeq: file.lastSeq,
            values: { workingDirectory: "/proj", agentPreset: "kagari" },
          };
        },
      },
      agentPresets: {
        async acquireScope(preset: string | undefined) {
          acquiredPreset = preset;
          return {
            key: presetScopeKey,
            async [Symbol.asyncDispose]() {
              leasedDisposed = true;
            },
          };
        },
      },
      skills: {
        async list(opts: { cwd: string; scope?: unknown }) {
          expect(opts.cwd).toBe("/proj");
          expect(opts.scope).toBe(presetScopeKey);
          return [
            {
              name: "fast-skill",
              description: "desc",
              invocation: { userInvocable: true, modelInvocable: true },
            },
            {
              name: "hidden-skill",
              description: "hidden",
              invocation: { userInvocable: false, modelInvocable: true },
            },
          ];
        },
      },
      commands: {
        list(scope: unknown) {
          expect(scope).toBe(presetScopeKey);
          return [{ name: "plan", description: "Plan mode" }];
        },
      },
      sessionSkillCatalog: skillCatalog,
      typertGateway: gateway,
    };

    const cleanups: Array<() => void> = [];
    const ctx = {
      get(name: string) {
        return services[name];
      },
      sessions: services.sessions,
      inject(deps: string[], cb: (branch: Context) => void) {
        if (deps.every((d) => services[d] !== undefined)) cb(ctx as unknown as Context);
      },
      effect(run: () => () => void) {
        cleanups.push(run());
      },
      logger: { debug() {}, warn() {} },
    };

    applyHistory(ctx as unknown as Context, { activation: "on-prompt" });

    // Cold skills/list hits fast path (0 fallback calls).
    const skillsRes = await skillCatalog.list(
      { sessionId: SessionId("session-test") } as never,
      new AbortController().signal,
    );
    expect(originalSkillsCalls).toBe(0);
    expect(acquiredPreset).toBe("kagari");
    expect(leasedDisposed).toBe(true);
    expect(skillsRes).toEqual({
      skills: [{ name: "fast-skill", description: "desc", modelInvocable: true }],
    });

    // Cold commands/list hits fast path for owner peer without activating Agent.
    leasedDisposed = false;
    const cmdRes = await gateway.invokeRpc(
      "commands/list",
      { args: { agentId: "session-test" } },
      new AbortController().signal,
      { principal: { kind: "owner" } },
    );
    expect(originalGatewayCalls).toBe(0);
    expect(leasedDisposed).toBe(true);
    expect(cmdRes).toEqual({ ok: true, value: [{ name: "plan", description: "Plan mode" }] });

    // Non-owner peers always fall through to upstream remote-access enforcement.
    const nonOwnerRes = await gateway.invokeRpc(
      "commands/list",
      { args: { agentId: "session-test" } },
      new AbortController().signal,
      { principal: { kind: "guest" } },
    );
    expect(originalGatewayCalls).toBe(1);
    expect(nonOwnerRes).toEqual({ ok: true, value: ["fallback"] });

    for (const fn of cleanups) fn();
  });

  it("strips durable assistant/message.data.stream without mutating source events", () => {
    const sourceEvent = {
      type: "assistant/message",
      seq: 10,
      time: 1000,
      data: {
        message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
        stream: Array.from({ length: 200 }, (_, i) => ({ t: i, d: "tok" })),
        usage: { input: 10, output: 20 },
      },
    };
    const otherEvent = { type: "user/message", seq: 9, time: 900, data: { text: "hi" } };
    const records = [
      { type: "event", event: otherEvent },
      { type: "event", event: sourceEvent },
    ] as unknown as Parameters<typeof slimWireRecords>[0];

    const slimmed = slimWireRecords(records);
    expect(slimmed[0]).toBe(records[0]);
    const msgData = (slimmed[1] as { event: { data: Record<string, unknown> } }).event.data;
    expect("stream" in msgData).toBe(false);
    expect(msgData.message).toEqual(sourceEvent.data.message);
    expect(msgData.usage).toEqual(sourceEvent.data.usage);
    // Original in-memory event remains untouched.
    expect(sourceEvent.data.stream).toHaveLength(200);
  });

  it("bounds contextHeaders and compacts older turnOutline previews while preserving anchors", () => {
    const headers = Array.from({ length: 50 }, (_, i) => ({ seq: i, model: "m" }));
    const turnOutline = Array.from({ length: 120 }, (_, i) => ({
      turn: i,
      seq: i * 10,
      prompt: `prompt-${i}-${"x".repeat(200)}`,
      response: `response-${i}-${"y".repeat(200)}`,
    }));
    const slimmed = slimOpeningProjections(
      {
        asOfSeq: 1200,
        values: {
          contextHeaders: { headers },
          turnOutline,
          title: "keep-me",
        } as never,
      },
      { maxOpeningContextHeaders: 8, maxFullTurnOutlineEntries: 80 },
    );
    const vals = slimmed.values as unknown as {
      contextHeaders: { headers: { seq: number }[] };
      turnOutline: { turn: number; seq: number; prompt: string; response: string }[];
      title: string;
    };
    expect(vals.title).toBe("keep-me");
    expect(vals.contextHeaders.headers).toHaveLength(8);
    expect(vals.contextHeaders.headers[0]?.seq).toBe(42);
    expect(vals.turnOutline).toHaveLength(120);
    // Older turn keeps exact turn+seq anchor with compact 48-char preview.
    expect(vals.turnOutline[0]?.turn).toBe(0);
    expect(vals.turnOutline[0]?.seq).toBe(0);
    expect(vals.turnOutline[0]?.prompt.length).toBeLessThanOrEqual(48);
    // Recent 80 turns keep full preview text.
    expect(vals.turnOutline[119]?.prompt.length).toBeGreaterThan(200);
  });

  it("trims oversized single-turn windows at step boundaries instead of bailing out", () => {
    const big = "z".repeat(4_000);
    const records = [
      { type: "event", event: { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } } },
      { type: "event", event: { type: "user/message", seq: 2, time: 2, data: { text: big } } },
      { type: "event", event: { type: "assistant/message", seq: 3, time: 3, data: { text: big } } },
      { type: "event", event: { type: "tool/result", seq: 4, time: 4, data: { text: big } } },
      {
        type: "event",
        event: { type: "assistant/message", seq: 5, time: 5, data: { text: "ok" } },
      },
    ] as unknown as Parameters<typeof trimRecordsToBudget>[0];

    const trimmed = trimRecordsToBudget(records, false, 5_000);
    expect(trimmed.hasMore).toBe(true);
    expect(trimmed.records.length).toBeLessThan(records.length);
    expect(JSON.stringify(trimmed.records).length).toBeLessThanOrEqual(5_000);
  });

  it("slims session/list projections while preserving sidebar fields and recent/live subagentCatalog", () => {
    const makeItem = (id: string, running = false) =>
      ({
        sessionId: SessionId(id),
        updatedAt: 1000,
        agentAvailable: false,
        running,
        blank: false,
        projections: {
          kind: "cached",
          asOfSeq: 10,
          values: {
            title: `Session ${id}`,
            sessionListMetadata: { blank: false, lastPromptAt: 1000 },
            subagentCatalog: [{ id: `child-${id}` }],
            "better-goal-history": { goals: ["huge"] },
            costUsage: { total: 99 },
            forgeChangeRequests: [{ id: 1 }],
            goal: { status: "active" },
          },
        },
      }) as never;

    const items = [makeItem("s0"), makeItem("s1"), makeItem("s2", true)];
    const slimmed = slimSessionListItems(items, 1);
    const v0 = slimmed[0]?.projections?.values as Record<string, unknown>;
    const v1 = slimmed[1]?.projections?.values as Record<string, unknown>;
    const v2 = slimmed[2]?.projections?.values as Record<string, unknown>;

    expect(Object.keys(v0).sort()).toEqual(["sessionListMetadata", "subagentCatalog", "title"]);
    expect(Object.keys(v1).sort()).toEqual(["sessionListMetadata", "title"]);
    expect(Object.keys(v2).sort()).toEqual(["sessionListMetadata", "subagentCatalog", "title"]);
  });
});
