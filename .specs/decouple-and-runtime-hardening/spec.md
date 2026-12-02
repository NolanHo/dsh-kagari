# 去除 nolanho-harness 依赖、通用技能瘦身内化与 Job / Subagent / 协作逻辑加固

状态：已吸收 owner 决策，待确认开工（2026-12-02）。基线仓库：`/root/code/dsh-kagari`（HEAD `6960480`）。

## 1. 目标与动机

**做什么**：分两条互不冲突的轨道收口 `dsh-kagari` 当前最影响可用性与可靠性的两类问题：

1. **轨道 A（去除 `nolanho-harness` 依赖 + 通用技能瘦身内化）**：
   - 将 4 个通用技能（`delivery`、`code-search`、`git-workflow`、`search-sop`）**去冗余、去过时工具词、去私有路径、合并碎片文件**后迁入 `packages/kagari/presets/kagari/skills/`，整体体积从 ~106 KB（25 文件）压缩至 **≤ 28 KB（≤ 9 文件）**；
   - 强绑定本机环境的 `secrets` 不迁入包内；宪法层 `Workflow routing` 改为通过 `ctx.skills.snapshot()` 动态过滤可选外部技能（如 `secrets`）；
   - 彻底移除运行时、单测（`constitution.test.mjs`）与文档对兄弟仓库 `nolanho-harness` checkout 的依赖。
2. **轨道 B（重构 `kagari-turn-guard` + 修复 Job / Subagent / 协作逻辑缺陷）**：
   - **保留并重做 `kagari-turn-guard`**：引入“短宽限期等待（grace wait） + 已 `wait_agent` 超时/长任务智能放行 + 去矛盾带状态事实的 steer”，既防提前假结束，又不再白烧额外回合；
   - 修复 `kagari-bash` 10s 心跳打废 `silent` watchdog、`wait_agent` 与 `send_message("parent")` 死锁及 500ms 全量读盘和多目标早退、`kagari-interactive` UTF-8 字节偏移错位与全局单例污染、`shell-adopt` 串行轮询、`bash expect` 幽灵参数、Subagent 按名寻址断裂、Team Lead 预检缺失、外部子代理交互契约错配、以及死代码和文案漂移。

**为什么**：

- **悬空依赖与技能腐化**：宪法路由表和 `kagari-discipline` 仍指向 `nolanho-harness` 里的技能，单测直接读取兄弟目录 `config/runtimes.json`；且外置技能不仅体积膨胀（4 个技能 106 KB、25 个碎片文件，模型加载成本高），还残留早已退役的 `subagent_read`、`wait_for`、`secretary` 等过时词汇，与宪法/纪律大面积复读。
- **`turn-guard` 值得留，但现实现适得其反**：保留 `turn-guard` 能防止模型派完子代理就甩手交差导致 Web 误发完成通知、Goal round 空转、`headless`/`sdk` 提前退出杀掉子代理；但现状是“文案精神分裂（一边拦一边劝结束）+ 不看上下文一刀切拦 + 差几秒就完也要多烧一次 LLM 推理”。
- **底层运行机制存在真实 Bug**：`bash` 无条件 10s `progress` 刷新把 `job-watchdog` 静默检测彻底打废；`wait_agent` 不听父 inbox 导致父子 `QUESTION:` 死锁；`interactive` 用 UTF-16 字符数当字节偏移遇到中文即错位。

**不做的代价**：

- `dsh-kagari` 永远耦合 `nolanho-harness` 兄弟目录，且模型每轮承受冗余/过时技能上下文；
- 后台作业卡死无人发现、父子协作死锁、`turn-guard` 持续制造无效回合、交互式中文终端错位。

## 2. 现状快照（2026-12-02，基线 `6960480`）

