# 子代理层换回原生，等待与收工借自 dsh-better-subagent

状态：待批准（2026-11-19）。基线 `08136fa`（`drop-skill-filter` 分支 tip）。
设计对照记录：[dsh-better-subagent 的 wait/guard 分析](../../.agents/designs/20261119-adopt-better-subagent-wait.md)（阶段 0 产出）。

## 判断与动机

kagari 自建的子代理工具层是 2,433 行（`spawn` 1,050 + `control` 382 + `read` 1,001），对应宿主原生 1,322 行。它换来的独家能力只有三条：

1. `subagent_read`：按需取子会话收尾原文；
2. 工单信封 + 两道闸门；
3. 派发时绑定 Team task。

其中 1 与宿主「结算 notice」这条唯一内容通道冲突（两份内容、两套去重规则），2 在真实使用中没有出现迹象，3 值得保留但不需要自定义工具来承担。同时 `omdsh-dev/dsh-better-dsh` 的 `packages/dsh-better-subagent` 用两个机制覆盖了同一块问题，且更统一：

- **`wait_subagent`**：只回状态行，内容交给 notice；
- **`child-exit-guard`**：接宿主 `agent/turn-stopping`，父会话还有 running 的直属子代理时用 `agent.steer()` 阻止收工。

本 spec 的目标是把它俩抽进来（Apache-2.0，保留署名），同时把 kagari 自建的委派面收缩回宿主原生。

## 目标

1. `wait_agent` 取代 `subagent_read`：**只回状态**，内容一律走结算 notice。
2. 回合守卫：父会话带着在途直属子代理时不能收工；**默认开启**（派发子代理是一次显式动作，收工前必须处理掉它）。
3. 取消工单信封（envelope + 两道闸门 + Web 视图），**保留 Team 任务板**；绑定改由「派发后 reassign」承担，不再由自定义工具原子完成。
4. 控制面换回宿主（`send_message` / `list_agents` / `interrupt_agent`），派发工具瘦身成一个只做 role 自动拼接的 `subagent`。
5. 删除 wake / watch / 心跳：父会话不会离线，守卫与结算 notice 已经覆盖同一件事。

## 非目标

- 不引入上游的 CLI adapter（Codex/Claude 走 AgentPort）、`client.js` / `panel.js` 设置页、`/better-subagent/api/*`、`dsh-better-ptc` 依赖。
- 不改宿主仓库 `/root/dsh-web/app`。
- 不删除 AgentPort。
- 不改 `maxDepth` 语义（宿主 1 / 组成 3 / 宪法「一层」三者对齐是独立决定，仍开着）。

## 分阶段

每个阶段独立可合并，前阶段不依赖后阶段。

### 阶段 0：署名与许可

把上游两个模块的算法搬进本仓，属 Apache-2.0 的二次分发义务：

- 新增 `.agents/designs/20261119-adopt-better-subagent-wait.md`，记录来源仓库、commit、文件、许可，以及我们改了哪些地方（超时下限、去掉 CLI/UI/ptc）。
- 仓库根 `NOTICE` 增一节，格式照现有 `packages/agentport` 那段。
- 搬进来的每个文件头部注明 `Derived from omdsh-dev/dsh-better-dsh packages/dsh-better-subagent/src/... (Apache-2.0)`。

验收：`node tools/check-docs.mjs` 通过；`NOTICE` 里 grep 得到上游仓库名与文件清单。

### 阶段 1：`wait_agent` 取代 `subagent_read`

新增 `packages/kagari/presets/kagari/plugins/agent-wait/index.js`，删除 `plugins/read/`。

| 项       | 契约                                                                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 参数     | `agent_id: string \| string[]`（必填，非空，去重保序；接受 `list_agents` 的名字或 durable id）、`timeout_ms?: integer`                                                    |
| 超时     | 默认 300,000；**下限 300,000，上限 3,600,000**；低于下限自动抬到下限。与上游差异：他们把下限设成 15 分钟，这里 5 分钟                                                     |
| 范围     | 只接受调用者的**直属**子代理；未知引用一次性全部报错                                                                                                                      |
| 并发     | 所有目标并发等待；任一**就绪**即返回，并把当时所有就绪目标一起返回                                                                                                        |
| 返回     | `{ timedOut: boolean, results: [{ id, ref, state, stopReason? }] }`，**不含任何子会话文本**                                                                               |
| 状态词表 | `done`（附 stopReason）/ `timed_out` / `aborted` / `not_started`（30s 启动宽限）/ `ended_earlier`（结算早于本次等待，notice 已交付）/ `unconfirmed`（durable 状态读不到） |

