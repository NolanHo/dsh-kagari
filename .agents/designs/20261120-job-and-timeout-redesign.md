# 前景预算与后台作业：重新设计

状态：设计（2026-11-20），待批准。证据见 [前台超时预算调查](20261119-foreground-timeout-budget.md)。

## 1. 现状为什么不好

宿主这套「前景等待 → 到点转后台 → 完成通知」方向是对的（不杀工作、把长任务变成可观察的 job），但表面有三处结构问题：

1. **预算可以被调用方关掉。** `clampTimeout(requested, def, max) = min(requested ?? def, max)`，本 profile `def = 15s`、`max = 600s`。模型一给 `timeoutMs`，15s 默认立刻失效。历史上 461 次（5.1%）这么干，其中约 99% 是测试/构建/类型检查/一次性脚本——本该用后台。
2. **转后台是静默的形态变化，且兑现率低。** 12 次自动转后台里，3 次被收割、8 次被模型自己杀掉、1 次没人管；只有 3 次能看到后续通知。
3. **等待期间没有任何事件。** 15s–600s 全程静默，唯一说话的是 kagari 的 `job-watchdog`——那是补丁。模型于是自己发明第二套超时：217 次命令级 `timeout N … | tail`，其中 190 次管道吞掉 `[exit code: 124]`，只有 42 次用 `PIPESTATUS` 取回。

一句话：**安全阀能被关掉，后台是失败路径而不是首选路径，静默无法被观察。**

## 2. 目标

- G1 一套超时词汇：前景有固定预算，后台才是长跑的家，没有第三条路。
- G2 转后台必须是显式选择；仍然保留「到点转后台」作为不丢工作的兜底，但它应当是罕见路径。
- G3 每个 job 的事件序列有契约：至少一条 `settled`，最多各一条 `progress` / `silent` / `deadline` / `uncollected`。
- G4 静默可观察：没有输出增长超过阈值就发一条事实通知。
- G5 模型不需要发明 `timeout N | tail` 这类技巧，纪律里明确禁止。

非目标：改宿主核心（`tool-bash` 的转后台语义、`ctx.jobs` 的存储）；给每个 producer 加进度回调（那是宿主能力，见 P4）。

## 3. 机制

### 3.1 预算：前景 60 秒，不可抬高

| 参数                   | 位置                                          | 值           | 效果                                        |
| ---------------------- | --------------------------------------------- | ------------ | ------------------------------------------- |
| `timeoutMs`（默认）    | profile 的 `shellout.local` / `bash-local` 行 | 60000        | 未指定时等 60s                              |
| `maxTimeoutMs`（上限） | 同上                                          | 60000        | `clampTimeout` 退化为恒等：任何请求都是 60s |
| `promoteOnTimeout`     | `tool-bash` 行                                | true（默认） | 到点不杀，转 job                            |

默认等于上限，于是「按次抬高」在数学上不可能。这不是限制模型，是让模型**不需要记住**这个旋钮。

### 3.2 后台：显式入口

- `run_in_background: true` 是长跑的唯一入口；工具结果直接给 job id。
- 到点被转后台视为「调用方的失误」：纪律要求立刻 `job_output` 收割或 `job_kill`，不要放着。
- 禁止在命令里自己 `timeout N …`：它和预算打架，而且管道会吞掉退出码。需要 deadline 时用作业期望（见 3.4 的 `deadlineMs`），由 watchdog 报告。

### 3.3 事件契约

每个 job 的事件，按生命周期排序，每条最多一次：

| 事件          | 生产者           | 触发                                              | 载荷                                    |
| ------------- | ---------------- | ------------------------------------------------- | --------------------------------------- |
| 启动          | 宿主（工具结果） | 调用返回                                          | job id + 起始 offset                    |
| `progress`    | kagari watchdog  | 输出增长且距上次 ≥10 分钟                         | 增量字节数、最后一行、运行时长          |
| `silent`      | kagari watchdog  | 连续 `quietMs`（默认 3 分钟）无输出增长且仍在运行 | 静默时长、最后一行、建议动作            |
| `settled`     | 宿主 `tool-jobs` | 作业结束                                          | 输出、退出码（既有行为）                |
| `deadline`    | kagari watchdog  | 超过调用方声明的 `deadlineMs` 仍在运行            | 已运行时长、累计输出量、建议 `job_kill` |
| `uncollected` | kagari watchdog  | `settled` 后 `graceMs` 内无人读                   | job id、settledAt、提示读一次或丢弃     |