| 项                            | 现状与缺陷                                                                                                                                                                                                                                                                                                      | 证据位置                                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 随包技能与外置技能            | 随包仅 `dev-sop`、`skill-search`；外置 `delivery`（27 KB / 3 文件）、`code-search`（8.4 KB / 2 文件）、`git-workflow`（55.4 KB / 10 文件）、`search-sop`（15.3 KB / 10 文件）合计 106 KB / 25 文件，含 `subagent_read`/`wait_for`/`secretary`、本机历史统计废话、私有 `~/.config/nolanho/` 与 `/root/docs` 路径 | `packages/kagari/presets/kagari/skills/`；`/root/code/nolanho-harness/skills/{delivery,code-search,git-workflow,search-sop}` |
| 宪法路由表与测试              | 静态硬写 9 行；`constitution.test.mjs` 通过 `findSibling("nolanho-harness")` 读 `config/runtimes.json`                                                                                                                                                                                                          | `plugins/constitution/index.js:541-557`；`tests/constitution.test.mjs:373-406`                                               |
| `turn-guard`                  | 仅检查 `running.length > 0` 即强行 `steer`，文案第 57 行禁止结束、第 61/64 行又教唆结束；不感知 `wait_agent` 超时、不短等临近结算的子代理、通知不带子代理 `name`/已运行时长                                                                                                                                     | `plugins/turn-guard/index.js:53-109`                                                                                         |
| `bash` 心跳 vs `silent`       | `bash` 每 10 秒无条件 `job.updateProgress(...)`；`job-watchdog` 收到 `progress` 就重置 `lastActivityAt` 和 `announced.silent = false`，导致 `silent` 永远不触发                                                                                                                                                 | `plugins/bash/index.js:263-266`；`plugins/job-watchdog/index.js:471-478`                                                     |
| `bash expect` & `job_wait`    | `bash` 无 `expect` 参数且 `additionalProperties: false`，但 `discipline` 与 `job-watchdog` 留着大段 `expect` 死代码（且文案写 `90s` 与代码 `180s` 漂移）；`job_wait` 不触发 watchdog 注意力重置                                                                                                                 | `plugins/bash/index.js:140-160`；`plugins/discipline/index.js:128`；`plugins/job-watchdog/index.js:346-418,508`              |
| `interactive` & `shell-adopt` | `handles`、`runCache`、`lib/pty-runs.js` 为模块级全局 `Map`；`refreshRun` 用 UTF-16 `previous.length` 作字节 `offset`；`runCache` 无上限不清理；`shell-adopt` 串行读 `stdout`/`stderr` 最坏卡 30s                                                                                                               | `plugins/interactive/index.js:39,118-184`；`plugins/lib/pty-runs.js:12`；`plugins/shell-adopt/index.js:190-200`              |
| `wait_agent` 三重缺陷         | ① 不监听父 `agent/inbox/spliced`（与 `send_message("parent")` 死锁）；② 每 500ms 全量 `open + read(0)` 读盘；③ `decide()` 遇到首个 ready 即 `return true`；④ 静默将 `< 300s` 拉高至 `300s`                                                                                                                      | `plugins/agent-wait/index.js:34,109-195,224-232,450-471`                                                                     |
| Subagent 寻址与协作           | `spawn` 不传 `name` 给 `startActivation`；`interrupt_agent` 与 `send_message` 不支持按 `name` 寻址；`spawn({ task_id })` 未预检 Lead；外部子代理被喂 `send_message` 指引；`wait_agent` 失败行未提示残留 `in_progress` Team task；`lib/scan-index.js` 为死文件                                                   | `plugins/spawn/index.js:560-579,652-672,776`；`plugins/control/index.js:199-212`；`plugins/lib/scan-index.js`                |

现有门禁基线：

- `pnpm test`、`just check`、`node tools/check-repo.mjs`（7 gates）
- `constitution.test.mjs`：`PERSISTENCE_SHA256` 不得变动，字节预算 `<= 21504`
- `skills.test.mjs`：随包技能正文不得含 `nolanho-harness`、`~/.dsh`、`/root/`、`/home/`、`/data/`，且指向的 `### <section>` 必须在宪法中存在。

## 3. 目标与非目标

**目标**：

1. 4 个通用技能（`delivery`、`code-search`、`git-workflow`、`search-sop`）瘦身优化后随 `dsh-kagari` 分发（总体积 ≤ 28 KB，各入口 `SKILL.md` 均 ≤ 4.5 KB），零过时工具词、零兄弟仓库引用、零本机硬编码路径。
2. `dsh-kagari` 的运行时、单测、文档和门禁脚本彻底脱离 `nolanho-harness` checkout；可选本机技能（如 `secrets`）通过 `ctx.skills.snapshot()` 动态路由。
3. `kagari-turn-guard` 升级为“宽限短等 + 上下文感知放行 + 带状态事实的清晰 steer”，彻底消灭“一边拦一边劝退”的矛盾和无意义 LLM 往返。
4. 修复 Job、Subagent 与协作链路的全部已定位 Bug 与文案漂移，通过 `just check` 全套门禁。

