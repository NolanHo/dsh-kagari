/**
 * Copy for the snooze plugin: the `⋯` menu contribution and its
 * custom-duration dialog. `zh` is the source dictionary; `en` must cover every
 * key, which the `satisfies Record<CopyKey, string>` annotation proves at
 * compile time.
 *
 * The active locale is read through the client `locale` service attached at
 * activation, falling back to the browser language — the same shape
 * dsh-app-views uses, because a package-local plugin cannot import another
 * plugin's values and does not merge the typed `LocaleNamespaceMap`.
 */
import type { LocaleServiceLike } from "./services.ts";

/** Locale namespace this plugin registers its dictionaries under. */
export const LOCALE_NS = "session-snooze";

export const zh = {
  "menu.snoozeFor": "延后 {n}",
  "menu.snoozeCustom": "延后自定义…",
  cancelRemaining: "取消延后（剩余 {n}）",
  cancelDue: "取消延后（已到期）",
  "dialog.title": "延后提醒",
  "dialog.amount": "延后时长",
  "dialog.unit": "单位",
  "dialog.unit.hours": "小时",
  "dialog.unit.days": "天",
  "dialog.invalid": "请输入正整数",
  "dialog.confirm": "确定",
  "dialog.cancel": "取消",
  "dialog.close": "关闭",
  days: "{n} 天",
  hours: "{n} 小时",
} satisfies Record<string, string>;

/** Every copy key; `en` is checked against it. */
export type CopyKey = keyof typeof zh;

export const en = {
  "menu.snoozeFor": "Snooze {n}",
  "menu.snoozeCustom": "Snooze custom…",
  cancelRemaining: "Cancel snooze ({n} left)",
  cancelDue: "Cancel snooze (due now)",
  "dialog.title": "Snooze reminder",
  "dialog.amount": "Snooze length",
  "dialog.unit": "Unit",
  "dialog.unit.hours": "Hours",
  "dialog.unit.days": "Days",
  "dialog.invalid": "Enter a positive whole number",
  "dialog.confirm": "Confirm",
  "dialog.cancel": "Cancel",
  "dialog.close": "Close",
  days: "{n}d",
  hours: "{n}h",
} satisfies Record<CopyKey, string>;

/** The client locale service slice this plugin reads. */
let localeService: LocaleServiceLike | undefined;

/**
 * Bind the client locale service so {@link t} follows the active language.
 * @param service - the injected locale service, or undefined before injection.
 */
export function attachLocale(service: LocaleServiceLike | undefined): void {
  localeService = service;
}

function activeLocale(): string {
  const active = localeService?.getSnapshot().active;
  if (active !== undefined && active !== "") return active;
  if (typeof navigator !== "undefined" && navigator.language !== "") return navigator.language;
  return "en";
}

/**
 * Translate one copy key, interpolating `{name}` placeholders.
 * @param key - the copy key to translate.
 * @param params - placeholder values; unknown placeholders stay verbatim.
 * @returns the localized text.
 */
export function t(key: CopyKey, params?: Readonly<Record<string, string | number>>): string {
  const raw = activeLocale().toLowerCase().startsWith("zh") ? zh[key] : en[key];
  if (params === undefined) return raw;
  return raw.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}
