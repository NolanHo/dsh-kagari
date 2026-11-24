# kagari 调度器残余收口规格

- 状态: implemented (R1-R8; AgentPort #2 landed)
- 日期: 2026-10-20
- 当前基线: `5862708`（首轮修复 `045fbda` 之上，61/61 测试通过）
- 关联: [NolanHo/dsh-agentport#2](https://github.com/NolanHo/dsh-agentport/issues/2)（external child catalog / terminal fact）
- 范围: kagari 本地可闭环的残余项；AgentPort 跨包契约另见 issue #2
- 命名变更: 本文记录 2026-10 的实现，当时模型面工具名为 `spawn` / `list` / `interrupt`；
  三者已于 2026-11-19 改名为 `subagent` / `list_agents` / `interrupt_agent`
  （见 `.agents/designs/20261119-tool-vocabulary-alignment.md`）。正文保留当时的名字。

## 1. 目标

在不改变现有会话调度模型的前提下，关闭 roundtable 残余项：internal 路径的校验与竞态、external 子会话的诚实边界、角色内容路径的部署可配置性、包元数据，以及一条真实的 spawn→read→send→read 回归测试。external 子会话的完整 native catalog 不在本规格实现，依赖 AgentPort issue #2。

## 2. 术语

- **internal child**: native spawn provider 创建的子会话；有 DSH session log；`wait_agent`/`interrupt`/`list` 可见。
- **external child**: `agentport:<adapter>[:<harness>]` provider 创建的子会话；由 AgentPort registry 拥有；通过 catalog bridge 出现在 native child listing（`source: external`），并可用 `wait_agent` / `send_message` / `interrupt` / `list` 访问。
- **TerminalFact**: `{ sessionId, outcome, stopReason, output, failure?, turn?, usage?, wallClockMs? }`；`outcome === 'success'` 仅当 completed 且最终输出非空。
- **directed routing**: external child 由 composer/control bridge 路由回 AgentPort；`send_message` 可继续，`wait_agent` 读取结算状态，`interrupt` 中止当前回合。AgentPort 不注册模型工具。

## 3. 需求

### R1 external 边界（R8 后）

- `spawn` 的 output 增加 `external: boolean`；external role 的结果为 `true`。
- external child 由 AgentPort catalog bridge 合并进 native catalog：`source: external`、`label`、`terminal`、`status`。
- `wait_agent`、`interrupt`、`list` 使用该 catalog；不再返回 directed error。
- external `name` 映射为 AgentPort label；label 同时用于 catalog 显示与 read name。
- native child 行为不变。
- README 与工具描述保持“internal 与 external 都由 settlement notice 交付内容、由 wait_agent 交付状态”的同一表述。

**验收**: external spawn → `external:true`；read 返回 catalog terminal；interrupt 取消 external；list 包含 external 行与 label；native child 仍正常。

### R2 internal `appendSystem`

- role 的 `channel: appendSystem` 仅当 native spawn provider 的 `capabilities.appendSystemPrompt === true` 时允许。
- 在 spawn 执行期校验（加载期不知 host 能力），失败信息点名 role id 与 provider。
- 不允许静默降级到 `system` 或 `user`。

**验收**: provider 能力为 `{}` + `channel:appendSystem` → execute rejects；能力为 true → 正常；`system`/`user` 不受影响。

### R3 interrupt 语义

- idle child 返回 `interrupted:false`，不调用 cancel。
- cancel 抛错（检查后子会话结束）返回 `interrupted:false`。
- cancel 成功后，若 `child.status === 'idle'`，返回 `interrupted:false`；否则 `true`。
- 真正的原子保证依赖 host `Agent.cancel` 返回“是否取消了活跃 turn”；在 host 提供该返回值前，保留上述本地收窄，并在规格中记录该依赖。

**验收**: idle、cancel 抛错、cancel 后状态翻 idle 三个 fake 场景均返回 false；活跃 turn 返回 true。

### R4 child name

- internal child 优先走 `ctx.get('sessionTitle').rename(session, name)`，使用 host 的 normalization 与 supersede。
- title service 缺失时的 fallback：先按 host 的 `normalizeSessionTitle`（含 `maxTitleBytes`）归一化，再 append `session/title`；不得直接写原始 name。
- external child 的 `name` 在 issue #2 提供 label 契约前必须 fail loud 或明确拒绝；不得返回未持久化的 name。
- 无论哪条路径，只有真正持久化成功才在 output 中返回 `name`。

**验收**: service 存在 → 只走 rename；service 缺失 → 归一化后 append；external + name → rejects；超长/空白 name 被归一化或拒绝。

### R5 roles root

- 新增 `rolesRoot` 配置（绝对路径，或相对 preset root）；`loadRoles(raw, { root })` 用它解析相对 `source`。
- shipped `agent.cordis.yml` 使用 `rolesRoot: roles`（preset 相对），role `source` 写成 `<role>` 的目录源，正文随包在 `presets/kagari/roles/<role>/PERSONA.md`。
- root 缺失或 source 不可读时 fail loud，错误包含配置的 root。
- 角色正文随包：`presets/kagari/roles/` 是唯一 home；`nolanho-harness` 的同名文件只服务 codex / pi 侧，分叉是预期的。

**验收**: shipped roles 测试在**没有 sibling checkout** 时加载 9 个角色（8 个来自包内文件、`consult` 内联），并断言渲染出的 prompt 与包内文件逐字一致；root 缺失负例报错含 root；相对 source 不依赖 CWD。

### R6 包元数据

- `peerDependencies.dsh-agentport` 使用实际兼容范围，不再用 `*`。
- 仅使用 internal role 的 profile 允许不安装 AgentPort：`peerDependenciesMeta.dsh-agentport.optional = true`，external role 在 provider 缺失时仍 fail loud。
- `engines.dsh` 指向支持 `sessionTitle` 与 AgentPort provider 的最低 host 版本。
- `devDependencies` 使用 `workspace:*` 指向 `packages/agentport`；`pnpm-lock.yaml` 同步；`pnpm install --frozen-lockfile` 可通过。

**验收**: `pnpm install --frozen-lockfile` 成功；无 AgentPort 的 internal profile 可启动；external role 在缺 provider 时报错。

### R7 spawn→read→send→read 回归

新增端到端测试（真实 spawn/read 插件 + fake host）：

1. spawn a child (parent delivery)；
2. `wait_agent` 等到第一轮 end；
3. `send_message` 发第二轮；
4. 第二轮 end 前再次 read，必须继续等待，不能返回第一轮旧事实；
5. 第二轮 end 后 read 返回第二轮事实。

**验收**: 测试覆盖上述五步；旧实现（返回 stale settlement）在该测试下失败。

### R8 AgentPort 集成（已落地）

issue #2 已关闭。kagari 直接使用 catalog bridge，不再维护临时 external-id state 或 directed error：

- `wait_agent` 只读宿主生命周期与子会话 durable 日志判断状态；external `label` 作为 result 的 ref。
- `interrupt` 对 external catalog 行使用 bridge Agent 的 cancel（keepInbox）。
- `list` 包含 external 行；label 作为 name；不再隐藏 `mode: external`。
- external `name` 映射为 `agentOptions.agentport.label`，request label 与 agentOptions label 一致。
- external role 配置与部署烟雾仍按 profile 执行。

**验收**: AgentPort 24/24 测试通过；kagari 测例覆盖 external terminal read、external interrupt、external label、external list。

## 4. 测试矩阵

| 需求 | 测试                                                              |
| ---- | ----------------------------------------------------------------- |
| R1   | `tests/spawn.test.mjs`、`tests/read-tool.test.mjs`、list 插件测试 |
| R2   | `tests/spawn.test.mjs`                                            |
| R3   | `tests/spawn.test.mjs`                                            |
| R4   | `tests/spawn.test.mjs`、`tests/read-tool.test.mjs`                |
| R5   | `tests/preset.test.mjs`、`tests/spawn.test.mjs`                   |
| R6   | 安装烟雾（`pnpm install --frozen-lockfile`）                      |
| R7   | 新增 `tests/scheduler.e2e.test.mjs`                               |
| R8   | AgentPort issue #2 的测试 + kagari 集成测试                       |

全量门禁：`pnpm test`、`git diff --check`。

## 5. 非目标

- 在 kagari 内实现 external child 的 catalog/terminal fact；由 AgentPort 拥有。
- 让 external child 成为 native-continuable，或为它创建 DSH session log。
- 修改 native spawn/fork 的生命周期与性能。
- 发布/发包；本仓库是 private local bundle。
- 把 `Agent.cancel` 改成原子 API；这是 host 契约，R3 只记录依赖。

## 6. 发布顺序

1. R1–R7 本地提交；internal-only 部署可重启验证。
2. AgentPort issue #2 合入并发布 provider 契约。
3. R8 集成 + external role 部署；再做一次真实烟雾。
4. 删除 directed error 分支与临时 external-id state。

## 7. 未决问题与建议

- **fallback 归一化来源**: 优先 import host 的 `normalizeSessionTitle`；若插件无法稳定解析 host 包，则在 `lib/name.js` 保留最小 trim + UTF-8 截断并注明与 host 的差异。建议前者。
- **external name**: 在 issue #2 落地前拒绝；落地后映射到 AgentPort label。
- **R3 原子性**: 建议 DSH host 的 `Agent.cancel` 返回 boolean；在此之前接受“检查后状态”的窄窗口。
- **R6 peer 范围**: 由 AgentPort 的实际版本决定；不要写 `*`。