**非目标（本轮刻意不做）**：

- **保留你本机个人部署配置**：假定以 owner 本人使用为主且本机存在 `/root/docs` 与 `/root/code`，本轮**不动** `agent.cordis.yml` 中的 `magpie` / `gpt-6.1-sol` / `modelRoutes` / `lark` / `researcher.cwd` / `roundtable` 路径，以及 `dsh-better-goal` / `dsh-better-compact` 伴生配置；`secrets` 技能留在 `~/.dsh/skills/secrets` 不迁入包内。
- **不修改 `deepseek-harness` 宿主仓与生产运行实例**（不触碰 port 3080）。
- **不重写 `job_spawn` 到 `ctx.terminals`**，保持工具名集合不变。
- **不更改 `## Persistence and budget` 正文**，保持 `PERSISTENCE_SHA256` 原值不变。

## 4. 方案设计

### 4.1 轨道 A：通用技能瘦身迁入 + 去 `nolanho-harness` 依赖

#### A1. 4 个通用技能的瘦身重构标准

所有迁入 `packages/kagari/presets/kagari/skills/` 的技能遵守四条统一瘦身原则：

- **不与宪法/纪律复读**：宪法 `Carriers` / `Review gate` / `Editing and artifacts` / `Shell and processes` 和 `discipline` 已写过的原则一律只留指针或删掉，技能只保留**可操作的方法、命令形状、踩坑点与结构模板**；
- **消灭碎片小文件**：不再把 20 行内容拆成单独文件，避免模型多烧 3–4 轮 `read`；
- **对齐当前工具词汇**：仅使用当前真实工具名（`subagent`、`wait_agent`、`send_message`、`interrupt_agent`、`list_agents`、`bash`、`script`、`job_output`、`job_wait`、`job_kill`、`read`、`edit`、`apply_patch`、`glob`、`grep`、`web_search`、`web_fetch`、`team_task_*`）；
- **单向跨引用 + 可移植**：skill 之间不互相指路（路由归宪法），不含 `nolanho-harness`、`~/.dsh`、`/root/`、`/home/`、`/data/`、私有账号或私有知识库名。

各技能具体瘦身目标：

| 技能               | 迁入结构                                                                                                           | 体积上限                             | 砍掉什么                                                                                                                                                                        | 保留并打磨什么                                                                                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`delivery`**     | `SKILL.md` + `spec.md` + `consult.md`（3 文件）                                                                    | 总计 ≤ 9.5 KB（`SKILL.md` ≤ 4.5 KB） | 删与宪法 `Carriers`/`Review gate`/`Delegation` 的复读；删 `subagent_read`/`wait_for`/`secretary`；删 `consult.md` 冗长仪轨（10 字段记录表、复杂预注册/计票叙事）                | 6 字段 brief + 3 视图 + 4 类验收 + 执行者报告结构 + 波次/单 spec 执行循环 + 专家会诊 vs 广度审议核心协议与反证原则                                                                                                                                                                                            |
| **`code-search`**  | `SKILL.md`（单文件）                                                                                               | ≤ 3.8 KB                             | 删“526,185 次 bash 分布 / 321 万条管道统计”叙事、过时的 `wait_for`/`python`/`timeoutMs` 表、与宪法/纪律重复的管道上限和 shell 禁令、无用 `openai.yaml`                          | 选型矩阵（`grep`/`glob`/`LSP`/`ast-grep`/`git log -S/-G`）、3 条硬规则（AST 父子归属、空结果复核、引用≠安全）、`rg` vs 内置 `glob` 忽略规则差异、`ast-grep` 踩坑与安全改写（`-r` 预览 → `-U` 应用）                                                                                                           |
| **`git-workflow`** | `SKILL.md` + `commit-worktree.md` + `pr-review.md` + `exposure-and-tier.md`（4 文件，原 10 文件 55 KB → 砍掉 75%） | 总计 ≤ 14 KB（`SKILL.md` ≤ 2.5 KB）  | 删 `~/.config/nolanho/repo-profiles/`、私有 Kanon/SKILL 专段、冗长 20 字段 profile YAML 仪式、拆得过细的 `gh-pr-edit.md` 与重复的 `review-logic.md`/`requesting-review.md` 叙事 | 6 条红线（禁伪造提交身份、仓库规范优先、敏感零提交等）；原子提交与 worktree 隔离；自动化先行 + Spec/Standards 双轴（指向宪法 `### Review gate`）+ 4 级 severity 量化判据与 4 态 verdict；通用 3×3 `process × exposure` 判据、fail-closed 默认值、敏感信息扫描（可配 `DSH_EXPOSURE_DENYLIST`）与 `gh api` 兜底 |
| **`search-sop`**   | `SKILL.md`（单文件，原 10 文件 15.3 KB → 合并去碎片）                                                              | ≤ 4.2 KB                             | 删 5 个 20 行碎片 `scenarios/*.md`、`evals/README.md` 和硬绑定“本机已配 keys / 强制依赖 `deep-research`”的假设                                                                  | 紧凑路由表（`web_search` backend 选择 `brave`/`bocha`/`zhihu`/`academic`、一手文档优先、`web_fetch` 读全文；若运行时装有 `agent-reach`/`ctx7` 时的条件路由）+ 5 类场景紧凑矩阵（fact-check / tech-research / competitive / platform-scan / batch）+ 停/续与交叉验证判据                                       |

