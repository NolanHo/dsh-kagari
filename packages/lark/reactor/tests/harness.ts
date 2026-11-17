/**
 * Fixtures shared by the plugin's specs: a real cordis `Context` with a
 * capturing tool registry, scripted `larkRoutes` / `larkObserve` services, a
 * temp-directory factory, a raw reader for the audit file the plugin writes,
 * and a second write-lock holder for the busy-timeout case.
 *
 * No network and no LLM: the plugin's two collaborators are objects, because
 * the reactor has no network surface of its own. Every path this file names
 * lives under `os.tmpdir()` — never a machine path, never the live assistant's
 * databases.
 * @module dsh-lark-reactor/tests/harness
 */

import { existsSync, mkdtempSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Context } from "@deepseek-ai/cordis";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { Agent, PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import * as plugin from "../src/index.ts";
import type {
  LarkRoute,
  LarkRoutes,
  ObservedRow,
  ObserveService,
  ReactorConfig,
  ReactorService,
} from "../src/index.ts";

/** Directories these specs wrote a database into, removed by {@link cleanupTempDirs}. */
const directories: string[] = [];

/** A fresh temp directory these specs own. */
export function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-reactor-"));
  directories.push(directory);
  return directory;
}

/** A fresh audit database path under the OS temp directory. */
export function auditPath(name = "audit.db"): string {
  return join(tempDir(), name);
}

/** Remove every directory these specs created. */
export async function cleanupTempDirs(): Promise<void> {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
}

/**
 * One room a session's replies render into, as `chatOfSession` answers it.
 *
 * `messageId` is the platform id of the most recent inbound message dispatched
 * on the session (M4 §4.2). It is what the reactor keys dedupe and the audit row
 * on, so the cases that pin it build their route through this fixture. A route
 * with no id is the "session bound outside an inbound message" shape, and the
 * key is then absent rather than `undefined`, so a case can tell the two apart.
 */
export interface RoutedRoom extends LarkRoute {
  /** The platform id of the message just dispatched; absent when there was none. */
  readonly messageId?: string;
}

/**
 * One room a session's replies render into.
 * @param chatId - the room.
 * @param chatType - the room's chat type; `group` unless a case needs otherwise.
 * @param messageId - the platform id of the inbound message that bound the
 *   session, when one was dispatched.
 * @returns the route.
 */
export function route(chatId: string, chatType = "group", messageId?: string): RoutedRoom {
  return messageId === undefined ? { chatId, chatType } : { chatId, chatType, messageId };
}

/** The session id an addressed turn runs in; the audit table's `session_id`. */
export const SESSION_ID = "lark-oc_team";

/**
 * An agent identity carrying one session id, as a pre-step payload and a tool
 * execution both expose it. The reactor reads `agent.id` and nothing else, so a
 * fixture that pins only that field is the whole of the contract it depends on.
 * @param id - the session id the agent runs in.
 * @returns the agent, typed as the host's `Agent`.
 */
export function fakeAgent(id: string): Agent {
  return { id, session: { id } } as unknown as Agent;
}

/** The agent identity a pre-step payload carries; the session id is read from it. */
export const FAKE_AGENT = fakeAgent(SESSION_ID);

/** The scripted `larkRoutes` service, plus the calls a spec asserts on. */
export interface FakeRoutes extends LarkRoutes {
  /** Every session id looked up, in order. */
  readonly calls: string[];
}

/**
 * Build a session → room lookup over `rooms`.
 * @param rooms - the sessions this process bound, by session id.
 * @returns the service plus its call log; an unbound session answers `undefined`.
 */
export function fakeRoutes(rooms: Record<string, LarkRoute>): FakeRoutes {
  const calls: string[] = [];
  return {
    calls,
    chatOfSession(sessionId: string): LarkRoute | undefined {
      calls.push(sessionId);
      return rooms[sessionId];
    },
  };
}

/** One `recent()` call as the plugin made it. */
export interface RecentCall {
  readonly chatId: string;
  readonly options?: {
    readonly limit?: number;
    readonly sinceMs?: number;
    /** Message ids the caller asked to leave out of the newest-N selection. */
    readonly exclude?: readonly string[];
  };
}

/** The scripted `larkObserve` service, plus the calls and the failure switch. */
export interface FakeObserve extends ObserveService {
  /** Every `recent` call, in order. */
  readonly calls: RecentCall[];
  /** Make every `recent` call throw this; `undefined` clears it. */
  failWith(error: unknown): void;
}

