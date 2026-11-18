# Subagent

Subagent 是 durable 的委派平面：child 是一个 Session 加一个 Agent，而不是一次短生命周期进程的返回值。

## 宿主 seam

`ctx.subagents` 提供 provider registry、activation、catalog 和 settlement 生命周期。kagari 使用这个 seam，不维护第二套 subagent registry。

两类 provider 共享同一个 child 对外契约：

| Provider  | 执行方式                                                            |
| --------- | ------------------------------------------------------------------- |
| native    | 宿主 spawn/fork，进程内 child Agent                                 |
| AgentPort | 外部 OMP / Codex / Claude 进程，桥接成真实的 child Agent 和 Session |

child Session log、inbox 语义、assistant/tool 事件、turn/step 边界、取消原因和 terminal fact 都是契约。AgentPort 只负责把外部产品适配到这套契约，不另造一套。

## 调度操作

| 操作            | 角色                                                   |
| --------------- | ------------------------------------------------------ |
| `spawn`         | 创建 child Session 并投递首条消息；可绑定 Team task    |
| `send_message`  | 按 durable id 给已有 child 发消息                      |
| `subagent_read` | 返回 terminal fact 和结束原文；可以阻塞等待 settlement |
| `interrupt`     | 取消当前 turn，可选择保留排队输入                      |
| `list`          | 枚举 child 和未收割的 settlement                       |

`spawn` 立即返回。Settlement notice 推给 parent；需要 child 自己结束原文的 parent 调用 `subagent_read`。wake ledger 负责在 parent 尚未物化时恢复投递。

## Team 任务绑定

开启 Agent Teams 后，Lead 可以给 `spawn` 传 `task_id`：

```text
spawn({ prompt, task_id })
```

绑定不是自动生命周期同步，而是一次受控的 handoff：

- 只有 Team Lead 能绑定；
- 任务必须 `pending`、`ready`、无 owner；
- kagari 校验成功后才创建 child，并将其 `reassign` 给 child；
- `complete` 仍要显式调用 `team_task_update`，settlement 不会自动完成任务。

Team task 的完成和 `subagent_read` 的 settlement 是两套状态；任务板更新不会唤醒 child，也不会结束读取。详细生命周期见 [Agent Teams](teams.md)。

## Role 与 dispatch

Role 提供 prompt 文本、model alias 和 channel。无 role 的 `spawn` 选择已配置的 model alias。backend 由配置决定，不是模型面参数：internal alias 走宿主 native provider，`agentport:<adapter>` alias 走外部 provider。

## 观察

- completion notice：宿主 settlement 路径，terminal fact；
- `watchdog:subagent`：parent turn 结束时 direct child 仍在 running，60 秒后发一条聚合提醒，要求调用阻塞的 `subagent_read`；
- `watchdog:progress`：长 child 的低频事实通知，最长 10 分钟一次；
- turn-end 提醒不会创建 scheduler。

Turn-end policy 按 parent idle epoch 工作：一个 idle 周期最多一次提醒；read、settlement 或 parent 开下一轮都会取消它。

## 外部产品

OMP、Codex、Claude 自己启动的后台任务不是 DSH job，也不会收到 DSH completion notice。需要长时间检查外部状态时，使用显式 scheduled monitor。

## 相关文档

- [Agent Teams](teams.md)
- [Watchdog](watchdog.md)
- [AgentPort README](../../packages/agentport/README.md)
- [架构](../architecture.md)