同时在 `packages/kagari/tests/skills.test.mjs` 增加体积门禁与工具词汇门禁（断言 5 个随包技能全部存在、`SKILL.md` 在各自上限内、不含 `subagent_read`/`wait_for`/`secretary`、不含任何 `nolanho-harness` 或绝对宿主路径）。

#### A2. 宪法 `Workflow routing` 动态按运行时技能表过滤

- `packages/kagari/presets/kagari/plugins/constitution/index.js` 将路由表拆成结构化声明：
  - **随包固定行**（始终渲染）：`dev-sop`、`code-search`、`search-sop`、`delivery`、`delivery` (consult)、`git-workflow`、`the runtime's memory skill`、`skill-search`；
  - **可选外部行**（按运行时存在性过滤）：`secrets`（以及未来新增的可选本机技能）。
- `constitutionText({ availableSkills } = {})` 纯函数按 `availableSkills` 过滤可选行；`apply(ctx)` 在 `systemPrompt.section.text` 回调中通过 `ctx.get?.("skills")?.snapshot?.()`（fail-open 为空集）动态读取已注册技能名集合传入。
- `tests/constitution.test.mjs` 彻底删除 `findSibling("nolanho-harness")` 与读取 `config/runtimes.json` 的逻辑，改为断言：
  1. 默认 `constitutionText()` 路由出的每个具体 skill 名都真实存在于 `presets/kagari/skills/<name>/SKILL.md`；
  2. 传入 `availableSkills: new Set(["secrets"])` 时 `secrets` 行出现，未传入时不出现；
  3. 包含全部可选行时的总字节数仍 `<= 21504`，且 `PERSISTENCE_SHA256` 严格不变。

---

### 4.2 轨道 B：`kagari-turn-guard` 重构 + Job / Subagent / 协作逻辑修复

#### B1. 重构 `kagari-turn-guard`（保留但彻底做对）

**核心设计原则**：`turn-guard` 的定位是**“防止模型带着刚派出去的在途子代理提前假结束”**，而不是“粗暴锁死会话”或“白烧额外回合”。

四项具体改进（全部落在 `plugins/turn-guard/index.js` 与 `lib/turn-wait-state.js` 共享轻量状态）：

1. **短宽限期静默等待（Grace Wait，默认 `graceMs: 10_000`，可配置，`0` 关闭）**：
   - 在 `agent/turn-stopping` 检测到 `running.length > 0` 且不满足自动放行条件时，**不要立刻 `steer`**；
   - 先在可取消的 `payload.signal` 下等待最多 `graceMs`（监听 `subagent/end` 与父会话 `agent/inbox/spliced`）：
     - 若宽限期内任意子代理结算或有消息到达父会话 next-step inbox，直接返回不发 guard 通知——DSH `agent-loop` 会在 `turn-stopping` 结束后立即消费 inbox 进入下一步，**零多余 steer、零多余 LLM 往返**！
     - 若宽限期内所有子代理均已变为非 running，直接放行结束 turn；
     - 仅当宽限期满仍有在途子代理且父 inbox 仍无新消息时，才发 `steer` 拦截。
