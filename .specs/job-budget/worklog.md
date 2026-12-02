# worklog — job-budget

只追加：每条一个时间戳 + 一行标题，事实与决定写在下面。改错也用新条目，不重写旧条目。

## 2026-11-20 09:12 计划落盘并进 worktree

- `.specs/job-budget/spec.md` 在 plan 阶段写完（D1–D6），owner 批准后 `git worktree add .agents/worktrees/job-budget -b job-budget` 建分支，spec 从主 checkout 移入。
- 主 checkout 仍有一个**不是我建的**未跟踪文件 `.agents/designs/20261120-execution-plane-supervisor.md`（另一个会话的 WIP），`check-docs` 因它而红；不触碰。

## 2026-11-20 09:40 D1：kagari 自建 `bash` 工具（未接进组成）

- 新增 `packages/kagari/presets/kagari/plugins/bash/index.js`（约 330 行）：同名 `bash`、同参数集、同结果三态；前景预算写死 60s，`timeoutMs` 接受即忽略；每次调用都先 `ctx.jobs.start`，超预算时转 promotion 而不是杀。
- 关键实现选择：照抄宿主 `tool-bash` 的「先注册作业再 `jobs.wait`」结构，而不是自己 race 定时器。理由：promotion 分支用 `jobs.read` 做一次消费式读，`job_output` 因此从结果停下的地方继续，不会重放字节。
- 进度行：`running 2m14s · 4.2 KB · pid 4242`，由 `run()` 里的 10 秒 interval 写 `job.updateProgress`——这是宿主从不做的那一步。
- 测试：`packages/kagari/tests/bash.test.mjs` 8 个用例（前景/后台/promotion/预算忽略/准备期超时/进度行/abort）。全仓 `node --test packages/kagari/tests/*.test.mjs` → 332 pass / 0 fail。
- 环境坑：worktree 没有 node_modules，`preset.test.mjs` / `skills.test.mjs` 因缺 `yaml` 直接 ERR_MODULE_NOT_FOUND；把主 checkout 的 `packages/kagari/node_modules` 软链进 worktree 后全绿（node_modules 是忽略项，不进提交）。
- 还没接进组成：`agent.cordis.yml` 里加行属于 D2，要和 profile 禁用宿主 `tool-bash` 同一次落地，否则重新组装时会注册两个同名 `bash`。

## 2026-11-20 09:58 D2：组成换行，宿主 `tool-bash` 关掉

- `agent.cordis.yml`：`tool-bash` 改为 `name` 保留 + `disabled: true`，新增 `kagari-bash`（同样只在非 Windows 启用，与原来的 bash/pwsh 分工一致）。
- **没有动生产 profile**：禁用写在 preset 组成里，随 preset 走；profile 那边不需要加 `disabled` 行。这比改 `/root/.dsh/profiles/web/cordis.patch.yml` 更符合「一个事实一个家」。
- 门禁发现两处必须同步：`tools/assembly-expect.json` 的 row 列表要加 `kagari-bash`；`tools/tool-surface.mjs` 的 `PLUGINS` 表要加 `kagari-bash`，否则新插件的 schema 变化不会被基线捕捉（gate 自己会报 "registers a tool but is not in the surface capture"）。
- 意外发现：组成里宿主 bash 原本就是 `promoteOnTimeout: false`（超时直接杀，不转后台）。所以「转后台」在当前部署里其实不生效——这解释了历史 12 次 promote 来自更早的配置。我们的工具重新定义了这条语义：超预算转后台、不杀。
- worktree 缺 `lib/` 会让 `check-docs` 报 `packages/web/chrome-tidy/README.md` 的 `lib/client.js` 解析失败——这是 worktree 缺构建产物，不是文档错；软链主 checkout 的 `lib/` 目录后恢复。
- 证据：`node --test packages/kagari/tests/*.test.mjs` → 332 pass；`node tools/check-repo.mjs` → 7 gates passed。

## 2026-11-20 10:12 D3：纪律文本里把预算说成硬事实

- 改了三处：删掉「promotion warning is a fallback」与「Raise the limit on purpose」，换成「预算 60 秒不可抬高、`timeoutMs` 被忽略」「promoted 是调用方失误，立刻收割或杀」「不要在命令里 `timeout N … | tail`，管道会把退出码换成管尾命令的」。
- 同步中文注释块（仓库规定：模型面文本改动要配中文注释），注释不进组装后的 prompt。
- 新增断言 `discipline.test.mjs` → 11 pass。

## 2026-11-20 10:40 D4：watchdog 的四个事件与状态机

- 关键发现：这份实现**早就在订阅 `ctx.jobs.events`**（`registered`/`output`/`progress`/`settled`/`removed`），
  所以 spec 里「改成订阅式」这件事不需要重写 593 行——真正缺的是事件种类与去重契约。按最小改动补齐：
  - 词汇对齐：`stalled` → `silent`，`overdue` → `deadline`；
  - `deadline` 默认**开**，600 秒一次（用户选的那个默认），由 `policy.durationMs` 承载（`deadlineMs` 是它的配置别名，
    避免两个事实两处存）；
  - 新增 `progress`：每个 10 分钟下限最多一条，条件是有输出且距上次 progress 超过下限；
  - 新增 `uncollected`：`settled` 后不再立刻删 policy，而是留到宽限期（300 秒）后发一条「settled 但没人读过」，
    读过（`job_output`）则直接丢弃；
  - 判定顺序改成 deadline → progress → silent → attention floor：同一 tick 上两个时钟都可能到期，
    「10 分钟后还在产出」比「最近几分钟没输出」更有信息量。
- 默认值变化会影响既有断言：quiet 90s → 180s、duration 10m → 由 `deadlineMs` 承载，测试里 90_000 的 tick 全部改成 180_000。
- 一个坑：`MAX_DURATION_MS` 把 duration / progress floor / deadline 都夹在 10 分钟，所以「progress 早于 deadline」在默认配置下
  不可能出现；测试只能先让 deadline 发一次，再看 progress。
- 证据：`node --test packages/kagari/tests/job-watchdog.test.mjs` → 20 pass；全仓 337 pass / 0 fail；`check-repo` 7 gates。

## 2026-11-20 11:05 D5：删除 `wait_for`

- 依据：18k 次历史工具调用里 0 次使用；它的三种条件（file/command/pid）在作业模型里都能用「后台命令 + 完成通知」表达。
- 删除面比预想宽：插件目录与测试之外，还有组成行、工具面捕获表、客户端 keyed toolview（`WaitRow` 的三个分支、`conditionDetail`、`waitFor` 两种语言词条）、admission 的 held 提示文案与 `kagariAdmission` 注释、`job-wait` 的注释、四份文档、drawio 图里的一个方框标签。
- 客户端不是简单删一行：`wait_for` 那条 toolview 与 `wait_agent` 共用 `WaitRow`，删掉 wait_for 后 `waitLimit`/`toolTitle`/`waitIcon` 的相关分支一并收敛，`conditionDetail` 整个删除。
- 工具面从 11 个降到 10 个（`bash` 是新的，`wait_for` 走了）；`node --test` 263 pass / 0 fail（少掉的用例基本来自被删的 `wait.test.mjs`）；`check-repo` 7 gates。

## 2026-11-20 11:45 D6 第一段：控制器侧的账本与两个动词（Rust）

- 新 worktree `sup-runs-as-jobs`（从 main `19fec44` 拉，含 owner 刚合的 #52），`cargo` 用主 checkout 的 `target/` 软链，增量构建。
- 落地：
  - `sup_runs` 增两列 `owner` / `job_ref`（不透明字符串，控制器只存不用），迁移用 `PRAGMA table_info` 守卫，老库照常打开；
  - `save_sup_run` 的 upsert 里这两列用 `CASE WHEN excluded.x <> ''` 保护——重放一次不会清掉已有认领；
  - 新查询 `sup_list(owner, live_only)` 与 `sup_claim(id, owner, job_ref)`；
  - 两个 RPC：`supList`（sqlite，零 ssh）与 `supClaim`（写回认领），以及 `sup_run_json` 投影（字段名对齐 hub 的历史摘要）。
- 坑：第一次把迁移循环放在 `CREATE TABLE sup_runs` 之前，于是 `PRAGMA table_info` 拿到空列表、`ALTER TABLE` 又不该在表不存在时跑；把循环挪到建表之后才对。测试里表现为 "no such table: sup_runs"。
- 证据：`cargo test -- --test-threads=1` → 77 + 6 + 1 + 8 + 1 + 4 + 4 全绿；新增用例覆盖 owner 过滤、live 过滤、空串不清认领、收养改写。
- 还没做（下一轮）：`supRead` 的**增量读**（running 行要走 `sup read <name> <stream> <offset> <limit>`）、TS 侧协议与客户端、宿主插件的轮询与作业注册、跨会话收养插件、`accept-l2` 的新用例。

## 2026-11-20 12:10 D6 第二段：`supRead` 的增量读

- 新增 `supclient.read_increment(host, name, stream, offset, limit, waitMs)`：走目标机上已有的 `sup read <name> <stream> <offset> <limit> <max_ms>`，退出码 10（无数据/未终结）按成功处理，与 `read_final` 一致。
- 新增 `store.sup_get(id)`；`supRead` 分两条路：终态行只切 sqlite 里的缓存（**零 ssh**），运行中的行才碰目标机，并顺带 `list_all` 拿 `alive`/`pid`，把新 offset 写回行。
- 字节游标与 UTF-8 的边界：缓存是 `String`，调用方游标是字节偏移，`slice_from` 按字节切再用 `from_utf8_lossy` 修复被切开的码点，不 panic。
- 测试坑：`dispatch` 要求 `hello` 先行，否则一切方法都回 `protocol: hello must precede this request`——新加的两个用例先发 hello。
- 证据：`cargo test -- --test-threads=1` 全绿（bin 用例 79），`cargo fmt --check` 干净。

## 2026-11-20 12:35 D6 第三段：`supStart`（不等结果就返回）

