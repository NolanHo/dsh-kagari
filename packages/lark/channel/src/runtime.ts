/**
 * Runtime boundary and Cordis activation for the plugin.
 * @module dsh-lark-channel/runtime
 */

import { createLarkChannel, registerApp } from "@larksuite/channel";
import type { LarkChannelOptions, PolicyConfig } from "@larksuite/channel";
import type { Context } from "@deepseek-ai/cordis";
import { Config, resolveConfig } from "./config.ts";
import type { ObserveConfig, ResolvedConfig } from "./config.ts";
import { installBridge, type CatchUpHook, type ChannelPort, type ObserveSink } from "./bridge.ts";
import { createHistoryClient, runCatchUp } from "./catchup.ts";
import { contentBudget, ObserveStore } from "./observe.ts";
import type { ObservedRecord } from "./observe.ts";
import { migrateAppSecret, resolveAppSecret, storeAppSecret } from "./credentials.ts";
import type { HostCredentials } from "./credentials.ts";
import { instanceIdentity } from "./instance.ts";
import type { CotEvent, CotHandle } from "./cot.ts";
import type { PanelCommand } from "./slash-panel.ts";
import { beginOnboarding } from "./onboarding.ts";
import type { LarkCredentials, OnboardedApp, RegisterAppPort } from "./onboarding.ts";
import { describeAuthorization, resolveAuthorization } from "./authorization.ts";
import type { Authorization } from "./authorization.ts";
import type { HostLoader, HostSettings } from "./host.ts";

/** Resolved configuration whose credentials are present; the transport can be built. */
export type ChannelConfig = ResolvedConfig & LarkCredentials;

/**
 * Where a session's replies are rendered.
 *
 * The room and the kind of room, as the bridge bound them when it first reached
 * the session: which conversation a turn belongs to is what a sibling plugin
 * has to know, and neither the renderer that writes into it nor anything else
 * this channel owns is part of the answer.
 */
export interface LarkRoute {
  readonly chatId: string;
  readonly chatType: string;
  /**
   * The platform's own id for the most recent inbound message dispatched to
   * this session, absent until one has been. The host mints a fresh
   * `randomUUID()` for every delivery it hands an agent, which names nothing
   * outside this process; this is the id the room's own log carries, so a
   * sibling plugin can tie the turn it sees back to that log. Absent rather
   * than invented for a session bound by anything other than a message — an
   * operator's `/session` pick resumes one that no inbound message reached.
   */
  readonly messageId?: string;
}

/**
 * Read-only session → room lookup: the second surface this plugin exposes.
 *
 * Declared here rather than beside the map it reads, for the same reason as
 * {@link LarkObserve} below: this is the surface the plugin puts on the context
 * for a sibling plugin, not the bridge's own binding. Every call reads the live
 * binding the reply path itself renders through — no second map, no snapshot, no
 * cache — so a reader can never believe a different room than the one an answer
 * lands in, including for a session bound after this handle was handed over.
 *
 * Provided with the bridge and only with it: a deployment whose role refused
 * the install, or whose collection store could not be opened, provides nothing
 * here, because a lookup that named rooms for a channel answering nobody would
 * be a lie.
 */
export interface LarkRoutes {
  /**
   * The room a session's replies go to, or `undefined` when this process never
   * bound it.
   * @param sessionId - a session id as the host knows it (`agent.session.id`),
   *   which is the key the reply path binds under.
   * @returns where that session's output renders, if this process ever rendered
   *   any; an unknown id answers rather than throws.
   */
  chatOfSession(sessionId: string): LarkRoute | undefined;
}

/**
 * What one room delivery carries: the reply path's own two text shapes.
 *
 * Declared here, and not as the transport's whole `SendInput` union, because
 * this surface offers exactly these two: a sibling plugin delivers text it has
 * already produced, and every other body the transport accepts — cards, files,
 * images, a chat share — belongs to this channel's own reply paths. A caller
 * that cannot name one cannot post one.
 */
export type LarkSendInput = { markdown: string } | { text: string };

/**
 * The channel's in-process surfaces for a sibling plugin: where a session's
 * replies go, and one message delivered into one room.
 *
 * What `installBridge` hands back: the one install, carrying both halves. What
 * `runtime.ts` puts on the context is this handle split into two names, each
 * carrying exactly its own half, so a sibling that reads `larkRoutes` holds the
 * lookup alone and `send` is reachable only by asking for `larkSend`. Both
 * halves come from the one install, so a caller that found the routes has found
 * the send — and a process with no bridge (a refused install, a role that does
 * not serve this deployment) provides neither, which is how a sibling tells
 * "no channel here" from "nothing collected yet".
 *
 * The send half is not a tool and never becomes one: a model holding a tool
 * that posts would be a model that can speak in any room it names, so the only
 * caller is a configured plugin in this same process.
 */
