/**
 * Bilingual dictionaries for the `dsh-kagari` Web Settings section.
 *
 * Key parity between `zh` and `en` is enforced by `tools/check-locale.mjs`,
 * which parses literal `const zh = { ... };` and `const en = { ... };` blocks.
 * @module client/settings-i18n
 */

export const SETTINGS_NS = "kagari.settings";

const zh = {
  nav: "篝火模式 (Kagari)",
  title: "篝火模式（Kagari）",
  intro: "管理当前 profile 中 Kagari 调度预设的实时参数，直接写回当前配置行，不创建独立配置文件。",
  liveNotice: "保存后立即对新会话生效，无需重启；运行中的会话保持原配置直至结束。",
  loading: "正在加载 Kagari 设置…",
  unavailable: "当前 profile 未启用 Kagari 实时设置。",
  readOnly: "当前配置文档为只读，无法在此保存修改。",
  save: "保存",
  saving: "正在保存…",
  saved: "已保存，新会话将立即使用更新后的配置。",
  reset: "重置修改",
  resetField: "恢复默认",
  overridden: "已覆写",
  saveConflict: "配置已在其他位置更新，已重新加载最新值，请核对后再保存。",
  saveError: "服务端拒绝了此次写入（例如参数校验未通过或受限于当前配置层），请核对后再试。",
  saveFailed: "保存失败，请检查网络连接或服务端状态后重试。",
  invalidInteger: "请输入有效整数。",
  invalidRange: "数值超出允许范围。",
  invalidStep: "数值不符合步进约束。",
  invalidQuestionTimeout: "请输入 -1（不限时）或 1–2147483 之间的整数秒数。",
  providerModelPair: "默认 Provider 与默认 Model 必须同时填写或同时留空。",
  groupDelegation: "子代理委托",
  groupModelDefaults: "默认模型与推理",
  groupGuards: "守护与升级",
  groupWebSearch: "网页搜索",
  groupMicroCompact: "上下文微压缩",
  groupAskUser: "24/7 提问交互",
  askTimeoutSecondsLabel: "提问等待超时（秒）",
  askTimeoutSecondsHint: "等待人工回复的倒计时秒数（1–2147483，默认 120；填 -1 表示无限等待）。",
  askTimeoutBehaviorLabel: "普通提问超时行为",
  askTimeoutBehaviorHint: "常规会话中提问倒计时结束后的处理方式。",
  askGoalTimeoutBehaviorLabel: "Goal 模式提问超时行为",
  askGoalTimeoutBehaviorHint: "Goal 自主运行期间提问倒计时结束后的处理方式。",
  askBehaviorNative: "保持等待",
  askBehaviorDefault: "采用默认选项",
  waitByDefaultLabel: "默认等待子代理完成",
  waitByDefaultHint: "控制宪法中的委托等待姿态建议（仅影响提示文案，不改变工具机制）。",
  maxDepthLabel: "最大委托深度",
  maxDepthHint: "允许的子代理嵌套层级上限（1–6，默认 3）。",
  allowNativeLabel: "允许原生子代理",
  allowNativeHint: "关闭后禁用原生 spawn/fork，仅通过外部 AgentPort 后端调度。",
  defaultProviderLabel: "默认 Provider",
  defaultProviderHint: "留空则继承父会话当前 Provider；需与默认 Model 成对配置。",
  defaultProviderPlaceholder: "继承父会话（例如 deepseek-official）",
  defaultModelLabel: "默认 Model",
  defaultModelHint: "留空则继承父会话当前模型；需与默认 Provider 成对配置。",
  defaultModelPlaceholder: "继承父会话（例如 deepseek-chat）",
  defaultReasoningEffortLabel: "默认推理强度",
  defaultReasoningEffortHint: "可选推理强度覆写（如 low / medium / high）；留空继承默认。",
  defaultReasoningEffortPlaceholder: "继承默认",
  turnGuardEnabledLabel: "启用回合守卫",
  turnGuardEnabledHint: "当仍有直属子代理或后台作业运行时阻止父会话过早结束回合。",
  turnGuardVerifyEditsLabel: "代码改动后提醒验证",
  turnGuardVerifyEditsHint: "本轮修改代码但尚未执行验证命令时提醒一次。",
  turnGuardGraceMsLabel: "守卫宽限时间（ms）",
  turnGuardGraceMsHint:
    "提醒前等待子代理或作业收尾的短暂宽限窗口（0–120000，步进 1000，默认 10000）。",
  thrashEscalationRoleLabel: "空转升级建议角色",
  thrashEscalationRoleHint:
    "连续失败空转时建议派发的角色名（默认 consult；留空字符串关闭升级提醒）。",
  thrashEscalationRolePlaceholder: "consult（留空关闭）",
  thrashEscalationModelLabel: "空转升级建议模型",
  thrashEscalationModelHint: "可选的强模型提示；留空则不指定模型，由调度路由决定。",
  thrashEscalationModelPlaceholder: "自动路由",
  webSearchMaxResultsLabel: "单次搜索最大结果数",
  webSearchMaxResultsHint: "web_search 合并后保留的最大来源条数（1–25，默认 10）。",
  webSearchTimeoutMsLabel: "搜索超时时间（ms）",
  webSearchTimeoutMsHint: "web_search 工具调用超时上限（5000–180000，步进 1000，默认 60000）。",
  microCompactKeepRecentStepsLabel: "保留最近步数",
  microCompactKeepRecentStepsHint: "语义微压缩保护最近 N 步的工具输出不折叠（1–30，默认 6）。",
  microCompactIdleMsLabel: "空闲微压缩触发阈值（ms）",
  microCompactIdleMsHint:
    "会话空闲超过此毫秒数后尝试微压缩（0–3600000，步进 1000；0 表示关闭以保护前缀缓存）。",
};

