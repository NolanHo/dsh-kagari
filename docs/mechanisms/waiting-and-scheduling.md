# 等待与定时

三种时间机制解决不同问题。混用会产生轮询循环或重复通知。

## 等外部状态

没有通用的「等文件 / 等进程 / 等命令」工具。要等一个外部状态，就把它起成后台作业：
命令、探针或长时间任务用 `run_in_background: true`，作业完成时通知会来找你。轮询循环
（`sleep N` + 探针）和重复的后台命令都是错的等待方式。

理由：作业有 id、有增量输出、有进度行、有完成通知，也有 `job_kill`；一个独立等待工具
只能给你「超时」这一个事实，还得自己再写一轮判断。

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
| 等待文件/进程/状态         | 起成后台作业，等 completion notice       |
| 知道 job 何时结束          | 宿主 completion notice                   |
| 发现 stalled/遗忘的 job    | `watchdog:job`                           |
| 等待 child settlement      | `wait_agent`                             |
| 提醒 parent child 还在运行 | `watchdog:subagent`                      |
| 等待 Team 任务变成 ready   | 不要；任务板不是等待原语                 |
| 收到 Team 任务更新通知     | 不会；需要动作时用 `send_message`        |
| 每 5 分钟检查长外部任务    | `schedule_*` monitor                     |
| 周期性轮询 job             | 不要；用 completion 或 scheduled monitor |

Team 任务板是状态，不是 timer。`team_task_update` 不会产生 completion notice，也不会唤醒 owner；任务 ready 也不会启动 child。要等执行结果仍用 `wait_agent`，要驱动另一个成员仍用 `send_message`。

## 相关文档

- [Watchdog](watchdog.md)
- [执行与 job](execution-and-jobs.md)
- [Subagent](subagents.md)
- [Agent Teams](teams.md)