export interface LarkBridge extends LarkRoutes {
  /**
   * Deliver one message into one room through the same port the replies render
   * through — which is the recording port, so the transcript gains the row.
   * @param chatId - the room to deliver into; an empty one is refused before
   *   the transport is reached, naming what is missing.
   * @param input - the body, in the reply path's own two text shapes.
   * @returns the transport's own id for the message it sent, and nothing else.
   *   A failure is the transport's own, told to the caller: one call, no retry,
   *   no queue.
   */
  send(chatId: string, input: LarkSendInput): Promise<{ messageId: string }>;
}

/**
 * What this plugin puts on the context for a sibling plugin to read: the
 * collection store, through the calls a memory pass and a reporting pass make.
 * Two of them span rooms: `pending()` is the queue a pass drains, and
 * {@link LarkObserve.rooms} is an aggregate of room ids, counts and timestamps
 * that answers no content — every read returning rows names the room it reads.
 *
 * Declared here rather than in `observe.ts` because it is the surface this
 * plugin exposes and not the storage's own: `persist` and `close` belong to the
 * reject path and to this fiber, and no consumer has business with either.
 * Every method delegates to the one open store as it is — no cache, no
 * reshape — so a caller reads exactly what the file holds at the moment it
 * asks.
 *
 * Provided only on a deployment that turned collection on AND whose store
 * opened: `ctx.get('larkObserve')` answers `undefined` everywhere else, which
 * is how a consumer tells a channel that collects nothing from a room that
 * said nothing.
 */
export interface LarkObserve {
  /**
   * The messages no memory pass has taken yet.
   * @param limit - how many to return; absent returns every pending row, and a
   *   negative or non-finite budget returns none rather than every one.
   * @returns pending records, oldest arrival first.
   */
  pending(limit?: number): ObservedRecord[];
  /**
   * Put messages out of the pending queue, naming the batch that took them.
   * The rows are kept: only a human deletes what was collected.
   * @param ids - message ids to mark.
   * @param batchId - what to record on each row.
   * @returns how many ids named a stored row.
   */
  markProcessed(ids: readonly string[], batchId: string): number;
  /**
   * Messages whose content contains `query`, in the one room the caller names.
   *
   * Matched as a substring, which is the only kind of search Chinese offers,
   * and three characters are the floor: shorter than that the trigram index
   * matches nothing rather than failing. The room is part of the call rather
   * than an option a caller may leave out, because an unscoped read over every
   * room this bot sits in is the leak `docs/m4-transcript-spec.md` §4.7 makes
   * structural: one room per read, on every read path a sibling plugin has.
   * @param query - text to look for inside collected content.
   * @param options - `chatId` names the room to read; `limit` bounds the result.
   * @returns matching records, newest message first.
   */
  search(query: string, options: { chatId: string; limit?: number }): ObservedRecord[];
  /**
   * One room's last few messages, in the order the conversation reads.
   *
   * The newest rows the store holds for that room, selected newest first so a
   * budget keeps the end of the talk, and returned oldest first so a caller can
   * join them and hand them on as the room's history. What orders them is the
   * platform's own `create_time`, not when this process heard the message:
   * collection is driven by refusals, so arrival order puts a message that had
   * to be fetched behind everything that arrived while the fetch ran.
   *
   * Read-only: no row is marked, named to a batch, or taken out of the pending
   * queue, and a row another pass already mined is still part of what the room
   * said.
   * @param chatId - the room to read; an unknown or empty id matches nothing.
   * @param options - `limit` keeps that many of the newest rows (absent keeps
   *   50; a budget below one or a non-finite one keeps none), `sinceMs` drops
   *   what is older (absent, or not a number, is no lower bound), and `exclude`
   *   names ids to leave out of the selection before the budget spends itself —
   *   the message being answered sits in the store before its turn reads it.
   * @returns the records as stored, oldest message first.
   */
  recent(
    chatId: string,
    options?: { limit?: number; sinceMs?: number; exclude?: readonly string[] },
  ): ObservedRecord[];
  /**
   * The messages around one message, in reading order.
   *
   * Half the budget reads backwards from the anchor and half forwards, so a
   * turn asking what the room was discussing sees the anchor inside its own
   * conversation. Scoped to one room by the call, like every read here.
   * @param chatId - the room to read.
   * @param messageId - the anchor message.
   * @param limit - how many rows to return in total.
   * @returns the records as stored, oldest message first.
   */
  around(chatId: string, messageId: string, limit?: number): ObservedRecord[];
  /**
   * Which rooms the store has rows for, newest activity first.
   *
   * An aggregate and only an aggregate: a room id, the kind its newest row
   * carried, when that room last spoke, and how many rows it has. It answers no
   * message id, no sender and no content — ids, counts and timestamps are what
   * a reporting pass needs to decide what to read, and it then reads each room
   * through {@link LarkObserve.recent}, one room per call.
   * @param options - `limit` keeps that many of the newest rooms (absent keeps
   *   200; a budget below one or a non-finite one keeps none), `sinceMs` drops
   *   what is older and leaves out a room that said nothing inside it (absent,
   *   or not a number, is no lower bound).
   * @returns one entry per room with rows inside the bound, newest first.
   */
  rooms(options?: { limit?: number; sinceMs?: number }): {
    chatId: string;
    chatType: string;
    lastAt: number;
    rows: number;
  }[];
  /**
   * How much has been collected and how much is still waiting for a pass.
   * @returns the counters, read so they agree with each other.
   */
  status(): { total: number; pending: number; lastIngestedAt: number | null };
}