- 起因：`supRun` 在控制器里是「启动 + 读到终态」一体的 RPC，行也是**结束之后**才写库——所以没有「运行中」的行可轮询。要轮询就必须先把启动拆出来。
- 改法：`SupService` 里把 `run` 的启动段抽成私有 `begin`（校验、ensure、启动、helper 缺失时重试一次），`run` 变成 `begin` + 读；新增公开 `start` 只跑到 `begin` 就返回 `Started{name, host, carrier, timeoutMs, tmux}`。私有启动器改名 `launch`，避免与公开 `start` 撞名。
- 服务端新增 `supStart`：解析 `RunRequest`，启动后立刻写一行 `state: running`（带 `owner`/`job_ref`），回 `{runId, state, carrier, tmux, timeoutMs}`。`supRun` 的阻塞语义一点没动，仍走老路径。
- 证据：`cargo test -- --test-threads=1` 全绿（bin 79），`cargo fmt --check` 干净——既有 sup/tmux/reconcile 用例覆盖了重构后的 `run`。

## 2026-11-20 12:55 D6 第四段：TS 协议与宿主服务方法

- `dsh-shellout-protocol` 补四组类型：`SupStartRequest/Response`、`SupReadRequest/Response`、`SupListRequest/Response`（含 `SupRunRow` 投影）、`SupClaimRequest/Response`。
- 宿主服务 `ShelloutHosts` 补四个方法：`startOn`（不等结果）、`readRun`、`listRuns`、`claimRun`；`runOn` 与 `startOn` 共用新的 `hostPayload(entry)` helper，避免两个入口的 host 线格式漂移。
- 证据：`npx tsc -p packages/shellout/host/tsconfig.json --noEmit` 干净；`npx vitest run`（host 包）8 个文件 40 个用例全绿。

## 2026-11-20 13:30 D6 第五段：`shell` 的后台模式（作业注册 + 轮询 + 一次结算）

- `shell` 工具新增 `background: true`：`ctx.jobs.start` 注册作业，`run(job)` 里先 `supStart`（不在外面调用——否则轮询会在 run 存在之前开始），然后按 `supRead` 长轮询（`waitMs: 15_000`，目标机阻塞等字节），把增量写进两条内存流供作业的 pull source 读，`updateProgress` 写 `running 12s · 4.2 KB · pid 123`，终态 `settle` 一次。
- **transport 失败不结算**：连续失败按 `1s → 2s → … → 30s` 退避重试；远端 run 不受这条连接影响，凭失败结算就是报告一个没发生的完成。
- 踩到两个真问题：
  1. `sup list` 报的状态是 `settled | failed`，而索引里是 `exited | killed | lost`——两套词汇，直接比对永远不等，轮询因此空转（20 秒里 1208 圈）。修法：Rust 侧加 `is_settled` / `settle_state` 单点翻译（`settled`+signal → `killed`，`settled` → `exited`，`failed` → `lost`）。
  2. 轮询路径只 `update_sup_offsets`，从不 `sup_finish`：行永远停在 `running`。修法：`supRead` 一旦从 `sup list` 看到作业已结束，就 `read_final` 抓全量、`sup_finish` 落终态，此后的读全部走索引、零 ssh。
- 证据：`packages/shellout/host` 的 vitest **8 文件 42 用例全绿**，含两条新用例——「后台跑完结算一次」「结算后的读不再产生 ssh 调用」（用 stub-ssh 日志行数断言）；`cargo test --bin` 79 通过；`tsc --noEmit` 干净。

## 2026-11-20 14:05 D6 第六段：跨会话收养

- 新插件 `packages/kagari/presets/kagari/plugins/shell-adopt/`：`agent/pre-step` 里每个 agent 跑一次，`shelloutHosts.listRuns({owner, state:"all"})` 后按状态分派——
  - `running|starting`：登记作业，从 `sinceOut: 0` 轮询，新作业的 ring 里带上旧会话已经看到过的输出；
  - `exited|killed|lost`：立刻用控制器缓存结算，补投一次完成通知；
  - 别人的 run 与 `owner` 为空的 run 一律不接管（后者是运维/操作者的命令，谁先跑到都不能抢）；
  - 认领写回 `supClaim`，每 agent 一个 `seen` 集合保证幂等。
- 两个坑：
  1. `ctx.get("shelloutHosts")` 在 service 不在时返回 undefined，`pass()` 必须容错——控制器挂了或版本老不能把整个 step 拖垮；
  2. 轮询里如果一次读既没字节也没终态（控制器没按 `waitMs` 阻塞），循环会空转——加了 1 秒兜底延迟。测试里正是这个把 `node --test` 拖到超时。
- 证据：`shell-adopt.test.mjs` 5 用例（在线 run 收养并回放、已结束的直接结算、别人的/无主的都不接管、幂等、控制器不可用不打断 step）全绿；全仓 `node --test packages/kagari/tests/*.test.mjs` → **329 pass / 0 fail**；`node tools/check-repo.mjs` → 7 gates。

## 2026-11-20 14:40 合并与 rebase：一条分支、全部门禁

- `sup-runs-as-jobs` 合进 `job-budget`（D6 的 spec/worklog 是 job-budget 那份额外的超集，冲突取后者），再 rebase 到 `origin/main`（`19fec44`，含 owner 合的 #52）。
- rebase 两处冲突都在 `.specs/job-budget/`：spec 与 worklog 是「两边都新增」，取本分支版本（main 上那份是加 D6 之前的 167 行旧版）。
- **差点提交了构建缓存**：为了增量编译，我把 `packages/shellout/runner-rs/target` 软链进 worktree，rebase 时 `git add -A` 把它作为 symlink（mode 120000）提交了。修法：`.gitignore` 里写 `runner-rs/target`（**不能带尾斜杠**，尾斜杠只匹配目录，符号链接不算目录），再 `git rm --cached`。
- 验证（合并后单支）：kagari `node --test` **268 pass / 0 fail**（main 324 → 去掉 `wait.test.mjs` 的 69 个、加 `bash` 8 个与 `shell-adopt` 5 个）；`check-repo` **7 gates**；shellout host vitest **42 pass**；Rust `cargo test --test-threads=1` 全绿、`cargo fmt --check` 干净；`accept-l1`（165 项）与 `accept-l2` 均 PASS；`tsc --noEmit` 干净。

## 2026-11-20 15:10 收尾：合并进 main，以及一个 symlink 引发的假失败

- PR #53 squash 合并为 `2beaa9e`；worktree 与分支均已删除，main 工作区干净。
- 合并后第一次跑 Rust 测试出现 7 个 admission/counters 用例失败，报 `executor starts: Os { code: 2, kind: NotFound }`。**不是代码问题**：`CARGO_BIN_EXE_*` 在编译期烧进测试二进制，而那个测试二进制是在 `target/` 被软链到别处的窗口里编译的，里面的路径指向已删除的 worktree。`touch` 相关测试文件触发重编后 16 个套件全绿。
- 教训记在这里：为了增量编译把 `packages/shellout/runner-rs/target` 软链进 worktree 会让 cargo 产物带上前一个 worktree 的绝对路径；这类残留只能靠重编解决，且**绝不能**让 `target` 进版本库（`.gitignore` 里写 `runner-rs/target`，带尾斜杠只匹配目录，符号链接不算目录）。
- 最终验收（main `2beaa9e`）：kagari `node --test` 268 pass；`node tools/check-repo.mjs` 7 gates；shellout host vitest 42 pass；Rust 16 个套件全绿、`cargo fmt --check` 干净；`accept-l1` 165 项 PASS、`accept-l2` PASS；`tsc --noEmit` 干净。
- 生效条件：`kagari-bash` 与新的 watchdog 阈值在**下一次 dsh-web 重启**后生效，重启由 owner 决定，本轮不碰生产进程。

## 2026-11-20 15:25 收尾补两条验收（旧库迁移 / 与 spec 的两处偏差）

- 补上 spec §11.7 要的「迁移在旧库上幂等」用例：手工建一张没有 `owner` / `job_ref` 的 `sup_runs`，插入一行老数据，再用新代码 `Store::open` —— 列被补上、老行读出来 `owner` 为空、重复打开不再改。Rust bin 用例 79 → 80。
- 与 spec 的两处**有意偏差**，记清楚免得日后对不上：
  1. spec 的 D1 说要改生产 profile 的 `shellout.local` 两行；实现改为把预算写死在 `kagari-bash` 里（`FOREGROUND_BUDGET_MS = 60_000`），因此**一行 profile 都没动**。理由：预算属于工具行为，放 profile 会让「谁能改预算」这个问题重新出现。
  2. spec 的 D6.6 说扩展 `accept-l2`；实现把等价（更强）的覆盖放进 `packages/shellout/host/tests/shell-tool-sup.spec.ts`——真控制器 + stub-ssh + 对 ssh 日志行数断言「结算后的读不再产生调用」。`accept-l2` 本身保持原样并通过。

## 2026-11-20 15:50 修一个改名漏网：`wait_agent` 的标题永远显示「等待 0 个子会话」

- 现象（owner 报）：等一个子会话时，工具行显示「等待 0 个子会话」。
- 真因：`client.js` 的 `toolTitle` 仍在读旧参数名 `args.agent_id`，而工具在更早的参数对齐里已经改成 `args.agent`——计数拿不到就恒为 0。工具本身没问题（`wait_agent` 只认**直接子会话**，非子会话会抛 "not a direct child"）。
- 修法：两种名字都读（`args.agent ?? args.agent_id`），旧卡片也能正确显示；补一条回归断言覆盖字符串、数组与旧参数名三种形态。
- 证据：`client.test.mjs` 16 用例通过；全仓 269 pass / 0 fail；`check-repo` 7 gates。
- 生效方式：`client.js` 由 `dsh-web` 直接从 `/root/code/dsh-kagari`（指向本仓库）提供，刷新页面即可看到，无需重启。

## 2026-11-20 16:20 被 held 的命令不该在过期时推消息

- 现象（owner 报）：一条被 admission 扣住的递归删除命令，十分钟后过期时推了一条 `finished [status: killed, held-expired]`。命令从未执行，这条消息是纯噪音。
- 机制（宿主原文 `jobs/tool-jobs/src/index.ts:424`）：`if (killedByModel.delete(job.id) || event.awaited) return` —— **结算若释放了一个仍在等待的 `ctx.jobs.wait`，宿主就把它判为「已送达」，不再推送**。
- 修法：held 作业登记后立刻挂一个长等待（7 天，远超 10 分钟 TTL）。于是：
  - 不理会 → 到期静默结算，不推消息；
  - `job_bypass` 放行 → 先 abort 那个等待，再跑命令，**真正执行后的完成通知照常推送**。
