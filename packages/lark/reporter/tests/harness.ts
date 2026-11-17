/**
 * Fixtures shared by the plugin's specs: a real cordis `Context` with a
 * capturing tool registry, a fake `timer` service that records what the plugin
 * registers instead of scheduling anything, scripted `larkObserve` /
 * `larkRoutes` / `larkSend` / `llm` services, a temp-directory factory, and raw
 * readers for the index file and the report files the plugin writes.
 *
 * Nothing here sleeps and nothing here reaches the network: every pass runs at
 * an injected `now`, the repeating pass is fired by hand through {@link FakeTimer},
 * and the only "model" is an async generator in this file. Every path this file
 * names lives under `os.tmpdir()` — never a machine path, never the live
 * assistant's databases (and never `/root/.dsh-assistant`).
 * @module dsh-lark-reporter/tests/harness
 */

import { existsSync, mkdtempSync, statSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import * as plugin from "../src/index.ts";
import type {
  ObserveRoom,
  ObserveService,
  ReporterConfig,
  ReporterService,
  ReportRow,
  ResolvedConfig,
} from "../src/index.ts";

/** Directories these specs wrote a database or a report into, removed by {@link cleanupTempDirs}. */
const directories: string[] = [];

// The domain types a case names while describing a fixture, re-exported here so
// a spec reads `ReportRow` from the fixture module it is already importing.
export type {
  ObserveRoom,
  ObserveService,
  ReporterConfig,
  ReportRow,
  ReporterService,
  ResolvedConfig,
} from "../src/index.ts";

/** A fresh temp directory these specs own. */
export function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-reporter-"));
  directories.push(directory);
  return directory;
}

/** Remove every directory these specs created. */
export async function cleanupTempDirs(): Promise<void> {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
}

/**
 * A fresh index path and reports directory, each under its own temp directory.
 *
 * The two live in separate directories so a case can make one of them
 * unwritable without touching the other.
 */
export function reporterPaths(): { dbPath: string; reportsDir: string } {
  return { dbPath: join(tempDir(), "reports.db"), reportsDir: join(tempDir(), "reports") };
}

/** The SPEC §4.1 configuration table, written out once so a default drift fails here. */
export const SPEC_DEFAULTS = {
  enabled: true,
  dbPath: "",
  reportsDir: "",
  requireRole: "",
  intervalMs: 300_000,
  dailyAt: "09:00",
  weeklyOn: 1,
  lookbackMs: 172_800_000,
  catchUpMs: 86_400_000,
  maxRowsPerReport: 400,
  summarize: false,
  delivery: "file",
  maxDeliveryAttempts: 3,
} as const;

/** Milliseconds in an hour, a day and a week: the units the schedule cases are written in. */
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;

/**
 * Epoch ms of a **local** wall-clock instant.
 * @param year - full year, e.g. 2026.
 * @param month - 1-based month, e.g. 9 for September.
 * @param day - day of month; out-of-range values roll over, as `Date` does.
 * @param hour - local hour, 0–23.
 * @param minute - local minute, 0–59.
 * @returns the instant, in epoch ms.
 */
