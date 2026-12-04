# Subagent

Subagent 是 durable 的委派平面：child 是一个 Session 加一个 Agent，而不是一次短生命周期进程的返回值。委派支持按 `root (L0) → coordinator (L1) → worker (L2)` 多层级展开，受宿主 `maxDepth` 约束；每个会话的宪法与调度纪律由运行时是否具有父会话及 `subagent` 工具自动裁剪。

## 一次派发的完整交互

```text
parent                              child（Session + Agent，durable）
  │
  ├─ subagent({...}) ─────────────────> 激活：native spawn/fork，或 AgentPort 外部进程
  │     └─ 返回 { childId, name, backend, provider, model, ... }
  │        （返回值必须是 lossless JSON：缺席的字段要省略，不能写 undefined）
  │
  ├─ catalog 追加一行 ────────────────> parent 的 subagent/catalog 事件（id · label · mode）
  │
  │                                  ┌─ 干活：llm-wait / llm-stream / tool:<name>
  │                                  └─ 结束：completed / errored / aborted / evicted
  │
  ├─ <──────────── settlement notice ── 唯一通道，带 child 的收尾原文，只到一次
  │     └─ parent 忙：inject 到下一步；parent 空闲：followup 开新一轮
  │
  ├─ wait_agent([id...]) ────────────> 只回状态（10s–10m），不回原文；已在跑就等到下个终态
  ├─ list_agents({ agent }) ─────────> 只读增量进度：阶段、耗时、文本/思考/工具增量、近期工具、输出尾片
  ├─ send_message(id, text) ─────────> 追加输入；child in-turn 则下一步消费
  ├─ interrupt_agent(id) ────────────> manager 级信号（外部 child 也收得到）
  └─ list_agents / descendants ──────> 名册：状态、实时阶段、名字、label、最近活动
```

三个面读的是同一份直属子会话清单，也必须给同一个答案：

```text
                    childStatus(ctx, child)        ← lib/subagents.js，唯一判定
                              │
        ┌─────────────────────┼─────────────────────┐
        │                     │                     │
   turn-guard           list_agents            wait_agent
  （回合收不了工）      （名册状态列）        （要不要继续等）
```

判定规则：**有常驻 Agent 时以它为准**（catalog 的 `activity` 只说明 Session 存在，不说明这一轮开着）；外部 child 轮次之间没有常驻 Agent，才回退到 catalog 的 `activity`；native 行没有常驻 Agent 就是 inactive。

回合守卫只覆盖 subagent，不覆盖 job：job 的对应物是 watchdog 的 `uncollected` / `silent` / `deadline` 提醒，因为 job 的结算由宿主 completion notice 负责，不依赖 parent 停在 turn 里。

## 宿主 seam

`ctx.subagents` 提供 provider registry、activation、catalog 和 settlement 生命周期。kagari 使用这个 seam，不维护第二套 subagent registry。

两类 provider 共享同一个 child 对外契约：

| Provider  | 执行方式                                                            |
| --------- | ------------------------------------------------------------------- |
| native    | 宿主 spawn/fork，进程内 child Agent                                 |
| AgentPort | 外部 OMP / Codex / Claude 进程，桥接成真实的 child Agent 和 Session |

child Session log、inbox 语义、assistant/tool 事件、三阶段进度接口（`liveProgress()`）、turn/step 边界、取消原因和 terminal fact 都是契约。AgentPort 把外部产品事件流映射到同一套契约，不另造一套。

## 调度操作与增量巡检

工具清单与一句话职责在 [包的 README](../../packages/kagari/README.md)；本节讲背后的机制。

- `subagent` 立即返回。Settlement notice 推给 parent，带着 child 的收尾原文；要阻塞到某个 child 结束，parent 调用 `wait_agent`（合法窗口 `10000..600000ms`，默认 `300000ms`），只回状态不回原文。
- 运行中的子代理统一由 `packages/kagari/src/plugins/lib/child-progress.ts` 跟踪三阶段（`llm-wait` / `llm-stream` / `tool:<name>`），并为每对 `(parentId, childId)` 维护检查水位：父会话调 `list_agents({ agent })` 时直接看到相比上次检查新增了多少文本、思考、工具调用及最新输出尾片，同时重置 10 分钟提醒时钟。
- `kagari-turn-guard` 会在注入的提醒中附带每个在途子代理的实时阶段与阶段耗时，便于父会话区分「深度思考中」与「工具长跑中」。