正确性（照上游的教训，不照抄其 hosting）：

- `subagent/end` 的 `runId` 必须与最近一次 `subagent/start` 的 `runId` 配对；不配对 → `not_started`/`ended_earlier`，绝不当成本轮完成。
- 折叠子会话日志判定「还有没有排队输入」：比较最后一条带 inserted 的 `agent/inbox/spliced` 与最后一条 `turn/end`；有排队输入 → 继续等。日志用 `ctx.sessionPersistence.open(id, "read")` 读（`plugins/read` 已经在用同一条 API，含 `inheritedEventCount`），不引入 `sessionQuery`，因此可留在 preset 内。
- 读不到日志 → `unconfirmed`，不谎报成功。

验收：

- 单测覆盖六种状态、数组去重保序、只有直属子代理可等、超时下限抬高、`unconfirmed` 分支。
- `node --test packages/kagari/tests/*.test.mjs` 全绿；`tools/tool-surface-expect.json` 里 `subagent_read` 被 `wait_agent` 取代（`--update` 后 diff 只应出现这两个工具的增删）。
- 提示源（`constitution` / `discipline` / 组成文件注释）里 `subagent_read` 全部改为 `wait_agent`，删除 peek / stall 的描述，更新等待上限数字。

回退：本阶段单提交，`git revert` 即恢复 `subagent_read`。

### 阶段 2：回合守卫（默认开）+ AgentPort 契约

新增 `packages/kagari/presets/kagari/plugins/turn-guard/index.js`：

- 监听宿主 `agent/turn-stopping`（宿主定义为串行监听器，阻塞结果经 `steer()` 强制再走一步）。
- 收集该 Agent 的**直属**子代理（`lib/subagents.js` 的 `directChildren`），筛选「仍在运行」：native 用 `ctx.agents.get(id)?.status === "running"`；**external（AgentPort）用 `lib/activity.js` 的 activity 判定**，因为外部子会话在轮与轮之间可能没有 live Agent 或状态常驻。
- 非空 → `agent.steer()` 一条 user-role 通知，点名每个 child 并指示用 `wait_agent` 等待或 `send_message` 纠正。
- 设置 `turnGuard.enabled`，**默认 true**；失败一律 fail-open（查询或注入抛错就放行）。
- **防死锁**：同一 turn 最多 steer 一次（按 `payload.turn` 记账）。第二次仍然有 running 子代理时放行收工，并在放行前记一条 warn——宁可漏拦一次，也不让一个卡死的外部子进程把父会话永久锁在 turn 里。拦截文案里明确给出出口：`interrupt_agent` 结束卡住的子代理，或 `wait_agent` 继续等。
- 与 `watchdog:subagent` 的关系：守卫开启后，那条 60 秒提醒停用（两者是同一件事的两种做法，不同时开）；守卫可整体关闭，关闭后恢复现状。

#### AgentPort 子会话必须与 native 同契约

守卫与 `wait_agent` 都不为外部子会话写分支——前提是 AgentPort 对外呈现的观测面与 native 一致。代码证据（`packages/agentport/src/`）：

| 观测面                                           | 现状                                                          | 证据                                                      |
| ------------------------------------------------ | ------------------------------------------------------------- | --------------------------------------------------------- |
| 是否出现在 `ctx.agents`、`status` 是否为 turn 级 | 是；`BridgeAgent` 实现 `AgentStatus`，turn 开始时置 `running` | `bridge-agent.ts` 的 `#status` 与 `#setStatus("running")` |
| 子会话日志是否有 `turn/start` / `turn/end`       | 有，且 `turn/end` 带 `reason`                                 | `bridge-agent.ts` 的 `session.append("turn/end", …)`      |
| 是否有 `agent/inbox/spliced`（判断排队输入用）   | 有；`AgentPortInbox` 按同一事件模型写入                       | `inbox.ts` 的 `session.append("agent/inbox/spliced", …)`  |

因此本阶段不写「external 分支」，而是**把这三条当契约守住**，并补两个运行时确认（见「需运行时确认」）：

- 外部进程**异常退出**时 `status` 是否回到 `idle`（否则守卫会一直认为它在跑，虽然有单次 steer 的防死锁兜底）。
- 子会话日志在结算时刻是否已 flush（等待工具在 `subagent/end` 之后折叠日志判断排队输入）。

