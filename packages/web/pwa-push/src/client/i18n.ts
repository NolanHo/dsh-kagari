/**
 * Copy for the background-notification row. `zh` is the source dictionary; `en`
 * must cover every key, which the `satisfies Record<CopyKey, string>`
 * annotation proves at compile time.
 */

/** Locale namespace this plugin registers its dictionaries under. */
export const LOCALE_NS = "pwa-push";

export const zh = {
  "row.title": "后台通知",
  "row.description": "助手跑完一轮时，用系统通知提醒你，即使应用在后台或已关闭。",
  "row.enable": "开启通知",
  "row.disable": "关闭通知",
  "row.enabled": "已开启",
  "row.working": "处理中…",
  "row.unsupported": "这台设备或浏览器不支持 Web Push。",
  "row.blocked": "浏览器已拒绝通知权限；请在站点设置里允许通知后重试。",
  "row.failed": "开启失败：{reason}",
  "row.disabledFailed": "关闭失败：{reason}",
} satisfies Record<string, string>;

/** Every copy key; `en` is checked against it. */
export type CopyKey = keyof typeof zh;

export const en = {
  "row.title": "Background notifications",
  "row.description":
    "Get a system notification when a turn finishes, even while the app is in the background or closed.",
  "row.enable": "Enable notifications",
  "row.disable": "Turn off",
  "row.enabled": "On",
  "row.working": "Working…",
  "row.unsupported": "This device or browser does not support Web Push.",
  "row.blocked": "Notification permission is blocked; allow it in the site settings and try again.",
  "row.failed": "Could not enable: {reason}",
  "row.disabledFailed": "Could not turn off: {reason}",
} satisfies Record<CopyKey, string>;