## Team 任务绑定

绑定是**一次调用**：`subagent({ prompt, task_id })`。工具在建子会话之前校验任务（必须是 ready 且无 owner），建完立刻 `reassign` 给新子会话，并在结果里带回 `taskId` 与 `taskRevision`。

```text
subagent({ prompt, task_id }) ──> 校验 ready/unowned ──> 建 child ──> reassign ──> { childId, taskId, taskRevision }
```

- 阻塞或已被占用的任务**直接拒绝**，不会先起一个无主的 child；
- 绑定失败（例如 revision 被别人改过）不丢 child：结果里给 `childId` + `taskBindError`，Lead 用当前 revision 重试一次即可；
- 完成也只要一次调用：`team_task_update({ action: "complete", expected_revision: taskRevision })`——revision 来自 spawn 结果（或压缩后用一次 `team_task_list` 重新取）；
- 外部 AgentPort 子会话没有 DSH Team 工具，绑定与完成都由 Lead 代做；
- Team task 的完成与 `wait_agent` 观察到的 settlement 仍是两套状态；任务板更新不会唤醒 child，也不会结束等待。详细生命周期见 [Agent Teams](teams.md)。

## 外部子会话的 GUI 入口

AgentPort 子会话在父会话的 catalog 里是 `mode: "external"`，宿主列表对它禁用点击（`aria-disabled`、`tabIndex=-1`）。但它的 Session 是**真实落盘**的——bridge 把每一轮都追加进去（`turn/start`、`user/message`、`assistant/attempt`、tool call），所以历史可读。

`packages/kagari/src/client/index.tsx` 因而补了一个入口：捕获阶段的点击装饰器，当被点的禁用行 `aria-label` 命中某个 `mode: "external"` 的 catalog 行时，直接 `uiWorkspace.openSession(childId)` 打开那个子会话。不存在的行、非子会话的行一律放行给宿主，行为不变。

## Role 与 dispatch

Role 只提供 persona 文本、channel 与派发默认值（`cwd`、`preset`、`maxDepth`）——**它不钉 provider/model**。「谁回答」由调用点决定：`subagent` 的 `provider` / `model` 参数，缺省时落到组成里的默认路由（`defaultProvider` / `defaultModel` / `defaultReasoningEffort`），未配默认路由时自动继承父会话当前 provider/model。`agentport:` 前缀表示外部子会话。

- **不写 `provider` 时由模型决定路由**：原生模型 id 直接落原生路由，即使默认配置把家族指到 AgentPort 也不跟。
- **显式写了外部 `provider` 又配原生模型**在启动前直接拒掉，不静默换模型。
- persona 正文来自 `presets/kagari/roles/<role>/PERSONA.md`（无 frontmatter）；`consult` 是唯一内联 `prompt:` 的 role；部署侧可通过 profile 的 `- id: kagari` 覆盖 `spawn.roles`、`spawn.modelRoutes`、`persona.appendPrefix` 等字段，无需修改包内 `agent.cordis.yml`。

## 观察与收工

- completion notice：宿主 settlement 路径，terminal fact，也是子会话原文的唯一通道；
- **回合守卫**（`kagari-turn-guard`，preset 行）：接宿主 `agent/turn-stopping`——父会话还有直属子代理在跑时，先做短宽限等待（默认 `graceMs: 10000`），宽限期内子代理结算或父会话收到新消息就直接继续、零多余 `steer`；若父会话本轮已在 `wait_agent` 超时过或所有在途子代理均超过 `longRunningMs`（10 分钟）则直接放行交由宿主 settlement notice 异步唤醒；否则注入一条带子代理名称、ID、实时阶段与已运行时长的 `steer` 通知（每 turn 至多一次，查询失败 fail-open）；
- **三阶段监护**（`watchdog:stalled`）：`llm-wait` / `tool:<name>` 10 分钟周期提醒父代理巡检（不强杀）；仅 `llm-stream` 冻结 3 分钟触发合作式取消。

## 外部产品

OMP、Codex、Claude 自己启动的后台任务不是 DSH job，也不会收到 DSH completion notice。需要长时间检查外部状态时，使用显式 scheduled monitor。

## 相关文档

- [Agent Teams](teams.md)
- [Watchdog](watchdog.md)
- [AgentPort README](../../packages/agentport/README.md)
- [架构](../architecture.md)
