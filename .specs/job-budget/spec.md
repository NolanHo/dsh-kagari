# 前景预算与后台作业：执行计划

状态：待批准（2026-11-20）。上位设计：[前台预算与后台作业：重新设计](../../.agents/designs/20261120-job-and-timeout-redesign.md)；证据：[前台超时预算调查](../../.agents/designs/20261119-foreground-timeout-budget.md)。

## 1. 目标与动机

**做什么**：把命令执行这一层从「宿主的 `bash` 工具 + 我们的执行器」改成**全部由 kagari 拥有**——同一个工具名、同一套参数与结果形状，但作业由我们自己注册、进度由我们自己写、预算由我们自己定。

**为什么**：

- 预算形同虚设。`clampTimeout(requested, def, max) = min(requested ?? def, max)`，本 profile `def = 15000`、`max = 600000`。历史 9,076 次 bash 调用里 **461 次（5.1%）** 显式抬高 `timeoutMs`，其中约 99% 是测试/构建/类型检查/一次性脚本——本该在后台跑。抬高把「15 秒转后台」的设计意图绕开。
- 没人写进度，静默不可观察。宿主的作业句柄上本来就有 `updateProgress(line)`，`JobView.progress` 与 `progress` 事件也都在，**但 `tool-bash` 从头到尾不调用它**。12 次自动转后台里只有 3 次能被看到后续，8 次被模型自己杀掉。
- 模型被迫发明第二套超时。217 次命令级 `timeout N … | tail`，190 次管道吞掉 `[exit code: 124]`（只有 42 次用 `PIPESTATUS` 取回）。

**为什么现在能做**：执行器已经是我们的（`packages/shellout` 的 `dsh-shellout` 在生产 profile 里替代了 `bash-local`）。缺的只是「谁当作业的生产者」——把它也拿过来，宿主一行都不用改：`ctx.jobs.start()` 是公开 API，返回的句柄带 `append` 与 `updateProgress`。

**不做的代价**：继续维护一个恒被绕过的默认值；继续让进度通道空转；继续让模型在两套超时之间自行发明回避手段，而每次回避都让失败静默。

## 2. 现状快照（2026-11-20）

| 项                        | 状态                                                                                                                                                                                             | 位置                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| 执行器                    | 已是我们：`dsh-shellout` 接管，宿主 `bash-sandbox` 已禁用                                                                                                                                        | `/root/.dsh/profiles/web/cordis.patch.yml`；`packages/shellout/host`     |
| 执行面（2026-11-21 更新） | 控制器 `dsh-shellout-runner` + 每命令监督者 `dsh-runner-sup`；远端 run 落到 `<host-root>/jobs/<runId>/`（`state`/`rc`/`alive`/`pid`/stdout bytes 可读），本地 `ctx.shell` 的 `exec` 路径**保留** | `packages/shellout/docs/execution-plane.md`                              |
| 工具与作业生产者          | 仍是宿主 `tool-bash`                                                                                                                                                                             | 宿主仓 `packages/shell/tool-bash`                                        |
| 前景默认 / 上限           | 15s / 600s（profile 只设了前者）                                                                                                                                                                 | profile 的 `shellout.local`                                              |
| 进度行                    | 能力存在（`JobHandle.updateProgress`、`JobView.progress`、`progress` 事件），无调用方                                                                                                            | 宿主仓 `packages/jobs`                                                   |
| watchdog                  | 静默/超期/关注下限三档提醒，无状态机、无去重契约                                                                                                                                                 | `packages/kagari/presets/kagari/plugins/job-watchdog/index.js`（593 行） |
| `wait_for`                | 18k 次历史调用里 **0 次使用**                                                                                                                                                                    | `packages/kagari/presets/kagari/plugins/wait`                            |

宿主 `bash` 的结果形状（客户端卡片依赖它）：`kind: 'foreground' | 'background' | 'promoted'`，foreground 带 `cwd`/`exitCode`/`signal`/`timedOut`/`aborted`/`stdout{text,truncated,spillPath}`/`stderr{…}`；background 带 `jobId`；promoted 带 `jobId`/`timeoutMs`/`output`。客户端 `terminal-card-model` 用**工具名 `bash` + 参数 `{command, description, workdir, timeoutMs, run_in_background}`** 决定卡片形态，用结果的 `exitCode`/`signal` 决定退出胶囊。

## 3. 目标与非目标

目标：

