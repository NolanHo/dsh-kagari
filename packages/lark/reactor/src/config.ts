/**
 * Plugin configuration: the `lark-reactor` block of the assistant profile,
 * validated by Schemastery at load and re-resolved for a direct `apply()`.
 * @module dsh-lark-reactor/config
 */

import z from "@deepseek-ai/schemastery";

/** Cordis plugin name: the loader id, every log line's prefix, the injection source. */
export const PLUGIN_NAME = "dsh-lark-reactor";

/** Raw configuration as the profile spells it; every field optional (SPEC §4.2). */
export interface ReactorConfig {
  /** Master switch (default `true`). Off registers no hook, no store and no tool. */
  enabled?: boolean;
  /** The audit database. Required and non-empty whenever {@link ReactorConfig.enabled}. */
  dbPath?: string;
  /** Deployment interlock, same meaning as in `lark-channel` (default `''` = no interlock). */
  requireRole?: string;
  /** `false` audits every addressed turn and never touches one (default `true`). */
  inject?: boolean;
  /** How many collected messages may be packaged into one turn (default 20). */
  contextLimit?: number;
  /** Cap on the framed text, framing included (default 4000). */
  contextMaxChars?: number;
  /** Collected rows older than this are ignored (default 21600000, 6 h). */
  contextWindowMs?: number;
}

/**
 * Schemastery validation for {@link ReactorConfig}; every field carries its
 * SPEC §4.2 default, so a profile that says nothing gets the documented block.
 *
 * A count is a `natural().min(1)` rather than a `number()`: a limit of `0`
 * packages nothing, a cap of `0` injects the empty string, and a window of `0`
 * reads only the exact millisecond of the turn — three deployments that look
 * configured while behaving as if the reactor were off. The loader refuses them
 * before `apply()` runs, and {@link resolveConfig} asks the same question of a
 * caller that bypassed the loader.
 */
export const Config: z<ReactorConfig> = z.object({
  enabled: z.boolean().default(true),
  dbPath: z.string().default(""),
  requireRole: z.string().default(""),
  inject: z.boolean().default(true),
  contextLimit: z.natural().min(1).default(20),
  contextMaxChars: z.natural().min(1).default(4000),
  contextWindowMs: z.natural().min(1).default(21_600_000),
});

/** Configuration with every default applied; what the runtime code reads. */
export interface ResolvedConfig {
  enabled: boolean;
  dbPath: string;
  requireRole: string;
  inject: boolean;
  contextLimit: number;
  contextMaxChars: number;
  contextWindowMs: number;
}

/** Reject a numeric field the runtime cannot use as written. */
function assertCount(label: string, value: number, minimum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(
      `${PLUGIN_NAME}: ${label} must be a safe integer >= ${String(minimum)}, got ${String(value)}`,
    );
  }
}

/**
 * Apply the SPEC §4.2 defaults and reject numbers the runtime cannot use.
 *
 * The defaults live here as well as in {@link Config} because `apply()` is
 * callable directly — a harness, a replay, or a hand-written host row bypasses
 * Schemastery entirely, and a plugin that read `undefined` for its own cap
 * would inject nothing while looking installed.
 * @param config - raw plugin configuration.
 * @returns the configuration the runtime reads.
 * @throws TypeError naming the offending field when it is not a usable count.
 */
export function resolveConfig(config: ReactorConfig): ResolvedConfig {
  const resolved: ResolvedConfig = {
    enabled: config.enabled ?? true,
    // The resolved spelling of "no path configured" is the empty string rather
    // than `undefined`: one value to test for, and YAML has no `undefined`.
    dbPath: config.dbPath ?? "",
    requireRole: config.requireRole ?? "",
    inject: config.inject ?? true,
    contextLimit: config.contextLimit ?? 20,
    contextMaxChars: config.contextMaxChars ?? 4000,
    contextWindowMs: config.contextWindowMs ?? 21_600_000,
  };
  assertCount("contextLimit", resolved.contextLimit, 1);
  assertCount("contextMaxChars", resolved.contextMaxChars, 1);
  assertCount("contextWindowMs", resolved.contextWindowMs, 1);
  return resolved;
}