/**
 * Build a scripted observe store over `rows`, with the service's own contract:
 * chat-scoped, `sinceMs` filtering, `exclude` leaving ids out of the newest-N
 * selection before the limit is applied, and the newest `limit` rows returned
 * oldest first.
 * @param rows - the stored rows, in any order.
 * @returns the service plus its call log.
 */
export function fakeObserve(rows: readonly ObservedRow[] = []): FakeObserve {
  const calls: RecentCall[] = [];
  let failure: unknown;
  return {
    calls,
    failWith(error: unknown) {
      failure = error;
    },
    recent(
      chatId: string,
      options?: { limit?: number; sinceMs?: number; exclude?: readonly string[] },
    ): readonly ObservedRow[] {
      calls.push(options === undefined ? { chatId } : { chatId, options });
      if (failure !== undefined) throw failure;
      const limit = options?.limit ?? 50;
      if (!Number.isFinite(limit) || limit < 1) return [];
      const since = options?.sinceMs;
      const exclude = options?.exclude;
      const matched = rows
        .filter((row) => row.chatId === chatId)
        .filter((row) => since === undefined || !Number.isFinite(since) || row.createTime >= since)
        // Excluded before the limit: the message being answered must not take a
        // slot in the newest-N selection it would otherwise occupy (M4 §4.1).
        .filter((row) => exclude === undefined || !exclude.includes(row.messageId))
        .sort((left, right) => left.createTime - right.createTime);
      return limit >= matched.length ? matched : matched.slice(matched.length - limit);
    },
  };
}

/**
 * Fixture time for scripted rows: now, not a fixed instant. The plugin derives
 * its read window from `Date.now()` (`sinceMs = now - contextWindowMs`), so a
 * constant frozen in the past makes every scripted row invisible to the fake
 * store and the cases fail for a reason that has nothing to do with behaviour.
 */
export const BASE_TIME = Date.now() - 60_000;

let observed = 0;

/**
 * One collected row, with the fields the reactor reads and a reading order the
 * caller does not have to arrange.
 * @param options - room, text, and any field a case needs to pin.
 * @returns the row.
 */
