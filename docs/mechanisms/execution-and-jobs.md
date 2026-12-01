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

前台本地命令走 direct local 执行，不落 shim/state/spill；后台显式 `run_in_background` 才走 runner。script 的本地 inline code 写在 DSH home 的 scratch 目录，远端单脚本由 transport 自动上传；`background: true` 会把进程交给 jobs registry。

### 前台与后台只差「谁在等」

`bash` 的进程用 `onExpiry: "none"` 启动：**没有到期即杀的 deadline**，`timeoutMs: 60000` 只是元数据。前台和后台的区别不是进程形态，而是调用方等不等：

```text
bash 调用
  ├─ ctx.shell.resolve({ onExpiry: "none", timeoutMs: 60_000 })
  ├─ ctx.jobs.start(...)                    ← 进程还没起，job 已经存在
  ├─ run_in_background: true ──> 立刻返回 job id，进程在后台跑
  └─ 前台 ──> jobs.wait(jobId, 60_000)
               ├─ 60 秒内结束 ──> 返回完整结果，job 从 registry 移除
               └─ 还在跑      ──> kind: "promoted" + 同一个 jobId + 已有输出
```

因此 **promoted 不杀进程，也不新建 job**：进程从头到尾都在同一个 job 下，「promoted」只表示「调用方停止等待，并且知道了 id」。模型忘了写 `run_in_background` 的代价是白等最多 60 秒，不是丢工作。真正会杀进程的只有两种情况：调用被 abort，或有人 `job_kill`。

前台预算写死 60 秒、不提供参数抬高，是刻意的：留一个 `timeoutMs` 参数，模型就会写 `900000`，而实际永远 60 秒。

## Job 生命周期

```text
命令 / 脚本
     │
     ├─[admission 判定]── forbidden ──> 直接失败，进程永不启动
     │                ├── held ──────> 注册 job（无进程）
     │                │                  ├─ job_bypass ──> 放行后执行
     │                │                  └─ TTL 到期   ──> 静默过期（结算保持 awaited，不发通知）
     │                └── pass
     │
     └──> ctx.jobs.start ──> job id（权威句柄）
              │
              ├─ 前台：jobs.wait(60s) ──> 结束 ──> 结果，job 移除
              │                       └─ 未结束 ──> promoted（同一个 job）
              │
              └─ 后台：立刻返回 id ──> 进程继续
                        │
                        ├─ 宿主 completion notice（结算的唯一来源）
                        │
                        ├─ job_output ──> 读增量输出 / wait 阻塞读
                        ├─ job_kill   ──> 请求取消
                        └─ watchdog   ──> stalled / overdue / progress / uncollected
```

### 可交互的 job

`bash` 与 `script` 的 stdin 是**一次性**的：宿主 `ShellExecSpec` 只带一个 `stdin` 字符串，返回的进程句柄也没有可写流。Codex 的 `write_stdin` 和 omp 的 `ps send` 都建立在「句柄可写」之上，所以我们缺这一层。

`job_spawn` 补这一层，两条通道按可用性择优：

| 通道            | 触发条件                                   | 终端                                                   | 跨重启                                                                       |
| --------------- | ------------------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| **sup PTY run** | 组成里挂了 shellout（`ctx.shelloutHosts`） | 有：`start --pty`，Ctrl-C/Ctrl-D、行编辑、`ssh` 都能用 | **能**：supervisor 在目标机上，run 名就是句柄，下一个会话 `job_input` 照样写 |
| 本地子进程      | 没挂 shellout                              | 无（管道），没有回显与信号字符                         | 不能：随宿主进程一起死                                                       |

输入走 `job_input`：本地写 `handle.stdin`，sup 走 `supWrite`（pty 的 `close` 变成 Ctrl-D 字节而不是关流）。输出两边都还是 `job_output`，因为 sup 的 reader 与 host job 的 reader 是同一套偏移语义。

收养因此也覆盖交互式：`kagari-shell-adopt` 把仍在跑的 run 收成 job，并把 `job → run` 的映射记进插件共用的 pty-runs 模块，`job_input` 才能在重启后继续往同一个终端写字。

等条件不要用 shell 循环。`timeout 3600 bash -c 'while ! grep -q ready run.log; do sleep 10; done'` 这类写法里，**没有任何东西能看见生产者已经死了**，循环只会把自己的 deadline 睡满——一小时的回合花在一个早已为假的事实上。`job_wait` 等的是 job 自己的结算事件，所以那个条件不成立时它立刻返回：

```text
job_wait({ job_id, match: "ready", timeout_ms: 120000 })
  ├─ 输出里出现 ready ──> state: "matched"（马上）
  ├─ job 结算但没匹配 ──> state: "settled"（马上，这才是 fail-fast）
  └─ 还在跑且超时     ──> state: "timeout"（job 继续跑，可再等一次）
```

`timeout_ms` 的窗口是 **1000–180000ms**（默认 120000）。越界不再被静默压到边界，而是直接报错并点名越了哪条线——压值会让调用方以为自己等了五分钟，实际只等了三分钟。想等更久就再调一次 `job_wait`：job 一直在跑，等待只是会合。

`job_output`、`job_list`、`job_kill` 属于宿主 job 工具；`job_bypass` 是 kagari 唯一自带的 job 工具，因为它服务于自己的 admission。job record 是权威 handle，模型不需要第二套 registry。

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
