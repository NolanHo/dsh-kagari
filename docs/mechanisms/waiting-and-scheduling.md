# 等待与定时

四种时间/等待机制各管一件事。混用会产生轮询循环或重复通知。

## 等作业输出或条件（`job_output`）

不要写 `while ! grep ...; do sleep 10; done` 这类 shell 轮询循环——生产者挂掉时循环毫无感知。要等外部状态或后台任务：

- 先把命令、探针或长任务以 `run_in_background: true` 起成后台作业；
- 3 分钟以内的条件或结算等待，直接调用 `job_output({ job_id, match, regex, timeout_ms })` 或 `job_output({ job_id, wait: true, timeout_ms })`（合法窗口 `1000..180000ms`，默认 `120000ms`）；
- 命中条件或作业提前结算都会立刻返回并原子推进消费游标，避免重复回放；
- 超过 3 分钟的作业不必连续阻塞等待：结束当前操作或继续做独立工作，等宿主 completion notice 或 `schedule_*` 唤醒。

## 等子代理结算（`wait_agent` + `list_agents`）

- `wait_agent` 阻塞等待一个或多个直属子代理结算，合法窗口 `10000..600000ms`（10 秒–10 分钟，默认 `300000ms`），只回状态行不回正文；正文唯一通道是 settlement notice。
- 运行超过 10 分钟的子代理触发非致死检查提醒后，调用 `list_agents({ agent })` 读取实时三阶段与相比上次检查的增量进展，再决定继续等待、`send_message` 还是 `interrupt_agent`。

## 定时与周期监控（`schedule_*`）

按时间或周期投递指令的 durable 机制：

- `schedule_create`、`schedule_edit`、`schedule_list`、`schedule_view`；
- 宿主重启后仍然存在；
- 可以投递到已有 Session、复用的新 Session，或每次新建 Session；
- recurring delivery 最小间隔 60 秒。

Schedule 会产生真实的未来 turn，必须写明停止条件并在完成后暂停或删除。

## Watchdog

异常和遗忘检测，不是通用 scheduler：

- `watchdog:job`：后台作业 180 秒 silent / 10 分钟 deadline / uncollected 提醒；
- `watchdog:stalled`：子代理 `llm-wait` / `tool:*` 10 分钟非致死巡检提醒、`llm-stream` 3 分钟冻结取消。

## 选择表

| 需求                         | 使用                                                        |
| ---------------------------- | ----------------------------------------------------------- |
| 等后台命令输出某关键字或结束 | `job_output({ job_id, match / wait, timeout_ms })`（1s–3m） |
| 知道长后台作业何时结束       | 宿主 completion notice                                      |
| 发现静默或超期的后台作业     | `watchdog:job`（自动，无需工具调用）                        |
| 等待子代理结算               | `wait_agent`（10s–10m）或等 settlement notice               |
| 10 分钟提醒后查看子代理进展  | `list_agents({ agent })`（只读增量进度）                    |
| 等待 Team 任务变成 ready     | 不要；任务板是协作状态，不是等待原语                        |
| 收到 Team 任务更新通知       | 不会；需要驱动成员时用 `send_message`                       |
| 每 5 分钟巡检长外部训练/构建 | `schedule_*` monitor（完成后暂停/删除）                     |
| 周期性 `sleep` 轮询          | 禁止；改用 `job_output(match)`、completion 或 `schedule_*`  |

Team 任务板是状态，不是 timer。`team_task_update` 不会产生 completion notice，也不会唤醒 owner；任务 ready 也不会启动 child。

## 相关文档

- [Watchdog](watchdog.md)
- [执行与 job](execution-and-jobs.md)
- [Subagent](subagents.md)
- [Agent Teams](teams.md)
