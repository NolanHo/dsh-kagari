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
| `monitor`  | 显式 scheduler 请求                    | 最小 60 秒，可超过 10 分钟                    |

前三种挂在宿主行 `kagari-watchdog` 下，每个进程只有一个 watchdog core；per-Agent preset 不再复制 row 或 timer。policy 不再各自持有独立 timer，由 watchdog core 统一驱动。`monitor` 仍是显式 scheduler-backed 路径。模型没有独立 watchdog 工具；需要声明 job 预期时用 `bash expect`，需要显式周期 push 时用 `schedule_*`。

watchdog 的 `progress` policy、wake 的 tick observer 和 steady-state scan 都跳过 `idle` 且未结算的 watch：后续 turn 必须先通过 `subagent` / `send_message` 重开 watch epoch。这样空闲 child 不再每个 tick 触发整段 zstd 解码，reconcile scan 也不再解码整个 corpus。

## 投递

policy 只返回 notice；owner 通过 Agent 契约接收：

- owner 空闲 → `followup`，开启新一轮；
- owner 忙碌 → `inject`，下一步消费；
- wake budget 用完 → 只 inject；
- pending notice 被 claim 前不重复；
- read 或 settlement 会清掉 policy 状态。

所以 watchdog 是提醒，不是第二个 scheduler。

## 硬上限

Job 和 subagent 的通知间隔不能超过 10 分钟。这是对“忘记后台任务”的明确边界：

- job：90 秒 stalled、10 分钟 overdue、10 分钟 attention；
- subagent：60 秒 turn-end 提醒、progress 最长 10 分钟；
- monitor：唯一允许超过 10 分钟的 policy。

## 通知与观察

- 持续输出不代表不会遗忘；仍受 attention floor 约束。
- child 在 parent 空闲时继续运行，只在一个 idle epoch 提醒一次阻塞 read；`subagent_read` 是动作，不是轮询循环。
- Team task 的 owner/依赖变化不是 watch 事件，也不会产生 notice；需要驱动成员时用 `send_message`。
- 长外部观察使用显式 scheduled monitor，并写清终态后删除或暂停 schedule 的条件。

## 相关文档

- [执行与 job](execution-and-jobs.md)
- [Subagent](subagents.md)
- [Agent Teams](teams.md)
- [等待与定时](waiting-and-scheduling.md)
