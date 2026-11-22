# 执行与 job

执行和 job 是两件事：

- **执行面**负责跑一个进程；
- **job** 负责长任务的生命周期和观察。

Job 不是“bash job”或“python job”。任何通过 `ctx.jobs` 注册的执行，都得到同一套 read、wait、kill 和 completion 行为。Team task 也不是 job：它是协作状态，不进入 jobs registry，也不会产生 job completion notice。

## 执行面

| 执行面      | 角色                                                                                  |
| ----------- | ------------------------------------------------------------------------------------- |
| `bash`      | DSH 原生 shell 工具；前台 direct local，后台显式 `run_in_background`                  |
| `script`    | 前台 direct local；后台 runner；inline code 先落 scratch（`language: node / python`） |
| `shellout`  | out-of-process 宿主执行包                                                             |
| remote host | `shell` / `script` 的 `host` 参数；shellout transport                                 |

前台本地命令走 direct local 执行，不落 shim/state/spill；后台显式 `run_in_background` 才走 runner。timeout promotion 已关闭：前台超时直接 killing，需要 durable 就用 background。script 的本地 inline code 写在 DSH home 的 scratch 目录，远端单脚本由 transport 自动上传；`background: true` 会把进程交给 jobs registry。

## Job 生命周期

```text
tool call
  → 前台执行，或后台注册
  → ctx.jobs.start / registered
  → output / progress / wait
  → settle（producer、kill、teardown）
  → 宿主 completion notice
```

`job_output`、`job_kill` 和等待路径属于宿主 job 工具。job record 是权威 handle，模型不需要第二套 registry。

## kagari 增加的部分

- **Admission**：执行前判定。forbidden 命令直接失败、不运行；held 命令注册一个 job，等待 `job_bypass` 或超时。
- **Runner**：后台 `script`、远端 transport 与 scratch 文件处理。
- **Wait 报告**：`job_output(wait: true)` 有明确上限，并报告 job 自己的运行时长，而不是把等待时长当成 job 时长。
- **Watchdog**：stalled、overdue、attention 提醒；自动观察，不是模型工具。它不替代宿主 completion。

## Completion

宿主 `tool-jobs` 监听事件并发送终态通知。owner 空闲时收到 `followup` 并开新一轮；owner 忙碌时收到 `inject`，在下一步消费。已被 read 或 live wait 收走的 notice 不会重复。

## 10 分钟边界

`kagari-watchdog` 对 job 通知间隔设置 10 分钟上限：

- 90 秒无输出 → stalled；
- 运行 10 分钟 → overdue；
- 10 分钟未被关注 → attention floor。

真正需要小时级观察时，不要放大这些值；使用显式 scheduled monitor（`monitor` policy / `schedule_*`）。有限长 job 可以用 bash 的 `expect` 声明预期时长。

## 相关文档

- [Watchdog](watchdog.md)
- [等待与定时](waiting-and-scheduling.md)
- [Agent Teams](teams.md)
- [架构](../architecture.md)