- 顺手删掉 `job-watchdog` 里从未被调用的 `startWaiter`：注释写着「显式 policy 接管最终通知」，但没有任何调用点，属于旧设计残留，留着会让人以为这条契约还在。
- 证据：`admission.test.mjs` 18 用例（新增两条：放行后 waiter 被 abort、未放行时保持挂起）；全仓 271 pass / 0 fail；`check-repo` 7 gates。

## 2026-11-20 16:50 毫秒还是秒：删掉那一个真正没意义的参数

- owner 提出「很多 wait 命令用毫秒，但我们是秒级策略，毫秒没意义」。
- 结论：**不统一改成秒**。理由是单位一致性压在 `job_output` 上——它是宿主工具，参数就是 `timeout_ms`、上限 60000，我们改不了也不想为此去 shadow 一个宿主工具。把 `wait_agent`/`node`/`python` 改成秒，会让相邻两个作业族工具用不同单位，`timeout_ms: 5` 这种笔误变成等 5 毫秒就返回，比多打几个零危险得多。
- 真正没意义的那一个已经删掉：`bash.timeoutMs`。它是「接受即忽略」——模型写 `900000` 期待十五分钟，实际永远是 60 秒；与其保留一个撒谎的参数，不如让它不存在。删掉后 `bash` 的参数面是 `command / description / workdir / run_in_background`。
- 顺手把剩下三个 `timeout_ms` 的说明改成「毫秒 + 人读时长」：`300000` = 五分钟（默认与下限）、`3600000` = 一小时；`60000` = 一分钟（默认）、`600000` = 十分钟（上限）。模型不用自己换算。
- 证据：`bash.test.mjs` 改成断言「参数面里没有可以抬高预算的东西」；全仓 271 pass；工具面基线已刷新；`check-repo` 7 gates。

## 2026-11-20 17:00 单位问题定案：保持毫秒，只把说明写清楚

- owner 追问「全部统一成秒就没有这个错误了吧」。查清后确认：宿主里带 `timeout_ms` 的工具只有两个——`job_output`（在用）和 `wait_agent`（已被我们的同名工具替换、未挂载）。所以「全秒」的拦路虎只有 `job_output` 一个。
- 选择与代价摆过：接管 `job_output`（250–300 行，复刻读游标/渲染/通知抑制）能彻底消除单位混淆；维持毫秒则零风险但保留那一类笔误。
- **owner 决定：维持毫秒，只改描述。** 因此不动任何单位，只做两件事：
  1. 我们自己的四个工具里，`bash` 的 `timeoutMs` **直接删掉**（它本来就是「接受即忽略」）；
  2. 其余三个 `timeout_ms` 的说明统一成「毫秒 + 人读时长」：`300000` = 五分钟（默认/下限）、`3600000` = 一小时、`60000` = 一分钟、`600000` = 十分钟（上限）。
- 宿主 `job_output` 的说明改不了；我们的 `job-wait` 仍是唯一把关点：超过 `maxWaitTimeoutMs` 的请求在开跑前被拒，消息里点名 `timeout_ms` 上限。
- 环境坑记一笔：在 main 里跑 `packages/shellout/host` 的 vitest 时，两条后台用例报 `status: failed`——真因是 `runner-rs/target/debug/dsh-shellout-runner` 是**旧二进制**（早于 `supStart`），不是代码问题；`cargo build --bins` 后 42 pass。这套测试依赖最新的 runner 二进制，改过 Rust 就必须先重建。

## 2026-11-20 17:40 工具面瘦身：node + python 合并为 `script`，两段描述压短

- 起因：owner 关心 token。量出来的账：`node` 与 `python` 的参数 schema **逐字节相同**（各 1,167 字符），每轮请求发两遍；`bash` 描述 605 字符、`subagent` 1,269 字符。
- 结果：工具面 10 → 9，`node`/`python` → 一个 `script`（`language: "node" | "python"` 必填）；`bash` 描述 605 → 约 390；`subagent` 1,269 → 约 750，并删掉 `describeRoles()` 里与描述重复的一句。
- 同步：`runner.test.mjs` 全部调用点、`spawn.test.mjs` 的描述断言、`discipline` 提示词里的「read/glob/grep/edit/python/node tools」、`docs/mechanisms/execution-and-jobs.md`、`packages/kagari/README.md`、`docs/architecture.md`、工具面基线。
- 证据：`node --test packages/kagari/tests/*.test.mjs` → 271 pass；`check-repo` 7 gates；`check-docs` 85 文件通过。
- 双塔 review 的运行时限制（记录而非假装）：`agentport:codex` 在本会话**无法返回**——两次 probe 都报 `subagent returned invalid output: value is not lossless JSON`，但子会话确实起来了并回了 "ok"（settlement notice 收到了）。也就是说外部 provider 的 spawn 结果序列化失败，工具报错而工作照做。两席 review 因此退回到宿主 provider（`pai-ds` / `deepseek-flash`），模型多样性缺失，按纪律记录在此。
- 这个序列化 bug 是**真缺陷**，与本次改动无关但优先级不低：调用方看到失败、实际已派活，会重复派发。已留待单独一轮修（在 `plugins/spawn` 的返回值上定位）。

## 2026-11-20 18:20 双塔 review 结果与更正（工具面瘦身，PR #54 → `bb47f42`）

- 两席 review 分别跑在**契约轴**与**行为轴**，互不可见；首轮结论：契约 `fail`（1 blocking + 4 should-fix + 5 nit）、行为 `fix-then-pass`（1 should-fix）。修完后再各自复审：契约 `pass`、行为 `pass`。
- 契约轴真正抓到的**真问题**（我自己漏的）：
  1. `discipline` 的「远程 host 是 shell/python/node 的参数」这句没改，仍在教模型调用已删除的工具；
  2. `subagent` 描述被我压窄了两条规则——「只合并 blocking」应为「blocking 与 should-fix」，且丢了「只有 Lead 可 reassign」；
  3. 门禁 `RETIRED_REFERENCE` 不认识这次改名，所以第 1 条能一路绿灯。现在它同时认反引号形式与调用形态（`python(` / `node(`），且不误报 `node_modules` / `Node.js or Python`。
- 行为轴抓到的**覆盖缺口**：远程 node 用例没有断言解释器选择，所以「永远用 python3 跑」的实现也能过；现在断言命令以 `node '` 开头。
- 数字更正（原记录写错，只追加不重写）：bash 描述 **574 → 539** 字符（不是 605 → 390），subagent **1,226 → 821**（不是 1,269 → 750）。合并 node/python 省下的是每轮一份 1,167 字符的重复 schema——这一项是准确的。
- 最终：工具面 9 个；`node --test` 272 pass；`check-repo` 7 gates；`check-docs` 85 文件。
- 运行时限制（记录，不假装）：两席本应跑在 AgentPort（`agentport:codex` / `gpt-6.1-sol`），但本会话该 provider 无法返回——两次 probe 都是 `subagent returned invalid output: value is not lossless JSON`，而子会话实际已经起来并回了话。两席因此退到宿主 provider `pai-ds` / `deepseek-flash`，模型多样性缺失。该序列化缺陷与本次改动无关，但会让调用方「看到失败、实际已派活」，需要单独修。

## 2026-11-20 18:45 行为轴复审：pass，剩四条 nit 收掉两条（PR #55 → `9efc578`）

- 行为轴第二轮的结论是 `pass`，并且它用**变异测试**证明了新断言有牙：把解释器写死成 `python3`、交换 scratch 扩展名、把 `languageOf` 放宽成任意字符串——三种改动都被现有用例抓住（分别落在 `^node '`、`.py`/`.mjs`、以及新增的 language 用例）。此外它跑了 44 个新旧差分用例，只有 6 处差异且都是有意为之（`python:`/`node:` → `script:` 前缀、无 args 时的标题回退）。
- 收掉的两条：
  1. **同一个工具里两套报错前缀**——`ensureOneSource` 用 `${language}:`，其余用 `script:`；语言是参数不是工具名，三处统一成 `script:`，并加一条测试钉住前缀。
  2. **悬空的交叉引用**——discipline 说「call shape 与 merge rule 在 `subagent` 描述里」，但恢复 merge rule 时没恢复 call shape；补回 `reviewer + consult, or reviewer twice with a different model`。
- 留着没做的两条（有意）：
  - 跨语言误用（`language: "python"` 配 `.mjs`）现在只在 `language` 描述里写成要求，不做扩展名校验；加校验会在「没有扩展名」这类情况下引入新的拒绝面，收益不抵风险。
  - `describeRoles` 不再重复「provider/model 来自调用点」；该事实仍在 `role` 参数描述里，重复才是要消灭的东西。
- 证据：main `9efc578` 上 `node --test` 273 pass / 0 fail，`check-repo` 7 gates。

## 2026-11-20 19:10 修掉 AgentPort spawn 的静默失败（PR #56 → `53893c7`）

- 根因定位：`plugins/spawn` 的返回值里，外部 provider 那一路写的是 `provider: route.external ? undefined : route.provider`——**显式的 `undefined` 键**。宿主的工具结果守卫要求「lossless JSON」，`undefined` 直接判违规，于是调用方拿到 `tool "subagent" returned invalid output: value is not lossless JSON`，而 child 已经在跑。后果比看起来严重：调用方看到失败会重试，同一份工作被派两次。
- 为什么只有 AgentPort 触发：内部 provider 走 `route.provider` 有值；外部 route 的名字本来就在 `backend`（`agentport:codex`）里，`provider` 是真的缺席。修法是把该字段按可选字段的惯例**省略**，`model` 同理。
- 回归测试不是摆设：`spawn.test.mjs` 新增 `assertLosslessJson()`（遍历结果，拒绝 `undefined`、函数、非 plain object/array），并断言 `"provider" in out === false`。把修复回退、只保留测试，用例立刻红；恢复后绿——这一点单独验证过，不是「我改完它绿了」。
- 证据：main `53893c7` 上 `node --test` 273 pass / 0 fail；`check-repo` 7 gates。
- 生效条件：preset 在启动时加载，**下次 host 重启后**才修好当前进程里的这条路径；在此之前 agentport spawn 仍会报同一个错。

