/**
 * Fixtures shared by the plugin's specs: a real cordis Context with a
 * capturing tool registry, a scripted `larkObserve` service, and a fake
 * Hindsight HTTP server on a loopback port. Nothing here reaches the network
 * beyond 127.0.0.1.
 * @module dsh-memory-hindsight/tests/harness
 */

import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Context } from "@deepseek-ai/cordis";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { Agent, PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import * as plugin from "../src/index.ts";
import type { MemoryConfig, ObserveService, ObservedMessage } from "../src/index.ts";

/** One request the fake server received, already JSON-decoded. */
export interface RecordedRequest {
  /** Path only, e.g. `/v1/default/banks/assistant/memories/recall`. */
  readonly path: string;
  /** Parsed body, or the raw text when it was not JSON. */
  readonly body: unknown;
}

/** What the fake server should answer one request with. */
export interface Answer {
  /** HTTP status; 200 when absent. */
  readonly status?: number;
  /** JSON body to serialize; `{}` when neither `json` nor `raw` is given. */
  readonly json?: unknown;
  /** Verbatim body, for a response the client cannot parse. */
  readonly raw?: string;
  /** Hold the request open and answer nothing, to exercise the client timeout. */
  readonly hang?: true;
}

/** One route's scripted answer for the next request it receives. */
export type Responder = () => Answer;

/** The fake Hindsight service, scriptable per route. */
export interface FakeHindsight {
  /** Origin to configure the plugin with. */
  readonly url: string;
  /** Every request received, in order. */
  readonly requests: RecordedRequest[];
  /** Bodies of the recall requests, in order. */
  recallBodies(): unknown[];
  /** Script how the next recall requests answer; the default is `{"results":[]}`. */
  recall(responder: Responder): void;
  /** Script how the next retain requests answer; the default is `{"success":true}`. */
  retain(responder: Responder): void;
  /** Stop listening and drop any request still held open. */
  close(): Promise<void>;
}

/**
 * Start the fake Hindsight server on a free loopback port.
 * @returns the server handle, closed by the caller's `afterEach`.
 */
export async function startFakeHindsight(): Promise<FakeHindsight> {
  const requests: RecordedRequest[] = [];
  let recallResponder: Responder = () => ({ json: { results: [] } });
  let retainResponder: Responder = () => ({ json: { success: true } });
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      const path = request.url ?? "";
      requests.push({ path, body });
      const answer = (path.endsWith("/memories/recall") ? recallResponder : retainResponder)();
      // A held-open request is answered by nothing: the client's own timeout
      // aborts it, which is exactly the path under test.
      if (answer.hang === true) return;
      const payload = answer.raw ?? JSON.stringify(answer.json ?? {});
      response.writeHead(answer.status ?? 200, { "content-type": "application/json" });
      response.end(payload);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    recallBodies: () =>
      requests
        .filter((entry) => entry.path.endsWith("/memories/recall"))
        .map((entry) => entry.body),
    recall: (responder) => {
      recallResponder = responder;
    },
    retain: (responder) => {
      retainResponder = responder;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

/** The fixed prefix of every Hindsight path this plugin builds. */
const BANK_PREFIX = "/v1/default/banks/";

/**
 * The bank segment of one recorded path.
 *
 * The segment is read up to the next `/`, so a request that left the bank it
 * named — a chat id that leaked a separator into the URL — answers its first
 * piece instead of a name that silently looks right.
 * @param path - a path the fake server recorded.
 * @returns the bank segment, or `undefined` for a path outside the bank API.
 */
export function bankOfPath(path: string): string | undefined {
  if (!path.startsWith(BANK_PREFIX)) return undefined;
  const rest = path.slice(BANK_PREFIX.length);
  const separator = rest.indexOf("/");
  return separator === -1 ? rest : rest.slice(0, separator);
}

/**
 * The bank every recorded request addressed, in order.
 *
 * This is the evidence a scope case asserts on: a spec that claims a turn in
 * room A touched only room A's bank checks *this list*, not the first request,
 * because the leak the isolation rule forbids is a second request nobody
 * looked at.
 * @param hindsight - the running fake server.
 * @returns one entry per request; an unscoped path keeps its raw text so it
 *   can never be mistaken for a bank name.
 */
export function banksTouched(hindsight: FakeHindsight): string[] {
  return hindsight.requests.map(
    (request) => bankOfPath(request.path) ?? `<unscoped:${request.path}>`,
  );
}

/** The observe service as the plugin sees it, plus the calls a spec asserts on. */
export interface FakeObserve extends ObserveService {
  /** The `limit` of every `pending` call, in order. */
  readonly pendingCalls: (number | undefined)[];
  /** Every `markProcessed` call, in order. */
  readonly marks: { ids: readonly string[]; batchId: string }[];
  /** Session-scoped mutation handle: the rows still waiting for a pass. */
  readonly waiting: ObservedMessage[];
}

/**
 * Build a scripted observe store over `rows`.
 * @param rows - the pending rows, in the order the store would answer them.
 * @returns the service plus its call log.
 */
export function fakeObserve(rows: readonly ObservedMessage[]): FakeObserve {
  const pendingCalls: (number | undefined)[] = [];
  const marks: { ids: readonly string[]; batchId: string }[] = [];
  const waiting = [...rows];
  return {
    pendingCalls,
    marks,
    waiting,
    pending(limit?: number) {
      pendingCalls.push(limit);
      return limit === undefined ? [...waiting] : waiting.slice(0, Math.max(0, limit));
    },
    markProcessed(ids: readonly string[], batchId: string) {
      marks.push({ ids: [...ids], batchId });
      let matched = 0;
      for (const id of ids) {
        const index = waiting.findIndex((row) => row.messageId === id);
        if (index === -1) continue;
        waiting.splice(index, 1);
        matched += 1;
      }
      return matched;
    },
  };
}

/** One observed row with everything the worker does not read left off. */
export function observedRow(
  messageId: string,
  chatId: string,
  content: string,
  createTime = 1_756_000_000_000,
): ObservedMessage {
  return { messageId, chatId, content, createTime };
}

/** One room a session's turns happen in, as `lark-channel` reports it. */
export interface Route {
  /** The platform chat id; a safe `oc_…`/`ou_…` token in every real deployment. */
  readonly chatId: string;
  /** `group` or `p2p`; the bank resolution never reads it. */
  readonly chatType: string;
}

/** One room, as a fixture's shorthand. */
export function route(chatId: string, chatType = "group"): Route {
  return { chatId, chatType };
}

/** Anything that answers the room a session's turns happen in. */
export interface RoutesService {
  /** The room a session's turns happen in, or `undefined` when unbound. */
  chatOfSession(sessionId: string): Route | undefined;
}

/** The scripted `larkRoutes` service, plus the lookups a spec asserts on. */
export interface FakeRoutes extends RoutesService {
  /** Every session id looked up, in order. */
  readonly calls: string[];
}

/**
 * Build a session → room lookup over `rooms`.
 *
 * Declared structurally here rather than imported: `larkRoutes` is provided by
 * another package, so the shape is the whole of the contract.
 * @param rooms - the sessions this process bound, by session id. The object is
 *   read on every lookup, so a spec can rebind a session mid-case and see
 *   whether the caller resolved the route again or cached it.
 * @returns the service plus its call log; an unbound session answers `undefined`.
 */
export function fakeRoutes(rooms: Record<string, Route>): FakeRoutes {
  const calls: string[] = [];
  return {
    calls,
    chatOfSession(sessionId: string): Route | undefined {
      calls.push(sessionId);
      return rooms[sessionId];
    },
  };
}

/**
 * One agent identity carrying one session id, as a pre-step payload and a tool
 * execution both expose it: the scope resolution reads `agent.id` and nothing
 * else, so a fixture that pins only that field is the whole of the contract.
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

/** Log lines the plugin emitted, split by level. */
export interface CapturedLogs {
  readonly debug: string[];
  readonly warn: string[];
}

/** A plugin mounted on a real Context, with its registrations reachable. */
export interface Mounted {
  /** The context the plugin was applied to; dispatch pre-step through it. */
  readonly ctx: Context;
  /** Tools the plugin registered, by name. */
  readonly tools: Map<string, ToolDefinition>;
  /** Log lines captured from the context's logger service. */
  readonly logs: CapturedLogs;
  /** Dispose the plugin fiber, releasing its hooks and timers. */
  dispose(): Promise<void>;
}

/**
 * Apply the plugin on a fresh Context with fake `tools` and (optionally)
 * `larkObserve` / `larkRoutes` services provided.
 * @param options - plugin configuration and the services to provide.
 * @returns the mounted plugin handle.
 */
export async function mount(
  options: {
    readonly config?: MemoryConfig;
    readonly observe?: ObserveService;
    readonly routes?: RoutesService;
  } = {},
): Promise<Mounted> {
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
  if (options.observe !== undefined) ctx.provide("larkObserve", options.observe);
  if (options.routes !== undefined) ctx.provide("larkRoutes", options.routes);
  const logs: CapturedLogs = { debug: [], warn: [] };
  // The sanctioned interception point: an exporter sees every record the
  // plugin logs, at every level (DEBUG is the lowest severity).
  ctx.logger.exporter({
    levels: { default: 3 },
    export(message) {
      const line = String(message.args[0]);
      if (message.type === "debug") logs.debug.push(line);
      else if (message.type === "warn") logs.warn.push(line);
    },
  });
  const fiber = await ctx.plugin(plugin, options.config ?? {});
  return {
    ctx,
    tools,
    logs,
    async dispose() {
      await fiber.dispose();
    },
  };
}

/** The agent identity a pre-step payload carries; only `id` is read by the plugin. */
export const FAKE_AGENT = fakeAgent("agent-memory-test");

/** One admission of a user question, as the loop proposes it to pre-step. */
export function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
}

/**
 * Dispatch one `agent/pre-step` waterfall exactly as the loop does, with the
 * default downstream behavior (admit what was offered).
 * @param target - anything carrying the context the plugin was applied to, so
 *   a spec can keep dispatching at a context it has already disposed.
 * @param options - the admitted messages, the agent the turn runs as, turn
 *   position, and cancellation.
 * @returns the outermost listener's decision.
 */
export function firePreStep(
  target: { readonly ctx: Context },
  options: {
    readonly messages?: UserMessage[];
    readonly agent?: Agent;
    readonly turn?: number;
    readonly step?: number;
    readonly signal?: AbortSignal;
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
