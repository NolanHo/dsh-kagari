# 执行与 job

执行和 job 是两件事：

- **执行面**负责跑一个进程；
- **job** 负责长任务的生命周期和观察。

Job 不是“bash job”或“python job”。任何通过 `ctx.jobs` 注册的执行，都得到同一套 read、wait/match、kill 和 completion 行为。Team task 也不是 job：它是协作状态，不进入 jobs registry，也不会产生 job completion notice。

## 统一执行面

| 执行面                    | 角色                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `bash`（`kagari-bash`）   | 唯一命令与脚本入口：本地命令、内联 `language`+`code`（Python/Node 预装运行时）、单文件 `script`、远端 `host`/`tmux` |
| `job_spawn` + `job_input` | 可交互长进程与 PTY 终端（本机连接 runner 时默认分配 PTY，远端走 `sup` PTY，无 runner 时退回管道）                   |
| `shellout`                | out-of-process 宿主执行包（含 Rust `runner-rs` 守护与远端 `sup` transport）                                         |

本地前台短命令走 direct local 执行，不落 shim/state/spill；显式 `run_in_background: true`、超 60s promoted 或远端命令交给 runner / jobs registry。内联 `language: "python" | "node"` + `code` 会先写入 scratch 文件留痕并用预装科学计算与绘图运行时执行（探测优先级：`config.interpreters` > `KAGARI_PYTHON_BIN`/`KAGARI_NODE_BIN` > `$DSH_HOME/runtime/{python,node}` > 系统默认），可用 `packages/kagari/scripts/setup-runtime.sh --verify` 一键安装与验证；远端单脚本 `script` 由 transport 自动上传，多文件目录仍显式 `rsync`。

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
命令 / 脚本 / job_spawn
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
                        ├─ job_output ──> 增量读，或 wait / match 阻塞等待并原子推进游标
                        ├─ job_input  ──> 交互式写入文本或控制字节（PTY / stdin）
                        ├─ job_kill   ──> 请求取消
                        └─ watchdog   ──> silent (180s) / deadline (10m) / uncollected
```

### 可交互的 job（本地与远端 PTY）

`bash` 的 stdin 是**一次性**的：宿主 `ShellExecSpec` 只带一个 `stdin` 字符串，返回的进程句柄也没有可写流。`job_spawn` + `job_input` 补齐这一层，按可用性自动择优：

| 通道                    | 触发条件                                        | 终端                                                       | 跨重启                                                                       |
| ----------------------- | ----------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **本地 / 远端 PTY run** | 组成挂载了 shellout（本地 runner 或远端 `sup`） | 有：`start --pty`，Ctrl-C/Ctrl-D、行编辑、TUI/`ssh` 均可用 | **能**：supervisor 持有进程与 run 句柄，重启后经 `kagari-shell-adopt` 继续写 |
| 本地子进程管道          | 未挂载 shellout                                 | 无（管道），无回显与终端信号字符                           | 不能：随宿主进程一起退出                                                     |

输入走 `job_input`（支持普通文本、`\r`、`\u0003`/`\u0004` 等原始控制字节，以及 `eof: true`）；输出与条件等待统一走 `job_output`。

### 增量读与条件等待统一在 `job_output`

等条件不要用 shell 循环。`timeout 3600 bash -c 'while ! grep -q ready run.log; do sleep 10; done'` 这类写法里，**没有任何东西能看见生产者已经死了**，循环只会把自己的 deadline 睡满。`kagari-jobs` 把增量读与条件/结算等待统一在 `job_output` 上（原有独立 `job_wait` 已退役）：

```text
job_output({ job_id, match: "ready", timeout_ms: 120000 })
  ├─ 输出里出现 ready ──> 立刻返回命中片段并原子推进消费游标
  ├─ job 结算但没匹配 ──> 立刻返回结算态（fail-fast，不再空等）
  └─ 还在跑且超时     ──> 返回当前增量与运行态（job 继续跑，可再等一次）
```

`timeout_ms` 的窗口是 **1000–180000ms**（默认 120000），越界在调用前直接报错，不静默截断；遇到刷屏日志可传 `tail`（`1..2000` 行）仅保留本次未读增量的最后 N 行并同步推进游标。等待结束后，运行满 1 分钟的 job 会报告真实运行时长（`[job ran …]` / `[job running …]`），而不是把本次等待时长当成 job 时长。

`kagari-jobs` 在 preset 层统一提供 `job_output`、`job_list`、`job_kill`；`job_bypass` 服务于 kagari 的 admission。job record 是权威 handle，模型不需要第二套 registry。

## kagari 增加的部分

- **Admission**：执行前判定。forbidden 命令直接失败、不运行；held 命令注册一个 job，等待 `job_bypass` 或超时。
- **统一 `bash`**：合并命令执行、内联 Python/Node（预装科学计算运行时 + scratch 文件）、单脚本与远端 `host`/`tmux`。
- **统一 `kagari-jobs` + `job_spawn`**：`job_output` 兼具增量读与 `wait`/`match` 条件等待；`job_spawn` + `job_input` 提供本地/远端 PTY。
- **Watchdog**：监听 `tools/result`（声明 `inject: ["jobs", "agents", "tools"]`），自动为后台/promoted job 武装 silent/deadline 提醒，不替代宿主 completion。

## Completion

宿主 `tool-jobs` 监听事件并发送终态通知。owner 空闲时收到 `followup` 并开新一轮；owner 忙碌时收到 `inject`，在下一步消费。已被 read 或 live wait 收走的 notice 不会重复。

## 10 分钟边界

`kagari-watchdog` 对 job 通知间隔设置 10 分钟上限：

- 180 秒无输出 → `silent`；
- 运行 10 分钟 → `deadline`。

真正需要小时级观察时，不要放大这些值；使用显式 scheduled monitor（`schedule_*`）。

## 相关文档

- [Watchdog](watchdog.md)
- [等待与定时](waiting-and-scheduling.md)
- [Agent Teams](teams.md)
- [架构](../architecture.md)