## 2026-11-22 04:55 「卡在 wait_agent、列表里看不到 agent」的现场分析

- 现场是这个会话：`session-0ed202dc`（cwd `/data/user/nolanho/code/mint`，根会话，turn 58→59）。日志目录在 `<DSH_HOME>/sessions-jsonl/`，不是 `sessions/`——找现场时先确认这一点。
- 实测到的**真实状态**：
  1. 确实有一条 pending 的 `wait_agent`（seq 8380），目标两个 depth-1 子会话 `0e51b8cd`（agent-8）、`943aa9fa`（agent-9），窗口 900000ms；
  2. 两个子会话当时**真的在跑**（各自日志末尾是几十秒内的 `step/start`）；
  3. 该会话的 `subagent/catalog` 有 **12 条**子会话记录，`list_agents` 早先调用也正常返回过内容；
  4. 两个子会话随后**以错误结束**：`turn/end { kind: "error", message: "ds-31500: Prefill server error" }`；
  5. 结算通知**正常送达**（seq 8405/8406/8416/8417：「agent-8 failed before it finished」）。
     所以「列表里没有 agent」不是 kagari 记录缺失，而是那一刻子会话要么在跑、要么已 errored；工具与通知链路的记录都对得上。
- 真正该修的是**等待姿态**：这个会话连续 5 次用 `wait_agent(timeout_ms: 900000)` 等同一个子会话，累计约 75 分钟把回合钉死；随后又一次 900000 等两个子会话。`wait_agent` 允许一小时的上限，等于鼓励模型把整轮对话耗在阻塞上，而结算通知本来就会开启下一轮。
- 改法（PR 见下）：
  - `wait_agent` 上限 3600000 → **600000**（十分钟），描述里写明「更久的等待没有意义，收工让通知开下一轮」；
  - turn-guard 的提示改成**先收工**，`wait_agent` 只在「这一步确实需要结果」时短暂阻塞；
  - discipline 的上限句同步（3600000 → 600000），并补「别把回合烧在长等待上」；
  - client 行内 `elapsed / limit` 的上限同步为 600000。
- 证据：`node --test packages/kagari/tests/*.test.mjs` → 275 pass；`check-repo` 7 gates。

## 2026-11-22 06:10 「等待中却看不到 agent」的根因：三个面三套存活判定（PR #59）

- 上一轮只修了等待姿态，没修判定口径。这次把三个用同一份子会话清单的地方摆在一起看，问题就露出来了——**同一个孩子，三个面三套判定**：
  | 面                                                                              | 旧规则                                                   | 后果                                                       |
  | ------------------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------- |
  | `turn-guard`                                                                    | 活 Agent 为 running **或** catalog `activity` 为 running | 一条过期的 catalog 行就能把回合钉住，而列表那边说 inactive |
  | `list_agents`                                                                   | 活 Agent 说了算；只有 external 行才回退到 `activity`     | 与守卫不一致                                               |
  | `wait_agent`                                                                    | 只看活 Agent，完全不看 `activity`                        | external 孩子永远判 ready，只能靠日志折叠兜底              |
  | 用户看到的「守卫说有 1 个在跑、列表里一个都没有」正是第一、二行打架的直接结果。 |
- 修法：把判定收敛成 `lib/subagents.js` 的 `childStatus(ctx, child)` 一处，三个面都调它。规则本身沿用列表既有的、已被测试钉住的那条：**活 Agent 权威**（`activity` 只表示 Session 存在，不表示这一轮开着）；只有 external 孩子在没有活 Agent 时（轮次之间本来就没有）才用 `activity`；native 行没有活 Agent 就是 inactive。
- 回归网不是各测各的：`control.test.mjs` 新增一条**跨面一致性**测试，四种 fixture（native 在跑 / native 空闲但 activity 过期 / external 轮次间 / external 空闲）同时断言 `childStatus`、`isRunning`、`list_agents.status` 三者一致。要修的就是「它们会不一致」，所以测试也钉在一致上。
- 类型检查（渐进式，不引入构建）：`packages/kagari/tsconfig.json`（`checkJs` + `strict` + `noEmit`，`include` 当迁移清单），新增 `pnpm --filter dsh-kagari typecheck`；首个纳入清单的文件就是这次的 `lib/subagents.js`（JSDoc 补全，`tsc` 干净）。依赖只加 `typescript@^5.9.0` 到本包 devDependencies，lockfile 3 行。
- 证据：`node --test packages/kagari/tests/*.test.mjs` → 276 pass；`node tools/check-repo.mjs` → 7 gates；`tsc -p packages/kagari/tsconfig.json` → exit 0；`check-docs` 通过。

## 2026-11-22 06:45 「彻底 review」第二处：interrupt_agent 看不到没有常驻 Agent 的孩子（PR #60）

- 顺着同一条线索把所有读「孩子状态」的面过了一遍（`grep` `status === "running"` / `agents.get(` / `activity === "running"`），除已收口的守卫/列表/等待三面，剩下两处都是作业域（`job-watchdog`、`bash` 的 job view），口径正确不用动。
- 真发现的是 `interrupt_agent`：成员校验走共享的 `directChildren`（没问题），但打断只看 `ctx.agents.get(id)`——**external 孩子轮次之间根本没有常驻 Agent**，于是对一个守卫和列表都说 running 的孩子返回 `interrupted: false`，还是静默的。宿主其实有 `subagents.interrupt(targetId, { kind: "ancestor", agent })`，manager 级、外部后端也收得到，且「目标不存在」是合法 no-op。
- 改法：优先走 manager 级 `interrupt`（外部孩子也能收到信号），`interrupted` 用共享的 `childStatus` 判定「打断的是不是正在跑的孩子」；只有服务没有 `interrupt` 时才回退到常驻 Agent 的 `cancel`。`UNAUTHORIZED`（不是自己的孩子 / 已结算）如实报 `false`，不再假装成功。
- 测试：新增「没有常驻 Agent 的 external 孩子也能被打断」「manager 拒绝时报 false」；原来的三条 cancel 用例改用 `noManagerInterrupt` 显式测回退路径——它们钉的是回退分支，不是主路径。
- 证据：279 pass / 0 fail；7 gates；`tsc` 干净。

## 2026-11-22 07:30 文档补图：job 管线与 subagent 交互（PR #62）

- 顺带纠正文档里一处**过期结论**：`docs/mechanisms/execution-and-jobs.md` 还写着「timeout promotion 已关闭：前台超时直接 killing」，而 `bash` 现在用 `onExpiry: "none"`（不装 deadline）+ `jobs.wait(60s)`，到点是 **promoted 且不杀进程**。宿主的 `ShellExec` 契约原文：「`onExpiry: 'none'` arms no deadline; `'kill'` kills at expiry」（`api-catalog.ts:3602`）。
- 新增两张 ASCII 图（都是把已实现行为写清楚，不是设计愿景）：
  1. `execution-and-jobs.md`：前台/后台只差「谁在等」的调用链，以及 admission → jobs.start → wait/promoted → 通知/watchdog 的完整管线；
  2. `subagents.md`：一次派发的完整交互（spawn 返回值 → catalog → 结算通知 → wait/send/interrupt/list），以及「三面共用 `childStatus`」的判定图。
- 澄清了一个容易问错的点：**exit guard（turn-guard）只覆盖 subagent**，不覆盖 job；job 的对应物是 watchdog 的 `uncollected`/`stalled`，因为 job 结算由宿主 completion notice 负责，不需要 parent 停在 turn 里。
- 证据：`node tools/check-docs.mjs` → 83 文件通过；`node tools/check-repo.mjs` → 7 gates。

## 2026-11-22 09:10 对照 omp / codex 之后砍掉 watchdog 的心跳（PR #64）

- 研究结论（本机实测，不是记忆）：
  - **Codex**：`exec_command` 用 `yield_time_ms` 早退，回一句 `Process running with session ID <id>`，之后由模型自己 `write_stdin` 去读；提示里写着「prefer longer waits (minutes) to avoid busy polling」。也就是说**从不主动叙述状态**，也没有「任务还在跑」的提醒。
  - **omp**：后台任务是守护进程管的 unit（`omp ps` 支持 `list/info/logs/stop/kill/restart/send`，mode 有 `persist|session|detached`），结果是**作为新一轮**送回会话——「start another turn in the same session with each job's result」；后台工作没排空之前会话不 settle。
  - 两者都没有周期性「还在跑」推送。结果由完成投递承担，状态只在模型主动问的时候给。
- 因此改 kagari 的 job watchdog：删掉 `progress`（周期性「仍在产出」）、`attention floor`（周期性「没人管」）、`uncollected`（结算后「你没读」——完成通知已经投递过同一件事），只留 `deadline` 与 `silent` 两个**各报一次**的事实。这两个是宿主不会说、且意味着「完成通知可能永远不来」的情况。
- 组成里 `job.attentionFloorMs` 一并删除；`docs/mechanisms/watchdog.md` 的触发表换成「两个事实」并附上 omp/codex 的对照表。
- 证据：`node --test packages/kagari/tests/*.test.mjs` → 277 pass；`check-repo` 7 gates。

## 2026-11-22 10:20 job_wait：用工具等条件，替代 shell 轮询循环（PR #65）

- 事故模式（owner 复述的真实案例）：模型起一个生产者写日志，再用 `timeout 3600 bash -c 'while ! grep -q ready run.log; do sleep 10; done'` 轮询。生产者早就死了，循环却只能睡满自己的 deadline——一小时的回合花在一个早已为假的事实上，价值为零。
- 根因不是「模型忘了看」，而是**shell 循环看不见生产者状态**：`grep` 读的是文件，文件不会说话；而 job 是 harness 的对象，它的结算事件一定会到。
- 所以补一个工具（`plugins/job-condition`，工具名 `job_wait`）：等 job 输出匹配（字面量或正则）或等它结束。三种答案——
  - `matched`：匹配上了，马上返回（带匹配附近的输出尾部）；
  - `settled`：job 已结算但没匹配，**立刻返回**，这就是 shell 循环没有的 fail-fast；
  - `timeout`：还在跑且窗口用完，job 继续跑，可以再等一次。
    窗口默认 120 秒、下限 1 秒、上限 10 分钟（与 `wait_agent` 同口径）。