1. 前景预算固定 60s，写死在工具里，没有按次抬高的参数语义。
2. 后台作业由我们注册并写进度行：`running 2m14s · 4.2 MB`，每 10s 一次（有输出时也触发）。
3. 事件契约：`settled` 必发；`progress` 有间隔下限；`silent` / `deadline` / `uncollected` 各至多一次。
4. 与宿主工具**形状兼容**：同名 `bash`、同参数、同结果三态，客户端卡片与 `job_output` / `job_kill` / 完成通知照旧工作。
5. 模型不再需要命令级 `timeout N … | tail`。
6. 远端 `sup` run 与本地后台作业在模型眼里同形：可读增量、有进度、有完成通知、可在下一个会话被认领（D6，见 §11）。

非目标：

- **不改宿主机与宿主仓**（owner 约束）：DSH 实现 checkout 与宿主机文件一律不动。
- 不做沙箱模式（`sandbox_permissions` / `justification`）：执行器是 shellout，没有这个维度；参数从 schema 里去掉，收到时明确报错而不是静默忽略。
- 不改 `node` / `python` 的 runner 实现，只让它们复用同一条预算与纪律。

## 4. 方案

```text
模型 ──bash──> [kagari bash 工具]  ──ctx.shell.start──> [shellout 执行器] ──> runner / 本地进程
                    │
                    ├─ ctx.jobs.start(run → JobHandle)   ← 作业由我们注册
                    │      ├─ job.append(chunk)          ← 输出泵
                    │      ├─ job.updateProgress(line)   ← 每 10s 我们写进度行
                    │      └─ hooks.cancel/done          ← kill 与结算
                    └─ 结果三态（foreground / background / promoted），与宿主同形
```

- **前景**：`start()` 后最多等 60s。到时仍在跑就转后台（`promoted`），不杀——与宿主语义一致，但预算是我们写死的。
- **后台**：直接 `run_in_background: true`；作业从第一秒就有进度行。
- **静默与超期**：由 D4 的 watchdog 订阅 `ctx.jobs` 事件判断；因为生产者是我们，`progress` 事件真实存在，`silent` 可以准确表述为「N 分钟没有输出」。
- **缝在哪**：自建 `bash` 只依赖 `ctx.shell`（`start` / `read` / `done` / `kill`），不碰 `shellout` 内部。这一轮执行面刚把远端改成 `sup` 文件化作业、本地仍走 `exec`，而 `ctx.shell` 是两者共用的缝——所以将来本地也迁到 `sup` 时，这个工具不用改。
- **pid**：本地直连执行路径持有 `child.pid`（`shellout/host/src/dsh/local-direct.ts` 仍是 `detached: true` + 进程组 kill），可选的 CPU 采样（`/proc/<pid>/stat` 的 utime+stime 增量）用来区分「在算」与「在等」，作为 `silent` 措辞的补充事实；远端 `sup` run 的 pid/alive 在作业目录里，但那些 run 不是 `ctx.jobs` 作业（见 §8 的已知缺口）。

## 5. 交付物

### D1 kagari 自建 `bash` 工具

- 新增 `packages/kagari/presets/kagari/plugins/bash/`：
  - schema 与宿主对齐：`command`（必填）、`description`（必填）、`workdir`、`run_in_background`、`timeoutMs`（**接受但忽略**，一律按 60s；描述里写明）；
  - 执行走 `ctx.shell.start()`，输出泵把 `read()` 的增量写进 `job.append()`；
  - 前景超时 → 转后台并返回 `kind: 'promoted'`；
  - 结果三态与宿主同形（字段名逐一对齐，见 §2 的形状清单）；
  - 后台作业注册时同时写入 `updateProgress`，每 10s 一次，内容 `running <elapsed> · <bytes>`。
- 依赖：无。
- 写入范围：`plugins/bash/**`、`packages/kagari/tests/bash-tool.test.mjs`、`packages/kagari/README.md`、`docs/mechanisms/`。
- 验收：单测覆盖三态结果形状、60s 预算（注入假时钟）、进度行按节奏更新、`job_output` 能读到同一作业；`node --test` 全绿。
- 回退：删除插件行，恢复宿主 `tool-bash`。

### D2 切换：禁用宿主 `tool-bash`

- 改动：profile 里 `tool-bash` 行 `disabled: true`；组成里挂 `kagari-bash`；`tool-surface` 基线刷新（工具名仍是 `bash`，参数集变化）。
- 依赖：D1。
- 写入范围：`packages/kagari/presets/kagari/agent.cordis.yml`、`cordis.patch.yml`、`tools/tool-surface-expect.json`、profile 配置文件（仓库外）。
- 验收：`node tools/check-tool-surface.mjs` 通过且 `bash` 的参数集是本仓定义的；`node tools/check-repo.mjs` 7 gates。
- 回退：profile 改回，基线还原。