/** The app-config endpoint for the bot's slash-command panel; the SDK has no method for it. */
const SLASH_COMMAND_API = "/open-apis/application/v7/app_slash_commands";

/**
 * The thinking-process endpoint: `POST` opens one, `PUT` appends events, and a
 * terminal `RUN_FINISHED` closes it without a further call.
 */
const COT_API = "/open-apis/im/v1/message_cot";

/**
 * Narrow a resolved configuration to one carrying live credentials.
 * @param config - resolved plugin configuration.
 * @returns whether both credential fields are non-empty strings.
 */
function hasCredentials(config: ResolvedConfig): config is ChannelConfig {
  return (
    typeof config.appId === "string" &&
    config.appId !== "" &&
    typeof config.appSecret === "string" &&
    config.appSecret !== ""
  );
}

/**
 * The transport options one deployment runs under.
 *
 * Separated from the client it configures so the decisions here — who the
 * transport itself will accept, and whether it may merge a chat's messages —
 * can be read and tested without a network client.
 * @param config - resolved plugin configuration with credentials.
 * @param authorization - who this deployment answers.
 * @param logger - the transport's log sink; absent leaves the SDK's console logger.
 * @returns the options for `createLarkChannel`.
 */
export function channelOptions(
  config: ChannelConfig,
  authorization: Authorization,
  // nolan: not an upstream parameter; see `channelLogger` for why it exists.
  logger?: LarkChannelOptions["logger"],
): LarkChannelOptions {
  // Transport-level defense in depth. The plugin's own inbound check is the
  // authority (it runs where the agent is driven), but leaving the transport at
  // its `dmMode: 'open'` default would let unauthorized traffic reach this
  // process at all — and an allowlist the transport enforces never depends on
  // this plugin's handler being reached.
  const policy: PolicyConfig = { requireMention: config.requireMention };
  // Only narrow when a deployment asked to. Who may open a conversation with
  // the bot at all is the app's visibility scope, set in the developer console;
  // restricting again here by default would duplicate that decision.
  if (authorization.directSenders.size > 0) {
    policy.dmMode = "allowlist";
    policy.dmAllowlist = [...authorization.directSenders];
  }
  if (config.groupAllowlist.length > 0) policy.groupAllowlist = config.groupAllowlist;
  const options: LarkChannelOptions = {
    appId: config.appId,
    appSecret: config.appSecret,
    policy,
    source: "dsh-lark-channel",
    respectProxyEnv: true,
    // M5: the transcript keeps the platform's own JSON, not just what the
    // normalizer extracted (`docs/m5-ingest-queue-spec.md` §4.1). The flag is
    // documented as off-by-default for payload size; the store is the one place
    // that needs the difference, so it is on for this channel.
    includeRawEvent: true,
  };
  // The transport batches by CHAT: messages arriving within its window are
  // merged into one, `{...last, content: joined}` — the LAST sender's name on
  // everyone's words. This channel prefixes each group message with who said
  // it, so a merge does not just blur a burst, it misattributes it: A's
  // sentence reaches the model labelled B. Under a finer session scope it is
  // worse still, handing one conversation another's words. Nothing is lost by
  // closing the window: the agent's own inbox already drains several queued
  // messages into a single turn.
  options.safety = { batch: { text: { delayMs: 0 }, media: { delayMs: 0 } } };
  if (config.domain !== undefined) options.domain = config.domain;
  if (logger !== undefined) options.logger = logger;
  return options;
}

// nolan: not upstream — the transport is handed this plugin's logger so the
// SDK's own lines land in the host's log instead of on the console.
/**
 * The transport's own logger, pointed at this plugin's.
 *
 * Left alone, the SDK logs to `console`, outside the host's log file and its
 * levels. One line that matters there in practice is the per-message warning a
 * failed `fetchMessage` writes — and in silent collection that fetch runs for
 * every group message nobody @-ed the bot in. Its surface has five severities
 * where this plugin has four; `trace` joins `debug`. A line does not arrive as
 * it was written: the SDK's `LoggerProxy` collects the call's arguments into one
 * array and hands that array over as the sink's only argument
 * (`this.logger.warn(msg)`, `@larksuiteoapi/node-sdk` `lib/index.js`), so the
 * host logger receives a single value and renders it as one.
 * @param logger - the plugin's logger.
 * @returns a logger `createLarkChannel` accepts.
 */