- 配套两道防线：admission 新增 `poll-loop` 规则（`timeout` ≥100 秒 + `while/until` + `sleep` → held，理由直接点名 `job_wait`）；discipline 新增一条纪律「等条件用 `job_wait`，不要用 shell 循环」。
- 过程失误（记录，不掩饰）：我先按 `job-wait` 目录名写新插件，**覆盖了 main 上已有的同名插件**（它是 `job_output` 等待上限的守卫）。已用 `git show main:` 恢复原文与它的测试，新插件改名 `job-condition`（组成里与 `kagari-job-wait` 并存，注释写明两者分工）。教训：目录名撞车要在动手前查，不能只看「文件不存在」就 `write`。
- 证据：`node --test packages/kagari/tests/*.test.mjs` → 285 pass / 0 fail（新增 8 条：匹配、结算即返回、无 match 等结束、超时、正则、输入校验、错误前缀、poll-loop 规则）；`check-repo` 7 gates。

## 2026-11-22 11:30 job_wait 上限收到 5 分钟 + 可交互 job（PR #66）

- 上限：`job_wait` 的 `MAX_TIMEOUT_MS` 600000 → **300000**（五分钟）。理由：条件等待是与生产者的会合，不是观察窗口；超时后 job 还在跑，可以再等一次，一次等十分钟只会把「生产者永远不来」这件事藏起来。discipline 与工具描述同步。
- 交互式：确认现有两个执行接缝的 stdin 都是**一次性**的（`ShellExecSpec.stdin` 单个字符串；`ShellProcess` 无写流；shellout 的 stdin 是调用时 payload）。但宿主下一层可以：`ctx.subprocess.spawn` 在 `stdio.stdin: 'pipe'` 时返回的 `SubprocessHandle` 带可写 `stdin`，输出 reader 按偏移且互不消费。所以不需要改宿主仓，写插件即可：
  - `job_spawn({ command, workdir?, description? })` → `bash -lc <command>`，注册成普通 job（`job_output` / `job_kill` 不变），保留句柄；
  - `job_input({ job_id, text, close? })` → 写 stdin（缺换行自动补，EOF 用 close）。
- 安全：插件挂在 admission 的 isolate 组里，spawn 前复用 `kagariAdmission.judge`，`forbidden` 直接抛（同一错误码），`held` 放行——交互式会话本身就是「明确要求」，held 的意义就是让人或模型显式开口。
- 证据：292 pass / 0 fail（新增 7 条交互式用例：注册与 reader、写 stdin 补换行、EOF 后句柄失效、forbidden 不 spawn、held 放行、非交互 job 报错、空命令报错）；`check-repo` 7 gates；工具面 10 → 12。

## 2026-11-22 12:40 「held 到期静默」其实从未生效（PR #67）

- 触发：一条真实通知 `background job bash-536f8f0c4ad24bb5 (bash: …) finished [status: killed, held-expired]`——正是 `e7bc215` 声称已经消掉的那种噪音。
- 现场取证：本会话日志里该 job 的 `job/settled` 事件为 `{status: killed, cause: producer, producerReported: true, detail: held-expired}`；宿主 `jobs-local` 的判定是 `awaited: waitResolvers.length > 0`（`jobs-local/src/index.ts:644`），也就是说结算时**没有任何活跃 waiter**。
- 根因：admission 在 `run: (job) => {...}` 里布安静等待，而宿主 `start()` 是**先**调用 `spec.run(handle)`、**后**才 `store.set(id, job)`（`jobs-local/src/index.ts:252` vs `:281`）。因此在 `run` 里 `ctx.jobs.wait(job.id, …)` 必然抛 `JOB_NOT_FOUND`，再被那行 `.catch(() => {})` 吞掉——waiter 从来没注册上，静默从未生效。
- 修法：`wait` 移到 `start` 返回之后（`silence` 控制器提前声明，释放路径仍能 abort 它）；`.catch` 不再静默，改为 `ctx.logger.warn`，因为「没人 await 的 waiter 丢了」正是这类 bug 的形态。
- 测试为什么没抓住：假 registry 在 `run` 里就允许 `wait`，与真实顺序不符。已让假 registry 复刻真实顺序（未提交前 `wait` 返回 rejected），修正前该用例变红、修正后绿。
- 证据：292 pass / 0 fail；`check-repo` 7 gates。生效需重启 dsh-web。

## 2026-11-23 03:40 sup 的 PTY：跨重启的交互式地基（PR #68）

- 结论先行：**能做，而且不需要碰宿主仓**。`sup` 的 supervisor 本来就活到 run 结束（`run_supervisor` → `supervise`），所以它天然可以攥住一个 pty master；`sup start` 的 stdin 从「脚本文件」改成「终端」即可，`read` 的偏移语义不变。
- 本次落地（runner-rs）：`start --pty`、`sup write <name>`（把本进程 stdin 灌进控制 FIFO）、`sup resize <name> <cols> <rows>`；新模块 `sup/pty.rs`：openpty + 控制 FIFO + `poll()` 单线程泵（master→stdout 文件、control→master、每 10 拍读一次 size 应用 TIOCSWINSZ），SIGTERM/SIGKILL 与 deadline 逻辑沿用。
- 输出语义：pty 会把 stdout/stderr 合流、并且回显输入，两者都原样落进 `stdout`；pty run 的 `stderr` 留空，不假装分流还在。
- 写代码时踩到两个真 bug，都是「测试通过但人会看到问题」的类型：
  1. supervisor 没忽略 **SIGPIPE**：slave 关闭后往 master 写会直接杀死 supervisor，于是 job 永远停在 `running`、没有 rc。已 `signal(SIGPIPE, SIG_IGN)`。
  2. supervisor 自己的 0/1/2 也曾 dup2 到 **slave**：终端因此永远「有读者」，结算后的 drain 永久阻塞。改成只在**子进程**里 dup2，supervisor fork 后关掉 slave。
     另有一个契约问题：pty 模式下 supervisor 会继承调用方的 stdout，`sup start` 的调用方（或测试的 `wait_with_output`）永远等不到 EOF。已把 supervisor 自己的 0/1/2 指向 `/dev/null`。
- 证据（本机实跑）：`start --pty` → `write "ping"` → `read` 同时看到终端回显与程序输出（`ping` / `got: ping`）→ `kill` → `state=settled rc=signal:TERM`；`cargo test` 全绿（新增 2 条：pty 往返、无终端时 `write` 拒绝），`cargo fmt --check` 干净，`node tools/check-repo.mjs` 7 gates。
- 尚未接线（下一增量）：shellout host 服务的 `supWrite`/`supResize`，以及 kagari 侧 `job_spawn` 的 `host` 参数与 `job_input` 的分派（本地 `ctx.subprocess`、远端 `sup write`），再加上 `kagari-shell-adopt` 对 pty run 的收养——那一步做完，「重启后还能接着打字」才真正闭环。

## 2026-11-23 05:10 三步接线：supWrite/supResize → host 服务 → kagari 走 sup（PR #69）

- 第 1 步（runner-rs）：`RunRequest` 加 `pty`，`launch` 在首位插 `--pty`；`SupService::write/resize` 复用 `invoke`（stdin 走 ssh/本地通道）；RPC 新增 `supWrite`（base64 载荷，`store.sup_get` → `host_from_row`，与 `supRead` 同一套解析）与 `supResize`。
- 第 2 步（host 服务 + protocol）：`SupRunRequest.pty`；新增 `SupWriteRequest/Response`、`SupResizeRequest/Response`；`HostService.writeRun/resizeRun`。
- 第 3 步（kagari）：
  - `job_spawn` 加 `host` 参数；**有 shellout 就优先走 sup PTY run**（真终端、跨重启可写），没有则退回本地子进程（管道、无终端、随进程死）——两条通道都保留，因为组成可能没挂 shellout。
  - `job_input` 分派：本地写 `handle.stdin`；否则 `writeRun`，`close` 在 pty 上变成 Ctrl-D 字节（关流会直接挂断终端，不是 EOF）。
  - 新增 `plugins/lib/pty-runs.js`（job → run 映射），`kagari-shell-adopt` 收养 run 时登记，因此**重启后 `job_input` 仍能往同一个终端写字**。
- 期间修掉一个自己的坑：`handles`/`runs` 是模块级状态，两个测试互相串（上一个用例的本地 job 让下一个用例走了错误分支）。已改为每次 `apply` 清空，并抽成共享映射模块。
- 证据：kagari `node --test` 297 pass（新增 4 条：sup 通道 spawn、Ctrl-D、无 shellout 时 host 报错、本地回退；shell-adopt 新增映射用例）；`cargo test` 全绿（32+16+4+28+13）、`cargo fmt --check` 干净；shellout host `vitest` 15 pass；kagari `tsc` 干净；`check-repo` 7 gates。
- 未验证（诚实标注）：真实远端 PTY 的端到端（需要目标机 + dsh-shellout 重启后），以及「重启后 `job_input` 继续写」的实机验证——本轮只有单测与新代码路径。

## 2026-11-24 06:30 Agent Teams 绑定改成一次调用（PR #84）

