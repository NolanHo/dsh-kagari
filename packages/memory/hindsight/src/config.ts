/**
 * Plugin configuration: the `memory:` block of the assistant profile,
 * validated by Schemastery at load and re-resolved for a direct `apply()`.
 * @module dsh-memory-hindsight/config
 */

import z from "@deepseek-ai/schemastery";

/**
 * Raw configuration as the profile spells it. Every field is optional here
 * because Schemastery fills the defaults; {@link resolveConfig} applies the
 * same defaults to a caller that invoked `apply()` without them.
 */
export interface Config {
  /** Master switch (default `true`). Off registers no hook, no timer, and no tool. */
  enabled?: boolean;
  /** Hindsight service origin (default `http://127.0.0.1:8888`). */
  baseUrl?: string;
  /**
   * Hindsight bank every call addresses in `single` mode (default `assistant`).
   * Ignored — never even read — under the default `room` isolation, where a
   * bank is derived from the room a turn happens in rather than chosen.
   */
  bankId?: string;
  /**
   * Bank boundary (default `room`). `room` derives one bank per chat plus one
   * owner bank, so no call can address a bank another room writes to; `single`
   * pins every call to {@link Config.bankId} and exists only for a deployment
   * that explicitly wants one pool.
   */
  isolation?: "room" | "single";
  /** Bank a session with no room route reads and writes (default `owner`). */
  ownerBankId?: string;
  /** Whether the pre-step recall injection runs (default `true`). */
  recallEnabled?: boolean;
  /**
   * Retrieval budget sent to Hindsight (default `mid`): `low` reads cheapest
   * and `high` widens the candidate set the reranker sees.
   */
  recallBudget?: "low" | "mid" | "high";
  /** Cap on the joined recalled text a step injects (default 2000). */
  recallMaxChars?: number;
  /** Whether the interval worker ingests the lark-channel observe store (default `true`). */
  ingestEnabled?: boolean;
  /** Milliseconds between ingest passes (default 300000). The first pass waits one interval. */
  ingestIntervalMs?: number;
  /** How many pending observe rows one pass asks for (default 50). */
  ingestBatchSize?: number;
  /**
   * Whether the extractor is handed the assistant's own replies as well as the
   * room's words (default `false`). The transcript always stores both; this only
   * decides what is worth an extraction call.
   */
  includeOutbound?: boolean;
  /** Recall HTTP timeout in milliseconds (default 10000). */
  requestTimeoutMs?: number;
  /**
   * Retain HTTP timeout in milliseconds (default 180000). Retain answers only
   * after the service extracted facts from the whole batch, so this deadline is
   * sized in minutes, not seconds; see `HindsightClientOptions.retainTimeoutMs`.
   */
  retainTimeoutMs?: number;
}

/** Schemastery validation for {@link Config}. Invalid values fail plugin load. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  baseUrl: z.string().default("http://127.0.0.1:8888"),
  bankId: z.string().default("assistant"),
  isolation: z.union(["room", "single"] as const).default("room"),
  ownerBankId: z.string().default("owner"),
  recallEnabled: z.boolean().default(true),
  recallBudget: z.union(["low", "mid", "high"] as const).default("mid"),
  recallMaxChars: z.natural().default(2000),
  ingestEnabled: z.boolean().default(true),
  ingestIntervalMs: z.natural().default(300_000),
  ingestBatchSize: z.natural().default(50),
  includeOutbound: z.boolean().default(false),
  requestTimeoutMs: z.natural().default(10_000),
  retainTimeoutMs: z.natural().default(180_000),
});

/** Configuration with every default applied; what the runtime code reads. */
export interface ResolvedConfig {
  enabled: boolean;
  baseUrl: string;
  bankId: string;
  isolation: "room" | "single";
  ownerBankId: string;
  recallEnabled: boolean;
  recallBudget: "low" | "mid" | "high";
  recallMaxChars: number;
  ingestEnabled: boolean;
  ingestIntervalMs: number;
  ingestBatchSize: number;
  includeOutbound: boolean;
  requestTimeoutMs: number;
  retainTimeoutMs: number;
}

/** Plugin name this module's errors and log lines are prefixed with. */
export const PLUGIN_NAME = "memory-hindsight";

/** Reject a numeric field that the runtime cannot use as written. */
function assertCount(label: string, value: number, minimum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(
      `${PLUGIN_NAME}: ${label} must be a safe integer >= ${String(minimum)}, got ${String(value)}`,
    );
  }
}

/**
 * Apply the SPEC §4.3 defaults and reject unusable numbers. A loader-supplied
 * config is already defaulted and validated; this second pass exists for a
 * direct `apply()` call, which bypasses Schemastery entirely, and for the two
 * bounds Schemastery's `natural()` cannot express (a positive interval and a
 * positive batch size).
 * @param config - raw plugin configuration.
 * @returns the configuration the runtime reads.
 * @throws TypeError when a numeric field cannot drive a request or a timer, or
 *   when `isolation` is not one of the two modes the bank resolution implements.
 */
export function resolveConfig(config: Config): ResolvedConfig {
  const resolved: ResolvedConfig = {
    enabled: config.enabled ?? true,
    baseUrl: config.baseUrl ?? "http://127.0.0.1:8888",
    bankId: config.bankId ?? "assistant",
    isolation: config.isolation ?? "room",
    ownerBankId: config.ownerBankId ?? "owner",
    recallEnabled: config.recallEnabled ?? true,
    recallBudget: config.recallBudget ?? "mid",
    recallMaxChars: config.recallMaxChars ?? 2000,
    ingestEnabled: config.ingestEnabled ?? true,
    ingestIntervalMs: config.ingestIntervalMs ?? 300_000,
    ingestBatchSize: config.ingestBatchSize ?? 50,
    includeOutbound: config.includeOutbound ?? false,
    requestTimeoutMs: config.requestTimeoutMs ?? 10_000,
    retainTimeoutMs: config.retainTimeoutMs ?? 180_000,
  };
  assertCount("recallMaxChars", resolved.recallMaxChars, 0);
  assertCount("ingestBatchSize", resolved.ingestBatchSize, 1);
  assertCount("ingestIntervalMs", resolved.ingestIntervalMs, 1);
  assertCount("requestTimeoutMs", resolved.requestTimeoutMs, 1);
  assertCount("retainTimeoutMs", resolved.retainTimeoutMs, 1);
  if (resolved.isolation !== "room" && resolved.isolation !== "single") {
    throw new TypeError(
      `${PLUGIN_NAME}: isolation must be "room" or "single", got ${JSON.stringify(resolved.isolation)}`,
    );
  }
  return resolved;
}