### D3 纪律三条（模型面）

- 改动：`plugins/discipline/index.js` 增加三条（配中文注释）：前景预算 60s，更长的活一开始就 `run_in_background`；不要写 `timeout N … | tail`；被转后台是失误，立刻收割或杀。
- 依赖：无。
- 写入范围：`plugins/discipline/index.js`、`packages/kagari/tests/discipline.test.mjs`。
- 验收：单测断言三条文本存在。

### D4 watchdog 改成事件状态机（含静默/超期/未收割）

- 改动：`plugins/job-watchdog/index.js` 重写为 per-job 状态机，订阅 `ctx.jobs.subscribe`：`registered` 建状态、`progress` 与 `output` 增量记活性、`settled` 结束；只在跃迁时发通知。
- 默认：`deadlineMs: 600000`（开）、`quietMs: 180000`、`uncollectedGraceMs: 300000`。
- 依赖：D1（有真实 `progress` 事件）。
- 写入范围：`plugins/job-watchdog/index.js`、`packages/kagari/tests/job-watchdog.test.mjs`。
- 验收：假事件流下单测四种事件各一次、跃迁不重复、`progress` 间隔下限。

### D5 删除 `wait_for`

- 改动：删 `plugins/wait/`、`tests/wait.test.mjs`、组成行、基线条目、文档引用。
- 依赖：无。
- 验收：工具面 9 个工具且不含 `wait_for`；`check-repo` 7 gates。

### D6 远端 `sup` run → registry 作业

完整规格在 **§11**（控制器 `supRead` / `supList`、`owner` + `job_ref` 两列、宿主轮询、跨会话收养）。它只碰 `packages/shellout` 与一个收养插件，与本节的 D1–D5 互不依赖。

## 6. 阶段顺序

```text
D1 (自建 bash) ──> D2 (切换/禁用宿主工具) ──> D4 (watchdog 状态机)
D3 (纪律)  独立
D5 (删 wait_for)  独立，最后合并避开基线冲突

D6 (sup run → 作业)  独立轨道，只碰 packages/shellout + 一个收养插件
```

D1 是本地路径的大块，D6 是远端路径的大块，两者互不依赖：D1 走 `ctx.shell`，D6 走控制器的 `sup` 协议。合并顺序 D1 → D2 → D3 → D4 → D5 → D6；D6 可以提前，只要它自己的 Rust/TS 门禁过。

## 7. 验收标准

**可 grep**：`tools/tool-surface-expect.json` 不再有 `wait_for`；组成里没有 `kagari-wait`；profile 里 `tool-bash` 行带 `disabled: true`。

**可跑**：`node --test packages/kagari/tests/*.test.mjs` 全绿；`node tools/check-repo.mjs` → 7 gates；新增单测覆盖 §5 各条的验收项。若改动波及 `packages/shellout`，另跑 `just rust-test` 与 `just accept-l1`（L2/L3 需要 ssh 目标，只在有目标时跑）。

**可 diff**：`tools/tool-surface-expect.json` 的 diff 只体现 `bash` 参数集 + 删除 `wait_for`（D6 不新增模型面工具）。

**可跑（D6）**：`just rust-test` 全绿；`just accept-l1` 全绿；`just accept-l2` 扩展用例通过（stub-ssh 计数断言）；kagari 侧收养插件的单测覆盖「终态补 settle / 在跑重登记 / 别人的 run 不接管」。

**可复现（合并后 7 天窗口）**：

- 会话日志里 `timeoutMs > 60000` 的 bash 调用数 = 0（schema 已忽略该参数）；
- 被转后台的作业 ≥95% 在 5 分钟内被 `job_output` 或 `job_kill` 触及；
- 每个作业的 `silent` / `deadline` / `uncollected` 各 ≤1；
- 抽 200 条含 `timeout ` 的 bash 调用，`| tail` 形态 = 0。

## 8. 风险与对照清单

| 风险                    | 检查点                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 客户端卡片错乱          | 工具名 `bash` + 参数名不变；结果三态字段与 §2 清单逐一对照；在真实 GUI 里跑一次 foreground / background / promoted 各一例 |
| `job_output` / 完成通知 | 只依赖 `ctx.jobs`，与我们是否自建无关；但 `toolCall` 元数据要带上，否则卡片缺少关联                                       |
| admission 拦截          | 现有规则按**工具名**匹配 `bash`/`pwsh`，自建工具同名即可继续生效；需要单测确认 forbidden 与 held 两条路径                 |
| 沙箱参数                | 模型可能仍传 `sandbox_permissions`：schema 明确拒绝并提示「shellout 执行器没有沙箱模式」，不静默忽略                      |
| 流式与截断              | `read()` 的 `lossy` / `spillPath` 要原样进结果，否则模型看不到「输出被截断」                                              |
| 回退路径                | 插件行删掉即回到宿主工具；D2 的 profile 改动可逆                                                                          |

