/**
 * The one place that decides which Hindsight bank a turn, an ingest pass, or a
 * tool call may address (`docs/m4-transcript-spec.md` §4.7).
 *
 * A bank is **derived**, never chosen: a routed session reads `room-<chatId>`,
 * a session with no route reads the configured owner bank, and a deployment
 * pinned to `isolation: 'single'` reads the one configured `bankId`. Nothing
 * else is reachable, which is the point of putting the boundary in a bank
 * instead of a filter tag — no call site can forget it, because there is no
 * other bank it could name.
 * @module dsh-memory-hindsight/banks
 */

import { PLUGIN_NAME } from "./config.ts";
import type { ResolvedConfig } from "./config.ts";
import { renderThrown } from "./errors.ts";

/** Where a session's replies render, as `lark-channel` reports it (SPEC §4.1). */
export interface LarkRoute {
  /** The platform chat id of the room. */
  readonly chatId: string;
  /** `group` or `p2p`; the bank resolution never reads it. */
  readonly chatType: string;
  /**
   * The message the session's current turn answers, when the channel knows it.
   * Optional here because an older channel or a fake need not carry one.
   */
  readonly messageId?: string;
}

/**
 * Read-only session → room lookup, provided by `lark-channel` as `larkRoutes`.
 *
 * Declared structurally rather than imported: the service lives in another
 * package that is absent whenever its channel is not installed, so the shape
 * is the whole of the contract.
 */
export interface LarkRoutes {
  /**
   * The room a session's turns happen in, or `undefined` when this process
   * never bound it.
   * @param sessionId - a session id as the host knows it.
   */
  chatOfSession(sessionId: string): LarkRoute | undefined;
}

/** Chat ids a bank name may be built from: the `oc_…`/`ou_…` token alphabet. */
const SAFE_CHAT_ID = /^[A-Za-z0-9_-]+$/;

/** A bank resolution that could not name a bank, and why. */
export interface BankFailure {
  /** One line naming the offending id or the lookup's own failure. */
  readonly message: string;
}

/** What resolving a bank produced: a name, or the reason there is none. */
export type BankResolution =
  | { readonly ok: true; readonly bankId: string }
  | { readonly ok: false; readonly failure: BankFailure };

/**
 * The room bank of `chatId`, rejecting an id no bank name may be built from.
 *
 * A deployment pinned to one bank has no room banks at all, and this is where
 * that is enforced for both callers: `single` mode answers `bankId` without
 * looking at the id, so it keeps working for a room whose id would otherwise be
 * refused, and the falsy-id check below can never be reached in that mode.
 */
function roomBank(chatId: string, config: ResolvedConfig): string {
  if (config.isolation === "single") return config.bankId;
  if (!SAFE_CHAT_ID.test(chatId)) {
    // Escaping instead would address a bank nobody named; the design's premise
    // is that real ids (`oc_…`/`ou_…`) are already safe, so anything else is a
    // bug worth surfacing rather than a name worth inventing.
    throw new Error(
      `${PLUGIN_NAME}: unsafe chat id ${JSON.stringify(chatId)} — refusing to derive a bank name from it`,
    );
  }
  return `room-${chatId}`;
}

/**
 * The bank one session's calls address (SPEC §4.4).
 *
 * `isolation: 'single'` answers `config.bankId` without consulting the routes
 * service at all: in that mode no room has a bank, so there is nothing to look
 * up. Otherwise a session with a route answers that room's bank, and a session
 * with no route — no service, an unknown session, an empty id — answers the
 * configured owner bank. The owner bank is never a fallback for a room whose id
 * is unusable; that is the failure {@link resolveBank} reports instead.
 * @param routes - the `larkRoutes` surface, or `undefined` when absent.
 * @param sessionId - the session whose turns are being resolved.
 * @param config - resolved configuration (isolation mode and both bank names).
 * @returns the bank name to address.
 * @throws Error naming an unsafe chat id, so a caller can skip the work instead
 *   of addressing a bank the room does not own.
 */
export function bankForTurn(
  routes: LarkRoutes | undefined,
  sessionId: string,
  config: ResolvedConfig,
): string {
  if (config.isolation === "single") return config.bankId;
  if (routes === undefined || sessionId === "") return config.ownerBankId;
  const route = routes.chatOfSession(sessionId);
  if (route === undefined) return config.ownerBankId;
  return roomBank(route.chatId, config);
}

/**
 * The bank one room's observed messages belong to (SPEC §4.4).
 *
 * Raw collected messages carry their room, so there is no session to look up
 * and no owner bank to fall back to: a pass addresses `room-<chatId>`, or the
 * one configured bank when the deployment is pinned to `single`.
 * @param chatId - the room the messages came from; must be a safe token.
 * @param config - resolved configuration (isolation mode and both bank names).
 * @returns the bank name to address.
 * @throws Error naming an unsafe chat id, so the caller leaves those rows
 *   pending instead of inventing a bank for them.
 */
export function bankForChat(chatId: string, config: ResolvedConfig): string {
  return roomBank(chatId, config);
}

/**
 * Resolve a bank without ever throwing, for the callers that must fail closed.
 *
 * The recall hook and the tools both need the same three reasons a bank cannot
 * be named — an unsafe room id, a throwing lookup, no routes service — turned
 * into text rather than an exception, because a recall that cannot be scoped
 * must cost the turn nothing.
 * @param routes - the `larkRoutes` surface, or `undefined` when absent.
 * @param sessionId - the session whose turns are being resolved.
 * @param config - resolved configuration (isolation mode and both bank names).
 * @returns the bank, or the reason there is none.
 */
export function resolveBank(
  routes: LarkRoutes | undefined,
  sessionId: string,
  config: ResolvedConfig,
): BankResolution {
  try {
    return { ok: true, bankId: bankForTurn(routes, sessionId, config) };
  } catch (error: unknown) {
    return { ok: false, failure: { message: renderThrown(error) } };
  }
}