- 起因：查「Agent Teams 为什么没人用」。先纠正自己的错误结论——之前说 docs 会话有 350 次调用，那其实是 prompt 里重复携带的工具 schema；精确判据（`"name":"team_task_create","arguments"`）在最新 300 会话里 **0 命中**，最新 700 会话里只有 3 个会话各 1 次（都是查板子）。
- 根因有三条，最硬的一条是**提示词承诺了不存在的调用**：纪律文本写着 `subagent({ task_id })`，而 `plugins/spawn` 根本没有 `task_id` 参数、`additionalProperties: false`、也没有注入 team 服务。模型照做只会失败，然后退回三步手工流程，中间还有「child 在跑、任务无主」的窗口。
- A（让承诺成真）：`subagent` 新增 `task_id`。建子会话**之前**校验「ready 且无 owner」，不满足就拒绝（不会先起一个无主 child）；建完立刻 `reassign` 给新 child（`owner: childId`）；结果带回 `taskId` + `taskRevision`；绑定失败不丢 child，返回 `childId` + `taskBindError` 让 Lead 用当前 revision 重试一次。
- B（砍记账）：完成从「`team_task_get` → `team_task_update`」两次调用变成**一次**——revision 直接用 spawn 结果里的 `taskRevision`。纪律文本与 `docs/mechanisms/subagents.md` 同步改写，删掉「两步之间有一小段无主窗口」那段已经不存在的历史。
- 证据：336 pass / 0 fail（新增 4 条：绑定成功带 revision、blocked/owned 在起 child 之前拒绝、无板子报错、绑定失败保留 childId 与原因）；`check-repo` 7 gates；工具面 13（含他人新增的 `skill_index`）与基线一致。

## 2026-11-24 08:10 wait_agent 的卡片不再倾倒原始 JSON（PR #90）

- 现象（owner 截图）：`wait_agent` 的卡片头部是本地化的「等待 2 个子会话 · 00:54 / 10:00」，展开体却是 `输入 {"agent": [...], "timeout_ms": 600000}`。
- 根因：`plugins/agent-wait` 的工具定义里**没有 `presentCall`**。宿主的通用卡片在没有 presentation 时把参数原样当 JSON 打印（`ToolRow` 里 `inputRaw` 走 `formatToolBody`）。同预设的其它工具（`subagent`、`list_agents`、`job_wait`、`job_spawn`、`job_input`、`job_bypass`）都有 `presentCall`，所以只有它难看。
- 修法：给 `wait_agent` 补 `presentCall`——`card: "generic"`、标题 `Wait for 2 children (10m cap)`（低于下限时按 5 分钟报，因为 `resolveTimeout` 会把 90 秒抬到 300 秒）、内容把引用逐行列出；顺带一个 `shortDuration` 让 600000 显示成 `10m` 而不是 `10m 0s`。
- 与上一条不同：`presentCall` 在**宿主进程**里执行，所以这条要**重启 dsh-web** 才生效；客户端插件（#88）那条不用。
- 证据：338 pass / 0 fail（新增 1 条断言标题与内容，含「低于下限报 5m」）；`check-repo` 7 gates。

## 2026-11-24 09:00 渲染面审计：还有哪些工具在倾倒原始 JSON（PR #91）

- 判据来自宿主而不是猜：`ToolRow` 只有在 `card === null` 时才用 `formatToolBody(variant, 原始参数)`；`card` 来自工具的 `presentCall`（或宿主的专类行）。宿主只把 `bash/pwsh/read/read_image/web_fetch/web_search/grep/glob/write/edit/apply_patch/run_code/cordis_*` 归到专类，其余落到 `others` —— 所以**没 `presentCall` 就是 JSON 倾倒**。
- 审计结果（kagari 自己的 13 个工具）：

  | 工具                                                                                                                               | 调用卡             | 说明                               |
  | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ---------------------------------- |
  | `bash`                                                                                                                             | 宿主 `bash` 专类行 | 不需要 `presentCall`               |
  | `script` / `subagent` / `interrupt_agent` / `send_message` / `list_agents` / `job_bypass` / `job_wait` / `job_spawn` / `job_input` | 有                 | 本次无需改动                       |
  | `wait_agent`                                                                                                                       | 上一轮补上（#89）  |                                    |
  | `skill_index`                                                                                                                      | **缺** → 本次补    | 参数是空对象，卡片会打出 `输入 {}` |

- 本次改动：`skill_index` 加 `presentCall`（标题 `Skill index`，不再露 `{}`）与 `presentResult`（正文即 `renderIndex` 的可读清单）。
- 宿主那一侧顺带查了：`ask_user_question`、`present`、`team_task_*`、`todo_write` 的 `presentCall` 也不在定义里，但它们各自有 keyed toolview 或专类行（`ask-question-row`、`todo-row`、`ui-agent-team` 面板等），不属于我们能改的范围，也不构成缺陷。
- 证据：339 pass / 0 fail（新增 1 条断言 skill_index 的两张卡）；`check-repo` 7 gates。同样需要重启 dsh-web 生效（`presentCall` 在宿主进程里跑）。

## 2026-11-24 09:40 job_wait 的参数改成扁平，消掉一类必犯的 JSON 语法错（PR #92）

- 现场：模型这样调用 —— `{"job_id": "...", "match": { pattern: "cases passed" }, ...}`，`pattern` 没加引号。宿主的工具参数按严格 JSON 解析，于是整个调用在**到达工具之前**就失败：`Expected property name or '}' in JSON at position 47`。
- 责任不在模型"不小心"：schema 里 `match` 是 `anyOf: [string, { pattern }]`，**嵌套对象字面量本身就是陷阱**——手写嵌套 JSON 时会漏引号。只要还把对象形态写进 schema，这一类错误就会重复出现。
- 改法：schema 只留两个扁平字段 `match: string` + `regex: boolean`；运行时仍接受 `{ pattern }`（旧 transcript 与在途调用不至于立刻断），但不再对外宣传。`compileMatch(match, regex)` 相应扩展，非法正则仍报 `job_wait: invalid pattern`。
- 顺带审计：本预设其余工具的参数里没有"由模型手写嵌套对象"的形态（`wait_agent.agent` 是 string|string[]，`web_search.queries/channels` 是数组），所以这是唯一一处。
- 证据：340 pass / 0 fail（新增 2 条：`regex: true` 走正则、schema 里 `match` 是 string 且 `regex` 是 boolean；旧的 `{pattern}` 形态仍工作）；`check-repo` 7 gates。

## 2026-11-24 10:30 本地 detach 改禁跑，bypass 必须写理由（PR #94）

- 起因（owner）：`detached-process` 一直是 held，而模型把 `job_bypass` 当反射用——held 规则的实际强度等于「模型愿不愿意多写一次调用」。owner 要求直接禁止。
- 但不能一刀切禁：owner 那条被拦的命令是 **远端** 的（`pai.py … dlc job exec … -- sh -c '… nohup setsid … &'`）。DSH 的 job 只管理本机进程，远端容器里的守护进程只能靠 `setsid`/`nohup` 起来，`run_in_background` 在那里不是替代方案。禁掉等于删掉一项正当能力。
- 三处改动：
  1. 规则新增 `unless`（正则）——`detached-process` 改 `forbidden`，但对 `ssh|kubectl|oc|docker|podman|gcloud|pai.py|dlc*` 命中的命令豁免；
  2. 匹配改到**命令位**（行首、`;` `&` `|` 之后、`then/do/else/exec` 之后），因为 forbidden 没有逃生门：`grep "nohup"`、heredoc 里引用这个词都不该被永久拦住。这一条是写的时候被自己的规则拦两次才发现的——旧模式匹配纯文本，连 grep 的模式串都算；
  3. `job_bypass` 新增必填 `reason`（≥24 字符），写进结果与图示。反射式释放变成一次需要说明的判断；剩下的 held 规则（`recursive-rm` / `silent-wait` / `poll-loop` / `pipe-to-shell` / `unbounded-scan`）保留可释放，因为它们各自都有正当用法（`rm -r build`、长时间采集、管道安装）。
- 证据：343 pass / 0 fail（新增 3 条：本地 detach 被拒、远端三种形态放行、提及该词不触发；原有 bypass 断言补理由；两条旧测试改用仍为 held 的规则）；`check-repo` 7 gates。
- 生效需重启 dsh-web（规则与工具 schema 都在宿主进程）。

## 2026-11-24 12:10 外部子会话的运行状态徽标（PR #96）

- 现象（owner）：一个 21 个子代理的会话里，"正在跑的 subagent" 在列表里看不出来——灰点和已结束的一样。
- 查明：宿主对每一行**都算**了 `activity`（`catalogs` memo 里 `statuses.get(id)?.running ?? summaries[id]?.running`），然后在渲染时对 `external` 直接丢弃（`const activity = external ? undefined : …`）。数据在，只是不画。
- 改法（纯客户端，`packages/kagari/client.js`）：MutationObserver 盯住宿主的子代理面板，把 `aria-label` 匹配到 `mode: "external"` 的 catalog 行，再从 `sessions.list` 的 `byId[childId].running` 取状态，运行中的行尾插一个 `● 运行中` 徽标。未知则不画（宁可少一个，不要画错），并留一条 `console.debug` 说明是「没加载」还是「没数据」。
- 计划里被砍掉的 A（服务端自己注册 projection）：kagari 没有 zod 依赖，而 projection 的 `stateSchema` 是 zod；更要紧的是**宿主已经在算这份数据**，再写一份是重复。真正缺的通道是「子会话在不在客户端的会话列表里」——这一条用 B 就够，A 只会在没有 B 数据时才有价值，而它需要新增依赖或宿主改动。
- 同时否掉的一条 fallback：父会话日志里的 `subagent/start` / `subagent/end`。它们是进程内事件（`ctx.events.dispatch('emit', …)`），**不写 session log**，客户端永远读不到——写了就是死代码，已删除并把理由写进注释。
- 证据：345 pass / 0 fail（新增 2 条：运行中的外部行拿到徽标；未知行不画徽标）；`check-repo` 7 gates。浏览器插件改动，刷新页面即可生效，不需要重启。

## 2026-11-26 20:10 原生模型不许走 AgentPort（PR #98）