2. **上下文感知智能放行（Smart Bypass）**：
   - **已显式等待超时放行**：在 `wait_agent`（`agent-wait/index.js`）里记录 `lastTimedOutWait`（按 `agentId` + `turn` 或时间戳）；如果父会话**本轮已经调用过 `wait_agent` 并收到 `timedOut: true`**，说明模型已经尽责阻塞等待过、确认是长任务，此时结束 turn 等待宿主 `delivery: "parent"` 异步唤醒是合法预期行为，`turn-guard` **直接放行不打扰**。
   - **长运行子代理放行**：若所有在途子代理的已运行时长均超过 `longRunningMs`（默认 `600_000`，即 10 分钟，说明它们已经跨入异步长任务区间），且本轮未新启动子代理，直接放行交由宿主 settlement notice 异步唤醒。
   - **保留单次兜底上限防死锁**：同一 `turn` 仍至多 `steer` 一次（防止卡死子代理无限锁死父会话），但**不在提示词里主动教唆模型“再结束一次就能绕过”**。
3. **带状态事实、彻底去矛盾的 Steer 通知**：
   - 删除原第 61 行 `"End the turn: ..."` 和第 64 行 `"Ending the turn again ... is allowed"` 这两句与拦截动作自相矛盾的话；
   - 每行在途子代理展示 `name`（优先 readable name，回退 `id`）、`label`、以及**已运行时长**（如 `- reviewer (id: xxx) · running 42s`）；
   - 明确给出三种清晰动作，不自相矛盾：
     - 有不依赖子代理的独立工作 → 继续推进；
     - 下一步依赖子代理结果 → 调 `wait_agent` 等待（传入在途子代理列表）；
     - 子代理已卡死或无用 → 调 `interrupt_agent` 中止。
4. **生命周期清理与防泄漏**：
   - `nudged` 和 `waitTimedOut` Map 在 `agent/status` 离开 `running` 或 teardown 时及时清理，避免长期运行内存增长。

#### B2. Job：`bash` 心跳 vs `silent` watchdog 修复 + 清除 `expect` 死路径 + `job_wait` 注意力打通

- **`job-watchdog/index.js`**：
  - 删除 `event.type === "progress"` 对 `policy.lastActivityAt = Date.now()` 和 `policy.announced.silent = false` 的重置；静默判定只认真实 `output` 事件与模型/人工关注动作。
  - `tools/post-execute` 将 `exec.name === "job_wait"`（结果非错且带 `jobId`）纳入注意力重置（`onRead`），避免刚 `job_wait` 看完又立刻被 watchdog 报警。
  - 删除 `bash expect` 死路径（`applyExpectResult`、`applyHeldExpect`、`appendExpectNote`、`parseDuration`/`resolveDuration`/`resolveQuiet`），精简 `onBashResult` 为仅负责 arm 与 promoted 清 backlog。
- **`discipline/index.js` & 文档**：
  - 删除 `bash expect` 说明，修正静默默认值为代码真实的 `180s`（3m）与 `600s`（10m）；同步更新中文注释与 `docs/mechanisms/execution-and-jobs.md`、`watchdog.md`。

#### B3. Job：`kagari-interactive` 字节偏移与实例隔离 + `kagari-shell-adopt` 并行读

- **`lib/pty-runs.js`**：
  - 从模块级全局 `Map` 改为 `WeakMap<object, Map<string, { runId: string, host?: string }>>`（以 `ctx.jobs` 为 key），并在 `ctx.effect` teardown 时只清理当前挂载创建的条目。
- **`interactive/index.js`**：
  - 将 `handles`、`runCache` 移入 `apply(ctx)` 闭包内（实例隔离）；
  - `runCache` 单独维护真实字节偏移 `byteOffset`（来自 `reply.nextOffset` 或 `Buffer.byteLength`）+ `TextDecoder({ stream: true })`，彻底修复 UTF-8 多字节字符（中文）偏移错位；
  - 对 `runCache` 增加 `RING_BYTES` 头部裁剪（记录 `baseCharOffset`，丢失前置输出时返回 `lossy: true`），并在 `waitForRun` 结束/`cancel` 后清理条目防泄漏。