function channelLogger(logger: Context["logger"]): NonNullable<LarkChannelOptions["logger"]> {
  // Forwarded as-is: whatever the proxy hands over — the call's arguments
  // collected into one array, not the argument list the call site wrote — is
  // what the plugin's logger writes, at the severity the SDK chose.
  //
  // The receiver travels with the method: Cordis's LoggerService methods are
  // prototype functions that reach the per-fiber logger through `this()`, so an
  // extracted method called bare throws `TypeError: this is not a function` —
  // which is exactly what the SDK's first `logger.info('client ready')` did
  // inside `new Client`, failing the whole channel bootstrap (2026-09-22).
  const forward =
    (method: (...args: any[]) => void) =>
    (...args: any[]): void =>
      method.call(logger, ...args);
  return {
    error: forward(logger.error),
    warn: forward(logger.warn),
    info: forward(logger.info),
    debug: forward(logger.debug),
    trace: forward(logger.debug),
  };
}

/**
 * Create the production Lark transport from resolved configuration.
 * @param config - resolved plugin configuration with credentials.
 * @param authorization - who this deployment answers.
 * @param logger - the transport's log sink; absent leaves the SDK's console logger.
 * @returns the real `@larksuite/channel` client behind the bridge's port surface.
 */
export function createLarkChannelPort(
  config: ChannelConfig,
  authorization: Authorization,
  // nolan: not an upstream parameter; forwarded to `channelOptions`.
  logger?: LarkChannelOptions["logger"],
): ChannelPort {
  const channel = createLarkChannel(channelOptions(config, authorization, logger));
  // The slash-command panel has no SDK method; it is a plain app-config API,
  // reached through the transport's own authenticated client.
  const raw = channel.rawClient as {
    request(payload: { method: string; url: string; data?: unknown }): Promise<unknown>;
  };
  return Object.assign(channel, {
    async listSlashCommands(): Promise<PanelCommand[]> {
      // The collection route requires a paging query; without one it 404s.
      const response = (await raw.request({
        method: "GET",
        url: `${SLASH_COMMAND_API}?page_size=50`,
      })) as { data?: { items?: { command?: string; command_id?: string }[] } };
      return (response.data?.items ?? [])
        .filter(
          (item): item is { command: string; command_id: string } =>
            typeof item.command === "string" && typeof item.command_id === "string",
        )
        .map((item) => ({ command: item.command, commandId: item.command_id }));
    },
    async deleteSlashCommand(commandId: string): Promise<void> {
      await raw.request({ method: "DELETE", url: `${SLASH_COMMAND_API}/${commandId}` });
    },
    async createCot(
      chatId: string,
      options: { replyTo?: string; hidden: boolean },
    ): Promise<CotHandle> {
      const response = (await raw.request({
        method: "POST",
        url: `${COT_API}?receive_id_type=chat_id`,
        data: {
          receive_id: chatId,
          ...(options.replyTo === undefined ? {} : { origin_message_id: options.replyTo }),
          cot_hidden: options.hidden,
          // A thinking process is not news: it must not raise an unread badge
          // or pull the conversation to the top of the list on every turn.
          enable_badge: false,
          update_feed_rank: false,
        },
      })) as { data?: { cot_id?: string; message_id?: string } };
      const cotId = response.data?.cot_id;
      const messageId = response.data?.message_id;
      if (cotId === undefined || messageId === undefined) {
        throw new Error("lark-channel: the platform returned no cot_id/message_id");
      }
      return { cotId, messageId };
    },
    async writeCotEvents(handle: CotHandle, events: readonly CotEvent[]): Promise<void> {
      await raw.request({
        method: "PUT",
        url: COT_API,
        data: { events, message_id: handle.messageId, cot_id: handle.cotId },
      });
    },
    async createSlashCommand(command: string, description: string): Promise<void> {
      await raw.request({
        method: "POST",
        url: SLASH_COMMAND_API,
        data: { command, description: { default_value: description } },
      });
    },
  });
}

/** Substitutable production boundaries; tests replace them with fakes. */
export const internals: {
  createPort: (
    config: ChannelConfig,
    authorization: Authorization,
    logger?: LarkChannelOptions["logger"],
  ) => ChannelPort;
  registerApp: RegisterAppPort;
  /** Operator console line; the default profile composes no logger printer. */
  notify: (line: string) => void;
  /** Shortest gap between two issued QR codes; absent keeps the onboarding default. */
  reissueFloorMs?: number;
  /** Reconnect-watchdog deadline override; absent keeps the bridge default. */
  reconnectDeadlineMs?: number;
  /** How an onboarded secret is stored; substituted in tests. */
  storeSecret: typeof storeAppSecret;
  /**
   * The `fetch` the catch-up client uses; absent is the global one.
   *
   * A test seam, not configuration: a mounted channel must never reach the
   * platform, and a case that wants the client has to hand it its own
   * transport.
   */
  fetchImpl?: typeof fetch;
} = {
  createPort: createLarkChannelPort,
  registerApp,
  storeSecret: storeAppSecret,
  // Stamped because the incident this console exists for was dated off a file
  // mtime: the log itself could not answer WHEN its last line was written.
  notify: (line) => void process.stderr.write(`[${new Date().toLocaleString("sv-SE")}] ${line}\n`),
};