export function local(year: number, month: number, day: number, hour: number, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

/** The local calendar date of an instant, `YYYY-MM-DD` — the report file's name part. */
export function localDate(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The local wall clock of an instant, `YYYY-MM-DD HH:MM`. */
export function localStamp(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${localDate(at)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The zone this process runs in, as the runtime resolves it. */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** One local calendar day a case names. */
export interface LocalDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** A local day's DST transitions, as the zone actually has them that year. */
export interface ZoneCalendar {
  /** The zone the transitions were read from. */
  readonly zone: string;
  /** The local day the clock goes forward on, absent in a zone without DST. */
  readonly forward?: LocalDay;
  /** The local day the clock goes back on, absent in a zone without DST. */
  readonly back?: LocalDay;
}

/**
 * Find the zone's DST transitions by scanning its own local calendar.
 *
 * The offset is sampled at local noon on every day of `year`, so a transition
 * is whatever day differs from the one before it — forward when the offset
 * shrinks (the clock jumps ahead and the day is 23 h long), back when it grows
 * (25 h). Nothing is assumed about which zone this is: a zone without
 * transitions answers a calendar with neither day, and the caller says so.
 * @param year - the year to scan.
 * @param zone - the zone name to report; the process's own `TZ` decides the offsets.
 * @returns the two transition days, each absent when the zone has none.
 */
export function zoneCalendar(year: number, zone = localZone()): ZoneCalendar {
  let forward: LocalDay | undefined;
  let back: LocalDay | undefined;
  let previous: number | undefined;
  for (let month = 1; month <= 12; month += 1) {
    const days = new Date(year, month, 0).getDate();
    for (let day = 1; day <= days; day += 1) {
      const offset = new Date(year, month - 1, day, 12, 0, 0, 0).getTimezoneOffset();
      if (previous !== undefined && offset !== previous) {
        const found: LocalDay = { year, month, day };
        if (offset < previous) forward = found;
        else back = found;
      }
      previous = offset;
    }
  }
  return {
    zone,
    ...(forward === undefined ? {} : { forward }),
    ...(back === undefined ? {} : { back }),
  };
}

/** Anything that answers the room a session's turns happen in. */
export interface RoutesService {
  /** The room a session's turns happen in, or `undefined` when unbound. */
  chatOfSession(
    sessionId: string,
  ): { readonly chatId: string; readonly chatType: string } | undefined;
}

/** The scripted `larkRoutes` service, plus the lookups a case asserts on. */
export interface FakeRoutes extends RoutesService {
  /** Every session id looked up, in order. */
  readonly calls: string[];
}

/**
 * Build a session → room lookup over `rooms`.
 * @param rooms - the sessions this process bound, by session id.
 * @returns the service plus its call log; an unbound session answers `undefined`.
 */
export function fakeRoutes(
  rooms: Record<string, { readonly chatId: string; readonly chatType: string }>,
): FakeRoutes {
  const calls: string[] = [];
  return {
    calls,
    chatOfSession(sessionId: string) {
      calls.push(sessionId);
      return rooms[sessionId];
    },
  };
}

/** One room a session's turns happen in, as a fixture's shorthand. */
export function route(chatId: string, chatType = "group"): { chatId: string; chatType: string } {
  return { chatId, chatType };
}

/** What one room delivery carries: the reply path's own two shapes (M4-C SPEC §3.1). */
export type LarkSendInput = { readonly markdown: string } | { readonly text: string };

/**
 * The channel's in-process send surface, as this plugin reads it from
 * `ctx.get('larkSend')`: one message into one named room, resolved with the
 * platform's head message id. A process with no bridge provides none at all,
 * which is the missing-surface case rather than a failing one.
 */
export interface LarkSendService {
  send(chatId: string, input: LarkSendInput): Promise<{ messageId: string }>;
}

/** One `send` call, as the fake recorded it. */
export interface LarkSendCall {
  /** The room the delivery named — the one the report describes. */
  readonly chatId: string;
  /** The message the caller handed over, exactly as it was passed. */
  readonly input: LarkSendInput;
}

/** The scripted `larkSend` service, plus the calls and the failure switches. */
export interface FakeLarkSend extends LarkSendService {
  /** Every `send` call, in order. */
  readonly calls: LarkSendCall[];
  /** Make every `send` reject with this; `undefined` clears it. */
  failWith(error: unknown): void;
  /** Make the next `send` reject with this; the ones after it succeed. */
  failNextWith(error: unknown): void;
  /** Answer every `send` again: clears the standing and the queued failures alike. */
  succeed(): void;
}

/**
 * Build a scripted `larkSend` service.
 *
 * Nothing here reaches a transport: a case decides what each call answers, and
 * the calls themselves are recorded verbatim, so "was this room's own text sent
 * to this room, once" is read back rather than inferred.
 * @returns the service plus its call log and failure switches.
 */
export function fakeLarkSend(): FakeLarkSend {
  const calls: LarkSendCall[] = [];
  const queued: unknown[] = [];
  let failure: unknown;
  return {
    calls,
    send(chatId: string, input: LarkSendInput) {
      calls.push({ chatId, input });
      const thrown = queued.length > 0 ? queued.shift() : failure;
      if (thrown !== undefined) {
        return Promise.reject(thrown instanceof Error ? thrown : new Error(String(thrown)));
      }
      // The head id the transcript would record; a case never has to assert on
      // it, and the reporter is not supposed to depend on it.
      return Promise.resolve({ messageId: `om_sent_${String(calls.length)}` });
    },
    failWith(error: unknown) {
      failure = error;
    },
    failNextWith(error: unknown) {
      queued.push(error);
    },
    succeed() {
      failure = undefined;
      queued.length = 0;
    },
  };
}

/** The text one recorded delivery carried, whichever of the two shapes it used. */
export function sentText(call: LarkSendCall): string {
  return "markdown" in call.input ? call.input.markdown : call.input.text;
}

/**
 * One agent identity carrying one session id, as a tool execution exposes it:
 * the scope resolution reads `agent.id` and nothing else.
 * @param id - the session id the agent runs in.
 * @returns the agent, typed as the host's `Agent`.
 */
export function fakeAgent(id: string): Agent {
  return { id, session: { id } } as unknown as Agent;
}

/**
 * The execution context a tool call runs under. `agent` is what makes the
 * caller's scope knowable; a call without one is the case a tool must refuse.
 * @param agent - the calling agent, or nothing for a call that carries none.
 * @returns the context, typed as the registry hands it to `execute`.
 */
export function toolExec(agent?: Agent): ToolRunContext {
  return {
    signal: new AbortController().signal,
    ...(agent === undefined ? {} : { agent }),
  } as unknown as ToolRunContext;
}

/** One `rooms()` call, as the fake recorded it. */
export interface RoomsCall {
  readonly options?: { readonly limit?: number; readonly sinceMs?: number };
}

/** One `recent()` call, as the fake recorded it. */
export interface RecentCall {
  readonly chatId: string;
  readonly options?: {
    readonly limit?: number;
    readonly sinceMs?: number;
    readonly exclude?: readonly string[];
  };
}

/** The scripted `larkObserve` service, plus the calls and the failure switches. */
export interface FakeObserve extends ObserveService {
  /** Every `rooms` call, in order. */
  readonly roomsCalls: RoomsCall[];
  /** Every `recent` call, in order. */
  readonly recentCalls: RecentCall[];
  /** Make every `rooms` call throw this; `undefined` clears it. */
  failRoomsWith(error: unknown): void;
  /** Make one room's `recent` calls throw this; `undefined` clears it. */
  failRoomWith(chatId: string, error: unknown): void;
}

/**
 * Build a scripted transcript store over `rows`, with the service's own
 * contract: `rooms` aggregates (ids, counts, the newest activity — never
 * content), `recent` is chat-scoped, honours `sinceMs`, caps at the newest
 * `limit` and returns the rows oldest first.
 * @param rows - the stored rows, in any order.
 * @returns the service plus its call log.
 */
export function fakeObserve(rows: readonly ReportRow[] = []): FakeObserve {
  const roomsCalls: RoomsCall[] = [];
  const recentCalls: RecentCall[] = [];
  const failures = new Map<string, unknown>();
  let roomsFailure: unknown;
  return {
    roomsCalls,
    recentCalls,
    failRoomsWith(error: unknown) {
      roomsFailure = error;
    },
    failRoomWith(chatId: string, error: unknown) {
      failures.set(chatId, error);
    },
    rooms(options?: { limit?: number; sinceMs?: number }): readonly ObserveRoom[] {
      roomsCalls.push(options === undefined ? {} : { options });
      if (roomsFailure !== undefined) throw roomsFailure;
      const since = options?.sinceMs;
      const bounded = rows.filter((row) => since === undefined || row.createTime >= since);
      const byRoom = new Map<string, ReportRow[]>();
      for (const row of bounded) {
        const bucket = byRoom.get(row.chatId);
        if (bucket === undefined) byRoom.set(row.chatId, [row]);
        else bucket.push(row);
      }
      const rooms = [...byRoom.entries()].map(([chatId, bucket]) => ({
        chatId,
        chatType: "group",
        lastAt: bucket.reduce((newest, row) => Math.max(newest, row.createTime), 0),
        rows: bucket.length,
      }));
      rooms.sort(
        (left, right) => right.lastAt - left.lastAt || left.chatId.localeCompare(right.chatId),
      );
      const limit = options?.limit ?? 200;
      if (options?.limit !== undefined && (!Number.isFinite(limit) || limit < 1)) return [];
      return limit >= rooms.length ? rooms : rooms.slice(0, limit);
    },
    recent(
      chatId: string,
      options?: { limit?: number; sinceMs?: number; exclude?: readonly string[] },
    ): readonly ReportRow[] {
      recentCalls.push(options === undefined ? { chatId } : { chatId, options });
      const failure = failures.get(chatId);
      if (failure !== undefined) throw failure;
      const limit = options?.limit ?? 50;
      if (!Number.isFinite(limit) || limit < 1) return [];
      const since = options?.sinceMs;
      const exclude = options?.exclude;
      const matched = rows
        .filter((row) => row.chatId === chatId)
        .filter((row) => since === undefined || !Number.isFinite(since) || row.createTime >= since)
        .filter((row) => exclude === undefined || !exclude.includes(row.messageId))
        .sort((left, right) => left.createTime - right.createTime);
      return limit >= matched.length ? matched : matched.slice(matched.length - limit);
    },
  };
}

let seeded = 0;

/** One transcript row, with the fields a report reads and a reading order the caller need not arrange. */
export function observedRow(options: {
  readonly chatId: string;
  readonly content: string;
  readonly senderName?: string;
  readonly senderId?: string;
  readonly createTime: number;
  readonly direction?: "in" | "out";
  readonly addressed?: boolean;
  readonly messageId?: string;
}): ReportRow {
  seeded += 1;
  return {
    messageId: options.messageId ?? `om_${String(seeded)}`,
    chatId: options.chatId,
    senderId: options.senderId ?? `ou_${options.senderName ?? "sender"}`,
    senderName: options.senderName ?? "Alice",
    content: options.content,
    createTime: options.createTime,
    direction: options.direction ?? "in",
    addressed: options.addressed ?? false,
  };
}

/** One interval registration the plugin made through the `timer` service. */
export interface TimerCall {
  /** The delay it asked for, as it passed it. */
  readonly delayMs: number;
  /** The callback it registered; fired by hand, never scheduled. */
  readonly callback: () => unknown;
  /** How many times a case fired it. */
  readonly fired: number;
  /** `true` once the registration was released — the plugin's own
   *  `ctx.effect` disposer, or the fiber the fake tied it to. */
  disposed: boolean;
}

/**
 * The `timer` service as the plugin sees it, plus the registrations a case
 * asserts on.
 *
 * The fake never schedules anything: `setInterval` records the callback and
 * ties its release to the context the plugin's `apply` was handed, exactly as
 * the real service ties it to a fiber, so a case can fire a tick at a chosen
 * moment and can see whether the registration survived disposal.
 */
export interface FakeTimer {
  /** The object provided as `timer`. */
  readonly service: {
    setInterval(callback: () => unknown, delayMs: number): () => void;
    interval(callback: () => unknown, delayMs: number): () => void;
  };
  /** Every registration, in order. */
  readonly calls: TimerCall[];
  /** One tick's registration, or a failure naming what is missing. */
  call(index?: number): TimerCall;
  /** The context `apply` received; called by {@link mount} before `apply` runs. */
  attach(context: Context): void;
  /** Invoke one registration's callback without awaiting what it returns. */
  fire(index?: number): unknown;
  /** Invoke one registration and let everything it started settle. */
  tick(index?: number): Promise<void>;
  /** How many registrations are still live. */
  live(): number;
}

/**
 * Let the event loop turn `turns` times, so work a tick started can finish
 * without any case sleeping on a wall clock.
 * @param turns - how many macrotask turns to yield.
 */
export async function flush(turns = 5): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/**
 * Build a fake `timer` service.
 *
 * `attach` is what mirrors the real mixin: it puts `setInterval`/`interval` on
 * the context the plugin's `apply` is handed (a cordis Context resolves a
 * mixed-in helper on the fiber it was applied to, not on the root), and the
 * disposer it hands back marks the registration released whichever way the
 * plugin releases it.
 * @returns the fake.
 */
export function fakeTimer(): FakeTimer {
  const calls: TimerCall[] = [];
  let owner: Context | undefined;
  const register = (callback: () => unknown, delayMs: number): (() => void) => {
    const call: TimerCall = { delayMs, callback, fired: 0, disposed: false };
    calls.push(call);
    const release = (): void => {
      call.disposed = true;
    };
    if (owner !== undefined) owner.effect(() => release, "fake-timer");
    return release;
  };
  return {
    service: {
      setInterval: register,
      interval: register,
    },
    calls,
    call(index = 0) {
      const call = calls[index];
      if (call === undefined) throw new Error(`no timer registration at index ${String(index)}`);
      return call;
    },
    attach(context: Context) {
      owner = context;
      const bound = (callback: () => unknown, delayMs: number): (() => void) =>
        register(callback, delayMs);
      Object.defineProperty(context, "setInterval", {
        value: bound,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(context, "interval", {
        value: bound,
        writable: true,
        configurable: true,
      });
    },
    fire(index = 0) {
      const call = this.call(index);
      return call.callback();
    },
    async tick(index = 0) {
      this.fire(index);
      await flush();
    },
    live() {
      return calls.filter((call) => !call.disposed).length;
    },
  };
}

/** The digest the fake model streams when a case does not script one. */
export const DIGEST = "Digest: the room settled the rollout plan.";

/** One `llm.stream` call, as the fake recorded it. */
export interface LlmCall {
  readonly provider: string;
  readonly model: string;
  readonly messages: readonly unknown[];
  readonly system?: string;
}

/** The scripted `llm` service, plus the calls and the failure switches. */
export interface FakeLlm {
  /** The object provided as `llm`. */
  readonly service: { stream(options: Record<string, unknown>): AsyncIterable<unknown> };
  /** Every `stream` call, in order. */
  readonly calls: LlmCall[];
  /** Stream this text as the digest; the default is {@link DIGEST}. */
  answer(text: string): void;
  /** Make every stream fail, as a provider failure reaches the caller. */
  failWith(error: unknown): void;
  /**
   * Hold the next stream open until the returned release is called: the way a
   * case makes one pass outlive its own interval.
   * @returns the release.
   */
  hang(): () => void;
}

/**
 * Build a fake `llm` service: one text delta and a finish, or the scripted
 * failure, or nothing until a case releases the gate.
 * @returns the service plus its call log.
 */
export function fakeLlm(): FakeLlm {
  const calls: LlmCall[] = [];
  let text = DIGEST;
  let failure: unknown;
  let gate: Promise<void> | undefined;
  let release: (() => void) | undefined;
  return {
    service: {
      stream(options: Record<string, unknown>) {
        calls.push({
          provider: String(options.provider),
          model: String(options.model),
          messages: (options.messages as readonly unknown[] | undefined) ?? [],
          ...(options.system === undefined ? {} : { system: String(options.system) }),
        });
        const held = gate;
        return (async function* chunks() {
          if (held !== undefined) await held;
          if (failure !== undefined) throw failure;
          yield { type: "text-delta", index: 0, text };
          yield { type: "finish", reason: "stop" };
        })();
      },
    },
    calls,
    answer(value: string) {
      text = value;
    },
    failWith(error: unknown) {
      failure = error;
    },
    hang() {
      let resolve: () => void = () => {};
      gate = new Promise<void>((settle) => {
        resolve = settle;
      });
      release = resolve;
      return () => {
        gate = undefined;
        release?.();
      };
    },
  };
}

/** One line the plugin logged, at the level it chose. */
export interface LoggedLine {
  readonly type: "error" | "info" | "warn" | "debug";
  /** The format string and its parameters, joined; assert with `toContain`. */
  readonly text: string;
}

/** Log lines the plugin emitted, by level, plus every line in order. */
export interface CapturedLogs {
  readonly lines: LoggedLine[];
  readonly debug: string[];
  readonly info: string[];
  readonly warn: string[];
  readonly error: string[];
}

/** A plugin mounted on a real Context, with its registrations reachable. */
export interface Mounted {
  /** The context the plugin was applied to. */
  readonly ctx: Context;
  /** Tools the plugin registered, by name. */
  readonly tools: Map<string, ToolDefinition>;
  /** Log lines captured from the context's logger service. */
  readonly logs: CapturedLogs;
  /** Operator console lines the plugin sent through `internals.notify`. */
  readonly notices: string[];
  /** The fake timer service the plugin registered its pass on. */
  readonly timer: FakeTimer;
  /** The configuration this mount was given, paths included. */
  readonly config: ReporterConfig;
  /** The index path this mount was given. */
  readonly dbPath: string;
  /** The reports directory this mount was given. */
  readonly reportsDir: string;
  /** `ctx.get('larkReporter')`, read now rather than captured at mount. */
  service(): ReporterService | undefined;
  /** One registered tool, or a failure naming what is missing. */
  tool(name: string): ToolDefinition;
  /** Dispose the plugin fiber, releasing its tools, its store and its pass. */
  dispose(): Promise<void>;
}

/** Plugin configuration and the services a case wants provided. */
export interface MountOptions {
  /** Plugin configuration, verbatim; paths default to fresh temp directories. */
  readonly config?: ReporterConfig;
  /** The `larkRoutes` service to provide; absent provides none. */
  readonly routes?: RoutesService;
  /** The `larkObserve` service to provide; absent provides none. */
  readonly observe?: ObserveService;
  /**
   * The `larkSend` service to provide; **absent provides none**, which is the
   * missing send surface M4-C4 requires the pass to warn about and not count.
   */
  readonly send?: LarkSendService;
  /** The `llm` service to provide; absent provides none. */
  readonly llm?: FakeLlm;
}

/**
 * Apply the plugin on a fresh Context with fake `tools`, `timer` and whatever
 * else the case asked for, and hand the plugin's own context the timer mixin
 * before `apply` runs.
 *
 * A refusal is not an exception here: this plugin refuses by logging and
 * returning, so a case asserts on `service()`, `tools.size`, `timer.calls` and
 * the captured lines, exactly as the process sees them.
 * @param options - configuration and the services to provide.
 * @returns the mounted plugin handle.
 */
export async function mount(options: MountOptions = {}): Promise<Mounted> {
  const paths = reporterPaths();
  const config: ReporterConfig = { ...paths, ...options.config };
  const ctx = new Context();
  const tools = new Map<string, ToolDefinition>();
  ctx.provide("tools", {
    register(definition: ToolDefinition) {
      tools.set(definition.name, definition);
      return () => {
        tools.delete(definition.name);
      };
    },
  });
  const timer = fakeTimer();
  ctx.provide("timer", timer.service);
  if (options.routes !== undefined) ctx.provide("larkRoutes", options.routes);
  if (options.observe !== undefined) ctx.provide("larkObserve", options.observe);
  if (options.send !== undefined) ctx.provide("larkSend", options.send);
  if (options.llm !== undefined) ctx.provide("llm", options.llm.service);
  const logs: CapturedLogs = { lines: [], debug: [], info: [], warn: [], error: [] };
  const buckets: Record<string, string[]> = {
    debug: logs.debug,
    info: logs.info,
    warn: logs.warn,
    error: logs.error,
  };
  // The sanctioned interception point: an exporter sees every record the
  // plugin logs, at every level (DEBUG is the lowest severity).
  ctx.logger.exporter({
    levels: { default: 3 },
    export(message) {
      const type = message.type as LoggedLine["type"];
      const text = (message.args as unknown[]).map((part) => String(part)).join(" ");
      logs.lines.push({ type, text });
      buckets[type]?.push(text);
    },
  });
  const notices: string[] = [];
  const originalNotify = plugin.internals.notify;
  plugin.internals.notify = (line) => {
    notices.push(line);
  };
  // The real timer plugin mixes `setInterval` into every context; the fake has
  // to do the same on the context `apply` is handed, and only that context can
  // be the one cordis forks for the plugin.
  const wrapped = {
    ...plugin,
    apply(context: Context, value: ReporterConfig) {
      timer.attach(context);
      return plugin.apply(context, value);
    },
  };
  let fiber: { dispose(): Promise<void> };
  try {
    fiber = await ctx.plugin(wrapped, config);
  } catch (error) {
    plugin.internals.notify = originalNotify;
    throw error;
  }
  return {
    ctx,
    tools,
    logs,
    notices,
    timer,
    config,
    dbPath: paths.dbPath,
    reportsDir: paths.reportsDir,
    service: () => ctx.get("larkReporter") as ReporterService | undefined,
    tool(name: string) {
      const definition = tools.get(name);
      if (definition === undefined) throw new Error(`${name} is not registered`);
      return definition;
    },
    async dispose() {
      try {
        await fiber.dispose();
      } finally {
        plugin.internals.notify = originalNotify;
      }
    },
  };
}

/**
 * The room a session's turns happen in, as the pass reads it back: the one
 * every fixture in a mounting spec binds its sessions to.
 */
export const SESSION_PREFIX = "lark-";

/** The session id a room's turns run in, as lark-channel binds it. */
export function sessionOf(chatId: string): string {
  return `${SESSION_PREFIX}${chatId}`;
}

/** The transcript rows of one room, as a spelling a case can read in a report. */
export function marker(chatId: string, what: string): string {
  return `${chatId.toUpperCase()}-${what}`;
}

/** One row of a raw `SELECT`, read by column name. */
export interface RawRow {
  [column: string]: unknown;
}

/** The slice of the raw driver these specs need: read, seed, release. */
interface RawDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): RawRow[];
    get(...params: unknown[]): RawRow | undefined;
  };
  close(): void;
}

/**
 * The driver the index store itself resolves.
 *
 * `node:sqlite` is a builtin, so this is the same module instance — and the
 * same `DatabaseSync.prototype` — the plugin opens through.
 * @returns the constructor.
 */
function sqliteDriver(): { DatabaseSync: new (path: string) => RawDatabase } {
  return createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (path: string) => RawDatabase;
  };
}

/**
 * Run one statement on a fresh connection, for seeding a file an implementation
 * must inspect or refuse.
 * @param path - the database file to open (created when absent).
 * @param sql - the statement to execute.
 */
export function seedDatabase(path: string, sql: string): void {
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}

/**
 * Ask one fresh connection for a `PRAGMA` answer, out of process from the store.
 * @param path - the database file; a missing one answers nothing.
 * @param statement - e.g. `PRAGMA journal_mode`.
 * @returns the answer row, or `undefined` when the file is not there.
 */
export function pragmaValue(path: string, statement: string): RawRow | undefined {
  if (!isFile(path)) return undefined;
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    return database.prepare(statement).get();
  } finally {
    database.close();
  }
}

/** The `reports` table as the file holds it. */
export interface IndexFile {
  /** Column names in definition order; empty when the file or table is absent. */
  readonly columns: string[];
  /** Every row, by raw column name (`chat_id`, `window_end`, …), oldest first. */
  readonly rows: RawRow[];
}

/** The SPEC §4.1 column list, in the order the table declares it. */
export const REPORTS_COLUMNS = [
  "id",
  "chat_id",
  "kind",
  "window_start",
  "window_end",
  "fired_at",
  "late_ms",
  "rows_used",
  "chars",
  "path",
  "outcome",
  // M4-C §3.2: appended by the guarded migration, in this order.
  "delivered_at",
  "delivery_attempts",
  "delivery_error",
];

/**
 * Read the index file through a second connection — the only way to see what a
 * deployment actually stored, independent of the plugin's own surface.
 * @param path - the index database path.
 * @returns its columns and rows; empty for a file that was never written.
 */
export function readIndex(path: string): IndexFile {
  if (!isFile(path)) return { columns: [], rows: [] };
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    const columns = (
      database.prepare("PRAGMA table_info(reports)").all() as { name?: string }[]
    ).map((row) => String(row.name));
    if (columns.length === 0) return { columns, rows: [] };
    return { columns, rows: database.prepare("SELECT * FROM reports ORDER BY id").all() };
  } finally {
    database.close();
  }
}