- **`shell-adopt/index.js`**：
  - 将循环中 `stdout` / `stderr` 的串行 `await hosts.readRun(...)` 改为 `Promise.all([...])` 并行读取，最坏轮询延迟减半（30s → 15s）。

#### B4. Subagent：重构 `wait_agent`（父 inbox 唤醒解死锁 + 事件驱动去 500ms 读盘 + 全量就绪返回 + 取消静默提底）

- **`agent-wait/index.js`**：
  1. **监听父会话 next-step inbox 打破死锁**：订阅 `agent/inbox/spliced`（`agent.id === caller.id && target === "next-step"` 且 `inserted.length > 0`），命中后立刻唤醒 `wait_agent` 并返回 `{ timedOut: false, inboxArrived: true, results }`（同时评估一次当前已达终态的目标）；render 明确告知模型有新消息/通知到达 inbox（可能是子代理的 `QUESTION:`/`CONFLICT:`、结算通知或用户插话），下一步将立即送达。
  2. **修复多目标早退**：`decide()` 遍历完**全部** `targets` 收集所有已就绪目标后再返回 `outcomes.size > 0`。
  3. **事件驱动取代 500ms 全量读盘**：由 `subagent/start`、`subagent/end`、`agent/status`、`agent/inbox/spliced` 驱动唤醒；兜底检查周期放宽至 `5_000ms`；对常驻且 `status === "running"` 的本地 `ctx.agents.get(id)` 直接内存短路返回 `running`，绝不打开磁盘日志。
  4. **取消静默拉高下限**：`MIN_TIMEOUT_MS = 10_000`（10s）、`DEFAULT_TIMEOUT_MS = 300_000`（5m）、`MAX_TIMEOUT_MS = 600_000`（10m）；越界显式抛错（与 `job_wait` 一致）。
  5. **通知 `turn-guard` 超时事实**：当 `wait_agent` 返回 `timedOut: true` 时记录到共享轻量状态，供 `kagari-turn-guard` 本轮智能放行。

#### B5. Subagent & 协作：寻址统一、Team 预检与失败提示、External 契约区分、死代码与文案清理

- **统一寻址**：在 `lib/subagents.js` 提取 `resolveChildRef(ctx, caller, ref, entries, signal)`（匹配 `id` → `ctx.subagents.resolveName` → 唯一 `name`/`label`）；`spawn/index.js` 透传合规 `name` 给 `startActivation`；`interrupt_agent`、`send_message`（保留 `"parent"`）、`wait_agent` 全部接入 `resolveChildRef`。
- **Team Lead 预检与异常提示**：`spawn/index.js` 在 `args.task_id !== undefined` 且创建子代理前校验调用者为 root/Lead（`parent.session?.header?.parentSession === undefined`），拒绝非 Lead 建孤儿 child；`agent-wait/index.js` 在 child 终态为 `error`/`aborted` 时，若查到该 child 名下仍有 `in_progress` Team task，在状态行追加 `[Team task <id> still in_progress — release or retry]`。
- **External vs Internal 交互契约区分**：`discipline/index.js` 与 `lib/brief.js` 明确区分：内部子代理用 `send_message("parent", ...)` 报 `QUESTION:`/`CONFLICT:`；外部 AgentPort 子代理（无 DSH `send_message` 工具）遇歧义/冲突时直接停下在当前轮返回 `QUESTION:`/`CONFLICT:`，由 Lead 收到结算通知后用 `send_message` 续跑。
- **死代码与文案漂移清理**：删除无引用的 `plugins/lib/scan-index.js` 及 README 残留引用；修正 `spawn/index.js` 过时的“手动 reassign / role provider 不可覆盖”文案；修正 `discipline/index.js:328` 与 `kagari-team-compaction` 矛盾句；清理 `cordis.patch.yml` 头部陈旧 wake 注释和 `docs/mechanisms/watchdog.md` 已删 policy 表格；刷新 `tools/tool-surface-expect.json`。

## 5. 交付物与写入范围