/**
 * Refuse to serve a deployment this process is not.
 *
 * One settings document can describe several deployments of this package, and
 * which of them a process is belongs to the process. Started as the wrong one,
 * a row that only answers certain traffic looks like a bot nobody talks to.
 * @param required - the role this configuration row serves; absent or empty interlocks nothing.
 */
function requireDeploymentRole(required: string | undefined): void {
  if (required === undefined || required === "") return;
  const held = process.env.DSH_ROLE;
  if (held === required) return;
  // Both values, always: a message naming one of them cannot say which
  // deployment and which process disagreed.
  throw new Error(
    `lark-channel: requireRole is "${required}" but DSH_ROLE is ${held === undefined || held === "" ? "unset" : `"${held}"`}`,
  );
}

/**
 * Check an observe block a store could not be opened from, and report where it
 * says to write.
 *
 * A missing file and a content budget that would truncate every message to
 * nothing are both configuration mistakes rather than runtime conditions, and
 * both have to stop a deployment where it can be reported (SPEC.md A6) instead
 * of leaving it running, collecting nothing, with no error to read. The budget
 * rule itself belongs to the store — the same call decides it there.
 * @param observe - the observe block, from the entry config or from settings.
 * @returns the path a store may be opened at.
 * @throws naming the key at fault and the value it held.
 */
function checkedObservePath(observe: ObserveConfig): string {
  const path = observe.dbPath;
  // Enabled with nowhere to write is a misconfiguration and not a runtime
  // condition: refusing to install is what keeps it from looking like a
  // deployment that simply collects nothing.
  if (path === undefined || path === "") {
    throw new Error("lark-channel: observe.dbPath is required when observe.enabled is true");
  }
  // Asked for its throw, not its answer: a budget this store would refuse must
  // fail the deployment, not be quietly replaced with a working one.
  contentBudget(observe.maxContentChars);
  return path;
}

/**
 * Open the collection file a deployment asked for.
 * @param observe - the settings-aware observe block.
 * @returns the open store; the fiber that installed this plugin closes it.
 */
function openObserveStore(observe: ObserveConfig): ObserveStore {
  const path = checkedObservePath(observe);
  return new ObserveStore({
    path,
    ...(observe.maxContentChars === undefined ? {} : { maxContentChars: observe.maxContentChars }),
  });
}

/**
 * Open the collection file a deployment asked for, reporting a refusal in
 * place of throwing it.
 *
 * This runs long after `apply()` returned, so a throw would only surface as a
 * logged bootstrap failure with the channel silently continuing; the caller
 * installs no bridge when this returns nothing.
 * @param ctx - the plugin context, for its logger.
 * @param observe - the settings-aware observe block.
 * @returns the open store, or `undefined` when it could not be opened.
 */
function openInstalledStore(ctx: Context, observe: ObserveConfig): ObserveStore | undefined {
  try {
    return openObserveStore(observe);
  } catch (error) {
    refuseToInstall(ctx, error);
    return undefined;
  }
}

/**
 * Report a deployment that must not be installed, and install nothing.
 *
 * The checks here run after `apply()` returned, where a throw no longer stops
 * the application: an error-level line and an operator line are what keep a
 * channel that is switched off on purpose from reading as a bot nobody talks
 * to. Returning is the fail-closed half — no bridge is wired, so nothing is
 * answered, collected, or onboarded.
 * @param ctx - the plugin context, for its logger.
 * @param error - what the check refused with.
 */
function refuseToInstall(ctx: Context, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  ctx.logger.error("lark-channel: %s", reason);
  internals.notify(`lark-channel: not installing this channel — ${reason}`);
}

/**
 * Apply the plugin to its Cordis context. With credentials configured (entry
 * config or a stored settings section) the transport connects directly;
 * without them the official QR registration flow runs first and persists the
 * scanned credentials through the host `settings` service when one is composed.
 * @param ctx - Scoped plugin context; requires the `agents` service.
 * @param config - Configuration resolved by Cordis from the exported schema.
 */