### 原先的已知缺口（本轮由 D6 解决）

远端的 `sup` run（`shell` 工具的命名主机执行、tmux 会话）有完整的文件化状态与 `alive`/`pid`，但它们不是 `ctx.jobs` 作业——没有完成通知、没有 `job_output`，只能靠调用方自己回去读。D6 把控制器 `sup_runs` 这本账投影成 registry 作业，并处理跨会话收养。

## 9. 被否决的方案

- **只调默认值、保留按次抬高**：历史证明模型会绕（461 次）。
- **让宿主 producer 写进度行**：能力已存在，但需要改宿主仓，违反本轮约束。
- **关掉 `promoteOnTimeout`**：60s 杀长任务会丢已产出工作；转后台 + `uncollected` 事件更好。
- **从 `/proc` 或 `ps` 按命令行模式找作业进程**：没有 pid 关联，并发作业会认错；D1 自建工具后 pid 来自我们自己的 spawn，这条才安全。
- **保留 `wait_for`**：18k 次调用 0 次使用。

## 10. 约束与已定

约束：

- **不能改宿主机与宿主仓**（owner，2026-11-20）；能达成的只有配置与本仓代码。
- 模型可见提示词必须配中文注释，注释不进组装后的 prompt。
- profile 在仓库外，改动需显式授权，并与仓库内文档同一提交说明。
- 执行面的构建与验收是 Rust + shell：`just rust-build` / `just rust-test` / `just accept-l1..l3`，CI 有独立的 `rust` job（fmt + test + build）。本计划不改 Rust，但改动 `packages/shellout` 时必须过这三道。

已定（owner，2026-11-20）：

1. 前景预算 **60s**（默认即上限，工具内写死）。
2. `deadline` **默认开**，`deadlineMs = 600000`，每作业至多一次，建议动作为收割或杀。
3. **不改宿主**，改由 kagari 拥有 `bash` 工具（本计划 D1/D2）。

没有其他未决项。

## 11. D6 远端 `sup` run → registry 作业（含跨会话收养）

### 11.1 目标

一次远端 run（`shell` 工具的命名主机执行、tmux 会话）在模型眼里必须和本地后台作业一样：有 job id、有增量输出、有进度、有完成通知、可 `job_kill`，并且能在**下一个会话**里被认领。

依据（已核实）：

- 控制器已经有账本：`sup_runs` 表含 `id / host / carrier / cmd / cwd / pid / start_ticks / out_offset / err_offset / started_at / finished_at / state / exit_code / signal / timed_out / stdout / stderr`；`save_sup_run` 是单向状态机（终态不可回退），`sup_finish` 幂等，`sup_running()` 读非终态行。
- 目标机上的读原语已存在：`sup read <name> <stdout|stderr> <offset> <limit> [max_ms]`、`sup list [name]`、`sup kill`、`sup remove`。
- `sup start` 按名字幂等：同名 job 目录已存在时打印 `exists` 且不重复启动。
- `reconcile.rs` 只在控制器启动时跑一次（"deliberately no periodic reconciler"）。

### 11.2 D6.1 控制器新增 `supRead`

请求：`{ runId, sinceOut?: number, sinceErr?: number, limitBytes?: number, waitMs?: number }`
响应：`{ state, exitCode, signal, timedOut, alive, pid, stdoutDelta, stderrDelta, nextOut, nextErr, truncated? }`

规则：

- **终态行**（`exited` / `killed` / `lost`）：只用 sqlite 的行缓存回复，**不碰目标机**（stub-ssh 计数为 0）。
- **非终态行**：一次短 ssh `sup read <runId> stdout|stderr <since> <limit>`（沿用 `supclient` 的读法）；顺带读 `sup list <name>` 拿 `alive` / `pid` / `state`；读到终态就 `sup_finish` 落库。
- **游标由调用方持有**：`sinceOut` / `sinceErr` 是请求参数，`nextOut` / `nextErr` 是回执；重复同参调用返回同一批字节（幂等）。行里的 `out_offset` / `err_offset` 只供 dashboard 与 reconcile 用，不参与模型面读。
- `limitBytes` 默认 256 KiB，超出时置 `truncated`，`nextOut` 指向真实下一位（不吞字节）。
- 单个 run 的读失败（ssh 超时/断开）返回错误而不是伪造终态；三连失败由调用方决定降级。

