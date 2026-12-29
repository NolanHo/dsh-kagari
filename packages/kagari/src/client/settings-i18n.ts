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
  providerModelPair:
    "指定了独立 Provider 时必须同时填写盲审 Model（留空 Provider 则复用当前会话 Provider）。",
  groupDelegation: "子代理委托",
  groupModelDefaults: "默认模型与推理",
  groupGuards: "退出守卫与编辑校验",
  groupBlindVerifier: "无偏盲审裁判",
  groupHandoff: "上下文交接与无损归档",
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
  constitutionProactiveGoalLabel: "允许模型主动进入 Goal 模式",
  constitutionProactiveGoalHint:
    "默认关闭（推荐）：仅在你显式使用 /goal 或明确要求无人值守时进入 Goal，避免日常对话误触 1024 轮自动循环；评测或 24/7 场景可开启。",
  exitGuardEnabledLabel: "启用退出守卫",
  exitGuardEnabledHint: "当仍有直属子代理运行时阻止过早结束回合（有 Goal 时让位给 better-goal）。",
  exitGuardGuardJobsLabel: "同时守卫后台 Bash 作业",
  exitGuardGuardJobsHint:
    "默认关闭以避免阻断常驻本地服务；开启后会一并阻止存在运行中后台作业时结束回合。",
  exitGuardMaxWaitMsLabel: "退出守卫最长等待（ms）",
  exitGuardMaxWaitMsHint:
    "单次阻塞最长等待毫秒数（0–7200000，步进 60000，默认 1800000；0 表示不限时）。",
  dirtyEditGuardEnabledLabel: "启用零成本编辑后验证守卫",
  dirtyEditGuardEnabledHint:
    "检测到代码文件改动后尚未通过构建/测试验证时，在结束回合前提醒补充验证（零 LLM 调用）。",
  dirtyEditGuardMaxNudgesLabel: "编辑守卫最大提醒次数",
  dirtyEditGuardMaxNudgesHint: "单回合最多提醒次数（0–5，默认 2）。",
  blindVerifierEnabledLabel: "启用无偏盲审裁判（v14）",
  blindVerifierEnabledHint:
    "零主对话历史独立审计交付物，支持分页翻阅历史（read_session_turns）与代码任务防确认偏差隔离。",
  blindVerifierTriggerModeLabel: "盲审触发时机",
  blindVerifierTriggerModeHint:
    "决定何时启动盲审：默认在退出 Goal 或检测到工作区代码改动时触发，日常纯问答零额外开销。",
  blindTriggerGoalExit: "仅退出 Goal",
  blindTriggerCodeChanges: "代码改动时",
  blindTriggerGoalOrCode: "Goal 退出或代码改动",
  blindVerifierAuditGoalPauseLabel: "Goal 暂停（pause）时也审计",
  blindVerifierAuditGoalPauseHint:
    "默认仅审计 complete；开启后调用 goal pause 返回普通状态也会先做盲审。",
  blindVerifierAuditTextOnlyTurnsLabel: "纯文本问答也触发盲审",
  blindVerifierAuditTextOnlyTurnsHint: "默认关闭：无工作区文件改动的日常问答不触发盲审。",
  blindVerifierMaxStepsLabel: "盲审最大只读工具轮次",
  blindVerifierMaxStepsHint: "每次独立审计允许的最多只读工具步数（1–20，默认 10）。",
  blindVerifierMaxReviewsLabel: "单回合最大打回次数",
  blindVerifierMaxReviewsHint: "盲审返回 REJECT 时最多重新打开目标/引导修复的次数（0–5，默认 2）。",
  blindVerifierProviderLabel: "盲审独立 Provider",
  blindVerifierProviderHint: "留空则复用当前会话 Provider；填写时需同时指定盲审 Model。",
  blindVerifierModelLabel: "盲审模型（默认 deepseek-flash）",
  blindVerifierModelHint:
    "默认使用 deepseek-flash（当前 Provider 不可用时自动回退会话模型）；清空表示始终复用当前会话模型。",
  handoffTargetCeilingTokensLabel: "结构化交接上限（tokens）",
  handoffTargetCeilingTokensHint:
    "大窗口模型的目标交接阈值（60000–1000000，默认 600000；更小窗口自动按 0.80 比例触发）。",
  handoffRetainRecentTokensLabel: "交接保留近期原文尾窗（tokens）",
  handoffRetainRecentTokensHint:
    "交接时原样保留的最近对话尾窗预算（0–300000，步进 10000，默认 160000；小窗口自动安全钳位，0 表示不保留尾窗）。",
  handoffCachePriorityLabel: "交接复用温 KV-Cache 前缀",
  handoffCachePriorityHint:
    "默认开启：交接调用复放完整旧前缀与工具定义以复用前缀缓存，若模型误出工具调用自动回退无工具重试。",
  handoffUnboundedOutputLabel: "交接输出不设 token 截断上限",
  handoffUnboundedOutputHint: "默认开启：不强制注入人工 maxTokens，防止推理模型交接截断回退。",
  observationPackEnabledLabel: "启用无损延迟归档（ObservationPack）",
  observationPackEnabledHint:
    "保留最近 N 步完整输出以保护 KV-Cache，超阈旧输出内容寻址落盘并通过 obs_recall 无损按需召回。",
  observationPackThresholdBytesLabel: "归档字节阈值（bytes）",
  observationPackThresholdBytesHint:
    "工具输出超过该字节数后触发无损归档（4096–262144，步进 1024，默认 24576）。",
  observationPackFullSendsLabel: "延迟折叠步数（fullSends）",
  observationPackFullSendsHint:
    "大输出保持全文内联的步数（1–30，默认 6），平衡 KV-Cache 命中与上下文占用。",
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
  providerModelPair:
    "Verifier model is required when an independent provider is specified (leave provider empty to inherit the active session provider).",
  groupDelegation: "Delegation",
  groupModelDefaults: "Model defaults",
  groupGuards: "Guards & verification",
  groupBlindVerifier: "Bias-free blind verifier",
  groupHandoff: "Structured handoff & archive",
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
  constitutionProactiveGoalLabel: "Allow proactive Goal entry",
  constitutionProactiveGoalHint:
    "Off by default (recommended): enter Goal mode only on explicit /goal or unattended requests so daily sessions never arm 1024-round loops accidentally.",
  exitGuardEnabledLabel: "Enable exit guard",
  exitGuardEnabledHint:
    "Prevent premature turn closure while direct subagents are running (yields to armed goals).",
  exitGuardGuardJobsLabel: "Also guard background bash jobs",
  exitGuardGuardJobsHint:
    "Off by default so persistent local services are not blocked; enable to also hold exit for running bash jobs.",
  exitGuardMaxWaitMsLabel: "Exit guard max wait (ms)",
  exitGuardMaxWaitMsHint:
    "Maximum duration to hold one blocking episode before releasing (0–7200000, step 60000, default 1800000; 0 = unlimited).",
  dirtyEditGuardEnabledLabel: "Enable dirty-edit verification guard",
  dirtyEditGuardEnabledHint:
    "Zero-LLM check reminding the agent to run a build or test after workspace edits before finishing.",
  dirtyEditGuardMaxNudgesLabel: "Dirty-edit guard max nudges",
  dirtyEditGuardMaxNudgesHint: "Maximum reminders per turn (0–5, default 2).",
  blindVerifierEnabledLabel: "Enable bias-free blind verifier (v14)",
  blindVerifierEnabledHint:
    "Clean-slate read-only completion audit with paginated read_session_turns and bias isolation on code edits.",
  blindVerifierTriggerModeLabel: "Blind verifier trigger mode",
  blindVerifierTriggerModeHint:
    "Choose when blind verification runs: defaults to goal exit or workspace code changes so plain Q&A incurs zero extra calls.",
  blindTriggerGoalExit: "Goal exit only",
  blindTriggerCodeChanges: "Code changes",
  blindTriggerGoalOrCode: "Goal exit or code changes",
  blindVerifierAuditGoalPauseLabel: "Also audit goal pause",
  blindVerifierAuditGoalPauseHint:
    "Off by default (audits goal complete only); enable to also audit goal pause transitions.",
  blindVerifierAuditTextOnlyTurnsLabel: "Audit text-only Q&A turns",
  blindVerifierAuditTextOnlyTurnsHint:
    "Off by default: plain text answers with no workspace file edits skip blind verification.",
  blindVerifierMaxStepsLabel: "Max read-only audit steps",
  blindVerifierMaxStepsHint: "Maximum read-only tool rounds per audit (1–20, default 10).",
  blindVerifierMaxReviewsLabel: "Max rejection rounds per turn",
  blindVerifierMaxReviewsHint:
    "Maximum VERDICT: REJECT re-open / steering rounds per turn (0–5, default 2).",
  blindVerifierProviderLabel: "Independent verifier provider",
  blindVerifierProviderHint:
    "Leave empty to inherit the active session provider; requires verifier model when set.",
  blindVerifierModelLabel: "Verifier model (default deepseek-flash)",
  blindVerifierModelHint:
    "Defaults to deepseek-flash (falls back to the session model if unavailable); clear to always reuse the active session model.",
  handoffTargetCeilingTokensLabel: "Structured handoff ceiling (tokens)",
  handoffTargetCeilingTokensHint:
    "Target ceiling for large-window models (60000–1000000, default 600000; smaller windows use 0.80 ratio).",
  handoffRetainRecentTokensLabel: "Retained recent tail budget (tokens)",
  handoffRetainRecentTokensHint:
    "Verbatim recent conversation tail kept after each handoff (0–300000, step 10000, default 160000; clamped safely on smaller windows, 0 disables).",
  handoffCachePriorityLabel: "Warm KV-cache prefix replay for handoff",
  handoffCachePriorityHint:
    "On by default: replay the older prefix and active tool schemas for KV-cache reuse, falling back automatically without tools if the model emits tool calls.",
  handoffUnboundedOutputLabel: "Unbounded handoff output",
  handoffUnboundedOutputHint:
    "On by default: omit artificial maxTokens caps so reasoning models do not truncate handoff briefs.",
  observationPackEnabledLabel: "Enable lossless ObservationPack",
  observationPackEnabledHint:
    "Keep recent outputs inline for KV-Cache while archiving oversized older outputs for lossless obs_recall.",
  observationPackThresholdBytesLabel: "Archive threshold (bytes)",
  observationPackThresholdBytesHint:
    "Archive tool outputs at or above this byte size (4096–262144, step 1024, default 24576).",
  observationPackFullSendsLabel: "Full-inline retention steps",
  observationPackFullSendsHint:
    "Number of steps to keep full output inline before folding (1–30, default 6).",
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