/** Whether a path exists and is a regular file (not a directory, not absent). */
export function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** Whether a path exists at all, file or directory. */
export function exists(path: string): boolean {
  return existsSync(path);
}

/** The POSIX permission bits of a path, e.g. `0o600`. */
export function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

/** A file's text, or a failure naming the path that is not there. */
export function readText(path: string): string {
  if (!isFile(path)) throw new Error(`no file at ${path}`);
  return readFileSync(path, "utf8");
}

/** The report file one room's window is written to, as SPEC §4.1 step 5 names it. */
export function reportPath(reportsDir: string, chatId: string, kind: string, at: number): string {
  return join(reportsDir, chatId, `${kind}-${localDate(at)}.md`);
}

/** A write lock another thread holds on the index file. */
export interface HeldWriteLock {
  /** Resolves once the lock is genuinely held. */
  readonly locked: Promise<void>;
  /** Resolves once the holder committed and closed. */
  readonly released: Promise<void>;
  /** Terminate the holder now, for a case that ends early. */
  stop(): Promise<void>;
}

/**
 * Hold the database's write lock in another thread, then commit after `holdMs`.
 *
 * A busy timeout is a property of the store's own connection and cannot be read
 * back from a second one, so the only honest test of it is contention: this
 * holder takes the write lock, the store's next write has to wait for it, and a
 * store without a timeout loses that write with SQLITE_BUSY.
 * @param path - the database file.
 * @param holdMs - how long the lock stays held after {@link HeldWriteLock.locked}.
 * @returns the holder handle.
 */