任一条不成立，**改 AgentPort 而不是在工具里加特例**：它是本仓的包，让它对外呈现与 native child 相同的事实，是这两条工具能被无分支实现的基础。

验收：

- 单测：有 running 直属子代理 → 注入一条 notice 且不抛；无 → 不注入；注入抛错 → 放行并记 warn；`enabled: false` → 不注入。
- AgentPort 子会话的行为**必须在隔离实例实测**后再决定默认值（见「未验证」）。

回退：删设置行即回原状；或把 `turnGuard.enabled` 置 false。

### 阶段 3：取消工单，保留 Team 任务板

分工重新划线：

| 层         | 谁                      | 负责                                           |
| ---------- | ----------------------- | ---------------------------------------------- |
| 任务板     | 宿主 Agent Teams        | 有哪些活、owner、依赖、进度（durable，跨压缩） |
| 等待与收工 | `wait_agent` + 回合守卫 | 什么时候算这一轮结束                           |
| 工单       | —                       | **取消**：承诺与验收的机器可读信封             |

- 删除 `packages/kagari/presets/kagari/plugins/orders/`，以及 `packages/kagari/client.js` 里的工单视图分支与相关 locale key。
- `subagent` 工具去掉 `order` / `order_id` / `task` / `task_id` 参数（阶段 4 整体删除该插件，这里先删参数，避免提示词继续教它）。
- 提示源删掉工单段；`.agents/designs/20261118-work-order-contract.md` 与 `.specs/work-order/` 保留为历史记录，状态加一行「已撤销」。
- **Team 绑定不随之消失**，改为两步（见阶段 4 的绑定小节）。

验收：`node --test packages/kagari/tests/*.test.mjs` 全绿（删除订单相关测试，新增一条「任务板照常工作」的用例）；`tools/tool-surface-expect.json` 少三个 `order_*` 工具；`node tools/check-repo.mjs` 通过。

回退：本阶段单提交。

### 阶段 4：控制面换回原生，保留一个薄的派发工具

- **控制面不换原生**（2026-11-19 实测推翻原计划）：宿主的 `@deepseek-ai/dsh-tool-subagent-control` 除了 `send_message` / `interrupt_agent` / `list_agents`，还在 `src/wait-agent.ts` 里注册 **`wait_agent`**——与本阶段要保留的 `wait_agent` 撞名。因此保留 `kagari-control`（它另外还带着 settlement 账本与 `list_agents` 的未收割列）。
- **保留并瘦身 `kagari-spawn`**（本例中即「薄派发工具」）：名字仍是 `subagent`，只做三件事——按 `role` 读 persona 文件并把正文拼到 prompt 前面、把 role 的 provider/model/effort/cwd 落成启动参数、调用 `ctx.subagents.startActivation`。
- `plugins/spawn/` 里的工单与 Team 绑定（阶段 3 已删）、图片参数（保留：外部子会话仍在用）以外的部分不再扩张。
- 这一阶段因此缩小为「删工单 + 串起 Team 两步绑定」，控制面保持不变。

#### 为什么派发工具不能删

宿主 in-process provider 的 `capabilities` 只有 `agentOptions` / `agentPreset` / `outputSchema` / `depthLimit`——**没有 `systemPrompt` / `appendSystemPrompt` 槽**。所以 native 子会话拿不到 system 级 persona，只能进 user 消息；而「自动拼接」必须有代码在派发时刻做：让父会话 `read` 再粘贴会付两份 token（父读一次、工具参数再持久化一次），让子会话自己读要多一次工具调用。派发工具是唯一能**零 token、零额外工具调用**把 persona 送进去的位置。

（外部 AgentPort 子会话相反：它支持 `agentOptions.agentport.appendSystemPrompt`，persona 走 system 通道。两种后端由同一个工具分流，不用模型记住这件事。）

#### role 在薄派发工具下的承载

今天一个 role 打包了五样东西：persona 正文、渲染通道（`system` / `appendSystem` / `user`）、model alias → 后端/产品模型/effort 的解析、`cwd`、`preset` / `maxDepth`。逐项找新的承载：