export function observedRow(options: {
  readonly chatId: string;
  readonly content: string;
  readonly senderName?: string | null;
  readonly createTime?: number;
  readonly messageId?: string;
}): ObservedRow {
  observed += 1;
  return {
    messageId: options.messageId ?? `om_${String(observed)}`,
    chatId: options.chatId,
    senderName: options.senderName === undefined ? "Alice" : options.senderName,
    content: options.content,
    createTime: options.createTime ?? BASE_TIME + observed,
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
  /** The context the plugin was applied to; dispatch pre-step through it. */
  readonly ctx: Context;
  /** Tools the plugin registered, by name. */
  readonly tools: Map<string, ToolDefinition>;
  /** Log lines captured from the context's logger service. */
  readonly logs: CapturedLogs;
  /** Operator console lines the plugin sent through `internals.notify`. */
  readonly notices: string[];
  /** The notes the `appends` listeners added, in registration order. */
  readonly appended: UserMessage[];
  /** `ctx.get('larkReactor')`, read now rather than captured at mount. */
  service(): ReactorService | undefined;
  /** Dispose the plugin fiber, releasing its hooks and its store. */
  dispose(): Promise<void>;
}

/** Plugin configuration and the services a case wants provided. */
export interface MountOptions {
  /** Plugin configuration, verbatim; a case that wants a store passes `dbPath`. */
  readonly config?: ReactorConfig;
  /** The `larkRoutes` service to provide; absent provides none. */
  readonly routes?: LarkRoutes;
  /** The `larkObserve` service to provide; absent provides none. */
  readonly observe?: ObserveService;
  /**
   * Notes other pre-step listeners append, one listener per entry, registered
   * BEFORE the plugin mounts — so a reactor that is not prepended appends
   * before them instead of after.
   */
  readonly appends?: readonly string[];
}

/**
 * Apply the plugin on a fresh Context with fake `tools` and the services the
 * case asked for.
 * @param options - configuration, services, and competing listeners.
 * @returns the mounted plugin handle.
 */
export async function mount(options: MountOptions = {}): Promise<Mounted> {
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
  if (options.routes !== undefined) ctx.provide("larkRoutes", options.routes);
  if (options.observe !== undefined) ctx.provide("larkObserve", options.observe);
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
  const appended: UserMessage[] = [];
  for (const text of options.appends ?? []) appended.push(appendListener(ctx, text));
  const notices: string[] = [];
  const originalNotify = plugin.internals.notify;
  plugin.internals.notify = (line) => {
    notices.push(line);
  };
  let fiber: { dispose(): Promise<void> };
  try {
    fiber = await ctx.plugin(plugin, options.config ?? {});
  } catch (error) {
    plugin.internals.notify = originalNotify;
    throw error;
  }
  return {
    ctx,
    tools,
    logs,
    notices,
    appended,
    service: () => ctx.get("larkReactor") as ReactorService | undefined,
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
 * Register one downstream pre-step listener that appends its own plugin note.
 *
 * It appends AFTER `next()`, like every listener that adds context, so where
 * its note lands relative to the reactor's note is exactly the reactor's
 * position in the chain.
 * @param ctx - the context to register on.
 * @param text - the note the listener appends.
 * @returns the message the listener will append.
 */
export function appendListener(ctx: Context, text: string): UserMessage {
  const message = createUserMessage({
    content: [{ type: "text", text }],
    source: {
      kind: "plugin",
      plugin: "other-listener",
      form: "notice",
      summary: "other listener note",
    },
  });
  ctx.on("agent/pre-step", async (_payload, next): Promise<PreStepDecision> => {
    const decision = await next();
    if (decision.kind !== "enter") return decision;
    return { ...decision, messages: [...decision.messages, message] };
  });
  return message;
}

/** One admission of a user question, as the loop proposes it to pre-step. */
export function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
}

/** One plugin-sourced message, as a listener that is not the reactor admits. */
export function pluginMessage(plugin: string, text: string): UserMessage {
  return createUserMessage({
    content: [{ type: "text", text }],
    source: { kind: "plugin", plugin, form: "notice", summary: text.slice(0, 40) },
  });
}

/** The text one message carries, its text blocks joined. */
export function textOf(message: UserMessage | undefined): string {
  if (message === undefined) return "";
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** The messages a decision's listener chain admitted that this plugin produced. */
export function reactorMessages(messages: readonly UserMessage[]): UserMessage[] {
  return messages.filter(
    (message) => message.source.kind === "plugin" && message.source.plugin === "dsh-lark-reactor",
  );
}

/**
 * Dispatch one `agent/pre-step` waterfall exactly as the loop does, with the
 * default downstream behaviour (admit what was offered).
 * @param target - anything carrying the context the plugin was applied to, so
 *   a spec can keep dispatching at a context it has already disposed.
 * @param options - the admitted messages, the proposing agent, turn position,
 *   and cancellation.
 * @returns the outermost listener's decision.
 */
export function firePreStep(
  target: { readonly ctx: Context },
  options: {
    readonly messages?: UserMessage[];
    readonly turn?: number;
    readonly step?: number;
    readonly signal?: AbortSignal;
    /** The agent proposing the step; defaults to the one bound session's fixture. */
    readonly agent?: Agent;
  } = {},
): Promise<PreStepDecision> {
  const messages = options.messages ?? [];
  return target.ctx.waterfall(
    "agent/pre-step",
    {
      agent: options.agent ?? FAKE_AGENT,
      messages,
      turn: options.turn ?? 1,
      step: options.step ?? 1,
      signal: options.signal ?? new AbortController().signal,
    },
    () => Promise.resolve<PreStepDecision>({ kind: "enter", messages }),
  );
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
 * The driver the audit store itself resolves.
 *
 * `node:sqlite` is a builtin, so this is the same module instance — and the
 * same `DatabaseSync.prototype` — the plugin opens through.
 * @returns the constructor.
 */
function sqliteDriver(): {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => RawDatabase;
} {
  return createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => RawDatabase;
  };
}

/**
 * Run one statement on a fresh connection, for seeding a file an implementation
 * must refuse or inspect.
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

/** The audit table as the file holds it: its columns and every raw row, oldest first. */
export interface AuditFile {
  /** Column names in definition order; empty when the file or table is absent. */
  readonly columns: string[];
  /** Every row, by raw column name (`session_id`, `rows_used`, …). */
  readonly rows: RawRow[];
}

/**
 * Read the audit file through a second connection — the only way to see what a
 * deployment actually stored, independent of the plugin's own surface.
 * @param path - the audit database path.
 * @returns its columns and rows; empty for a file that was never written.
 */
export function readAuditFile(path: string): AuditFile {
  if (!isFile(path)) return { columns: [], rows: [] };
  const { DatabaseSync } = sqliteDriver();
  const database = new DatabaseSync(path);
  try {
    const columns = (database.prepare("PRAGMA table_info(audit)").all() as { name?: string }[]).map(
      (row) => String(row.name),
    );
    if (columns.length === 0) return { columns, rows: [] };
    return { columns, rows: database.prepare("SELECT * FROM audit ORDER BY id").all() };
  } finally {
    database.close();
  }
}

/** Whether a path exists and is a regular file (not a directory, not absent). */
export function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** A write lock another thread holds on the audit file. */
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