export function holdWriteLock(path: string, holdMs: number): HeldWriteLock {
  const code = `
    const { parentPort, workerData } = require('node:worker_threads')
    const { DatabaseSync } = require('node:sqlite')
    const database = new DatabaseSync(workerData.path)
    database.exec('BEGIN IMMEDIATE')
    parentPort.postMessage('locked')
    setTimeout(() => {
      try { database.exec('COMMIT') } finally {
        database.close()
        parentPort.postMessage('released')
      }
    }, workerData.holdMs)
  `;
  const worker = new Worker(code, { eval: true, workerData: { path, holdMs } });
  const locked = new Promise<void>((resolve, reject) => {
    worker.once("message", (message: unknown) => {
      if (message === "locked") resolve();
      else reject(new Error(`holdWriteLock: unexpected first message ${String(message)}`));
    });
    worker.once("error", reject);
  });
  const released = new Promise<void>((resolve, reject) => {
    worker.on("message", (message: unknown) => {
      if (message === "released") resolve();
    });
    worker.on("error", reject);
  });
  return {
    locked,
    released,
    async stop() {
      await worker.terminate();
    },
  };
}

/** The config a case mounts when it wants paths in temp directories and nothing else changed. */
export function mountConfig(overrides: ReporterConfig = {}): ReporterConfig {
  return { ...reporterPaths(), ...overrides };
}

/** A resolved configuration for the pure schedule cases, built the way a deployment builds it. */
export function scheduleConfig(overrides: ReporterConfig = {}): ResolvedConfig {
  return plugin.resolveConfig(mountConfig(overrides));
}
