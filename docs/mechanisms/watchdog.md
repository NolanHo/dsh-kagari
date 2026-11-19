# Watchdog

Watchdog 是 kagari 的观察策略层。它独立于 agent loop，也独立于终态 completion。

![Watchdog 流程](../diagrams/watchdog-flow.png)

可编辑源文件：[diagrams/watchdog-flow.drawio](../diagrams/watchdog-flow.drawio)

## 三种权威

| 权威       | 负责                     | 不能做                       |
| ---------- | ------------------------ | ---------------------------- |
| completion | terminal fact 和结束原文 | 被提醒替代                   |
| watchdog   | 短窗口异常/遗忘提醒      | 判定任务失败                 |
| monitor    | 显式长观察               | 为每个 job/subagent 隐式创建 |

## Policy

| Policy     | 触发                                   | 默认                                          |
| ---------- | -------------------------------------- | --------------------------------------------- |
| `job`      | job 输出/静默/超时/未关注              | 90 秒静默、10 分钟 overdue、10 分钟 attention |
| `subagent` | parent turn end + direct child running | 60 秒 grace，每个 idle epoch 一条提醒         |
| `progress` | 长时间 child                           | first/interval/quiet 都不超过 10 分钟         |
| `stalled`  | 同一 open turn 长时间无 session record | 15 分钟静默，cancel 后 60 秒未结束再报一次    |
| `monitor`  | 显式 scheduler 请求                    | 最小 60 秒，可超过 10 分钟                    |

`job` 与 `stalled` 挂在 `kagari-watchdog` preset row 下，由同一个 watchdog core 驱动，policy 不再各自持有 timer。`subagent` 提醒与 `progress` 心跳已于 2026-11-19 删除：回合守卫让父会话带着在途子代理收不了工，结算 notice 又是唯一的内容通道，第二套观察器只会重复宿主已交付的东西。`monitor` 仍是显式 scheduler-backed 路径；模型没有独立 watchdog 工具，需要声明 job 预期时用 `bash expect`，需要显式周期 push 时用 `schedule_*`。

## 投递

policy 只返回 notice；owner 通过 Agent 契约接收：

- owner 空闲 → `followup`，开启新一轮；
- owner 忙碌 → `inject`，下一步消费；
- wake budget 用完 → 只 inject；
- pending notice 被 claim 前不重复；
- read 或 settlement 会清掉 policy 状态。

所以 watchdog 是提醒，不是第二个 scheduler。

## 硬上限

Job 和 subagent 的通知间隔不能超过 10 分钟。这是对“忘记后台任务”的明确边界，只约束这两个 policy 的短窗口提醒：

- job：90 秒 stalled、10 分钟 overdue、10 分钟 attention；
- subagent：60 秒 turn-end 提醒、progress 最长 10 分钟；
- monitor：显式 scheduler 请求的长观察，最小 60 秒，不受 10 分钟限制。

`stalled` 是这个上限的唯一例外，因为它观察的正是“长时间没有动静”的 turn：默认 15 分钟静默才触发，`stallMs` 可配置，`stallMs: 0` 关闭该 policy。它只做三件事——发现停滞、发出与合作式 cancel 相同的那次尝试、把事实如实讲给 parent 一次；turn 是否真的结束取决于 host 是否响应取消，它也从不代写 `turn/end`。策略本体见 [`packages/kagari/presets/kagari/plugins/watchdog/stalled.js`](../../packages/kagari/presets/kagari/plugins/watchdog/stalled.js)。

## 通知与观察

- 持续输出不代表不会遗忘；仍受 attention floor 约束。
- child 在 parent 空闲时继续运行，只在一个 idle epoch 提醒一次阻塞等待；`wait_agent` 是动作，不是轮询循环。
- Team task 的 owner/依赖变化不是 watch 事件，也不会产生 notice；需要驱动成员时用 `send_message`。
- 长外部观察使用显式 scheduled monitor，并写清终态后删除或暂停 schedule 的条件。

## 相关文档

- [执行与 job](execution-and-jobs.md)
- [Subagent](subagents.md)
- [Agent Teams](teams.md)
- [等待与定时](waiting-and-scheduling.md)