| ID     | 交付物                                                                                                                                           | 依赖   | 写入范围                                                                                                                                                                                                                                                                                                 | 核心验收                                                                                                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1** | 4 个通用技能瘦身重构并随包迁入（`delivery`、`code-search`、`git-workflow`、`search-sop`）                                                        | 无     | `packages/kagari/presets/kagari/skills/{delivery,code-search,git-workflow,search-sop}/**`、`packages/kagari/tests/skills.test.mjs`                                                                                                                                                                       | 4 个技能总计 ≤ 28 KB、文件数 ≤ 9；各 `SKILL.md` 在上限内；不含 `subagent_read`/`wait_for`/`secretary`/`nolanho-harness`/绝对宿主路径；`skills.test.mjs` 全绿                                               |
| **D2** | 宪法动态路由表 + 彻底移除 `nolanho-harness` 测试与文档依赖                                                                                       | D1     | `plugins/constitution/index.js`、`tests/constitution.test.mjs`、`packages/kagari/README.md`、`packages/kagari/SPEC.md`、`presets/kagari/roles/README.md`、`docs/mechanisms/collaboration.md`                                                                                                             | 代码/文档（除 `NOTICE`）零 `nolanho-harness` 引用；`constitution.test.mjs` 删掉 `findSibling("nolanho-harness")` 并覆盖动态 `secrets` 路由；`PERSISTENCE_SHA256` 与 21504 字节预算通过                     |
| **D3** | 修复 `bash` 心跳打废 `silent` watchdog + `job_wait` 注意力 + 删 `bash expect` 死路径                                                             | 无     | `plugins/job-watchdog/index.js`、`plugins/discipline/index.js`、`tests/job-watchdog.test.mjs`、`tests/discipline.test.mjs`、`docs/mechanisms/execution-and-jobs.md`、`docs/mechanisms/watchdog.md`                                                                                                       | 持续 `progress` 但无 `output` 满 `quietMs` 时 `silent` 必触发一次；`job_wait` 后重置静默计时；无 `expect` 死代码与 `90s` 漂移                                                                              |
| **D4** | 修复 `interactive` UTF-8 字节偏移与实例隔离 + `shell-adopt` 并行读双流                                                                           | 无     | `plugins/interactive/index.js`、`plugins/lib/pty-runs.js`、`plugins/shell-adopt/index.js`、`tests/interactive.test.mjs`、`tests/shell-adopt.test.mjs`                                                                                                                                                    | 中文多字节增量读取无错位、双实例互不清空、`runCache` 有界裁剪与清理、`shell-adopt` 并行读取双流                                                                                                            |
| **D5** | 重构 `wait_agent`（父 inbox 唤醒解死锁 + 事件驱动去 500ms 读盘 + 全量就绪返回 + 越界报错）                                                       | 无     | `plugins/agent-wait/index.js`、`plugins/lib/turn-wait-state.js`、`tests/agent-wait.test.mjs`、`tools/tool-surface-expect.json`                                                                                                                                                                           | 父 inbox 收到 `agent/inbox/spliced` 秒级返回 `inboxArrived: true`；多目标同时 ready 一次全返回；运行中本地子代理零重复 `open()`；越界 `timeout_ms` 抛错                                                    |
| **D6** | 重构 `kagari-turn-guard`（宽限短等 + `wait_agent` 超时/长任务放行 + 去矛盾带状态 steer）+ 统一寻址 + Team/External 协作补齐 + 删死代码与基线刷新 | D2, D5 | `plugins/turn-guard/index.js`、`plugins/lib/subagents.js`、`plugins/spawn/index.js`、`plugins/control/index.js`、`plugins/discipline/index.js`、`plugins/lib/brief.js`、删除 `plugins/lib/scan-index.js`、`cordis.patch.yml`、对应单测、`docs/mechanisms/subagents.md`、`tools/tool-surface-expect.json` | 宽限期内子代理结束则零 steer；本轮 `wait_agent` 超时后直接放行；长任务放行；steer 含子代理 name/时长且无矛盾句；`send_message`/`interrupt_agent` 按 name 寻址；非 Lead 绑任务拒建 child；`just check` 全绿 |

## 6. 阶段顺序

```text
Wave 1 (独立并行):
  ├─ D1: 4 个通用技能瘦身迁入
  ├─ D3: job-watchdog silent 修复 + job_wait 注意力 + 删 bash expect
  └─ D4: interactive UTF-8/实例隔离 + shell-adopt 并行读

Wave 2 (顺序合入，避免 constitution / discipline / subagents / tool-surface 冲突):
  D1 ──> D2: 宪法动态路由 + 去 nolanho-harness 依赖
         D5: 重构 wait_agent + turn-wait-state
         D2 + D5 ──> D6: 重构 turn-guard + 寻址统一 + Team/External 协作补齐 + 死代码与基线刷新
```

