/**
 * Long-term memory for the assistant instance, backed by a Hindsight service:
 * a recall injection before each agent step, an interval worker that ingests
 * lark-channel's silently collected group messages, and the `memory_search` /
 * `memory_add` tools.
 *
 * The plugin is inert unless configured on: every hook, timer, and tool is
 * registered inside {@link apply}, so disabling it leaves nothing behind.
 * @module dsh-memory-hindsight
 */

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";
import { Config, PLUGIN_NAME, resolveConfig } from "./config.ts";
import type { Config as MemoryConfig } from "./config.ts";
import { createHindsightClient } from "./hindsight.ts";
import { installIngest } from "./ingest.ts";
import { installRecall } from "./recall.ts";
import { installTools } from "./tools.ts";
import { installTranscriptTool } from "./transcript.ts";

export { Config, resolveConfig };
export type { Config as MemoryConfig, ResolvedConfig } from "./config.ts";
export { bankForChat, bankForTurn, resolveBank } from "./banks.ts";
export type { BankFailure, BankResolution, LarkRoute, LarkRoutes } from "./banks.ts";
export type { HindsightClient, RetainItem } from "./hindsight.ts";
export type { IngestRun, ObserveService, ObservedMessage } from "./ingest.ts";
export { latestUserText, renderRecall } from "./recall.ts";

/** Cordis plugin name used by loader diagnostics and on every injected message. */
export const name = PLUGIN_NAME;

/** The tool registry this plugin registers `memory_search` and `memory_add` on. */
export const inject = ["tools"];

/**
 * Register the memory layer for the lifetime of `ctx`.
 *
 * `larkObserve` is deliberately absent from {@link inject}: lark-channel
 * provides it only while its own observe mode is on, so requiring it would
 * leave this plugin permanently inactive on a deployment that collects
 * nothing. The ingest worker reads it per pass instead and skips when absent.
 *
 * `larkRoutes` is absent for the same reason, and is read per step and per tool
 * call: a bank is derived from the room a call is happening in, so a service
 * captured here would keep answering for a room the reply path has left.
 * @param ctx - plugin context; every registration is disposed with it.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: MemoryConfig): void {
  if (config.enabled === false) return;
  const resolved = resolveConfig(config);
  // No bank at construction: every call names the one it may address.
  const client = createHindsightClient({
    baseUrl: resolved.baseUrl,
    recallBudget: resolved.recallBudget,
    requestTimeoutMs: resolved.requestTimeoutMs,
    retainTimeoutMs: resolved.retainTimeoutMs,
  });
  if (resolved.recallEnabled) installRecall(ctx, resolved, client);
  if (resolved.ingestEnabled) installIngest(ctx, resolved, client);
  installTools(ctx, resolved, client);
  // M5 §4.5: the room-transcript read, served from the surface lark-channel
  // publishes. Registered here because this package already holds the host's
  // tool runtime; the channel deliberately does not depend on it.
  installTranscriptTool(ctx);
}
