/**
 * Lark/Feishu IM bot channel for DeepSeek Harness: each chat drives its own
 * agent, committed assistant output returns as chat messages, and approval
 * questions become interactive cards.
 * @module dsh-lark-channel
 */

/** Cordis plugin name; keep this stable after publishing. */
export const name = "lark-channel";

/** Services that must exist before the plugin is applied. */
export const inject: string[] = ["agents"];

export { Config } from "./config.ts";
export type { ObserveConfig, ResolvedConfig, ResolvedObserveConfig } from "./config.ts";
export { apply } from "./runtime.ts";
export type {
  ChannelConfig,
  LarkBridge,
  LarkObserve,
  LarkRoute,
  LarkRoutes,
  LarkSendInput,
} from "./runtime.ts";
export type { ChannelPort, ObserveSink } from "./bridge.ts";
// nolan: the collection store, and the service a memory pass in this process
// reads it through. The store is exported for a caller that names a file
// itself (`observe.enabled` is what puts the service on the context, and
// `LarkObserve` is its shape); nothing here is provided while collection is
// off.
export { DEFAULT_MAX_CONTENT_CHARS, ObserveStore } from "./observe.ts";
export type { ObservedRecord, PersistOutcome } from "./observe.ts";
export type { LarkCredentials, RegisterAppPort } from "./onboarding.ts";