## 7. 验收标准

1. **可 grep**：
   - `rg -n "nolanho-harness|nolan-harness" /root/code/dsh-kagari --glob '!NOTICE' --glob '!.specs/**' --glob '!**/tests/**' --glob '!**/node_modules/**'` 返回 **0 命中**。
   - `rg -n "findSibling.*nolanho-harness" /root/code/dsh-kagari/packages/kagari/tests` 返回 **0 命中**。
   - `rg -n "subagent_read|wait_for|secretary" /root/code/dsh-kagari/packages/kagari/presets/kagari/skills/` 返回 **0 命中**。
   - `packages/kagari/presets/kagari/plugins/lib/scan-index.js` 不存在。
   - `rg -n "applyExpectResult|applyHeldExpect" /root/code/dsh-kagari/packages/kagari/presets` 返回 **0 命中**。
   - `rg -n "End the turn:|Ending the turn again" /root/code/dsh-kagari/packages/kagari/presets/kagari/plugins/turn-guard` 返回 **0 命中**。
2. **可跑**：
   - 4 个新随包技能总字节数 `<= 28672`（28 KB），且 `packages/kagari/tests/skills.test.mjs` 门禁通过。
   - 在 `/root/code/dsh-kagari` 下执行 `just check`（frozen install + peers + lint + fmt:check + 全包 test + build + 7 repo gates + typecheck）全部退出码 0。
3. **可 diff**：
   - `tools/tool-surface-expect.json` 的 diff 仅体现 `wait_agent`、`subagent`、`interrupt_agent`、`send_message` 的 schema/描述更新，无意外工具增删。
   - `constitution.test.mjs` 中 `PERSISTENCE_SHA256` 原值未变。
4. **可复现（隔离实例验证，不碰生产 port 3080）**：
   - 后台 `bash` job 打印一行后 `sleep 200`，180s 后触发一次 `silent` watchdog 提醒；
   - 父会话在 `wait_agent` 时子代理发 `send_message("parent", "QUESTION: test")`，`wait_agent` 秒级返回 `inboxArrived: true`；
   - 父会话派短子代理（5s 完）后立刻结束 turn，`turn-guard` 在 10s 宽限期内接到结算直接继续，零多余 steer；若父会话先调 `wait_agent` 超时后再结束 turn，`turn-guard` 直接放行；
   - 带 `name: "worker-a"` 的子代理可被 `send_message` / `interrupt_agent` 按 `"worker-a"` 寻址；
   - `job_spawn` 输出中文分批读取无乱码、无偏移错位。

## 8. 被否决的方案

- **直接关闭或删除 `kagari-turn-guard`**：虽然能消除矛盾文案，但会失去对“模型派完子代理就提前甩手收工”的防护，导致 Web 提前误报完成通知、Goal 空转、`headless`/`sdk` 提前终止子代理；改为“宽限短等 + 智能放行 + 去矛盾 steer”才能标本兼治。
- **原样拷贝 `nolanho-harness` 的 4 个技能（106 KB / 25 文件）**：体积过大、碎片过多、与宪法大面积复读且含过时工具名和私有路径；必须借迁入契机重写瘦身至 ≤ 28 KB。
- **把 `secrets` 也迁入 `dsh-kagari`**：强绑定本机 `/root/.secrets.env` 与私有脚本，保留在 `~/.dsh/skills/secrets` 由宪法动态路由更干净。
- **给 `kagari-bash` 加回 `expect` 参数**：破坏 `bash` 极简参数面目标，删除 `job-watchdog` 死路径更合理。

## 9. 约束

- 遵循 `/root/code/dsh-kagari/AGENTS.md`：功能开发在 `.agents/worktrees/<slug>` 中完成；所有模型可见 prompt 与工具描述变更配相邻中文注释（注释不进入组装结果）；不得重启生产 `dsh-web` 或触碰 port 3080；不提交 `lib/`。
- 保留 `NOTICE` 中对 `nolanho-harness` 原始来源的版权归属声明。
- 待拍板项已全部收口，无剩余阻塞项。
