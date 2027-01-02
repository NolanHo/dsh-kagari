# Kagari Harness Design Charter & Architecture

> **核心信条**：每一个进入 Kagari Harness 的组件、工具、Hook、隔离域或常驻提示词段落，都必须经得起第一性原理的推敲——写清它解决的真实失败模式、为什么官方原语加简短原则无法解决、它的注意力与运行时代价，以及它的退出条件。拍脑袋的补丁与防御性叠层禁止进入生产 Harness。

---

## 1. 定位与边界

DeepSeek Harness（DSH）本身已经提供了完整的 Agent 主循环、工具注册与执行（Native / PTC）、后台作业、子代理（`tool-subagent` / `tool-subagent-control`）、计划模式、上下文压缩与持久化会话。

参考社区标杆 [`omdsh-dev/dsh-better-dsh`](https://github.com/omdsh-dev/dsh-better-dsh) 的克制设计哲学，**Kagari 的定位不是「重写第二套 DSH 内核」，而是基于官方 `standard` / `ptc` 预设的极薄工作流组装层**：

- **与官方 `standard` / `ptc` 的关系**：保持结构完全同构，所有模型可见核心工具均直接使用 DSH 官方原语；仅在官方尚未覆盖的真实系统性痛点上做正交增量；通过自动化守护测试（`packages/kagari/tests/preset.test.mjs`）锁住最小差异。
- **与 `better-dsh` 生态的关系**：采用相同的「一事一插件、增强不篡位、Preset 本体极薄」组装哲学，直接复用成熟社区正交插件（`dsh-better-goal`、`dsh-better-compact`、`dsh-better-ask-user`、`dsh-better-ptc`），并叠加 Kagari 面向 24/7 自主研发与个人运维的核心能力（自主探索宪法、无容器宿主的命令安全闸门、运行中子代理/作业退出守卫，以及独立宿主扩展）。
- **与 `dsh-headless-rl` 的物理边界**：RL 训练、SoL-Pi 论文机制与 23 插件消融实验完全归属独立的纯 Rust 仓库 [`NolanHo/dsh-headless-rl`](https://github.com/NolanHo/dsh-headless-rl)。`dsh-kagari` 是日常交互与 24/7 定时任务的生产 Harness，**不再承担 RL 实验场角色**；只有经过严格消融证明净收益显著且结构极简的机制，才允许以最小形态进入 `dsh-kagari`。

---

## 2. 五条 Harness 准入铁律（Admission Laws）

任何新增或保留在 `dsh-kagari` Preset 中的机制，必须同时满足以下 5 条：

1. **真实失败模式前置（Real Failure Mode First）**
   - 必须对应真实生产任务中反复出现、且**无法通过官方 DSH 原语或简短提示词解决**的系统性故障。
   - 不接受「论文概念搬运」「理论上更优雅」「针对单次偶发失误打的 runtime 补丁」。
2. **原生优先，增强不篡位（Enhance, Never Fork）**
   - 直接使用 DSH 官方 `tool-bash`、`tool-jobs`、`tool-subagent`、`tool-subagent-control`、`plan-mode`、`compaction-basic`、`tool-schedule`、`present`。
   - **禁止为了修改 10% 的行为而禁用或替换官方核心工具，重写 100% 的替代品**。
3. **单一所有者（One Owner Per Concern）**
   - 每一类运行时职责（命令安全、退出守卫、上下文压缩、旧输出裁剪）全栈只能有 **1 个** 所有者。
   - 禁止多个插件监听同一事件互相打补丁，禁止多套 watchdog 并存；退出守卫在有 armed goal 时主动让位给 `dsh-better-goal`。
4. **模型注意力与原语经济性（Attention & Primitive Economy）**
   - 每个额外工具名、每段常驻系统提示词、每次动态工具隐藏都有真实的注意力税与往返税。
   - 不注册与官方工具重叠的复合工具或重复角色表；不用伪造门面藏匿工具；不在常驻宪法中复述工具 schema 已说明的参数机制。
5. **零隐式魔术与零私有隔离域（Zero Implicit Magic）**
   - Preset 层只使用 DSH 官方的 2 个标准隔离域（`planning: { planMode: true }`、`compaction: { compaction: true, toolResultPruner: true }`）。
   - 不在 Preset 内自建新的 `ctx.provide` 服务和私有 `cordis:group` 隔离域，避免每次 DSH 升级触发隐蔽的跨作用域崩溃。

---

## 3. 明确非目标（Non-Goals）

以下方向经过推敲确认不适合留在 `dsh-kagari` Preset，明确列为非目标：

- **不自建第二套 Bash / Jobs / PTY 执行内核**：不再维护 `kagari-bash`、`kagari-jobs`、`kagari-interactive`、`kagari-job-watchdog`，直接回归官方 `@deepseek-ai/dsh-tool-bash` 与 `@deepseek-ai/dsh-tool-jobs`。跨机远端执行（`shell` 工具）归属独立的 `dsh-shellout` 宿主插件。
- **不自建第二套 Subagent 调度注册表与多级角色科层**：不再维护 `kagari-spawn`、`kagari-control`、`kagari-agent-wait`、`kagari-turn-guard`、`kagari-watchdog`、`kagari-team-compaction` 及 9 个重叠角色 / L0-L1-L2 科层。直接使用官方 `@deepseek-ai/dsh-tool-subagent`（`subagent` / `subagent_fork` / `list_subagent_models`）与 `@deepseek-ai/dsh-tool-subagent-control`（`send_message` / `list_agents` / `wait_agent` / `interrupt_agent`）。外部 CLI（Codex / Claude / OMP）由 `dsh-agentport` 通过官方 `ctx.subagents` provider 扩展点接入，需要时只需在部署配置中加一行官方 `tool-subagent`（无需自写任何调度封装）。
- **不做 Preset 内伪门面工具延迟加载**：不再维护 `kagari-tool-gate` / `kagari-tool-defer`（通过纯对象门面绕过 Cordis `Service.tracker`）。工具面直接保持透明、稳定、可预测。
- **不将 RL / SoL-Pi 实验插件挂入日常 Preset**：不再在 `dsh-kagari` 维护 `kagari-rl`、`kagari-action-fusion`、`kagari-observation-pack`、`kagari-evidence-reducer`、`kagari-economic-compact`、`kagari-hybrid-ptc`（全部归属 `dsh-headless-rl`）。
- **不用 `tools/pre-execute` 堆砌保姆式微 Guard**：不再维护 `kagari-plan`（劫持 `exit_plan_mode` 另造 `/go`）、`kagari-worklog-guard`、`kagari-thrash-guard`、`kagari-goal-prompt`、`kagari-goal-review`。有价值的工程习惯沉淀为简洁可读的 Prompt/Skill 原则。
- **不在 `compaction` 隔离域内叠多层状态机**：压缩域严格收敛为 2 个正交职责（检查点压缩 + 语义级旧工具输出裁剪）。

---

## 4. 逐模块设计裁决矩阵

### 4.1 Preset 最终结构（8 个消融实证的极薄正交本地插件 + 官方原语）

| 组件                      | 真实失败模式                                                                                                                                       | 为什么原生 / Prompt 解决不了                                                                                                       | 边界与克制约束                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kagari-constitution`     | 24/7 无人值守探索任务缺少统一工作哲学、证据准则与自主决策边界（仅 Standard 启用；`kagari-ptc` 自动关闭，依据 Waves 5–10 `-6.50%` `p=0.0063` 实证） | 身份定调与跨项目工程原则必须随 Preset 携带                                                                                         | 单层扁平文本（无 L0/L1/L2 状态机）；默认 `proactiveGoal: false`（不诱导日常会话误进 1024 轮 Goal，可在 Web Settings 按需开启）；对基础设施 sidecar（`dsh-mnemon`）自动让位；只写原则与决策边界，绝不复述官方工具 schema                                                                                                                                                                                                               |
| `kagari-skills`           | 可移植工程 SOP（`dev-sop`、`git-workflow`、`search-sop`、`remote-ops` 等）需随包分发                                                               | 官方 `skill-filesystem` 不含本包内置技能目录                                                                                       | 纯只读技能目录提供者，无运行时 Hook                                                                                                                                                                                                                                                                                                                                                                                                   |
| `kagari-admission`        | 无 bwrap/Landlock 宿主在 `danger-full-access` 模式下缺乏硬安全底线（如 `rm -rf /`、`chmod -R 777 /`、`pkill`/`killall`）                           | Prompt 软约束无法提供确定性阻断                                                                                                    | 单一 `tools/pre-execute` 规则拦截器（`inject = ["tools"]`，基于 `dsh-shell-policy`）；默认放行本地 `nohup`/`disown`（`blockDetachedProcess: false`，Waves 3/10 实证）；不建 `isolate` 隔离域、不注册暗门工具                                                                                                                                                                                                                          |
| `kagari-exit-guard`       | 模型发出直属子代理后未等待收敛就提前结束回合；PTC 模式下阻塞等待易触发 `run_code` 超时                                                             | 回合关闭前检查与 `betterPtc` 豁免必须由运行时事件完成                                                                              | 单一 `agent/turn-stopping` 守卫；默认仅守卫运行中直属子代理（`guardJobs: false`，避免阻断常驻后台 bash 服务）；有 armed goal 时让位给 `dsh-better-goal`；注册 `wait_agent`/`job_output` PTC 豁免                                                                                                                                                                                                                                      |
| `kagari-dirty-edit-guard` | 代码编辑后跳过构建/测试直接结束回合，或同轮测试后再改代码                                                                                          | 零 LLM 确定性宿主状态机，比提示词可靠且零推理成本                                                                                  | 追踪写操作与非 mutating 验证命令（含非 git 脚本运行器）及同轮 test-then-edit 失效；Waves 11–13 实证零成本显著提点                                                                                                                                                                                                                                                                                                                     |
| `kagari-blind-verifier`   | 复杂长任务自检存在确认偏差、早停与伪完成                                                                                                           | 零主对话历史独立盲审裁判（v14）：代码任务隐去候选终答、分页 `read_session_turns` 翻阅规划/规范、`10` 轮只读工具上限、无截断输出    | 默认使用 `deepseek-flash`（复用当前会话 Provider，若当前 Provider 无该模型则自动回退会话模型；支持 Web Settings 配置独立 `provider`/`model` 或清空复用会话模型）；默认 `triggerMode: goal-exit-or-code-changes` + `auditTextOnlyTurns: false`（日常纯文本问答零调用，退出 Goal 或工作区代码改动均受保护且不触发 Goal）；`<GOAL_SPEC>` 仅作参考，始终以 `<SESSION_TURN_INDEX>` 原始用户需求为准；REJECT 时自动重新激活 Goal 并引导修复 |
| `kagari-handoff`          | 长会话传统摘要压缩丢状态，且 32K 截断导致推理模型反复回退                                                                                          | 继承官方 `BasicCompactionEngine` 唯一 `summarize()` 钩子，使用 7 段式结构化交接简报 + `600K` 上限 + 无截断输出（`maxTokens` 留空） | Waves 12–13 实证 `0/260` 截断回退、100% 前缀 KV-Cache 复用、完整保留 `dsh-better-goal` 目标                                                                                                                                                                                                                                                                                                                                           |
| `kagari-observation-pack` | 旧的巨型工具输出撑爆上下文；`dsh-session-micro-compact` 破坏 KV-Cache（`-10.6pp`）且显著降分（`-10.0%`, `p=0.0033`）                               | 延迟 6 步内联保 KV-Cache（`96.4%`），过期后 `>= 24 KiB` 内容寻址落盘并提供 `O_NOFOLLOW` `obs_recall` 无损按需召回                  | 位于官方 `compaction` 隔离域内，取代 `dsh-session-micro-compact`；Waves 2–13 实证 `+8.93%` Non-D5（`p=0.0141`, Judge `4:0`）                                                                                                                                                                                                                                                                                                          |
| 官方原语基线              | —                                                                                                                                                  | —                                                                                                                                  | `tool-bash`、`tool-pwsh`、`tool-fs`、`tool-fs-search`、`tool-jobs`、`tool-schedule`、`present`、`skill-filesystem`、`tool-skill`、`plan-mode`、`tool-subagent-control`、`tool-subagent`（`spawn`）、`tool-subagent-fork`（`fork`）、`tool-ask-user`、`tool-todo`、`tool-web`、`tool-registry-ptc`（仅 `kagari-ptc`）                                                                                                                  |
| 独立正交宿主扩展          | 搜索、跨会话记忆/召回、跨机 SSH、外部 CLI 后端、通知、性能                                                                                         | 各自解决独立能力，与 Agent 循环内核解耦                                                                                            | `dsh-web-search`、`dsh-session-recall`、`dsh-kagari-memory`、`dsh-shellout`、`dsh-agentport`、`dsh-hub`、`dsh-pwa-push`、`dsh-rust-optimize`                                                                                                                                                                                                                                                                                          |

### 4.2 已移除的过度设计与 Hack（2026-12-26 Phase 1 + Phase 2 清理记录）

| 阶段    | 已移除模块                                                                                                                              | 移除依据                                                                                                                                                                                                                                                      |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 1 | `sol-pi/`（`action-fusion`、`observation-pack`、`evidence-reducer`、`economic-compact`、`hybrid-ptc`、`ledger`）+ `presets/kagari-rl/`  | 违反铁律 1、4、5；RL 消融归属 `dsh-headless-rl`；曾因注册保留名 `run_code` 与漏隔离 `kagariEvidenceReducer` 直接导致全预设不可用                                                                                                                              |
| Phase 1 | `tool-gate/` + `deferred-tools`（`defer.ts`）+ `skill-index/`                                                                           | 违反铁律 4、5；伪造 `tools` 门面 + 双层 `isolate` 仅隐藏 3 个低频工具，复杂度远高于收益                                                                                                                                                                       |
| Phase 1 | `bash/`、`jobs/`、`interactive/`、`job-watchdog/`、`shell-adopt/`                                                                       | 违反铁律 2、3；~6,580 LOC 重写官方 `tool-bash`/`tool-jobs`，与官方沙盒/卡片/execHost 持续脱节                                                                                                                                                                 |
| Phase 1 | `plan/`（`/go` 劫持）、`worklog-guard/`、`thrash-guard/`、`goal-prompt/`、`goal-review/`                                                | 违反铁律 1、2、3；碎片化拦截补丁，与官方 `plan-mode`/`repeat-tool-reminder`/`dsh-better-goal` 冲突或重叠                                                                                                                                                      |
| Phase 1 | `workflows`（`workflow-ptc`/`tool-workflow`/`tool-ralph`）                                                                              | DSH `0.3.0-rc.3` 已移除官方 Ralph/workflow 组合包                                                                                                                                                                                                             |
| Phase 2 | `spawn/`、`control/`、`agent-wait/`、`turn-guard/`、`watchdog/`、`team-compaction/` + `presets/kagari/roles/`（9 角色与 L0/L1/L2 科层） | 违反铁律 2、3、4；DSH 0.4.0 官方 `tool-subagent` + `tool-subagent-control` 已原生提供完整的 `subagent`/`subagent_fork`/`send_message`/`list_agents`/`wait_agent`/`interrupt_agent`/`list_subagent_models`；退出守卫收敛为单一 ~170 LOC 的 `kagari-exit-guard` |

---

## 5. 架构守护门禁（Invariants Enforced by Tests）

`packages/kagari/tests/preset.test.mjs` 强制守卫以下架构不变量，防止未来重新膨胀：

1. **官方原语零篡位**：`kagari` 与 `kagari-ptc` 必须直接挂载官方 `tool-bash`、`tool-jobs`、`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`、`plan-mode`，禁止禁用并重写。
2. **标准隔离域封顶**：Preset 中只允许存在官方的 2 个隔离域（`planning: { planMode: true }` 与 `compaction: { compaction: true, toolResultPruner: true }`），禁止新增私有 `isolate` 键或 `ctx.provide` 服务。
3. **本地插件数量封顶**：`packages/kagari/src/plugins/` 只允许保留文档批准的消融实证正交插件（`constitution`、`skills`、`admission`、`exit-guard`、`dirty-edit-guard`、`blind-verifier`、`handoff`、`observation-pack`），严禁回归任何已退役 hack 行。
4. **Prompt-工具一致性**：`kagari:constitution` 文本不得指引模型调用已移除的工具或命令（如 `tool_search`、`/go`、`edit_and_run`、`job_spawn`）。

---

## 6. KagariBench-v1.1 实证消融裁决（2026-12-26）

为验证上述架构直觉而非「拍脑袋设计」，我们在独立 Rust 评测运行时 [`NolanHo/dsh-headless-rl`](https://github.com/NolanHo/dsh-headless-rl) 上构建了 6 维正交高区分度基准 **KagariBench-v1.1**（36 题 × `G = 4` = 144 trial/组，覆盖 `D1_bugfix`、`D2_feature`、`D3_terminal`、`D4_perf`、`D5_testgen`、`D6_precision`，禁用外网），完成 **23 组 / ~3,200 场零故障容器实验**，并引入 **Anti-Hack Clean 去泄漏口径**（剔除坏评测与历史/金标泄漏）、**`G = 28`（1,008 场）零激活合并基线**（RAW `51.6%` / Clean `49.5%` / Non-D5 `53.6%`）以及 **Paired LLM Judge 因果审计**。

### 6.1 实证翻转原直觉的 4 项核心修正

1. **全面推翻 `dsh-session-micro-compact`，确立 `observation_pack` 为唯一实证正向的上下文裁剪机制**：
   - `micro_compact`（`keep_recent=6, >2KB→240B` 滑窗改写历史）被证实为**统计学显著有害**：Clean **`-7.49%`（`p = 0.0207`）**、Non-D5 **`-10.00%`（`p = 0.0033`）**、**KV-Cache 命中率暴跌 `-10.6pp`（`96.8% → 86.16%`）**、步数 `+20%`、耗时 `+42%`。
   - 反之，SoL-Pi 的 `observation_pack`（前 2 轮保留全文、过期后再打包为整行头尾摘要 + 内容寻址磁盘归档 + 按需无损 `obs_recall`）单独挂载即达到全场最高收益：Clean **`+6.41%`（`p = 0.0563`, 95% CI `[+0.3%, +12.7%]`）**、Non-D5 **`+8.93%`（`p = 0.0141` 显著）**、全 5 个非泄漏维度全正、KV-Cache **`96.39%`**、Judge 因果胜负 **`4 : 0`**。
   - **修正**：生产 `dsh-kagari` 应移除 `dsh-session-micro-compact`，引入精简独立的 `observation_pack`（并注意与宪法叠加时需适当放宽 `threshold` / `full_sends` 参数，避免并行多文件读取时被 2 轮即打包，详见 6.3）。
2. **移除 `kagari-admission` 的 `detached-process`（`nohup`/`disown`/`setsid`）禁令与 `kagari-exit-guard` 对后台 bash 服务的阻断**：
   - 带 `detached-process` + `closed_book` 规则的 `admission` 显著拉低通过率 **`-7.56%`（`p = 0.0325`）**；拦截 `setsid` 启动本地服务并强迫改用 `run_in_background` 导致退出时作业管理器杀死守护进程，直接将服务类任务通过率从 `100%` 打到 `50%`。
   - 与此同时，纯硬破坏安全规则（`rm -rf /`、`chmod -R 777 /`、`mkfs`、`dd of=/dev/...`、fork bomb、`sleep inf`）在全部 144 场中 **0 次误报**。
   - **修正**：保留零误报硬破坏安全底线；移除 `detached-process` 禁令；`closed_book` 仅限 RL 闭卷训练开启；`kagari-exit-guard` 仅守卫运行中 `subagent`，不阻断常驻后台 bash 服务。
3. **剔除零采纳工具 `dsh-code-structure`**：
   - 在 144 场、7,531 次工具调用中，`code_structure` 被调用 **`0` 次（`0.00%` 采纳率）**，Clean `-1.10%`（`p = 0.81`），属于纯 schema 注意力负担，不默认挂入核心 Preset。
4. **实证确认 Phase 1 移除的其余冗余组件完全正确**：
   - Hybrid `ptc` `run_code`（与 `bash` 共存）：`18/7,735`（`0.23%`），Clean `-1.10%`，Judge `0/11` 激活 → 确认丢弃；
   - `action_fusion`（`edit_and_run`）：`48/7,204`（`0.67%`），Clean `+1.47%`，Judge `0/8` 激活 → 确认丢弃；
   - `evidence_reducer`：Clean `+1.26%`，Judge **`0/14` 因果胜出**，且与 `observation_pack` 叠加时反向拖累 → 确认丢弃；
   - `verify_edits` / `thrash_guard`：144 场各仅触发 1 次（`<1%`），强模型已具自验证能力 → 确认丢弃。

### 6.2 宪法消融结论

- 完整 7 节 `kagari` 宪法（`W1c`）：Clean **`+3.47%`**、Non-D5 **`+4.46%`**（5 个非泄漏维度全 ≥ 0）、步数 `-9%`、专用编辑工具 `+59%`、Judge **`6 : 0`**。
- 精简 `<4 KiB` 5 节 `rl` 宪法（`W2c`）：Clean **`+5.67%`**、Non-D5 **`+6.25%`**（`D4 +15%`）、步数 **`-18%`**、耗时 **`-14%`**、专用编辑工具 `+62%`、Judge `4 : 1`。
- 极简 4 条宪法（`W1d`，`-2.42%`）与删去 `scope_precedence`/`delegation`/`currency_isolation` 的 4 节裁剪版（`W2d`，`-7.99%, p = 0.059`）均显著退化。说明结构化工程宪法是高 ROI 的核心资产，不可过度极简化。

### 6.3 需按场景权衡的 4 项设计边界

| 组件 / 组合                           | 真实正负权衡（经实验证实）                                                                                                  | 推荐默认策略                                                                                  |
| :------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------- |
| **宪法 + `observation_pack` 叠加**    | 默认 `(10KB, full_sends=2)` 在宪法批量并行读文件时触发 `obs_packs` 暴增 `+34%~65%`、KV-Cache 微降至 `95.3%`、拖累 `D4_perf` | 叠加时调宽参数（建议 `threshold=24KB, full_sends=6`）后再验证                                 |
| **`spill_policy`（16KB 写时截断）**   | `D4_perf +11%`、KV-Cache `96.92%` vs `D2_feature -12%`（写时截断中间代码）且干扰 `observation_pack`                         | 仅作极高阈值安全阀（`64KB–128KB`），日常交给 `observation_pack`                               |
| **`subagent`**                        | 单题无头编码仅 `0.04%–0.07%` 采纳；交互式 Web 多代理协同是产品刚需                                                          | RL/无头跑分默认关；Web 交互保留官方 `tool-subagent`                                           |
| **`compaction` / `economic_compact`** | 500K 窗口单题基准 0 触发；多天交互会话需防超窗兜底                                                                          | 保留 `kagari-handoff`（7 段式交接 + `600K` 上限 + 无截断输出），不额外维护 `economic_compact` |

### 6.4 Wave 14：Goal-Gated 盲审消融与生产默认策略锁版（2026-12-28）

为验证「是否应将盲审收窄为仅在退出 Goal 时触发（`goal-exit`）」的直觉，我们在 `dsh-headless-rl` 上运行了配对消融 **Wave 14**（`W14a_goal_gated_blind_v14` 对照 `W13a`，`W14b_v15_full_stack_goal_gated` 对照 `W13b`，`G = 4`, `seed = 42`, `--no-internet`）并用独立跨模型 Paired LLM Judge 逐题审计分歧：

- **定量结果**：纯 `goal-exit` 门控在两组对照中均显著退化——`W14a` Non-D5 `55.00%`（vs `W13a` `62.50%`, **`-7.50%`**），`W14b` Non-D5 `54.62%`（vs `W13b` `61.34%`, **`-6.72%`**）；合并 `G = 8`（`N = 239` 配对 Non-D5）净退化 **`-7.11%`**（95% CI `[-14.58%, +0.00%]`, **`p = 0.0556`**），且平均耗时完全未减少（`717s` vs `715s`）。
- **三个因果根因（经遥测与 Judge 实证）**：
  1. **约 50% 任务模型忘记设 Goal**：即使在系统提示注入 `<self_goal_protocol>`，盲审触发率仍腰斩（`W14a`: `111 → 65/140 (46.4%)`；`W14b`: `113 → 70/139 (50.4%)`），未受保护的编码任务通过率下降 **`-9.4%`**（`59.4% → 50.0%`）；Judge 确认 `polyglot_go_food-chain` 缺失盲审后漏掉多余空行。
  2. **自拟 `<GOAL_SPEC>` 重新引入确认偏差**：`D2_feature` 在 `W14a` 骤降 `-25.0%`、`W14b` 骤降 `-16.7%`；Judge 在 `seaborn` 题中直接定位到：Agent 设了一个偏窄的自拟 Goal，用玩具断言 6 步即宣称完成，盲审对照 `<GOAL_SPEC>` 误放行而未跑完整 `pytest`。
  3. **长视野优化任务正向收益**：主动设定 Goal 在开放式长视野性能优化 `D4_perf` 上确实有效（`W14a` `54.2%`、`W14b` **`60.9%` 创历史新高**，Judge 确认 `gso-numpy` / `gso-tornado` 正向增益）。
- **最终生产锁版裁决**：`kagari-blind-verifier` 默认锁定 **`triggerMode: "goal-exit-or-code-changes"`** + **`auditTextOnlyTurns: false`**——既保证纯文本日常问答 **0 次额外盲审调用**，又在模型忘记设 Goal 的编码改动上提供完整无偏盲审安全网，同时显式约束 `<GOAL_SPEC>` 仅作补充参考、始终以 `<SESSION_TURN_INDEX>` 中的原始用户需求为最高裁决标准（Web Settings 仍保留 `"goal-exit"` 与 `"code-changes"` 供按需切换）。