去重靠每个 job 的状态机：`running → quiet|active → settled → read`，只在状态跃迁时发通知；`progress` 是唯一的周期事件，且有间隔下限。

### 3.4 作业期望（替代命令级 `timeout`）

`bash` 的 `expect` 参数（kagari 已有 `job_bypass` 与 admission，可在纪律层约定）：`{ deadlineMs }` 或 `{ quietMs }`，随作业登记。watchdog 按它发 `deadline` / `silent`，而不是等宿主结束才说话。没写期望时用全局默认（`quietMs` 3 分钟、`deadlineMs` 无）。

### 3.5 等待原语收敛

- 阻塞读只有一个：宿主的 `job_output(wait: true)`（单次上限 60s，kagari 的 `job_wait` 负责把上限显式化）。
- **删除 `wait_for`**：18k 次调用历史里 0 次使用；它的三种用法（等文件、等命令、等进程）在作业模型里都能用 `run_in_background` + `settled` 表达。
- `node` / `python` 保留，但同样只走「前台 60s / 显式后台」这一条路。

## 4. 与现状的差异

| 项               | 现在                                       | 设计后                                |
| ---------------- | ------------------------------------------ | ------------------------------------- |
| 前景预算         | 默认 15s、上限 600s、可被 `timeoutMs` 绕过 | 恒为 60s                              |
| 转后台           | 静默兜底，兑现率 3/12                      | 仍是兜底，但有 `uncollected` 事件兜住 |
| 静默             | 靠 `job-watchdog` 的 quiet 分支，语义模糊  | `silent` 事件，一次、带建议           |
| 命令级 `timeout` | 模型自发的 217 次                          | 纪律禁止，改用期望                    |
| `wait_for`       | 存在、零使用                               | 删除                                  |
| 事件数量         | 宿主 1 条 `settled` + watchdog 无上限提醒  | 每条至多一次，有状态机                |

## 5. 分阶段落地

| 阶段 | 内容                                                                                                                                          | 依赖                     | 回退                |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------- |
| P0   | profile 里把 `timeoutMs` / `maxTimeoutMs` 都设为 60000                                                                                        | 无（改配置）             | 改回两行            |
| P1   | admission 拒绝 `timeoutMs > 60000`，回「改用 `run_in_background`」；discipline 加三条规则（长跑后台、禁用命令级 `timeout`、被转后台立刻收割） | 无（preset 行 + 提示词） | 关掉 admission 规则 |
| P2   | `job-watchdog` 重写为事件状态机（`progress` / `silent` / `deadline` / `uncollected`）                                                         | 无                       | 单行开关            |
| P3   | 删除 `wait_for` 与其测试                                                                                                                      | 无                       | revert              |
| P4   | 若宿主愿意：给 producer 加 `reportProgress`，把 `progress`/`silent` 从观察者轮询改成生产者推送                                                | 宿主                     | 保留 P2 作为兜底    |

P0+P1 是这一轮的主要收益，两处都不需要改代码逻辑。

## 6. 验收（可执行）

- 7 天窗口内，`timeoutMs > 60000` 的 bash 调用数为 **0**（admission 拒绝日志可数）。
- 被转后台的作业里，**≥95%** 在 5 分钟内被 `job_output` 或 `job_kill` 触及（会话日志可数）。
- 每个作业的 `silent` / `deadline` / `uncollected` 通知各 **≤1**（通知带 job id 与 kind，可数）。
- 工具面里不再有 `wait_for`（基线快照可查）。
- 抽 200 条含 `timeout ` 的 bash 调用，`timeout N … | tail` 形态为 **0**（纪律生效的文本证据）。

## 7. 未决

- `deadline` 默认值是否要开（不写期望就没有 deadline 事件），取决于 owner 对「无限长作业」的容忍度。
- P4 需要宿主配合；在此之前的 `progress` 是观察者轮询（每 10 分钟读一次 job 偏移），代价是一次读。
- 60s 是否合适：它决定「一次前台调用最多占一个回合的多久」。选 60s 是因为现有 profile 的默认就是 15s、而 `job_output` 的单次等待上限也是 60s，两者对齐后模型只需记一个数。
