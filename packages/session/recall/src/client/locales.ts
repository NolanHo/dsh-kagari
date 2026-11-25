/** `recall` namespace dictionaries for the Analysis view. */

/** Dictionary namespace owned by this plugin. */
export const NS = "recall";

/**
 * Simplified Chinese dictionary (the key-set source of truth). `{turn}` is
 * substituted by the locale service's placeholder expansion.
 */
export const zh = {
  viewRecall: "分析",
  empty: "还没有可回看的内容",
  loadOlder: "再加载 20 轮",
  loading: "加载中…",
  turnLabel: "第 {turn} 轮",
  turnUnknown: "更早",
  recordYou: "用户",
  recordAttachments: "附件 ×{n}",
  recordQuestion: "问",
  recordAnswer: "答",
  recordQaSeparator: "：",
  recordAssistant: "助手",
  recordAssistantStreaming: "助手 · 生成中",
  recordDelivered: "交付",
  markdownCopy: "复制",
  markdownCopied: "已复制",
  markdownFootnotes: "脚注",
  searchPlaceholder: "在本会话里搜关键字…",
  searchClear: "清除",
  searchOpenOriginal: "打开对话页签",
  searchCount: "命中 {n} 处（本会话已加载的部分）",
  searchEmpty: "这一轮次范围里没有命中；先载入更早历史再试",
  error: "这一视图暂时无法显示",
};

/**
 * English dictionary. Key parity is enforced by `tests/locales.spec.ts` and by
 * the repository's `tools/check-locale.mjs`; the literal must stay a bare
 * `const en = { ... };` because that gate only reads that shape.
 */
export const en = {
  viewRecall: "Analysis",
  empty: "No conversation content to review yet",
  loadOlder: "Load 20 more",
  loading: "Loading…",
  turnLabel: "Turn {turn}",
  turnUnknown: "Earlier",
  recordYou: "You",
  recordAttachments: "Attachment ×{n}",
  recordQuestion: "Question",
  recordAnswer: "Answer",
  recordQaSeparator: ": ",
  recordAssistant: "Assistant",
  recordAssistantStreaming: "Assistant · Generating",
  recordDelivered: "Delivered",
  markdownCopy: "Copy",
  markdownCopied: "Copied",
  markdownFootnotes: "Footnotes",
  searchPlaceholder: "Search this session for a keyword…",
  searchClear: "Clear",
  searchOpenOriginal: "Open chat tab",
  searchCount: "{n} match(es) in the loaded part of this session",
  searchEmpty: "No match in the loaded turns; load earlier history and try again",
  error: "This view cannot be displayed right now",
};
