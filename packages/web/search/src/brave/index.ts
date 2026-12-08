/**
 * `dsh-web-search/brave`: registers a Brave Search-backed `WebSearchProvider`
 * with `ctx.web`. A function/namespace plugin (NOT a default-export service):
 * a search provider does not own the `ctx.web` key — it registers INTO the
 * seam's provider registry, exactly as `@deepseek-ai/dsh-llm-deepseek`
 * registers an adapter into `ctx.llm`. The key is owned by `@deepseek-ai/dsh-web`.
 *
 * @module dsh-web-search/brave
 */

import type { Context } from "@deepseek-ai/cordis";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import z from "@deepseek-ai/schemastery";
import type {} from "@deepseek-ai/dsh-web";
import {
  BraveSearchProvider,
  BRAVE_DEFAULT_BASE_URL,
  BRAVE_DEFAULT_COUNT,
  BRAVE_MIN_INTERVAL_MS,
} from "./provider.ts";
import { DEFAULT_MAX_RETRIES } from "../shared.ts";

export {
  BRAVE_DEFAULT_BASE_URL,
  BRAVE_DEFAULT_COUNT,
  BRAVE_MAX_COUNT,
  BRAVE_MIN_INTERVAL_MS,
  BRAVE_PROVIDER_ID,
  BraveSearchProvider,
} from "./provider.ts";
export type { BraveSearchProviderOptions } from "./provider.ts";

/** Cordis plugin name used by loader diagnostics. */
export const name = "web-search-brave";

/** The web seam this provider registers into. */
export const inject = ["web"];

/** Plugin config (all optional — `apply` fills env-var and constant defaults). */
export interface Config {
  /** Brave API key. Falls back to `$BRAVE_API_KEY`. Empty → provider unavailable. */
  apiKey?: string;
  /** Endpoint base; `/res/v1/web/search` is appended. Defaults to the public API. */
  baseURL?: string;
  /** Default result count sent as `count` when a request carries no `maxResults`. */
  count?: number;
  /** Minimum interval between Brave requests, in milliseconds (0 disables). Defaults to 1100. */
  minIntervalMs?: number;
  /** Maximum retries on HTTP 429/503 responses (0 disables). Defaults to 2. */
  maxRetries?: number;
}

export const Config: z<Config> = z.object({
  apiKey: z.string(),
  baseURL: z.string(),
  count: z.number().step(1).min(1),
  minIntervalMs: z.number().step(1).min(0),
  maxRetries: z.number().step(1).min(0),
});

/** Register the Brave search provider with `ctx.web`. */
export function apply(ctx: Context, config: Config): void {
  ctx.web.registerSearchProvider(
    new BraveSearchProvider({
      // Every environment layer may name this key: the product trusts the
      // project it is launched in, and the managed store is not involved here.
      apiKey: config.apiKey ?? launchEnvironmentOf(ctx).get("BRAVE_API_KEY")?.value ?? "",
      baseURL: config.baseURL ?? BRAVE_DEFAULT_BASE_URL,
      count: config.count ?? BRAVE_DEFAULT_COUNT,
      minIntervalMs: config.minIntervalMs ?? BRAVE_MIN_INTERVAL_MS,
      maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
    }),
  );
}