const en = {
  nav: "Kagari",
  title: "Kagari",
  intro:
    "Configure live Kagari scheduler settings directly on the active profile row with no separate config file.",
  liveNotice:
    "Applies to new sessions immediately without restart; running sessions finish with their current settings.",
  loading: "Loading Kagari settings…",
  unavailable: "Live Kagari settings are unavailable in this profile.",
  readOnly: "This profile configuration is read-only.",
  save: "Save",
  saving: "Saving…",
  saved: "Saved. New sessions will use the updated settings immediately.",
  reset: "Reset",
  resetField: "Reset",
  overridden: "Overridden",
  saveConflict:
    "Settings were modified elsewhere. Latest values were reloaded; review and save again.",
  saveError:
    "The host rejected this write (for example, validation failed or the active patch layer refused it). Review your changes and try again.",
  saveFailed: "Failed to save settings. Check connection or host status and try again.",
  invalidInteger: "Enter a valid integer.",
  invalidRange: "Value is out of the allowed range.",
  invalidStep: "Value must match the required step increment.",
  invalidQuestionTimeout: "Enter -1 (unlimited) or an integer between 1 and 2147483 seconds.",
  providerModelPair: "Default provider and default model must both be set or both left empty.",
  groupDelegation: "Delegation",
  groupModelDefaults: "Model defaults",
  groupGuards: "Guards",
  groupWebSearch: "Web search",
  groupMicroCompact: "Context compaction",
  groupAskUser: "24/7 questions",
  askTimeoutSecondsLabel: "Question wait timeout (seconds)",
  askTimeoutSecondsHint:
    "Countdown before a question times out (1–2147483, default 120; enter -1 to wait indefinitely).",
  askTimeoutBehaviorLabel: "Standard question timeout behavior",
  askTimeoutBehaviorHint: "What happens when a regular session question times out.",
  askGoalTimeoutBehaviorLabel: "Goal mode question timeout behavior",
  askGoalTimeoutBehaviorHint: "What happens when a question times out during an active goal run.",
  askBehaviorNative: "Keep waiting",
  askBehaviorDefault: "Use default option",
  waitByDefaultLabel: "Wait for subagents by default",
  waitByDefaultHint:
    "Controls the constitution's default waiting posture guidance (prompt wording only).",
  maxDepthLabel: "Max delegation depth",
  maxDepthHint: "Maximum subagent nesting depth (1–6, default 3).",
  allowNativeLabel: "Allow native subagents",
  allowNativeHint:
    "Disable to mask native spawn/fork and delegate only through AgentPort providers.",
  defaultProviderLabel: "Default provider",
  defaultProviderHint:
    "Leave empty to inherit the parent session provider; must be paired with default model.",
  defaultProviderPlaceholder: "Inherit parent (e.g. deepseek-official)",
  defaultModelLabel: "Default model",
  defaultModelHint:
    "Leave empty to inherit the parent session model; must be paired with default provider.",
  defaultModelPlaceholder: "Inherit parent (e.g. deepseek-chat)",
  defaultReasoningEffortLabel: "Default reasoning effort",
  defaultReasoningEffortHint:
    "Optional reasoning effort override (e.g. low / medium / high); empty inherits default.",
  defaultReasoningEffortPlaceholder: "Inherit default",
  turnGuardEnabledLabel: "Enable turn guard",
  turnGuardEnabledHint:
    "Prevent premature turn closure while direct children or background jobs are still running.",
  turnGuardVerifyEditsLabel: "Remind to verify code edits",
  turnGuardVerifyEditsHint:
    "Nudge once when a turn modifies code without running a verification command.",
  turnGuardGraceMsLabel: "Turn guard grace period (ms)",
  turnGuardGraceMsHint:
    "Brief wait before nudging so nearly-finished work settles cleanly (0–120000, step 1000, default 10000).",
  thrashEscalationRoleLabel: "Thrash escalation role",
  thrashEscalationRoleHint:
    "Role suggested on sustained failure streaks (default consult; empty disables escalation hints).",
  thrashEscalationRolePlaceholder: "consult (empty to disable)",
  thrashEscalationModelLabel: "Thrash escalation model",
  thrashEscalationModelHint:
    "Optional model hint for escalation; leave empty to use normal routing.",
  thrashEscalationModelPlaceholder: "Automatic routing",
  webSearchMaxResultsLabel: "Max search results",
  webSearchMaxResultsHint: "Maximum merged sources kept per web_search call (1–25, default 10).",
  webSearchTimeoutMsLabel: "Search timeout (ms)",
  webSearchTimeoutMsHint:
    "Timeout budget for web_search calls (5000–180000, step 1000, default 60000).",
  microCompactKeepRecentStepsLabel: "Keep recent steps",
  microCompactKeepRecentStepsHint:
    "Protect tool outputs from the latest N steps during semantic pruning (1–30, default 6).",
  microCompactIdleMsLabel: "Idle micro-compact threshold (ms)",
  microCompactIdleMsHint:
    "Run opportunistic pruning after idle time (0–3600000, step 1000; 0 disables to preserve KV-Cache).",
};

export { en, zh };
