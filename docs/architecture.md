# 架构

本文是 kagari 仓库的总览：哪些能力属于 DeepSeek Harness（DSH）宿主，哪些由本 preset 组合，以及每个机制应该写在哪里。包细节放在各包 README，决策记录放在 `.agents/`。

![架构图](diagrams/architecture.png)

可编辑源文件：[diagrams/architecture.drawio](diagrams/architecture.drawio)

## 一句话

Agent 的行为从 DSH 的 **agent loop** 开始。kagari 不 fork、也不替换它。kagari 是一个 preset，负责组合宿主 seam，并围绕这些 seam 增加策略：

- 同一套 `agent-loop`、`Session`、工具、LLM、system prompt；
- 宿主提供的 `ctx.subagents`、`ctx.jobs`、`ctx.schedule`；
- kagari 自己的 admission、执行包装、调度操作、wake 投递和 watchdog 策略。

这是阅读后续文档时最重要的边界。

## 分层

| 层          | 归属               | 内容                                                                         |
| ----------- | ------------------ | ---------------------------------------------------------------------------- |
| 内核        | DSH                | agent loop、turn/step、LLM 请求、tool batch、inbox、取消、status             |
| 持久状态    | DSH                | Session log、projection、resume、settlement fact                             |
| 能力 seam   | DSH                | `ctx.tools`、`ctx.systemPrompt`、`ctx.subagents`、`ctx.jobs`、`ctx.schedule` |
| Preset 组合 | kagari             | host rows、prompt section、模型别名、调度操作                                |
| 执行策略    | kagari + 可选包    | admission、python/node runner、shellout、rexec                               |
| 委派策略    | kagari + AgentPort | spawn/read/control、settlement ledger、外部 provider                         |
| 观察策略    | kagari             | job、subagent、progress watchdog；completion 仍归宿主                        |
| 上下文策略  | kagari + 可选包    | compaction、goal、plan、worklog                                              |

## 运行时数据流

```text
用户消息
  → agent-loop 开启 turn
  → tool call
      ├─ 执行面（bash / python / node / shellout / rexec）
      │    └─ 长任务进入 ctx.jobs
      ├─ 委派（spawn / send_message / interrupt）
      │    └─ native provider 或 AgentPort → child Agent + Session
      └─ scheduler 等待（wait_for / schedule）
  → Session events
  → completion notice，或 kagari watchdog 提醒
  → 下一轮 / 唤醒 parent
```

Agent loop 从不读取 kagari 的 watchdog 状态。kagari 观察 agent/session 事件，并通过正常的 Agent API 把 notice 投递回去（`followup`、`inject` 或 `subagent_read`）。

## Ownership 规则

- **不 fork 内核。** kagari 不修改 DSH 的 agent loop 或包内部实现。
- **包名是公开契约。** `dsh-kagari`、`dsh-agentport`、`dsh-hub`、`dsh-web-search` 和 preset id `kagari` 不随目录迁移变化。
- **Completion 是终态权威。** watchdog 只是提醒，不负责决定终态。
- **执行不等于 job。** bash、python、node、shellout、rexec 是执行面；`ctx.jobs` 是长任务共享的生命周期。
- **Subagent 用宿主 seam。** native 和 AgentPort child 都产出同一套 durable Session 事件和 settlement fact。
- **观察逻辑只有一个 core。** job、subagent、progress 三种 policy 都在 `kagari-watchdog` 下；monitor 是显式 scheduler-backed 的例外。
- **时间有三种工具。** `wait_for`、`schedule_*`、watchdog timer 解决不同问题，不能当成一个机制写。

## 继续阅读

- [执行与 job](mechanisms/execution-and-jobs.md)
- [Subagent](mechanisms/subagents.md)
- [Watchdog](mechanisms/watchdog.md)
- [等待与定时](mechanisms/waiting-and-scheduling.md)
- [上下文与压缩](mechanisms/context-and-compaction.md)
- [仓库布局](repo-layout.md)