export function apply(ctx: Context, config: Config): void {
  // nolan: observe mode. The interlocks below run before anything else this
  // plugin does, and they throw rather than log: a deployment that is
  // misconfigured has to stop where the loader can report it, not come up
  // looking like a bot with no traffic.
  requireDeploymentRole(config.requireRole);
  // The entry config's own observe block is checked here, synchronously, for
  // the same reason. It cannot be OPENED here: the settings service is read
  // later and may override every key of the block — including turning
  // collection on for a deployment whose entry config says nothing about it —
  // so the store is built once, in `bootstrap`, from the configuration that
  // actually applies. See the interlock there.
  if (config.observe?.enabled === true) checkedObservePath(config.observe);

  let active = true;
  let started = false;
  ctx.effect(
    () => () => {
      active = false;
    },
    "lark:lifetime",
  );

  // Where refused messages are kept once the configuration that applies is
  // known and a deployment asked for collection; closed by this fiber.
  // Silent collection is the one inbound path that writes to disk, so undefined
  // — the default — wires the bridge exactly as upstream, with nothing read and
  // nothing written behind a refusal.
  let observeSink: ObserveSink | undefined;
  /** The gap-recovery pass, wired only on a deployment that keeps a store. */
  let catchUp: CatchUpHook | undefined;
  /** This bot's own open id, read from the transport once it has connected. */
  let botIdentity: (() => string | undefined) | undefined;
  /** The configuration `start()` actually ran with, credentials included. */
  let activeResolved: ChannelConfig | undefined;

  /**
   * Install the bridge once credentials are known, stating this channel's reach
   * on the console: who it serves is a security fact its operator must see, and
   * a groups-only channel (no owner configured yet) is a valid deployment.
   */
  // Durable plugin state (onboarded credentials, workspace switches) goes
  // through the settings section when one is composed; false tells the writer
  // the value lives in memory only.
  let persistState = async (_patch: object): Promise<boolean> => false;

  const start = (resolved: ChannelConfig): void => {
    if (!active || started) return;
    started = true;
    activeResolved = resolved;
    const authorization = resolveAuthorization(resolved);
    internals.notify(describeAuthorization(authorization));
    const port = internals.createPort(resolved, authorization, channelLogger(ctx.logger));
    botIdentity = () => port.getBotIdentity?.()?.openId;
    const routes = installBridge(
      ctx,
      resolved,
      port,
      internals.notify,
      authorization,
      persistState,
      internals.reconnectDeadlineMs === undefined
        ? undefined
        : { deadlineMs: internals.reconnectDeadlineMs },
      observeSink,
      catchUp,
    );
    // Both surfaces go on the context in this same synchronous block, and the
    // no-await rule stated above the store's registration applies verbatim:
    // `ctx.provide` registers on this fiber, which a disposal during an await
    // would already have taken down, and cordis then raises INACTIVE_EFFECT
    // here. Unconditional on `observe.enabled`: replies are routed on every
    // deployment, so the room they land in is answerable on every deployment
    // too — a reactor in a process that collects nothing still learns where a
    // turn belongs, while the store's own service stays absent. The send half
    // is offered on the same terms and from the same install: a caller reads
    // one of them and knows the other answered, and disposal takes both.
    // Each name carries exactly its own half rather than the one bridge object
    // twice: `installBridge` hands back a handle with both, but a sibling that
    // reads `larkRoutes` must not find `send` on it — otherwise "only a caller
    // that asked for the send surface can post" would describe the declaration
    // instead of the object in hand. Both members are closures over this
    // install's own state, so neither needs the handle as its receiver.
    ctx.provide("larkRoutes", { chatOfSession: routes.chatOfSession });
    ctx.provide("larkSend", { send: routes.send });
  };

  const bootstrap = async (): Promise<void> => {
    // Loader siblings mount concurrently; whether the optional settings
    // service exists is only decided once the application settles.
    await (ctx.get("loader") as HostLoader | undefined)?.await();
    if (!active) return;

    let resolved = resolveConfig(config);
    // A named row keys its settings, its credential, and its session ids apart
    // from every other row; an unnamed one keeps the original identifiers.
    const identity = instanceIdentity(resolved.instance);
    let persist = async (_app: OnboardedApp): Promise<boolean> => false;
    const credentials = ctx.get("credentials") as HostCredentials | undefined;
    const settings = ctx.get("settings") as HostSettings | undefined;
    if (settings !== undefined) {
      try {
        const scope = settings.register(identity.settingsNamespace, Config, { base: config });
        resolved = resolveConfig(scope.get() as Config);
        persistState = async (patch) => {
          await scope.update(patch);
          return true;
        };
        // Onboarding hands the secret to the credentials seam and records only
        // the reference, so the settings document never learns it.
        persist = async (app) => {
          const stored = await internals.storeSecret(
            credentials,
            app.appSecret,
            internals.notify,
            identity.secretRef,
          );
          return persistState({
            ...app,
            ...(stored.ref === undefined ? {} : { appSecretRef: stored.ref }),
            // Blanked rather than omitted: the patch deep-merges, so a key is
            // overwritten and never removed, and an empty secret is an absent
            // one everywhere here.
            ...(stored.inSettings ? {} : { appSecret: "" }),
          });
        };
      } catch (error) {
        ctx.logger.error(
          "settings registration failed; continuing with entry config only: %s",
          error instanceof Error ? error.message : error,
        );
      }
    }

    // From here on the settings-aware configuration is the deployment's, and
    // both interlocks are asked again of it: a row may keep its role, or its
    // whole observe block, in the settings document alone, and deciding either
    // from the entry config meant such a deployment was served by the wrong
    // process — or asked for collection and got no store, no rows, and no
    // error to read. Neither check may leave a bridge behind it.
    try {
      requireDeploymentRole(resolved.requireRole);
    } catch (error) {
      refuseToInstall(ctx, error);
      return;
    }
    if (resolved.observe.enabled) {
      // The one and only construction of the store: it happens where the
      // configuration that applies is known, and the sink below is what
      // `start()` hands the bridge.
      const store = openInstalledStore(ctx, resolved.observe);
      if (store === undefined) return;
      // No `await` may be introduced between the `if (!active)` guard above and
      // this registration: the guard is only as fresh as the last await before
      // it, and `ctx.effect` throws INACTIVE_EFFECT once the fiber has been
      // disposed — which a disposal during such an await would silently have
      // done, turning a live store into a leaked file handle. `ctx.provide`
      // below registers on this same fiber and under the same rule.
      ctx.effect(() => () => store.close(), "lark:observe-store");
      // The store goes onto the context here, in the scope it was opened in,
      // and only here: a deployment that collects nothing provides nothing, so
      // a consumer reads `undefined` instead of an empty queue that would look
      // like a room nobody spoke in. The five calls are the contract; the
      // object is typed as it so a change to either side fails the build
      // rather than a consumer.
      const api: LarkObserve = {
        pending: (limit) => store.pending(limit),
        markProcessed: (ids, batchId) => store.markProcessed(ids, batchId),
        // The room is checked here, not just typed: a caller reaching this from
        // JavaScript would otherwise be handed every room's rows, which is the
        // read §4.7 exists to remove rather than a shape it left to the types.
        search: (query, options) => {
          const chatId = options?.chatId;
          if (chatId === undefined || chatId === "") {
            throw new Error(
              "lark-channel: observing needs the chat (room) a search reads — pass { chatId }; " +
                "an unscoped read over every room is not offered",
            );
          }
          return store.search(query, { ...options, chatId });
        },
        recent: (chatId, options) => store.recent(chatId, options),
        around: (chatId, messageId, limit) => store.around(chatId, messageId, limit),
        rooms: (options) => store.rooms(options),
        status: () => store.status(),
      };
      // M5 §4.1 retention: the payload is the expensive column, and nothing
      // reads it after the fact except a human. Drop the old ones at boot and
      // once a day; the rows, their text and the index stay.
      const pruneRaw = (): void => {
        const days = resolved.observe.rawRetentionDays;
        if (!Number.isFinite(days) || days <= 0) return;
        try {
          const dropped = store.pruneRawPayloadsBefore(Date.now() - days * 24 * 60 * 60_000);
          if (dropped > 0)
            ctx.logger.info("observe: dropped the raw payloads of %d message(s)", dropped);
        } catch (error) {
          // The boundary lives here, not at each caller: the same callback runs
          // at boot and from a timer, and a throw from the timer would be an
          // unhandled rejection that takes the process with it.
          ctx.logger.warn(
            "observe: pruning raw payloads failed: %s",
            error instanceof Error ? error.message : error,
          );
        }
      };
      pruneRaw();
      ctx.effect(() => {
        const timer = setInterval(pruneRaw, 24 * 60 * 60_000);
        (timer as { unref?: () => void }).unref?.();
        return () => {
          clearInterval(timer);
        };
      }, "lark:raw-retention");
      ctx.provide("larkObserve", api);
      // M5 §4.5: the turn-facing read is served through this same surface — a
      // plugin that already holds the tool registry registers the model-facing
      // tool and calls `around` here. Registering it from this package would
      // drag the host's tool schema runtime into the channel's dependency set,
      // which version-skews the config schema it already depends on.

      observeSink = {
        chats: resolved.observe.chats,
        persist: (message) => store.persist(message),
        // M5 §4.4: the inline path claims the row it is about to answer and
        // reports what became of it; the recovery pass has the same three calls,
        // so both paths leave the same trail in the same columns.
        markSeen: (messageId, chatId, reason) => store.markSeen(messageId, chatId, reason),
        wasSeen: (messageId) => store.wasSeen(messageId),
        claimMessage: (messageId, owner) =>
          store.claimMessage(messageId, owner === undefined ? {} : { owner }),
        completeWork: (messageId, outcome, owner) => store.completeWork(messageId, outcome, owner),
        failWork: (messageId, options) => store.failWork(messageId, options ?? {}),
        claimWork: (options) => store.claimWork(options),
      };

      // Gap recovery (M5 §4.3): the transport never replays, so the history API
      // is the only place a message that arrived while this process was down
      // still exists. The pass is bounded per room and per pass, and it runs on
      // the boot, on every reconnect, and on a timer — the three moments the
      // hole can be there.
      let historyClient:
        | { readonly key: string; readonly client: ReturnType<typeof createHistoryClient> }
        | undefined;
      const clientFor = (current: ChannelConfig): ReturnType<typeof createHistoryClient> => {
        const key = `${current.appId}\u0000${current.appSecret}\u0000${current.domain ?? ""}`;
        if (historyClient?.key !== key) {
          historyClient = {
            key,
            client: createHistoryClient({
              appId: current.appId,
              appSecret: current.appSecret,
              ...(current.domain === undefined ? {} : { domain: current.domain }),
              ...(internals.fetchImpl === undefined ? {} : { fetchImpl: internals.fetchImpl }),
            }),
          };
        }
        return historyClient.client;
      };
      let running = false;
      const runPass = (reason: "start" | "reconnect" | "interval"): void => {
        const current = activeResolved;
        if (!resolved.catchUp.enabled || running) return;
        if (current === undefined || current.appId === "" || current.appSecret === "") return;
        // Resolved BEFORE `running` is set and inside a guard: `getBotIdentity`
        // throws until the transport has connected, and a throw from the timer
        // callback would both escape as an uncaught exception and leave the
        // in-flight flag stuck, which stops catch-up for the rest of the process
        // — in exactly the "booted without network" case this feature is for.
        let openId: string | undefined;
        try {
          openId = botIdentity?.();
        } catch {
          openId = undefined;
        }
        if (openId === undefined) {
          // Without this bot's own id a recovered mention cannot be told from
          // chatter, and storing it as unaddressed is permanent: the row exists,
          // so a later pass's INSERT OR IGNORE never reclassifies it. Deferring
          // costs one interval; guessing costs the message.
          ctx.logger.debug("catch-up deferred: this bot identity is not resolved yet (%s)", reason);
          return;
        }
        running = true;
        // A narrowed allowlist must narrow what is read, not just what is
        // written: a room the deployment dropped is not this pass's business.
        const allowed = resolved.observe.chats;
        void runCatchUp({
          store,
          client: clientFor(current),
          ...(allowed.length === 0 ? {} : { chatIds: allowed }),
          botOpenId: openId,
          appId: current.appId,
          pageSize: resolved.catchUp.pageSize,
          pagesPerChat: resolved.catchUp.pagesPerChat,
          lookbackMs: resolved.catchUp.lookbackMs,
          maxChats: resolved.catchUp.maxChats,
          deadlineMs: resolved.catchUp.deadlineMs,
          onError: (error, chatId) => {
            ctx.logger.warn(
              "catch-up for %s failed: %s",
              chatId,
              error instanceof Error ? error.message : error,
            );
          },
        })
          .then((result) => {
            if (result.inserted > 0 || result.filled > 0 || result.failed > 0) {
              ctx.logger.info(
                "catch-up (%s): %d room(s), %d page(s), %d new, %d filled, %d failed",
                reason,
                result.chats,
                result.pages,
                result.inserted,
                result.filled,
                result.failed,
              );
            }
          })
          .catch((error) => {
            ctx.logger.warn("catch-up failed: %s", error instanceof Error ? error.message : error);
          })
          .finally(() => {
            running = false;
          });
      };
      catchUp = (reason) => {
        runPass(reason);
      };
      if (resolved.catchUp.enabled && resolved.catchUp.intervalMs > 0) {
        ctx.effect(() => {
          const timer = setInterval(() => {
            runPass("interval");
          }, resolved.catchUp.intervalMs);
          // A timer must never be the reason the process stays alive.
          (timer as { unref?: () => void }).unref?.();
          return () => {
            clearInterval(timer);
          };
        }, "lark:catchup-timer");
      }
    }

    // A secret already sitting in the settings document moves behind a
    // reference on this boot, so a bot onboarded before the seam was used is
    // repaired by restarting rather than by scanning again.
    const migratedRef = await migrateAppSecret(
      credentials,
      resolved,
      persistState,
      internals.notify,
      identity.secretRef,
    );
    if (migratedRef !== undefined)
      resolved = { ...resolved, appSecret: "", appSecretRef: migratedRef };

    const secret = await resolveAppSecret(credentials, resolved, internals.notify);
    if (secret !== undefined) resolved = { ...resolved, appSecret: secret };

    if (hasCredentials(resolved)) {
      start(resolved);
      return;
    }
    const base = resolved;
    beginOnboarding({
      ctx,
      register: internals.registerApp,
      notify: internals.notify,
      persist,
      onCredentials: (app) => {
        start({ ...base, ...app });
      },
      appId: resolved.appId,
      ...(identity.name === undefined ? {} : { instance: identity.name }),
      ...(internals.reissueFloorMs === undefined
        ? {}
        : { reissueFloorMs: internals.reissueFloorMs }),
    });
  };

  void bootstrap().catch((error: unknown) => {
    ctx.logger.error(
      "lark-channel bootstrap failed: %s",
      error instanceof Error ? error.message : error,
    );
  });
}