| role 的组成           | 新承载                                                                           | 说明                                                                 |
| --------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| persona 正文          | 派发工具用 `readFileSync` 读 role 文件后**拼到 prompt 前面**                     | 文本不进模型上下文，也不进工具调用参数                               |
| 渲染通道              | native → user prompt；external → `agentOptions.agentport.appendSystemPrompt`     | 与今天的降级行为一致                                                 |
| model alias           | `discipline` 里的一张路由表 → 派发时传 `provider` / `model` / `reasoning_effort` | alias 从「代码解析」变成「模型照表填写」；填错会被宿主拒绝（不静默） |
| `cwd`                 | 原生工具的 `cwd` 参数（每调用可由模型传）                                        | lark 之类固定目录写进路由表                                          |
| `preset` / `maxDepth` | 取消 per-role 覆盖                                                               | 深度回到部署级 `maxDepth`                                            |

**role 的定义放在一个预置文件里**：`agent.cordis.yml` 的 roles 段（或独立的 `roles.yml`）保留现有形状的精简版——`source`（persona 路径）、`provider` / `model` / `reasoningEffort`、`cwd`。派发时只传 `role: "reviewer"`，其余由工具查表。

这样做的收益，逐条对应之前记账的四个后果：

| 之前的代价                                     | 现在                                                                              |
| ---------------------------------------------- | --------------------------------------------------------------------------------- |
| 父会话每派发读一次 persona（token 按次数累积） | **消失**：工具用 `readFileSync` 读，文本不进模型上下文                            |
| persona 被持久化进工具调用参数                 | **消失**：参数里只有 `role` 名                                                    |
| 通道降级                                       | 维持现状：native 只能进 user（provider 没有 system 槽），external 走 appendSystem |
| 能力边界仍是提示词层                           | 不变：没有 child preset 就没有组成级工具面收敛                                    |

#### Team 绑定在无自定义工具后怎么活

原生 `subagent` 没有 `task_id` 参数，所以「派发时原子绑定」不可能保留。两条原生路径可选，spec 采后者为默认、前者为备选：

| 方案                                 | 步骤                                                                                              | 适用                                             | 代价                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| **B. 父会话派发后 reassign（默认）** | `team_task_create` → `subagent`（返回 child 名）→ `team_task_update(reassign, owner: <child 名>)` | native 与 AgentPort 子会话都可用                 | 两步之间有「child 在跑、任务无 owner」的窗口；靠纪律文本要求紧接着做，并由守卫保证父不会先收工 |
| **C. 子会话自己 claim（备选）**      | 派发 prompt 写明「你负责 W-1」，child 调 `team_task_update(claim)`                                | 仅 native 子会话（外部子会话没有 DSH Team 工具） | child 忘 claim 时任务停在 pending，由 Lead 对账                                                |

纪律文本要写死的规则：**先建任务再派发**；派发返回后**立即** reassign（B）或在 prompt 里指定任务并说明由 child claim（C）；完成一律由 Lead 在收割后 `complete`。

验收：

- `tools/tool-surface-expect.json` 里的工具集合变成宿主原生四个 + 我们的 `wait_agent` + `wait_for` + `runner` / `admission` / `web_search` 等非委派工具。
- 一次 native 派发、一次 AgentPort 派发、一次 `wait_agent`、一次 `send_message` 的端到端冒烟（隔离实例）。
- role 自动拼接各验一次：native 派发断言子会话收到的 `prompt` 第一条文本块以该 role 的 persona 开头；AgentPort 派发断言 persona 出现在 `agentOptions.agentport.appendSystemPrompt` 而不是 prompt 里；两种情况都断言父会话的工具调用参数里**只有角色名**。
- Team 绑定端到端：`team_task_create` → `subagent` → `team_task_update(reassign)` → child 完成 → `wait_agent` 收割 → `team_task_update(complete)`；断言 reassign 之后任务的 owner 是 child 名。
- 提示词里不再出现 `spawn` / `list` / `interrupt` 作为工具名（`check-tool-surface` 的禁用词检查继续守住）。

回退：这一阶段影响面最大，单独分支、单独 PR；回退即恢复 `kagari-spawn` / `kagari-control` 两行组成。

### 阶段 5：删除 wake、watch 与心跳

先纠正一处事实：**宿主与 kagari 都没有「释放空闲会话」的代码**（agent / session / web 三处都搜不到 evict / idle-ttl / reap），空闲会话的 Agent 一直在。既然父会话不会离线，wake 也就没有要兜的场景。

决定（2026-11-19，所有者口径「父会话不会离线」）：**整层删除**，不留兼容分支。

删除范围：`plugins/wake/`、`plugins/heartbeat/`、`plugins/lib/wake-ledger.js`、`plugins/lib/watch.js`、`src/wake-supervisor.js`、宿主行 `kagari-wake` 与 `kagari-wake-supervisor`、`control` 里的 `recordPending` / `pendingSettlements` / watch 重开、`spawn` 的 watch 登记、提示源里的 heartbeat 条目、`list_agents` 的 `include: "pending"` 参数。

