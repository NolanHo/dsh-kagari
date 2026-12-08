# Job 观察协议：watchdog、completion、scheduler alarm

Status: 设计（2026-11-17）

## 问题

当前 `kagari-job-watchdog` 同时承担了三种不同职责：

- 短时间异常检测：job 静默、超预期、长时间没人看；
- 长任务观察：希望定期知道 job 还在做什么；
- 终态交付：job 结束时通知 owner。

原默认 `quietMs: 5m`、`durationMs: 30m`、`attentionFloorMs: 4h` 把“短异常”和“长观察”混在了一起；现在 job/subagent 统一封顶 10m。结果是：

- 真正卡住的 job 可能 5 分钟后才被发现；
- 长时间静默被当成正常；
- 需要中途证据的任务只能靠扩大 job 观察窗口，而不是显式安排检查。

## 目标

把观察拆成三个明确角色：

1. **completion**：job 终态的唯一权威交付。
2. **watchdog**：短窗口异常检测，默认短、有限、不会无限唤醒。
3. **scheduler alarm**：显式声明的长观察，按间隔检查，并在任务结束后自行停止。

## 非目标

- 不用 scheduler 替代 job 的 completion notice。
- 不默认给每个 job 创建 scheduler；scheduler 是显式选择。
- 不把长驻服务（dev server、watcher）塞进 job registry。
- 不通过 `sleep`/轮询循环实现观察。

## 角色与边界

### 1. Completion notice（host `tool-jobs`）

- job settle 时由 host 发送。
- owner idle：`followup` 唤醒一轮。
- owner busy：`inject` 到下一步。
- 被 `job_kill`、`job_output(wait)` 已收集、或显式 waiter 收集的 settlement 不重复发。
- 这是终态权威；watchdog 和 scheduler 都不能替代它。

### 2. Watchdog（`kagari-job-watchdog`）

只回答“这个 job 是否异常/被遗忘”，不负责持续汇报进展。

默认策略：

| 项                      |   值 | 含义                                                  |
| ----------------------- | ---: | ----------------------------------------------------- |
| `quietMs`               |  90s | 无输出多久后发 stalled                                |
| `durationMs`            |  10m | 默认预期总运行时间；硬上限 10m                        |
| `attentionFloorMs`      |  10m | 即使持续有输出，多久没被读后提醒；job/subagent 硬上限 |
| `wakeBudget`            |    5 | 最多唤醒次数，之后只 inject                           |
| `minChars` / `minLines` | 关闭 | 内容阈值默认不打扰                                    |

行为：

- 每种异常每轮只在状态变化后重新 armed；
- 有输出会重置 stalled；`job_output` 读会重置 activity/attention；
- 同一个 job 不会因为“一直静默”每分钟重复发；
- 到 wake budget 后降级为 inject，不无限拉新 turn；
- job settle 后 policy 删除。

短时间 job（<90s）通常只会收到 completion，不会触发 watchdog。

### 3. Scheduler alarm（`schedule_create`）

用于“我需要每隔一段时间看一次”的长观察，而不是默认 job 行为。

适用：

- job 预计运行超过 watchdog 的 10m，但需要中途证据；
- 观察外部状态（远程训练、服务、部署）而不是 DSH job；
- 需要按时间点做判断/记录，而不是只在终态知道结果。

不适用：

- 只需要终态的有限 job：用 completion + `expect` 更便宜；
- 已知会持续输出且不需要干预的 job；
- 高频轮询（每分钟一次 scheduler 是一分钟一个完整 turn，成本要显式接受）。

建议模板：

```text
schedule_create:
  title: "watch <job-id>"
  timing: { kind: "every", every_seconds: 60 }   # or 300 for cheap checks
  target: { kind: "session", session_id: "<monitor-session>" }
  prompt: |
    Check job <job-id> with job_output.
    - If it is still running, record one short status line and stop.
    - If it is settled, report the terminal result,
      then delete this schedule with schedule_edit.
    Do not poll with sleep; this schedule is the alarm.
    Delete the schedule if the job no longer exists.
```

