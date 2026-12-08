# Subagent 回合结束提醒：turn-end watchdog

Status: implemented（2026-11-17）

## 背景

`kagari-heartbeat` 解决的是“child 长时间运行，parent 需要周期进展”的问题：首轮和后续间隔都封顶 10m。它不是“parent 回合结束但 child 还没结束”的提醒。

job 侧已经有独立的 watchdog / completion；subagent 侧需要一条平行机制：

> parent `turn/end` 后，如果直接子 agent 仍在 running，1 分钟没有 read，就提醒 parent 调 `subagent_read` 阻塞等待，而不是创建 scheduler。

## 结论

新增一个独立的 `kagari-subagent-watchdog` 插件，和 job watchdog / scheduler 平行：

- 不创建 `schedule_*` 任务；
- 不依赖 `kagari-job-watchdog` 的 job 观察窗口；
- 不把 `kagari-heartbeat` 改成 1 分钟轮询；subagent 的独立通知间隔不超过 10m；
- 只对 direct children，只在 parent idle 后触发；
- 一次 parent idle 期最多提醒一次；下一次 parent turn end 重新计算。

## 与现有机制的关系

| 机制                             | 触发                      | 目的                           | 交付方式                                    |
| -------------------------------- | ------------------------- | ------------------------------ | ------------------------------------------- |
| `subagent/end` / host settlement | child 终态                | 终态权威                       | followup / inject                           |
| `kagari-heartbeat`               | child 运行，最长 10m 间隔 | 长任务进展                     | followup / steer / inject                   |
| `kagari-watchdog:subagent`       | parent turn end + 60s     | 防止 parent 忘了还在跑的 child | followup / inject，内容要求 `subagent_read` |
| `schedule_create`                | 显式定期                  | 长外部观察/周期取证            | scheduled turn                              |

`subagent-watch` 不替代 completion，也不替代 heartbeat。heartbeat 可以继续低频报进展；watch 只负责 parent 回合结束后的“收尾提醒”。

## 状态机

每个 parent 维护：

```text
idle
  -> parent turn/end (agent/status idle)
runningChildren = direct children with phase running
  -> if empty: idle
  -> if any child already read since its turn started: idle
  -> else: armed(parentIdleEpoch, dueAt = now + 60s)

armed
  -> parent becomes running: idle (cancel; next turn end re-arms)
  -> child settles: recompute; if none remain, idle
  -> child read: recompute
  -> dueAt reached:
       deliver one notice
       -> reminded (same parentIdleEpoch)

reminded
  -> parent becomes running: idle
  -> child activity/read/settle: recompute
  -> no repeat in the same idle epoch
```

关键点：

- 以 **parent idle epoch** 为单位，不是以 child 为单位；多个 running children 合并成一条提醒。
- parent 再次进入 running 会取消旧 epoch；该轮结束才是新 epoch。
- 同一 idle epoch 最多一条 notice；不每分钟重复打扰。
- child 已经 `subagent_read` 读过的，不提醒；读过的定义沿用 `markRead` / `lastReadAt`。
- child 在 60s 内结束，只走 completion notice，不触发 watch。

## 触发与检测

### parent turn end

使用 host-observable 的 `agent/status`：

- `status === "idle"`：当前 driver 已排空，作为 parent 回合结束边界；
- `status === "running"`：取消当前 armed/reminded 状态，等待下一次 idle。

对 AgentPort child，BridgeAgent 的 status 语义已对齐 native；因此同一逻辑可用。

### running children

复用 `kagari-heartbeat` / `kagari-read` 的子日志 phase 判定：

- `turnPhase(events) === "running"`；
- child 已 settled、已 read、或没有当前 turn 的不计入。

### direct children

复用 `directChildren(ctx, parent.id, signal)`，与 `subagent_read` 的可见范围一致。不要跨代。

### read 抑制

- `subagent_read` 返回后 `markRead`；
- 若所有 running children 都有 `lastReadAt >= 当前 child turn start`，不提醒；
- read 后 child 又开新 turn，重新视为未读。

## Notice 内容

一次 notice 聚合当前 parent 下所有 running、未读 direct children：

```text
kagari subagent watch: parent turn ended 1m ago; N child session(s) still running.

- <child-id> <label> — running <elapsed>m, last activity <age>s ago
- ...

Call subagent_read({ subagent_ids: ["<id>", ...] }) to block until any child
settles (maximum 600000ms). This is a blocking read, not a poll. If it returns
with ids still running, end this turn only after deciding whether to keep
waiting; the next parent turn end re-arms this watch.
```

交付：

- parent idle：`followup`（开新一轮，模型看到 tool call 指令）；
- parent busy：不交付（下一轮结束时再判断）；
- 同一 idle epoch 不重复；不同 parent turn end 重新 arm。

是否使用 `steer`：不建议。该提醒的语义是“回合结束后去阻塞读”，不是打断当前 turn。

## 配置

```yaml
- id: kagari-watchdog
  name: ./plugins/watchdog/index.js
  config:
    graceMs: 60000 # parent turn end 后等待 1 分钟
    tickMs: 15000 # 定时扫描；保证约 1m，而不是固定 sleep
    maxReminders: 1 # 每个 parent idle epoch 的提醒上限
    wakeBudget: 2 # 超过后 inject，不无限 followup
    maxChildrenInNotice: 8
```

- `graceMs` 是语义延迟，不允许小于 1m；
- `tickMs` 只影响精度，不是每 child 定时器；
- `maxReminders` 默认 1；需要“持续催”的部署可调 2/3，但仍受 wake budget 限制。

## 边界

1. **parent 已 dispose / released**：`ctx.agents.get(parentId)` 不存在，通知没有接收者；记录后跳过。
2. **child 已 settle 但 parent 未读**：不归 watch；completion notice 负责。
3. **parent 正在 running**：不提醒；等该轮结束。
4. **child 已经 read 但仍在跑**：同一 idle epoch 不提醒；child 再开新 turn 才重新未读。
5. **多个 parent/child**：状态按 parent 聚合；不要每个 child 各发一条。
6. **重启**：状态不是 durable；host 重启后，如果 parent idle、child 仍 running，可从 child log phase 重新 arm。不要从 scheduler 模拟。
7. **AgentPort 外部 runtime 的后台任务**：不是 DSH child session 的 turn phase；watch 不负责，scheduler/外部 adapter 负责。

## 验收场景

- parent turn end + child running + 60s + no read：一条 notice，包含 child id 和 `subagent_read` 指令。
- parent turn end + child settles within 60s：无 watch notice，只有 completion。
- parent turn end + child read before 60s：无 notice。
- parent running：不提醒；再次 idle 后重新计时。
- 多个 child：一条聚合 notice，不刷屏。
- 同一 idle epoch：最多 `maxReminders` 条。
- notice 后 parent 调 `subagent_read` 阻塞；read 返回后不再重复。
- 超过 wake budget：降级为 inject，不无限开 turn。

## 实施顺序

1. 在 `kagari-watchdog` 中新增 `subagent` policy，复用 `lastReadAt`/`turnPhase`。
2. 在 kagari preset 挂载，默认 `graceMs=60000`。
3. 增加 notice 模板，明确 `subagent_read` 阻塞语义。
4. 补 fake clock 测试，覆盖上述验收场景。
5. 不改 `kagari-heartbeat` 的 10m 上限；两者职责不同。
6. 不创建 scheduler；不把 watch 状态写进 schedule。
