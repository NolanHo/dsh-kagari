# 架构

本文是 kagari 仓库的总览：哪些能力属于 DeepSeek Harness（DSH）宿主，哪些由本 preset 组合，以及每个机制应该写在哪里。上手安装见 [快速开始](getting-started.md)，包细节放在各包 README，决策记录放在 `.agents/`。

![架构图](diagrams/architecture.png)

可编辑源文件：[diagrams/architecture.drawio](diagrams/architecture.drawio)

## 一句话

Agent 的行为从 DSH 的 **agent loop** 开始。kagari 不 fork、也不替换它。kagari 是一个 preset，负责组合宿主 seam，并围绕这些 seam 增加策略：

- 同一套 `agent-loop`、`Session`、工具、LLM、system prompt；
- 宿主提供的 `ctx.subagents`、`ctx.jobs`、`ctx.schedule`、`ctx.agentTeams`；
- kagari 自己的分层提示词（`L0/L1/L2`）、统一 `bash` / `kagari-jobs` / `job_spawn`、admission、调度操作、Team 任务绑定与三阶段 watchdog。

这是阅读后续文档时最重要的边界。

## 分层

| 层          | 归属               | 内容                                                                                                                                                                                   |
| ----------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内核        | DSH                | agent loop、turn/step、LLM 请求、tool batch、inbox、取消、status                                                                                                                       |
| 持久状态    | DSH                | Session log、projection、resume、settlement fact                                                                                                                                       |
| 能力 seam   | DSH                | `ctx.tools`、`ctx.systemPrompt`、`ctx.subagents`、`ctx.jobs`、`ctx.schedule`、`ctx.agentTeams`                                                                                         |
| Preset 组合 | kagari             | host rows、按 `L0/L1/L2` 自动裁剪的宪法与调度纪律、随包 7 技能与角色正文、Team rules                                                                                                   |
| 执行策略    | kagari + 可选包    | admission（基于 `dsh-shell-policy`）、统一 `bash`（命令 / 预装 Python·Node / 单脚本 / 远端 `host`/`tmux`）、`kagari-jobs`、`dsh-code-structure`、PTY、`dsh-better-ptc`（PTC 等待豁免） |
| 委派策略    | kagari + AgentPort | `subagent` / `wait_agent` / `list_agents` / `send_message` / `interrupt_agent`、多层级 `maxDepth`、桥接                                                                                |
| 协作策略    | DSH + kagari       | Agent Teams 任务板；kagari 的单次 `subagent({ prompt, task_id })` 绑定、显式 `complete`                                                                                                |
| 观察策略    | kagari + 工具包    | `kagari-watchdog`（job 静默/超期 + 子代理三阶段卡死监护）、离线遥测（`dsh-kagari-telemetry` / `pnpm run telemetry`）；终态 completion 仍归宿主                                         |
| 守卫策略    | kagari             | `kagari-admission`、`kagari-thrash-guard`（含持续卡死升级会诊）、`kagari-turn-guard`（在途子任务 + 未验证代码编辑收尾门禁）、`kagari-tool-gate` 与 JIT 情境上下文                      |
| 上下文策略  | kagari + 可选包    | compaction、`dsh-session-micro-compact`（语义工具结果裁剪）、Team task context、goal、plan、worklog                                                                                    |

## 运行时数据流

```text
用户消息
  → agent-loop 开启 turn（宪法/纪律按运行时层级 L0/L1/L2 自动装配）
  → Team Lead 建任务 / 或用 subagent({ prompt, task_id }) 单次绑定并派发
  → tool call
      ├─ 执行面（统一 bash：本地/远端/内联 Python·Node/单脚本；job_spawn + job_input PTY）
      │    └─ 后台或超过 60s promoted → ctx.jobs（job_output 增量读 + wait/match）
      ├─ 协作（team_task_*）
      │    └─ durable task board：owner、依赖、进度
      ├─ 委派（subagent / send_message / interrupt_agent / list_agents）
      │    └─ native provider 或 AgentPort → child Agent + Session
      └─ scheduler 定时（schedule_*）
  → Session events
  → child settlement notice / wait_agent（只回状态）/ list_agents({ agent })（增量进度）
  → Lead 显式 team_task_update(complete)
  → completion notice，或 kagari watchdog 提醒（job 静默·超期 / 子代理 10m 提醒·流冻结 3m 取消）
  → 下一轮 / 唤醒 parent
```

这里有两套不能合并的状态：Session settlement 是执行结果的事实，Team task 是协作结果的事实。`team_task_update` 不会产生 completion notice，也不会唤醒 child；反过来，child settlement 不会自动把 task 标成 completed。Agent loop 同样不读取 kagari 的 watchdog 状态；kagari 只通过正常的 Agent API 投递 notice 或读取结果。

## Ownership 规则

- **不 fork 内核。** kagari 不修改 DSH 的 agent loop 或包内部实现。
- **包名是公开契约。** `dsh-kagari`、`dsh-agentport`、`dsh-hub`、`dsh-web-search`、`dsh-shellout` 和 preset id `kagari` 不随目录迁移变化。
- **Completion 是终态权威。** watchdog 只是提醒与流冻结兜底，不负责决定终态。
- **执行不等于 job。** `bash` 与 `job_spawn` 是执行面；`ctx.jobs` 是长任务共享的生命周期。
- **Subagent 用宿主 seam。** native 和 AgentPort child 都产出同一套 durable Session 事件、三阶段进度快照和 settlement fact。
- **Team 是协作平面，不是执行平面。** Team 任务板只记录 owner、依赖和进度；创建 child、投递消息、结算和收割仍由 kagari 的调度操作负责。
- **任务完成是显式的。** `subagent({ prompt, task_id })` 校验 ready/unowned 并一次绑定；`team_task_update(complete)` 不由 settlement 自动触发。
- **观察逻辑只有一个 core，每个宿主只运行一份计时器。** `kagari-watchdog` 挂在 `packages/kagari/presets/kagari/agent.cordis.yml` 内，驱动 `job` 与 `stalled` 两条 policy，并在多 preset scope 间通过 `hostKeyOf(ctx)` leader election 去重计时器。
- **时间有三种工具。** 作业完成通知与 `job_output(wait/match)`、`schedule_*`、watchdog timer 解决不同问题，不能当成一个机制写。
- **Goal pause/complete 有审查。** 两者都 fork 同模型审查；pause 判断用户侧依赖，complete 只读校验 spec/用户历史/文件/测试证据。

## 继续阅读

- [快速开始](getting-started.md)
- [执行与 job](mechanisms/execution-and-jobs.md)
- [Subagent](mechanisms/subagents.md)
- [Agent Teams](mechanisms/teams.md)
- [Watchdog](mechanisms/watchdog.md)
- [等待与定时](mechanisms/waiting-and-scheduling.md)
- [上下文与压缩](mechanisms/context-and-compaction.md)
- [协作与开发流程](mechanisms/collaboration.md)
- [仓库布局](repo-layout.md)
- [DSH 0.2.3+ / kagari / Supermesh 架构边界 ADR](../.agents/adrs/20261208-dsh-kagari-supermesh-boundaries.md)