留存的观察手段只有两条，都是宿主提供的：settlement notice（内容）与 live Agent `status` / 子会话 durable 日志（状态，`wait_agent` 用）。job watchdog 保留——它观察的是后台 job，宿主不叙述那部分。

## 被否决的方案

- **上游 npm 包 + `pnpm patch` 改超时**：仍依赖对方，且 patch 脆。
- **整包 fork 成 workspace 包**：多背 128 KB 前端、CLI adapter 与 `dsh-better-ptc` 依赖，而我们只要两个模块。
- **保留 `subagent_read` 的原文通道**：与 notice 形成两份内容、两套去重；`unconfirmed` 这类诚实态也无处安放。
- **保留工单**：所有者判断没有使用迹象；且它要求的「声明即执行」本来就未实现（`acceptance.verify` 只校验非空字符串），留着既是负债也是误导。
- **为了原子绑定而保留自定义 `spawn`**：只剩一个参数（`task_id`）的理由，却要继续维护整条 provider/alias/preset 解析与 1,050 行工具；改用两步 reassign 的窗口由纪律与守卫覆盖，成本低一个量级。
- **用 wake 补投代替守卫**：补投是事后重发，守卫是事前不让收工；前者对 subagent 是错配。
- **保留 wake 与心跳作为「保险」**：所有者口径是父会话不会离线（代码里也确实没有释放路径），保险没有保费可赔；而且它与守卫重复同一件事，删掉比留着更容易判断。
- **把派发工具也删掉、全用原生 `subagent`**：角色 persona 就没有零成本的投放点——native provider 没有 system 槽，只剩「父读一遍再粘贴」（两份 token、并持久化进父日志）或「子会话自己读」（多一次工具调用）两条更差的路。

## 可写范围

```
.agents/designs/20261119-adopt-better-subagent-wait.md   （阶段 0 新增）
NOTICE
packages/kagari/presets/kagari/plugins/agent-wait/**      （阶段 1 新增）
packages/kagari/presets/kagari/plugins/read/**            （阶段 1 删除）
packages/kagari/presets/kagari/plugins/turn-guard/**      （阶段 2 新增）
packages/kagari/presets/kagari/plugins/{orders,control}/**        （阶段 3-4 删除）
packages/kagari/presets/kagari/plugins/spawn/**                   （阶段 4 重写为薄派发工具）
packages/kagari/presets/kagari/plugins/{constitution,discipline}/index.js
packages/kagari/presets/kagari/agent.cordis.yml
packages/kagari/client.js
packages/kagari/tests/**
packages/kagari/README.md
docs/mechanisms/**
tools/tool-surface-expect.json
```

## 需运行时确认（阶段 2）— 结果

三点用 AgentPort 自己的测试套件取证（`packages/agentport/test/`，`npx vitest run` → 16 files / 116 tests 全绿），不是隔离实例的端到端：

1. **状态是 turn 级，且卡住的轮次有上界**：`test/lifecycle.test.ts` 断言子会话在轮内 `agent.status === "running"`；`test/codex-lifecycle.test.ts` 的「fails the second turn on turn inactivity when turn/completed never arrives」证明外部进程静默时该轮仍以 terminal error 结束（`turnIdleTimeoutMs` 兜底），不会永久停在 `running`。**仍未验证**：进程崩溃（非静默）后 `status` 是否复位——测试里没有该场景；守卫的「同 turn 只推一次」已经把这条降级为「最多多推一条通知」。
2. **子会话日志有 `turn/end`**：`test/service.test.ts` 在事件流中断言 `turn/end`（含多条与顺序断言）。`agent/inbox/spliced` 由 `AgentPortInbox` 写入（`src/inbox.ts`）。**仍未验证**：`subagent/end` 之后立刻读是否已 flush；读不到时 `wait_agent` 落 `unconfirmed`，这是设计内的诚实失败。
3. **守卫的端到端场景（steer 一次 → 第二次放行 → `interrupt_agent` 解除）只有单测**（`packages/kagari/tests/turn-guard.test.mjs`），未在真实实例上跑。

## 失败怎么退回

分阶段单提交；阶段 2、3、4 各自可独立 `git revert`。阶段 4 风险最高，独立 PR，回退方式是恢复组成里的两行并还原两个插件目录。
