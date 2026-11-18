# 等待与定时

三种时间机制解决不同问题。混用会产生轮询循环或重复通知。

## `wait_for`

由 scheduler 负责的外部状态等待：

- 条件可以是 file、command、process，或有界 delay；
- scheduler 负责等待和内部轮询；
- 不创建 job，也不发 completion notice；
- 超时是结果，不是重试触发器。

当 agent 确实卡在外部状态上，并且这次等待值得作为一个 tool call 展示时使用。

## `schedule_*`

按时间或周期投递指令的 durable 机制：

- `schedule_create`、`schedule_edit`、`schedule_list`、`schedule_view`；
- 宿主重启后仍然存在；
- 可以投递到已有 Session、复用的新 Session，或每次新建 Session；
- recurring delivery 最小间隔 60 秒。

Schedule 会产生真实的未来 turn，必须写停止条件；否则目标消失后仍会继续检查。

## Watchdog

异常和遗忘检测，不是通用 scheduler：

- job stall/overdue/attention；
- parent turn 结束后 child 仍在运行；
- 长 child 的低频 progress；
- job/subagent policy 受 10 分钟通知间隔约束。

## 选择表

| 需求                       | 使用                                     |
| -------------------------- | ---------------------------------------- |
| 有界等待文件/进程/状态     | `wait_for`                               |
| 知道 job 何时结束          | 宿主 completion notice                   |
| 发现 stalled/遗忘的 job    | `watchdog:job`                           |
| 等待 child settlement      | `subagent_read`                          |
| 提醒 parent child 还在运行 | `watchdog:subagent`                      |
| 等待 Team 任务变成 ready   | 不要；任务板不是等待原语                 |
| 收到 Team 任务更新通知     | 不会；需要动作时用 `send_message`        |
| 每 5 分钟检查长外部任务    | `schedule_*` monitor                     |
| 周期性轮询 job             | 不要；用 completion 或 scheduled monitor |

Team 任务板是状态，不是 timer。`team_task_update` 不会产生 completion notice，也不会唤醒 owner；任务 ready 也不会启动 child。要等执行结果仍用 `subagent_read`，要驱动另一个成员仍用 `send_message`。

## 相关文档

- [Watchdog](watchdog.md)
- [执行与 job](execution-and-jobs.md)
- [Subagent](subagents.md)
- [Agent Teams](teams.md)