约束：

- scheduler 最小间隔是 60s；60s 适合短窗口观察，但成本高；
- 5m/10m 适合长时间训练/部署；
- 必须写停止条件；否则 job 结束后 schedule 会继续空转；
- 优先投递到 monitor session，避免污染 owner 主会话；
- 如果目标只是 terminal，不要建 schedule，让 completion 完成工作。

## 两种“每分钟”要区分

- **每分钟 watchdog 通知**：只在静默/异常状态变化时发，不是每分钟固定发；90s quiet 下通常最多一条 stalled，之后等输出或 attention floor。
- **每分钟 scheduler turn**：每分钟真正创建一个 agent turn，成本高；只用于需要每分钟取证的观察，不用于普通 job。

推荐默认：watchdog 短、completion 权威，scheduler 只在显式长观察时创建。

## 组合规则

### 有限长 job

```text
bash(run_in_background, expect: { duration: "10m", quiet: "5m" })
```

- completion 负责终态；
- `expect` 调整 watchdog 的预期，避免不必要的 overdue；
- 不需要 scheduler；
- 如果 10m 后仍无终态，watchdog 提醒一次；更长观察改用 monitor。

### 长观察 / 需要中途判断

```text
job 启动
schedule_create(every 60s/5m, monitor session)
  -> job_output
  -> running: 一行状态
  -> settled: 汇报 + schedule_edit(delete)
```

- completion 仍会到达 owner；
- scheduler 的 `job_output` 读会重置 watchdog 的 activity/attention，避免重复提醒；
- scheduler 自己必须删除，否则终态后空转；
- 如果 scheduler 运行在 monitor session，owner 只收到 completion 和必要汇报。

### 外部 runtime 的后台任务

- OMP/Codex/Claude 自己的后台任务不在 `ctx.jobs`，没有 DSH completion/watchdog；
- 只能用 scheduler 检查外部状态；
- 不能假装它们有 DSH job notify。

## 边界与风险

1. **owner 已释放**：completion 通过 `ctx.agents.get(owner)` 查找；owner 不在时通知丢失。AgentPort 的 idle release 目前不检查 owned jobs；如果要保证 job 唤醒，需要把 unsettled owned jobs 纳入 release 条件，或 settlement 时冷恢复。
2. **schedule 空转**：scheduler alarm 必须在终态或 job 消失时删除；建议在第一轮 prompt 就写清删除条件。
3. **重复通知**：completion 与 scheduler 都可能汇报终态；设计允许二者并存，但 scheduler 应只向 monitor session 输出，owner 以 completion 为准。
4. **成本**：每分钟 scheduler 是完整 turn；长任务优先 `expect`，需要证据才 alarm。
5. **重启**：schedule 持久化，但 jobs 是进程本地的；重启后 alarm 若找不到 job，应删除而不是一直报错。

## 验收场景

- 短 job（<90s）：只有 completion，不触发 watchdog。
- 静默 job：90s 后一条 stalled，读后/输出后重新 armed；不每分钟重复。
- 已知长 job：`expect.duration` 后只在超出预期时 overdue；不创建 schedule。
- 长观察：scheduler 每 60s/5m 检查；job settle 后 scheduler 删除。
- 超过 wake budget：通知降级为 inject，不无限 followup。
- owner 释放：行为明确记录（当前为通知丢弃；若要保活需单独实现）。
- AgentPort child：DSH job 走同一路径；外部 runtime 后台任务没有 DSH notify。

## 实施顺序

1. 先落 watchdog 默认值（90s / 10m / 10m，已改）。
2. 把 discipline 文案改为“长观察用 schedule，completion 负责终态”（已改）。
3. 为 scheduler alarm 提供模板/提示，不自动创建。
4. 若要自动化，再评估 `watchdog` 的 monitor policy 或 `watch` 工具；不要在 watchdog 里隐式创建 schedule。
5. 单独处理 owner 释放与未结算 job 的保活问题。
