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
import { apply as applyHistory } from "../src/history.ts";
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
});
