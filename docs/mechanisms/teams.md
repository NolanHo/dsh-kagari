# Agent Teams

Agent Teams 是 DSH 的协作平面：一棵 subagent 树围绕同一块 durable 任务板协调 owner、依赖和进度。kagari 不重写 Team service，也不把任务板当成第二个 scheduler；它只负责把 Team 的任务语义接到自己的 `spawn` / `subagent_read` / `send_message` / `interrupt` / `list` 工具面。

## 为什么需要 kagari adapter

DSH 的 Team policy 假设调用方使用标准 subagent 工具：

```text
subagent / subagent_fork / list_agents / wait_agent / interrupt_agent
```

kagari 的调度面不是这一组：

```text
spawn / send_message / subagent_read / interrupt / list
```

如果直接启用 Team，模型会同时收到两套不匹配的指令。kagari preset 因此注册一个 scoped `team:policy`，在根 Session 开启 Team 时覆盖通用 Team policy；文本使用 kagari 的真实工具面，并说明任务板和结算的关系。

Team service、任务表 schema 和 Web 任务板仍然由 DSH 提供；kagari 只增加绑定和协议。

## 分层

| 层                  | 负责                                                          | 不负责                         |
| ------------------- | ------------------------------------------------------------- | ------------------------------ |
| Team service        | durable task board、owner、依赖、revision、UI projection      | 创建 child、投递消息、读取结算 |
| kagari scheduler    | `spawn`、工具调用、child Session、settlement、`subagent_read` | 任务板的 owner 和依赖规则      |
| kagari Team adapter | `spawn({ task_id })` 校验与绑定、scoped policy                | 重写 Team schema 或自动完成    |

Team mode 按根 Session 保存，整棵 kagari 子树继承。关闭 Team 会隐藏任务工具和 Team policy，但保留任务、child 和 Session。

## 任务生命周期

```text
team_task_create
      ↓
Lead: spawn({ task_id })
      ↓
kagari: 校验 Team enabled / task ready / 无 owner / 调用者是 Lead
      ↓
创建 child
      ↓
team_task_update(reassign → child)
      ↓
child 执行
      ↓
Lead 或 child: team_task_update(complete)
      ↓
Lead: subagent_read 收割 child 的原文
```

### 创建和绑定

Lead 先用 `team_task_create` 建任务，记录：

- `subject` / `description`；
- `blocked_by` 依赖；
- `write_scopes` 预期修改范围。

然后调用：

```text
spawn({ prompt, task_id })
```

`task_id` 是可选参数。绑定必须满足：

- Agent Teams 已对根 Session 启用；
- 任务存在、`pending`、`ready`，且没有 owner；
- 调用者是 Team Lead；嵌套 child 不能把任务 reassign 给另一个成员。

校验失败时 **不会创建 child**。校验通过后，kagari 创建 child，再把任务 `reassign` 给该 child；任务从 `pending` 进入 `in_progress`，返回 revision 和 status。

如果 child 已经创建但 assignment 失败，`spawn` 会报错并带上 child id。不要静默重跑 `spawn`：先检查 child 和任务，再决定修复绑定还是直接收割。

### 执行和完成

任务拥有者执行工作。完成必须显式：

```text
team_task_get(task_id)
team_task_update({
  task_id,
  expected_revision,
  action: "complete"
})
```

`team_task_update` 使用 compare-and-set；revision 过期会返回 `TEAM_TASK_STALE_REVISION`，重新读取后再改。

成功用 `complete`；需要退回任务板用 `release`（仅 in_progress）或 `reopen`（仅 completed）。Team 没有 `failed` 状态；失败语义由结果和后续任务动作表达。

### 结果收割

Team task 的 `complete` 不是 kagari settlement：

- 它不会唤醒 owner；
- 不会结束 `subagent_read` / `wait_for`；
- 不会产生 inbox 消息。

所以完成顺序是：

```text
subagent_read(child)
  → 得到 terminal fact 和 child 原文
  → team_task_update(complete)
```

不要反过来把任务完成当成“child 已经结束”的证据。外部 AgentPort child 也不一定拥有 DSH Team 工具；完成通常由 Lead 在收割后执行，native child 只有在确实加载 Team 工具时才自己完成。

## 并发和 workspace

Team 的 `write_scopes` 是 advisory，不是文件锁。kagari 允许 child 使用不同 `cwd`、worktree 或 AgentPort 远端环境；此时 Team 的“成员共享同一个工作目录”假设不成立，任务 ownership 不能用来保证文件不冲突。

需要文件隔离时，仍然使用 kagari 的 cwd/worktree/远端执行策略，并让任务依赖和 write scope 只表达计划，不表达锁。

## 与 Worklog 的分工

- Team task board：实时协作视图，记录 owner、依赖、状态和 revision。
- `worklog.md`：append-only 的长期审计，记录决定、数据、产物和理由。
- KAGARI settlement：执行结果的事实，保存 child 自己的原文和 terminal reason。

三者不能互相替代。任务完成不代表 worklog 已写；worklog 已写也不代表任务板已更新。

## 失败和恢复

| 情况                         | 行为                                                       |
| ---------------------------- | ---------------------------------------------------------- |
| Team 未启用                  | `spawn({ task_id })` 失败，不创建 child                    |
| 任务未 ready / 有依赖        | 失败，不创建 child；等依赖完成后重试                       |
| 任务已有 owner               | 失败，不抢占                                               |
| 非 Lead 绑定                 | 失败，不创建 child                                         |
| child 已创建但 reassign 失败 | 错误带 child id；检查 child 和 task，不重复 spawn          |
| child 失败                   | 任务没有 failed 状态；用 `release` / `reopen` 或新任务表达 |
| Team task 更新完成           | 只改任务板；仍要 `subagent_read` 收割结果                  |

## 相关文档

- [Subagent](subagents.md)
- [等待与定时](waiting-and-scheduling.md)
- [上下文与压缩](context-and-compaction.md)
- [Watchdog](watchdog.md)
- [架构](../architecture.md)
