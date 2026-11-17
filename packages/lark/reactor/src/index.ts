/**
 * The reaction layer for addressed Lark group turns: when the assistant is
 * directly addressed in a group, the room's recently collected messages ride the
 * turn as one framed note, and the turn is recorded in this plugin's own audit
 * database.
 *
 * The plugin installs nothing unless a deployment asked for it and it can run:
 * a missing `dbPath`, an audit store that will not open, a `dbPath` pointing at
 * the collected conversation, or a `requireRole` this process does not hold all
 * end in one `error` line and one operator notice, with no hook, no service and
 * no tool behind them (SPEC §4.2 refusal to install). A reactor that is quietly
 * absent is indistinguishable from a room nobody addressed, which is exactly the
 * reading a misconfigured deployment must not get.
 *
 * No LLM call and no network live in here: the plugin reads two services another
 * plugin provided and writes one local file (SPEC §6).
 * @module dsh-lark-reactor
 */

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-tools";
import { AuditStore } from "./audit.ts";
import { PLUGIN_NAME, resolveConfig } from "./config.ts";
import type { ReactorConfig, ResolvedConfig } from "./config.ts";
import { renderThrown } from "./errors.ts";
import { installInject } from "./inject.ts";
import { installTools } from "./tools.ts";

export { Config, PLUGIN_NAME, resolveConfig } from "./config.ts";
export type { ReactorConfig, ResolvedConfig } from "./config.ts";
export { AuditStore } from "./audit.ts";
export type { AuditEntry, AuditOutcome, AuditRow, AuditSink, AuditStatus } from "./audit.ts";
export { buildContext } from "./context.ts";
export type { BuiltContext, ContextOptions, ContextRow } from "./context.ts";
export { runPreStep } from "./inject.ts";
export type { LarkRoute, LarkRoutes, ObservedRow, ObserveService, PreStepInput } from "./inject.ts";
export type { ReactorAudit, ReactorPreview, ReactorService, ReactorStatus } from "./tools.ts";

/** Cordis plugin name used by loader diagnostics and on every injected message. */
export const name = PLUGIN_NAME;

/** The tool registry this plugin registers `reactor_status`, `reactor_audit` and `reactor_preview` on. */
export const inject = ["tools"];

/** Substitutable production boundaries; tests replace them with fakes. */
export const internals: {
  /** Operator console line; the default profile composes no logger printer. */
  notify: (line: string) => void;
} = {
  // Stamped because an operator console without a time cannot be aligned with
  // the supervisor log beside it.
  notify: (line) => void process.stderr.write(`[${new Date().toLocaleString("sv-SE")}] ${line}\n`),
};

/**
 * Register the reaction layer for the lifetime of `ctx`: open the audit store,
 * provide `larkReactor`, register the prepended pre-step hook and the tools.
 *
 * Refuses to install — an `error` line and one operator notice, no hook, no
 * service, no tool — when a deployment asked for a reactor it cannot run:
 * `dbPath` missing or empty, an audit store that will not open, or a
 * `requireRole` this process does not hold.
 *
 * Synchronous on purpose: the store is opened here and every registration is
 * fiber-scoped, so there is no window in which the plugin looks installed and
 * answers nothing. The refusal paths return rather than throw because a throw
 * from `apply()` leaves the loader with a half-applied plugin.
 * @param ctx - plugin context; every registration is disposed with it.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: ReactorConfig): void {
  // Off is off: no store, no hook, no tool, and no opinion about the rest of the
  // configuration — a disabled deployment must not fail on keys it never uses.
  if (config.enabled === false) return;
  let resolved: ResolvedConfig;
  try {
    resolved = resolveConfig(config);
  } catch (error: unknown) {
    refuseToInstall(ctx, error);
    return;
  }
  const refusal = unwritable(resolved);
  if (refusal !== undefined) {
    refuseToInstall(ctx, refusal);
    return;
  }
  let store: AuditStore;
  try {
    store = new AuditStore({ path: resolved.dbPath });
  } catch (error: unknown) {
    refuseToInstall(ctx, error);
    return;
  }
  // The fiber owns the file: disposal releases the handle with everything else
  // this apply registered.
  ctx.effect(
    () => () => {
      store.close();
    },
    `${PLUGIN_NAME}: audit store`,
  );
  const service = installTools(ctx, resolved, store);
  installInject(ctx, resolved, store);
  ctx.provide("larkReactor", service);
  // One line, at boot, naming the store, the cap and the window it will use —
  // and no message content at any level, ever (SPEC §6). It goes through the
  // operator notice rather than the logger because an installed deployment's
  // logger lines do not reach the service log this profile is read from, and
  // "did the reactor actually install, and with what window" is an operator
  // question. The case that pins this line accepts either surface, so the two
  // stay interchangeable for a deployment that reads logs instead.
  internals.notify(
    `${PLUGIN_NAME}: auditing addressed turns in ${resolved.dbPath} — context limit ` +
      `${String(resolved.contextLimit)}, window ${String(resolved.contextWindowMs)} ms`,
  );
}

/**
 * Check a configuration a store could not be opened from, and report what is
 * wrong with it.
 *
 * Both checks are configuration mistakes rather than runtime conditions: a
 * deployment asked to record addressed turns has nowhere to write them, or the
 * path it named is the collected conversation itself, which belongs to
 * `lark-channel` and must not gain a second writer (SPEC §6). Refusing here is
 * what keeps either from looking like a deployment that saw no turns.
 * @param config - resolved configuration.
 * @returns the error to refuse with, or `undefined` when there is nothing to refuse.
 */
function unwritable(config: ResolvedConfig): Error | undefined {
  if (config.dbPath === "") {
    return new Error(
      `${PLUGIN_NAME}: dbPath is required when the reactor is enabled — there is nowhere to record ` +
        "the turns this deployment asked to audit",
    );
  }
  if (config.requireRole === "") return undefined;
  const held = process.env.DSH_ROLE;
  if (held === config.requireRole) return undefined;
  // Both values, always: a message naming one of them cannot say which deployment
  // and which process disagreed.
  return new Error(
    `${PLUGIN_NAME}: requireRole is "${config.requireRole}" but DSH_ROLE is ` +
      `${held === undefined || held === "" ? "unset" : `"${held}"`}`,
  );
}

/**
 * Report a deployment that must not be installed, and install nothing.
 *
 * The error level is for the supervisor log, the notice for whichever console an
 * operator actually reads; one line each, so a refusal is never mistaken for
 * chatter. Returning is the fail-closed half: no store is opened, no hook is
 * registered, and nothing is provided.
 * @param ctx - plugin context, for its logger.
 * @param error - what the check refused with.
 */
function refuseToInstall(ctx: Context, error: unknown): void {
  const reason = renderThrown(error);
  ctx.logger.error(`${PLUGIN_NAME}: not installing this reactor — ${reason}`);
  internals.notify(`${PLUGIN_NAME}: not installing this reactor — ${reason}`);
}