### 11.3 D6.2 控制器新增 `supList`

请求：`{ owner?: string, state?: 'running' | 'terminal' | 'all' }`
响应：行数组，每行 `{ id, host, carrier, cmd, cwd, startedAt, finishedAt, state, exitCode, timedOut, alive, pid, outBytes, errBytes }`

- 纯 sqlite 查询，**零 ssh**。
- `owner` 与 `state` 过滤在 SQL 层完成。

### 11.4 D6.3 `sup_runs` 增加两列（不解释的元数据）

```sql
ALTER TABLE sup_runs ADD COLUMN owner   TEXT NOT NULL DEFAULT '';
ALTER TABLE sup_runs ADD COLUMN job_ref TEXT NOT NULL DEFAULT '';
```

- 迁移跟 `has_sup_table` 同样的守卫写法：列不存在才 `ALTER`，老库照常打开。
- `supRun` 请求新增可选 `owner` 字段，控制器原样落库。
- `job_ref` 是宿主写的不透明字符串（当前会话里的 job id）；控制器只存不用，用于「这个 run 已经被哪个作业认领」。
- 两列为空的老行一律视为「外部运行」：可在 `supList` 中看到，但**不自动收养**。

### 11.5 D6.4 宿主插件：注册作业 + 轮询

- 每次 `supRun` 都先 `ctx.jobs.start({ kind: 'shell', label: '<host> <cmd 前 60 字>', owner, run(job) { … } })`，把 `job.id` 写回 `sup_runs.job_ref`（一次 `supAttach` 写回）。
- 输出：轮询 `supRead`，把 `stdoutDelta` / `stderrDelta` 依次 `job.append()`；收到终态时用 `job.settle` 带 `exitCode` / `signal` / `timedOut`。
- 进度：每轮 `job.updateProgress('running 2m14s · 4.2 KB · pid 12345')`，与 D1 的本地作业同一措辞。
- 取消：`hooks.cancel` → `supKill`（幂等）。
- 轮询节奏：turn 内 2s；连续 5 分钟无增量退避到 15s，再到 30s；有增量立刻回到 2s。
- **transport 失败不结算**：连续 3 次读失败只发一次事实通知（「远端不可达，run 仍在目标机上」），继续按退避重试；只有控制器给出终态才 settle。这条是对今天 `phase: transport` 丢结果的正面修复。

### 11.6 D6.5 跨会话收养

会话启动（第一个 turn 之前）执行一次：

1. `supList({ owner: 本会话 id, state: 'running' })` —— 对每个 `job_ref` 在本会话里不存在的 run：`ctx.jobs.start` 新作业，用 `supRead(sinceOut: 0, sinceErr: 0)` 把已有输出灌进 ring（新作业一开始就能看到之前跑了什么），写回 `job_ref`，继续轮询。label 标 `adopted`。
2. `supList({ owner: 本会话 id, state: 'terminal' })` —— 对 `job_ref` 存在但从未 settle 的 run：立即 settle（输出取行缓存），让完成通知补投一次。
3. `supList({ state: 'running' })` 里 `owner` 为空的 run：只显示为「外部运行」，不注册作业、不发通知、不自动 kill；`shell` 工具的 `list` 会展示它们，谁要处理谁显式 kill。
4. 收养是幂等的：`job_ref` 已指向本会话现存作业时跳过。

会话结束时**不杀远端 run**（这正是新执行面的价值）。孤儿策略：超过 24h 仍无 `owner` 的 run，由控制器在启动 reconcile 时记为需要人工清理并在 dashboard 标出，不自动删除文件。

### 11.7 D6.6 验收

- Rust 单测：终态行 `supRead` 零 ssh（stub 计数）；非终态行增量单调、同参幂等、`truncated` 不丢字节；`supList` 的 owner/state 过滤在 SQL 层；迁移在旧库上幂等。
- TS 单测：poller 只 append 一次、只 settle 一次、连续 transport 失败不 settle、退避节奏正确；收养不重复注册、灌入历史输出、别人的 run 不接管。
- 集成：扩展 `just accept-l2`（stub-ssh）一个用例——起 run → 两次 `supRead` → 终态 settle，断言 ssh 调用次数与增量一致；`just accept-l1` 与 `just rust-test` 保持全绿。

### 11.8 不做的部分

- 不做控制器推送事件流（方案 B）：等 dashboard 要实时状态时一起做。`supRead` 的轮询是它的前置。
- 不改 `sup start` / `sup read` / `sup kill` 的语义；D6 只加两个 RPC 与两列元数据。