- 需求（owner）：用 `deepseek-flash` 的时候不要用 agentport。
- 理由在架构上就成立：`deepseek-flash` 是**宿主侧**的模型 id，`agentport:` 后面是另一套产品（codex / omp），它没有这个模型。把 id 传过去只有两种结局——那边报错，或者更糟：静默换成它自己的模型跑，回来的结果和调用方以为的不是同一个。
- 改法：`plugins/spawn` 在 `resolveRoute` 之后、**起子会话之前**判断 `external && NATIVE_ONLY_MODELS.has(model)`，直接抛错并给出两条正确出路（不传 provider 走原生 / 换成外部产品自己的模型）。常量 `NATIVE_ONLY_MODELS` 只放 id，是数据不是规则。
- 覆盖面：调用点显式传 `provider: agentport:*` + `model: deepseek-flash`、角色钉了外部 provider 而调用点覆盖 model，两条路径都被这一处拦住。
- 证据：348 pass / 0 fail（新增 1 条：外部+原生模型被拒且**没有起 child**，同一模型走原生路由照常工作）；`check-repo` 7 gates。生效需重启 dsh-web。
- 环境事故（顺带记录）：跑测试时 `/tmp`（tmpfs 57G）已 **100% 满**，`ENOSPC` 让一条无关测试报错。成因是 157 个 `/tmp/pip-unpack-*` 残留（7.3G）等历史垃圾。本轮改用 `TMPDIR=/data/user/nolanho/tmp/kagari-test` 绕过，没有删任何别人的文件。

## 2026-11-26 21:05 原生模型不写后端就落原生路由（PR #99）

- 上一版（#96）做错了方向：把 `deepseek-flash` + AgentPort 写成**报错**。owner 的意思不是拒绝，而是**默认**——不写后端的时候，这个模型就该落到原生路由，别被默认配置或角色拽去 AgentPort。
- 改法回到 `resolveRoute`：模型是原生 id 且调用方**没写** `provider` 时，`provider` 留空（= 宿主自己的默认路由），压过配置/角色的家族默认；显式写了 `agentport:*` 还配原生模型仍是自相矛盾，在起子会话之前拒掉，措辞改成「omit `provider`（then defaults to native）」。
- 新增覆盖：默认路由被配成 `agentport:codex`、调用方只写 `model: deepseek-flash` → 仍然 `backend: internal`。harness 的 `defaultRoute` 支持传对象了（原来只支持 false/固定值）。
- 证据：349 pass / 0 fail；`check-repo` 7 gates；工具面基线同步（`model` 参数描述改写）。生效需重启 dsh-web。
- 环境：`/tmp`（tmpfs）仍是 100% 满，全程用 `TMPDIR=/data/user/nolanho/tmp/kagari-test` 跑测试；仍然没有删任何人的文件。

## 2026-11-27 05:45 网关模型改 group/ 分组；DeepSeek 系一律原生（PR #101）

- 网关（magpie）重新组织模型组：id 全部变成 `group/<name>`，语义是**自动 fallback** 的路由组。实测 `/v1/models` 只返回 15 个 id（14 个 group + 一个 `auto/deepseek-flash`），旧的裸 id 里 `gpt-6-sol`、`gpt-6-luna`、`glm-5.3-flash` 已经 404，`deepseek-v4-flash` 403 未开通。
- profile 重写：8 个 provider 块的模型 id 全部加 `group/` 前缀；删掉 4 个已下线的条目；`agent-default-model`、压缩 `modelPolicies` 里的裸 id 一并改成 group 形式；contextWindow / maxTokens 按 `/v1/models` 回填。备份在 `cordis.patch.yml.bak-20261126-210155-group-models`。
- **踩坑（重要）**：第一版脚本把 agentport 块里的 `providers.omp.model` 也改成了 `group/gpt-6.1-sol`，而 `allowedModels` 仍是裸 id，于是 agentport 行在启动时抛 `model-not-allowed` **整个不激活**——外部子会话全挂。agentport 的模型 id 是**转发给外部产品**（omp/codex）的，不走 magpie，必须保持裸 id。已修正。
- 验证：隔离实例（`DSH_HOME=/tmp/dsh-verify3/home`，端口 3099）启动后 `dsh: warning: 1 entry did not activate`，唯一失败项是 `better-sidebar`（隔离环境用软链 node_modules 导致找不到 `@deepseek-ai/dsh-settings`，与本次改动无关），**agentport 正常激活**；HTTP 200；随后按 PID 停掉。
- 网关实测：14 个 group id 里 13 个返回 200（`group/grok-4.6` 要 ~29s 首字，`group/claude-haiku-5-5` 此刻 502/超时——正是「组内无健康后端」时组的表现，属网关侧）。
- kagari 侧：`NATIVE_ONLY_MODELS` 换成前缀判定 `isNativeOnlyModel()`（匹配 `deepseek-` 家族，先剥 `group/`），于是 `group/deepseek-flash`、`group/deepseek-v4-pro` 不写 provider 时都落原生路由；预设 `defaultModel` 改成 `group/deepseek-flash`。350 pass / 0 fail，7 gates。

## 2026-11-27 06:20 provider 收敛到 magpie；预设默认跟着改名（PR #104）

- owner 决定：删掉 `pai-*`、`pko-*`、`macaronai`、`glm-cn`、`gemini`、`mint-*` 这些 provider 行，全部换成网关 `magpie`（原生 openai-completions）+ `magpie-claude`（anthropic-messages）。它们本来就指向同一个 baseURL、同一个 key，只是拆成八个入口。
- profile 改动：`llm-pi-ai.providers` 从 8 行变 2 行。11 个模型进 `magpie`，3 个 Claude 模型进 `magpie-claude`。每个模型的 `name`/`contextWindow`/`maxTokens`/`input`/`reasoningEfforts`/`compat` 原样保留；原先写在 provider 级的 `reasoning`/`compat`（glm-cn）挪到它自己的模型上，不丢 `thinkingFormat: zai`。所有引用点（`agent-default-model`、压缩 `modelPolicies` 12 条、`subagent-model-selection-settings.allowedModels`）同步改名，`pai-ds|pai-gpt|pko-codex|macaronai|glm-cn|mint-alpha` 在文件里已零出现。
- **踩坑一**：PyYAML round-trip 把 `off: null` 写成了 `false: null`（YAML 1.1 把 `off` 当布尔），宿主按字符串键校验 `reasoningEfforts`，直接报 schema 错误、整行不激活。已把 6 个键改回 `off:`。
- **踩坑二**：合并脚本第一版把 `providers` 段按 4 空格缩进重写，丢掉仓库既有的 6 空格风格；且第一次尝试时用了会压缩序列缩进的 dumper，产出无法解析。改用 `increase_indent(flow, False)` 的 dumper 后恢复原样式。
- 验证：隔离实例（`DSH_HOME=/tmp/dsh-merge2/home`，端口 3099）启动日志 `dsh: warning: 1 entry did not activate`，唯一项是 `better-sidebar`（隔离环境软链 node_modules 导致，且生产本来就因版本不兼容跳过它）；`dsh web: http://127.0.0.1:3099`，HTTP 200；按 PID 停止、临时目录已清。
- kagari 侧（本 PR）：`defaultProvider` 从 `pai-ds` 改成 `magpie`——预设的默认路由必须指向部署里真实存在的 provider，否则所有不带 provider 的子会话会解析失败。工具描述与 README 的示例名同步。350 pass / 0 fail，7 gates。

## 2026-11-27 07:10 每个模型自带默认后端，写 provider 仍可覆盖（PR #106）

- owner 的取舍：允许调用方覆盖后端，但**提示词要说清默认就是最好的**，除非默认那条路出故障，否则不要替换。
- 实现：`kagari-spawn` 新增 `modelRoutes`（model id → `{ provider, reasoningEffort }`）。`resolveRoute` 里优先级是 `callerProvider` > `modelRoutes[model].provider` > `defaultProvider`；effort 同理。于是「只写 model」就直接落到该模型调过的后端（例如 Claude 三兄弟 → `magpie-claude`，其余 → `magpie`）。
- 提示词面同步（英文正文 + 中文注释）：`provider` 描述从「必填」改成「通常别写，每个模型自带默认后端，写它就是换人；只在默认失败或刻意 A/B 时才用」；`model` 描述补一句「省略 provider 用该模型默认后端，这是推荐调用」。
- 校验：`modelRoutes` 条目的 provider/effort 必须是字符串；**原生家族（`deepseek-*`）在表里配 AgentPort 直接报配置错误**——那种组合永远跑不起来，等到 spawn 才失败会把问题推给调用方。
- 证据：353 pass / 0 fail（新增 3 条：只写 model 命中表的 provider+effort、显式 provider 覆盖表、表里给原生家族配外部后端被拒）；`check-repo` 7 gates。

## 2026-11-27 08:30 PTC 实验预设 kagari-ptc（PR #108）

- 目标：比较「模型直接调工具」与「模型写一个程序调工具」。PTC 是 composition 级选择（一个 scope 只能一个 executor），所以做法是**同一份 composition 注册第二个 preset**，而不是加开关。
- 实现：`presets/kagari/ptc.yml` 只写要改的行（`tool-executor-ptc`），`preset.js` 的 `mergeRows()` 按 id 合并进主列表——400 行的 composition 只有一份，变体不会漂移。`loadPresets()` 返回两个定义，`src/index.js` 依次注册。
- 已验证：隔离 web 实例（独立 DSH_HOME + 端口）启动，`did not activate` 只剩 `better-sidebar`（与本次无关）；`check-repo` 7 gates；354 pass（新增 1 条断言变体只多出 `tool-executor-ptc` 一行、其余行完全一致）。
- **A/B 没跑成，卡在 preset 选择**：用 CLI 造会话时，即使把 `agent-preset-registry` 的 `default` 改成本次变体，新会话仍然落在 standard 那份 composition（persona 是 "AI agent powered by DeepSeek Harness"，工具是 `bash`/`apply_patch`/`exa_*`）。两边的任务结果因此完全等价（都是 2 次 bash、同一答案），不能作为对比数据。要拿到真数据，需要在 GUI 里显式选 preset 建两个会话，或者先弄清 `session/create` 路径上 preset 是怎么解析的。
- **两个踩过的坑**（都花钱买到）：
  1. profile 里 `session-persistence-index.root` 硬编码 `/root/.dsh/sessions-jsonl`。隔离实例照抄 profile 后，我造的测试会话直接写进了 owner 的生产会话库。已把这两条会话从生产库删除，并把隔离 profile 的三个存储路径改成 `/tmp/ptc-ab/<home>/…`。
  2. include 的 patch 行**整块替换 config**：先给 `agent-preset-registry` 写了一条只带 `selectedDefault` 的行，把必填的 `default` 抹掉，服务起不来，所有 preset 行跟着 pending——表现为「preset 明明注册了却不生效」。改配置时要么只留一条合并后的行，要么把必填字段一起写上。

