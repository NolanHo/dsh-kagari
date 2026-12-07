/**
 * Bilingual dictionaries and elapsed-time formatting for the `dsh-kagari`
 * browser presentation.
 *
 * Key parity between `zh` and `en` is enforced by `tools/check-locale.mjs`,
 * which parses literal `const zh = { ... };` and `const en = { ... };` blocks.
 * @module client/i18n
 */

import type { TranslateFn } from "./types.ts";

export const NS = "kagari.wait";

const zh = {
  wait: "等待",
  subagentWait: "等待子会话",
  subagents: "个子会话",
  waiting: "等待中",
  waited: "已等待",
  input: "输入",
  output: "输出",
  failed: "失败",
  running: "运行中",
  sent: "发送",
  reply: "回复",
};

const en = {
  wait: "Wait for",
  subagentWait: "Waiting for subagent(s)",
  subagents: "subagent(s)",
  waiting: "Waiting",
  waited: "Waited",
  input: "IN",
  output: "OUT",
  failed: "Failed",
  running: "running",
  sent: "Sent",
  reply: "Reply",
};

export { en, zh };

/**
 * Translate a key with safe fallback to the raw key when `t` is absent or throws.
 */
export function translated(t: TranslateFn | undefined, key: string): string {
  try {
    const value = typeof t === "function" ? t(key) : undefined;
    return typeof value === "string" && value !== "" ? value : key;
  } catch {
    return key;
  }
}

/**
 * Format a millisecond duration as `MM:SS` or `HH:MM:SS`.
 */
export function formatClock(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const pair = (value: number): string => String(value).padStart(2, "0");
  return hours > 0
    ? `${pair(hours)}:${pair(minutes)}:${pair(seconds)}`
    : `${pair(minutes)}:${pair(seconds)}`;
}

/**
 * Format an active elapsed duration, appending `/ <limit>` when a positive
 * finite deadline is known.
 */
export function formatElapsed(elapsedMs: number, limitMs: number | undefined): string {
  const elapsed = formatClock(elapsedMs);
  return typeof limitMs === "number" && Number.isFinite(limitMs) && limitMs > 0
    ? `${elapsed} / ${formatClock(limitMs)}`
    : elapsed;
}
