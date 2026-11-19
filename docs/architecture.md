# 架构

本文是 kagari 仓库的总览：哪些能力属于 DeepSeek Harness（DSH）宿主，哪些由本 preset 组合，以及每个机制应该写在哪里。包细节放在各包 README，决策记录放在 `.agents/`。

![架构图](diagrams/architecture.png)

可编辑源文件：[diagrams/architecture.drawio](diagrams/architecture.drawio)

## 一句话

Agent 的行为从 DSH 的 **agent loop** 开始。kagari 不 fork、也不替换它。kagari 是一个 preset，负责组合宿主 seam，并围绕这些 seam 增加策略：

- 同一套 `agent-loop`、`Session`、工具、LLM、system prompt；
- 宿主提供的 `ctx.subagents`、`ctx.jobs`、`ctx.schedule`、`ctx.agentTeams`；
- kagari 自己的 admission、执行包装、调度操作、Team 任务绑定、wake 投递和 watchdog 策略。

这是阅读后续文档时最重要的边界。

## 分层

| 层          | 归属               | 内容                                                                                           |
| ----------- | ------------------ | ---------------------------------------------------------------------------------------------- |
| 内核        | DSH                | agent loop、turn/step、LLM 请求、tool batch、inbox、取消、status                               |
| 持久状态    | DSH                | Session log、projection、resume、settlement fact                                               |
| 能力 seam   | DSH                | `ctx.tools`、`ctx.systemPrompt`、`ctx.subagents`、`ctx.jobs`、`ctx.schedule`、`ctx.agentTeams` |
| Preset 组合 | kagari             | host rows、prompt section、模型别名、调度操作、Team rules                                      |
| 执行策略    | kagari + 可选包    | admission、python/node runner、shellout、remote host transport                                 |
| 委派策略    | kagari + AgentPort | subagent/subagent_read/control、settlement ledger、外部 provider                               |
| 协作策略    | DSH + kagari       | Agent Teams 任务板；kagari 的 subagent 绑定、discipline 内规则、显式完成                       |
| 观察策略    | kagari             | job、subagent、progress watchdog；completion 仍归宿主                                          |
| 上下文策略  | kagari + 可选包    | compaction、Team task context、goal、plan、worklog                                             |

## 运行时数据流

```text
用户消息
  → agent-loop 开启 turn
  → Team Lead 建任务 / 或用 subagent(task_id) 绑定任务
  → tool call
      ├─ 执行面（bash / python / node / shellout / remote host）
      │    └─ 长任务进入 ctx.jobs
      ├─ 协作（team_task_*）
      │    └─ durable task board：owner、依赖、进度
      ├─ 委派（subagent / send_message / interrupt_agent）
      │    └─ native provider 或 AgentPort → child Agent + Session
      └─ scheduler 等待（wait_for / schedule）
  → Session events
  → child settlement / subagent_read
  → Lead 显式 team_task_update(complete)
  → completion notice，或 kagari watchdog 提醒
  → 下一轮 / 唤醒 parent
```

这里有两套不能合并的状态：Session settlement 是执行结果的事实，Team task 是协作结果的事实。`team_task_update` 不会产生 completion notice，也不会唤醒 child；反过来，child settlement 不会自动把 task 标成 completed。Agent loop 同样不读取 kagari 的 watchdog 状态；kagari 只通过正常的 Agent API 投递 notice 或读取结果。

## Ownership 规则

- **不 fork 内核。** kagari 不修改 DSH 的 agent loop 或包内部实现。
- **包名是公开契约。** `dsh-kagari`、`dsh-agentport`、`dsh-hub`、`dsh-web-search` 和 preset id `kagari` 不随目录迁移变化。
- **Completion 是终态权威。** watchdog 只是提醒，不负责决定终态。
- **执行不等于 job。** bash、python、node、shellout 是执行面；`ctx.jobs` 是长任务共享的生命周期。
- **Subagent 用宿主 seam。** native 和 AgentPort child 都产出同一套 durable Session 事件和 settlement fact。
- **Team 是协作平面，不是执行平面。** Team 任务板只记录 owner、依赖和进度；创建 child、投递消息、结算和收割仍由 kagari 的调度操作负责。
- **任务完成是显式的。** `subagent(task_id)` 只做 ready/owner 校验和绑定；`team_task_update(complete)` 不由 settlement 自动触发。
- **观察逻辑只有一个 core，每个进程只挂一次。** job、subagent、progress 三种 policy 都在宿主行 `kagari-watchdog` 下，wake 的 watch 扫描在宿主行 `kagari-wake` 下；per-Agent preset 不复制计时器。monitor 是显式 scheduler-backed 的例外。
- **时间有三种工具。** `wait_for`、`schedule_*`、watchdog timer 解决不同问题，不能当成一个机制写。
- **Goal pause/complete 有审查。** 两者都 fork 同模型审查；pause 判断用户侧依赖，complete 只读校验 spec/用户历史/文件/测试证据。

## 继续阅读

- [执行与 job](mechanisms/execution-and-jobs.md)
- [Subagent](mechanisms/subagents.md)
- [Agent Teams](mechanisms/teams.md)
- [Watchdog](mechanisms/watchdog.md)
- [等待与定时](mechanisms/waiting-and-scheduling.md)
- [上下文与压缩](mechanisms/context-and-compaction.md)
- [协作与开发流程](mechanisms/collaboration.md)
- [仓库布局](repo-layout.md)