## 2026-11-27 09:20 job_wait 上限降到 3 分钟，越界直接拒绝（PR #110）

- 起因（owner）：看到 `job_wait({ timeout_ms: 300000 })` 没被拦。查下来 300000 正是当时的上限（5 分钟），所以不是漏拦；但 owner 要的是 3 分钟，并且要求写错时**报错而不是静默压值**。
- 改动：
  1. `MAX_TIMEOUT_MS` 300_000 → **180_000**（3 分钟），默认仍是 120_000。
  2. `resolveTimeout` 不再 `Math.min/Math.max` 静默夹取：非数字、低于 1000、高于 180000 各自抛错，消息里点名越了哪条线并给出窗口。静默压值的代价是调用方以为自己等了 5 分钟，实际只等了 3 分钟。
  3. 提示词面同步：工具描述与 `timeout_ms` 参数说明改成「窗口 1000–180000，越界拒绝」；纪律文本 `job_wait caps at 300000ms` → `refuses anything outside 1000-180000ms`；机制文档补一段说明「想等更久就再调一次」。
- 证据：354 pass / 0 fail（`resolveTimeout` 的用例改成边界断言：180000 允许、180001 与 9999999 拒绝、10 拒绝、NaN 与字符串拒绝；两条原本用 300000/600000 的用例改到新窗口内）；`check-repo` 7 gates；工具面基线同步（只有参数描述变化）。
- 生效需重启 dsh-web。

## 2026-11-27 10:05 codex 子会话不记 token 用量，列表里恒显示 0 tok（PR #112）

- 现象（owner 截图）：子代理列表里 `review-2639-a2`/`agent-42` 显示 `0 tok`，`review-2639-b2`/`agent-43` 连时长都没有。
- 定位：这两条 catalog 行是 `mode: "external"`，子会话日志里 `usage` 出现 **0 次**；查 adapter 发现 `omp.ts` 与 `claude.ts` 都会把产品的 usage 事件转成 `{kind:"usage"}`，**`codex.ts` 完全没有**——codex 子会话因此一个 token 都不记，客户端按 `tokenUsage` 投影渲染出 `0 tok`（0 读起来像「什么都没干」，其实是「没人测」）。
- 改法：`turn/completed` 里读 `turn.usage`（codex 把整段 prompt 记成 `input_tokens`，缓存部分在 `cached_input_tokens`），拆成 `uncachedInputTokens = input - cached` 与 `cacheReadTokens`，与其它 adapter 的语义对齐；另外接住新版 app-server 的 `thread/tokenUsage/updated`（优先 `lastTurn`，退回 `total`），存在 sink 上，`turn/completed` 自带 usage 时以它为准，避免同一回合记两遍。
- 证据：agentport 118 pass / 0 fail（新增 2 条：`turn/completed` 带 usage 时拆出 200 uncached + 1000 cache read；只有流式通知时回落到 500/12）；`tsc --noEmit` 干净。
- 说明：已经跑完的历史子会话不会追溯补数——它们的日志里本来就没有 usage。重启后新起的 codex 子会话才有真实数字。

## 2026-11-27 11:10 codex adapter 全量审计（PR #114）

- 起因（owner）：`0 tok` 那类问题太蠢，要求彻底查一遍 codex adapter。
- 方法：拿 codex 官方 app-server 协议源码（`codex-rs/app-server-protocol/src/protocol/{common,v2/*}.rs`）当权威清单，逐条比对 adapter 实际处理的通知与请求。
- 修掉的（按严重度）：
  1. **`thread/tokenUsage/updated` 读错字段**（上一版我自己引入的）：协议里是 `tokenUsage.last`（本回合）与 `total`（整条 thread），我写成了 `lastTurn`，于是回落到 `total`——每报一次就把之前所有回合重算一遍。改成 `last` 优先，并补上 `cache_write_input_tokens`。
  2. **`dynamicToolCall` 有 start 没有 end**：`codexToolStart` 认这个类型，`codexToolEnd` 不认，于是每次动态工具调用都被回合结束时的兜底逻辑写成「失败」——把成功报成失败。
  3. **`item/tool/call` 请求没接**：产品要求客户端执行动态工具，原来回 `-32601`（协议错误）。改成回一个明确的失败结果（`success: false` + 原因），产品侧读得懂。
  4. **v1 审批方法没接**：老版本 app-server 走 `execCommandApproval` / `applyPatchApproval`，且决策词表是 v1 的 `approved`/`denied`（不是 v2 的 `accept`/`decline`）。补上并做词表翻译，版本错位不再变成协议错误。
  5. **reasoning 只在没有 delta 时丢**：`item/completed` 的 `reasoning` 项在没收到 delta 的情况下被丢弃，思考内容整段消失。现在回落到 summary+content，并把 reasoning 的 itemId 也记进 `streamed`，避免重复。
  6. **诊断类通知静默丢弃**：`model/rerouted`（产品把模型换了，子会话仍记着旧模型）、`warning`/`configWarning`/`deprecationNotice`、`account/rateLimits/updated` 现在都写进宿主日志。事件面没有 notice 类型，所以进不了子会话正文——这一点在注释里写明。
- 明确不修的（记录理由）：`turn/plan/updated`、`turn/diff/updated`、`thread/compacted`、`webSearch`/`plan`/`contextCompaction` 等 item、`item/commandExecution/terminalInteraction`、`serverRequest/resolved`。它们要么需要 DSH 侧新的投影/事件类型（不是 adapter 能单独完成的），要么只是展示增强；adapter 静默忽略不会产生错误数据。
- 证据：agentport 120 pass / 0 fail（新增 4 条：`last` 优先于 `total`、动态工具结束、reasoning 回落、v1 审批词表）；`tsc --noEmit` 干净。

## 2026-12-01 05:20 原生子会话「no provider/model」回归，以及解开原生族的硬拒绝（PR #116）

- 怎么发现的：按 owner 要求在隔离实例上跑三后端冒烟（native / omp / codex）。三个里**只有 codex 通过**；native 子会话第一步就 `turn/end error: agent "…" has no provider/model`，omp 被 kagari 自己拒绝。
- 根因一（我引入的回归，#97）：`resolveRoute` 对原生族把 `provider` 留空，我以为「留空 = 宿主默认」，但宿主对**活的原生子会话**要求显式 provider/model，留空直接失败。修法：原生族也必须有 provider，取 `defaultProvider`；只有当**没人声明**且默认值恰好是 `agentport:*` 时才报错（要一个明确的 provider），而不是悄悄用外部后端或干脆留空。
- 根因二（我引入的过度约束）：#96/#97 把「原生族 + 显式外部 provider」做成硬拒绝。但部署里 `providers.omp.allowedModels` **确实包含 deepseek-flash**——那是合法的组合。owner 后来的口径也是「默认最好，但允许覆盖」。修法：删掉 `job_wait` 式硬拒绝（两处：调用点与 modelRoutes 加载期），保留「默认落原生」的默认行为；真跑不动的组合由 provider 自己的 model 白名单报错。
- 同时修正测试：原先断言 `out.provider === undefined`（「宿主自己的默认路由」）是错的假设，改成断言 provider 落到默认值；新增两条覆盖「显式外部 provider 对原生族仍生效」「modelRoutes 可以把模型指到别的后端」。
- 证据：354 pass / 0 fail；`check-repo` 7 gates。重建 `packages/agentport/lib` 后，隔离实例上 codex 子会话已能记到 usage（16676 in / 5 out / 5504 cache read）。
- 教训（也写进记忆）：**改了 `packages/*` 的 src 一定要重建 lib**——profile 链接的是 `lib/`，我前面几轮的「测试通过」只覆盖了 src，隔离实例跑的还是旧构建。

## 2026-12-01 13:40 审查默认改用 gpt-6-astra；wait_agent 状态行带失败原因（PR #118）

- 背景：gpt-6.1-sol 的网关上游（mint-alpha）连续三次拒绝/挂死，两次会诊都只在结算通知里拿到「failed before it finished」，原因（502 / 401）留在子会话自己的 `turn/end` 里，父会话拿不到。
- A（默认模型）：`agent.cordis.yml` 的 persona 行、reviewer/consult 两个角色描述、`modelRoutes` 都改成 `group/gpt-6-astra`（网关实测 2–4s 可用；`gpt-6.1-sol` 在 owner 修复上游后已恢复，届时改回只需一行）。纪律与 plan 插件里出现的示例模型名同步。
- B（失败可诊断）：`wait_agent` 现在读子会话日志里最后一条 `turn/end` 的 reason，失败/中断时在状态行尾追加一行原因：
  `- child-1: done (error) — agentport: mint-alpha: Upstream access forbidden (502)`。
  实现：`foldTurns` 多返回 `lastReason`，新增 `describeReason()`（error → 首行，截 240 字符；aborted → `aborted: user`；completed → 不带），结果新增可选 `detail` 字段，渲染与卡片一致。
- 边界：外部子会话若没有可读本地日志（`end.local === false`），仍然只有 stopReason，没有 detail——这一点没有假装。
- 证据：357 pass / 0 fail（新增 3 条：error 带原因、completed 不带、aborted 说明是谁停的）；`check-repo` 7 gates；工具面基线只加 `detail` 一个字段。生效需重启 dsh-web。

## 2026-12-01 14:20 审查默认改回 gpt-6.1-sol（PR #120）

- owner 口径：默认用 `gpt-6.1-sol`，不要 Astra。上一版（#106）为绕开上游故障把默认临时切到 `gpt-6-astra`，现在上游已恢复，按 owner 要求改回。
- 改动：persona 行、reviewer/consult 两个角色描述、纪律与 plan 插件里的示例模型名全部回到 `gpt-6.1-sol`；`modelRoutes` 里两条都保留（astra 仍是可用模型，只是不是默认）。
- 保留不动：#106 的 B 部分（`wait_agent` 失败原因），它与默认模型无关。
- 证据：357 pass / 0 fail；`check-repo` 7 gates。生效需重启 dsh-web。
