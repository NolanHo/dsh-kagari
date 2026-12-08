/**
 * Bilingual (`zh` / `en`) dictionaries and formatting helpers for the
 * `dsh-hub` browser half.
 *
 * Key parity between `zh` and `en` is enforced both by TypeScript (`HUB_LOCALES`)
 * and by `tools/check-locale.mjs`, which parses literal `const zh = { ... };`
 * and `const en = { ... };` blocks.
 * @module dsh-hub/client/i18n
 */

/** Locale namespace registered with the client shell's locale service. */
export const LOCALE_NS = "dsh-hub";

const zh = {
  inbox: "收件箱",
  pendingBadge: "{count} 条待处理",
  close: "关闭",
  headerMeta: "{total} 条待处理 · {unread} 条未读 · {status}",
  statusLive: "实时",
  statusOffline: "离线",
  tabUnread: "未读 {count}",
  tabRead: "已读 {count}",
  tabArchived: "归档 {count}",
  sectionSession: "会话 · {count}",
  sessionTag: "会话",
  openSession: "打开会话",
  openLink: "打开链接",
  markRead: "标为已读",
  unarchive: "移出归档",
  archive: "归档",
  unreadTag: "未读",
  emptyInitial: "还没有条目。适配器投递后，这里会出现第一封。",
  emptyUnread: "没有未读条目。",
  emptyRead: "还没有已读条目。",
  emptyArchived: "归档是空的。",
  justNow: "刚刚",
  minutesAgo: "{count} 分钟前",
  hoursAgo: "{count} 小时前",
  daysAgo: "{count} 天前",
  attentionApproval: "等待审批",
  attentionQuestion: "等待回答",
  attentionPlanReview: "计划待审",
  attentionCompleted: "跑完了，还没看",
};

const en = {
  inbox: "Inbox",
  pendingBadge: "{count} pending",
  close: "Close",
  headerMeta: "{total} pending · {unread} unread · {status}",
  statusLive: "Live",
  statusOffline: "Offline",
  tabUnread: "Unread {count}",
  tabRead: "Read {count}",
  tabArchived: "Archived {count}",
  sectionSession: "Sessions · {count}",
  sessionTag: "Session",
  openSession: "Open session",
  openLink: "Open link",
  markRead: "Mark read",
  unarchive: "Unarchive",
  archive: "Archive",
  unreadTag: "Unread",
  emptyInitial: "No items yet. Entries delivered by adapters will appear here.",
  emptyUnread: "No unread items.",
  emptyRead: "No read items yet.",
  emptyArchived: "Archive is empty.",
  justNow: "Just now",
  minutesAgo: "{count}m ago",
  hoursAgo: "{count}h ago",
  daysAgo: "{count}d ago",
  attentionApproval: "Waiting for approval",
  attentionQuestion: "Waiting for answer",
  attentionPlanReview: "Plan review",
  attentionCompleted: "Completed, unread",
};

export { en, zh };

/** Every translation key owned by `dsh-hub`. */
export type HubLocaleKey = keyof typeof zh;

/** Supported built-in locale ids. */
export type HubLocaleId = "zh" | "en";

/** Both dictionaries typed against {@link HubLocaleKey} to prove parity at compile time. */
export const HUB_LOCALES: Record<HubLocaleId, Record<HubLocaleKey, string>> = { zh, en };

/** Translate one hub key with optional `{name}` parameter substitution. */
export type HubTranslate = (
  key: HubLocaleKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

/** Structural view of the shell's locale service. */
export interface LocaleServiceLike {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
  bind(
    namespace: string,
  ): (key: string, params?: Readonly<Record<string, string | number>>) => string;
  getSnapshot?(): { readonly active: string; readonly revision?: number };
  subscribe?(listener: () => void): () => void;
}

/**
 * Resolve the fallback locale from document language or browser preferences.
 * @returns `"zh"` for Chinese documents/browsers, `"en"` otherwise.
 */
export function detectFallbackLocale(): HubLocaleId {
  const docLang =
    typeof document !== "undefined" ? document.documentElement?.lang?.trim().toLowerCase() : "";
  if (docLang !== undefined && docLang !== "") {
    return docLang.startsWith("zh") ? "zh" : "en";
  }
  const navLang = typeof navigator !== "undefined" ? navigator.language?.trim().toLowerCase() : "";
  if (navLang !== undefined && navLang !== "") {
    return navLang.startsWith("zh") ? "zh" : "en";
  }
  return "zh";
}

/**
 * Format one key from a specific built-in dictionary.
 * @param locale - target locale id.
 * @param key - message key.
 * @param params - optional `{name}` placeholders.
 * @returns the formatted copy string.
 */
export function formatHubMessage(
  locale: HubLocaleId,
  key: HubLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const template = HUB_LOCALES[locale][key];
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}

/**
 * Translate using the detected document/browser locale when the shell locale
 * service is unavailable.
 * @param key - message key.
 * @param params - optional `{name}` placeholders.
 * @returns the formatted copy string.
 */
export function fallbackTranslate(
  key: HubLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  return formatHubMessage(detectFallbackLocale(), key, params);
}
