# DSH 升级到 0.2.2-rc.5：执行计划

状态：待批准（2026-11-23）。本 spec 是执行契约：开工前重读；不确定时回到本文件，不凭记忆。

已定决策：**生产重启由所有者执行**（本计划交付到"构建完成 + 隔离实例全绿 + 切换命令就绪"，不自己重启生产）；**端到端允许真实模型 turn 与只读外部调用**（brave 搜索、GitHub 只读）。见 §9。

## 1. 目标与动机

**做什么**：把本机 DSH 运行时从 `0.2.2-rc.2` 升到 `0.2.2-rc.5`（当前 `latest` 与 `next` 双标签指向的版本），并让 `dsh-kagari` 工作区的全部插件在 rc.5 上完成端到端验证：工作区版本声明与依赖、生产 profile 的宿主包钉值、fork 的运行时合入、以及一次真实的部署切换。

**为什么**：

- **发行线跟随是一个窗口，不是一次动作**。fork `NolanHo/deepseek-harness` 现在等于 `dsh-v0.2.2-rc.2` + 3 个客户端提交（`a3853a9248`/`7641a25f42`/`5b0581a4b0`），与上游 rc.5 之间只有 19 个提交，而 fork 与 upstream `master` 的距离在本次 fetch 时已是 `ahead 3 / behind 2367`（`git status -sb`，上游 HEAD 已到 `0.2.3-alpha.2`）——差值只会变大。合并在当前窗口实测零冲突（§4.5），下一个 rc 未必如此。
- **rc.5 带来两个已文档化的行为变更，需要在本机落地而不是被告知**：LLM 拒答从 `MALFORMED_RESPONSE` 改为稳定的 `CONTENT_REFUSED`（并在失败前上报已计费用量）；基础组合不再钉 `web.searchProvider`，改按模型路由选择搜索提供方（我们的 profile 显式钉了 `brave`，因此这条是对照项而不是改动项）。
- **插件兼容性必须被证明，而不是被假定**。本仓库的 `pnpm typecheck` / `pnpm test` 在 rc.5 上全绿（§4.3，实测），但它们跑在 mock 上：它们证明形状，不证明运行时。所有者要求「所有插件都过端到端」，正是补这个缺口——这也是本计划里工作量最大、最可能翻出真问题的一段。

**不做的代价**：停在 rc.2 会在下一次同步时面对更长的提交差（rc.2..rc.5 之后上游已推进到 `0.2.3-alpha.2`），并把两个行为变更推迟成"某天突然生效"；同时 `dsh-better-compact@0.4.1`、`dsh-better-goal@0.4.4` 这类钉死 `engines.dsh: 0.2.2-rc.2` 的第三方包会持续把版本锁在 rc.2，越晚动越硬。

**反向检验（什么会推翻这个计划）**：如果隔离实例端到端跑出一个只在 rc.5 下出现的运行时故障，且根因在某个宿主契约而不是我们的声明面，那 §4.3 的"零代码改动"结论就被推翻，§6 的 D1 要扩成代码修复 + 回归测试。

## 2. 现状快照（2026-11-23 实测）

| 项                  | 状态                                                                                                                                                                                                                                                                                                   | 证据                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| 目标版本            | `0.2.2-rc.5`（`dist-tags`: `latest` 与 `next` 都是它）                                                                                                                                                                                                                                                 | `npm view @deepseek-ai/dsh dist-tags --json`                                                                         |
| 上游 rc.2→rc.5 规模 | 19 commits / 580 paths，其中 380 个是发布版本号                                                                                                                                                                                                                                                        | `git rev-list --count` / `git diff --name-only \| wc -l`                                                             |
| 生产运行时          | `/root/dsh-web/app`，HEAD `5b0581a4b0`，版本 `0.2.2-rc.2`，supervisord 托管，`127.0.0.1:3080`                                                                                                                                                                                                          | `git -C /root/dsh-web/app log --oneline -1`；`dsh-web-start.sh`                                                      |
| fork 仓库           | `/data/user/nolanho/code/deepseek-harness`，`master` = rc.2 + 3 个本地提交；相对 upstream `master`=`ahead 3 / behind 2367`（上游 HEAD 已是 `0.2.3-alpha.2` 的合并提交）                                                                                                                                | `git status -sb`；`git log -1 upstream/master`                                                                       |
| 本地 3 个提交内容   | 只动 `packages/client/ui-workspace/` 6 个文件（工作区行的活跃会话数）                                                                                                                                                                                                                                  | `git diff --name-only dsh-v0.2.2-rc.2..master`                                                                       |
| 工作区              | `/data/user/nolanho/code/dsh-kagari`，13 个 workspace 项目，测试声明 release `0.2.2-rc.2` / range `>=0.2.2-rc.2 <0.2.3`                                                                                                                                                                                | `tools/dsh-surface.json`；`just check` 7/7 通过                                                                      |
| 生产 profile        | `/root/.dsh/profiles/web`，两条宿主钉值 `@deepseek-ai/dsh-credentials`、`@deepseek-ai/dsh-home-paths` = `0.2.2-rc.2`；12 个 `link:` 指向本工作区                                                                                                                                                       | `package.json`                                                                                                       |
| 部署阶梯            | `dsh-deploy.sh`（先构建再重启）、`--build-only`、`--no-build`；构建前跑 `tools/harness-doctor.mjs --static` 网关                                                                                                                                                                                       | `dsh-deploy.sh` 头注释；`dsh-deploy-sync.sh:42-52`                                                                   |
| 隔离实例设施        | 现成范式 `packages/hub/host/scripts/verify-isolated.sh`（独立 `DSH_HOME`、独立端口 3097、用 `/proc/*/fd` 证明不碰生产 session 根、按 pidfile 停）                                                                                                                                                      | 该脚本                                                                                                               |
| 组合树基线          | rc.2 生产 profile 的完整组合树 1933 行，已存档                                                                                                                                                                                                                                                         | `/tmp/dsh-rc5-probe/dump-config-rc2.txt`                                                                             |
| 并发工作（重要）    | 规划期间本仓**被另一个会话同时改写**：`main` 从我开工时的 `0d91ce5` 前进到 `a42461a`（PR #70），`packages/kagari/client.js` 与 `tests/client.test.mjs` 在 03:31 仍有未提交改动，且 #70 **新增了插件 `skill-index`**（`presets/kagari/plugins/skill-index/index.js`，已在 `agent.cordis.yml:102` 挂载） | `git log --oneline -1`；`git status --short`；`ls packages/kagari/presets/kagari/plugins/`（当前 23 个插件 + `lib`） |

探针证据目前都在 `/tmp/dsh-rc5-probe/`（`probe.log`、`probe3.log`、`dump-config-rc2.txt`、`run-probe.sh`）。执行阶段第一步把它们复制到 `~/docs/vault/artifacts/2026-11-23/rc5-upgrade/` 并在目录里写一份 `README.md`（来源命令、工作区 HEAD、目标版本），因为 `/tmp` 不保证存活，而 §7.4 的 diff 判据要拿 `dump-config-rc2.txt` 做基线。

## 3. 目标与非目标

目标：

1. `dsh-kagari` 工作区声明、依赖与锁文件升到 rc.5，`just check` 全绿，`lib/` 重新构建。
2. fork `master` 合入 `dsh-v0.2.2-rc.5` 并推送；生产 checkout 能快进到该提交。
3. 生产 profile 的宿主钉值升到 rc.5，重新安装后每个宿主包只解析出一份 rc.5。
4. 一套可重复执行的端到端验证，覆盖 §7 矩阵里的每个 preset 插件与每个 capability 包，产出逐项通过/失败记录。
5. 交付一个可一次性执行的切换包（profile 安装 + 重启 + 自验证），由所有者执行；执行后我做只读复核。
6. 记录：本 spec 的 `worklog.md`、必要的 `.agents/` 记录、以及收尾的知识回流。

非目标：

- 不追 `0.2.3-alpha.2`（不是 rc）；不修 upstream；不给 upstream 提 PR。
- 不改任何插件的**行为**。§4 的结论是"只需要声明面与依赖面的改动"；如果端到端翻出行为问题，按 §1 的反向检验扩 scope，而不是顺手重写。
- 不做 de-fork（fork 保留 3 个本地提交，合并实测零冲突）。
- 不动 3080 以外的生产端口策略、不动 Caddy、不动凭据。
- 不把 E2E 跑在生产实例上（测试隔离硬约束）。

**执行前置条件（并发工作）**：D1 在独立 worktree `.agents/worktrees/rc5-upgrade`（分支 `rc5-upgrade`）里做，最后按仓库规则走 PR + squash merge，不在主 checkout 直接改。原因有两条：仓库 AGENTS.md 要求特性改动走 worktree；而且规划时主 checkout 上有另一个会话未提交的改动（§2 最后一行），直接在里面写会把它卷进我的 diff。如果开工时 `main` 又前进了，从那时的最新 `main` 切 worktree，并**重跑** §4.3 的探针与 L0 基线（`dump-config` 基线必须取自那时的 HEAD——`agent.cordis.yml` 在规划期间已被改过）。

## 4. 兼容性分析：到底要改什么

### 4.1 版本声明面（必须改，机械但不可漏）

`tools/check-versions.mjs` 把"被测 release"钉在 `tools/dsh-surface.json`，并要求每处一致。逐文件清单（`grep -rl '0\.2\.2-rc\.2'` 去掉 node_modules/lib/`.agents/worktrees` 后的全集，共 16 个文件）：

| 位置                                                                                                                                                                                             | 现值                                 | 目标                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ | ------------------------------------ |
| `tools/dsh-surface.json` `tested` / `range`                                                                                                                                                      | `0.2.2-rc.2` / `>=0.2.2-rc.2 <0.2.3` | `0.2.2-rc.5` / `>=0.2.2-rc.5 <0.2.3` |
| 10 个包的 `devDependencies` 里 `@deepseek-ai/dsh-*`（agentport、hub/github、hub/host、session/optimize、session/snooze、shellout/host、web/chrome-tidy、web/personal、web/pwa-push、web/search） | `0.2.2-rc.2`                         | `0.2.2-rc.5`                         |
| 同 10 个包的 `peerDependencies` 同名项                                                                                                                                                           | `>=0.2.2-rc.2 <0.2.3`                | `>=0.2.2-rc.5 <0.2.3`                |
| 11 个包的 `engines.dsh`（上面 10 个 + `packages/kagari`；`shellout/protocol` 声明面无宿主包，无此字段）                                                                                          | 同上 range                           | 同上 range                           |
| 根 `package.json` 的 `@deepseek-ai/dsh-attachment`                                                                                                                                               | `0.2.2-rc.2`                         | `0.2.2-rc.5`                         |
| `packages/agentport/package.json` `dsh.compatibility.dshReleases`                                                                                                                                | `{"0.2.2-rc.2": "compatible"}`       | 追加 `"0.2.2-rc.5": "compatible"`    |
| `packages/kagari/README.md:10` 徽章                                                                                                                                                              | `DSH-0.2.2--rc.2`                    | `DSH-0.2.2--rc.5`                    |
| `packages/kagari/README.md:206` 支持范围与测试基线                                                                                                                                               | `>=0.2.2-rc.2 <0.2.3` / `0.2.2-rc.2` | `>=0.2.2-rc.5 <0.2.3` / `0.2.2-rc.5` |
| `packages/kagari/README.md:222,256` better 族版本与 `engines.dsh` 对齐叙述                                                                                                                       | `0.4.4` / `0.2.2-rc.2`               | `0.4.5` / `0.2.2-rc.5`               |
| `packages/session/optimize/README.md:142` "the package pins that range"                                                                                                                          | `0.2.2-rc.2`                         | `0.2.2-rc.5`                         |

**不要改**：`packages/session/snooze/README.md:35,55` 的 `dsh-v0.2.2-rc.2` 是历史事实（"该槽位从那个构建起才有"），改写它会变成错误陈述。

证据：探针在 rc.5 下跑 `node tools/check-repo.mjs`，7 个 gate 里唯一失败是 `check-versions`，且失败项恰好是 kagari README 三处（探针没改 README）；其余声明在探针里已按上表改过并通过。

### 4.2 依赖面（这才是真会咬人的一处）

`dsh-better-compact@0.4.1`、`dsh-better-goal@0.4.4` 的 `engines.dsh` 都是**精确值** `0.2.2-rc.2`，而其 `peerDependencies` 逐个精确钉 rc.2：

- `packages/kagari` 声明 `dsh-better-compact: ^0.4.1`（dev + peer）、`dsh-better-goal: ^0.4.4`（dependency）。
- 生产 profile 的 `dsh-kagari` 是指向工作区的 symlink，所以**生产今天实际加载的是工作区 node_modules 里的 0.4.1 / 0.4.4**（`packages/kagari/node_modules/dsh-better-*` 实测），不是 profile 顶层那份 0.4.2 / 0.4.5。
- rc.5 的启动兼容性门是硬的：`packages/boot/app-boot/src/plugin-compatibility.ts`（rc.5）用 `semver.satisfies(runtime, engines.dsh, {includePrerelease:true})` 判定，不满足时 bundle 被跳过（`profile.ts` 记入 `skippedBundles`）——即 kagari 会在 rc.5 上**整包消失**（伴随启动诊断），不是降级运行。
- 另外，在该门之下的行级加载（`dsh-better-compact/engine`）不受 bundle 门保护，运行期直接对话 rc.5 宿主，属于"能跑但契约不匹配"。

处置：`dsh-better-compact` → `^0.4.2`（`>=0.2.2-rc.2 <0.3.0`，与生产顶层一致），`dsh-better-goal` → `^0.4.5`（同上，与生产一致）。**不取** `dsh-better-compact@0.5.0`：它是新 minor，与本任务无关，且会让工作区测试的版本与生产不一致。

顺带修掉一个既存分叉：组合树里同时有 `id: kagari-compaction`（`dsh-better-compact/engine`，来自 kagari bundle patch，从工作区 node_modules 解析到 0.4.1）与 `id: dsh-better-compact`（来自 profile patch，从 profile node_modules 解析到 0.4.2）两行（`/tmp/dsh-rc5-probe/dump-config-rc2.txt:1729-1730,1789-1790`）。升档后两侧都解析到 0.4.2，跨版本共存消失。这是被动收益，不是本任务的目标，也不要求再拆。

### 4.3 契约面（实测：零代码改动）

- 探针（`/tmp` 工作区副本、rc.5、全新 lockfile 与 node_modules）：`pnpm install` ✅、`pnpm build` ✅、`pnpm typecheck` 12/12 包 ✅、`pnpm test` kagari 297 pass / 0 fail / 3 skip + 各 Vitest 包 ✅、`pnpm peers check` **No peer dependency issues found** ✅。
- 宿主契约增量是**加法**（scout 逐包比对 rc.2 vs rc.5 源码）：新增错误码 `CONTENT_REFUSED`；`WebSearchRequest` 新增可选 `llmProvider`；`cordis-client-runner` 新增 2 个 slot（`sidebar.session.action`、`workspace.picker.directoryFlow`）与若干图标；新增可选 bundle `@deepseek-ai/dsh-deepseek-chat-import`。
- 我方消费面核查：全仓 `MALFORMED_RESPONSE` / `CONTENT_REFUSED` / `web/deepseek-search-llm-request` 零命中；我方只读 `reason.kind`，不判 LLM 错误码；21 个宿主行里 20 个 `src` 未变，唯一变的是 `tool-web` 的 `search.ts`（新增传 `llmProvider`），而该工具我们已 `search: false` 关闭，只留 `web_fetch`。
- `packages/web/search`（brave/academic/zhihu）与 `kagari-web-search` 的接口面 `web.searchProviders` / `web.search()` 签名未变；rc.4 的"按路由选 provider"只在**未钉** `searchProvider` 时生效，本机 profile 钉了 `brave`，行为不变。
- 结论：本仓库不需要为 rc.5 改任何插件代码。若 E2E 证伪，走 §1 反向检验。

### 4.4 锁文件（必须重建，不能增量）

在旧 lockfile 上做 `pnpm install --no-frozen-lockfile` 会把 rc.2 的 peer 副本留在图里：探针第一、二轮都实测到 `@deepseek-ai/dsh-subagent@0.2.2-rc.2` 与 `@deepseek-ai/dsh-{brand,error,workspace}@0.2.2-rc.2` 混在 rc.5 图中，`pnpm peers check` 报 unmet。删掉 `pnpm-lock.yaml` 与全部 `node_modules` 后重装，同一棵树**零 peer 问题**。因此升级步骤固定为"重建锁文件"，而不是"更新锁文件"。

### 4.5 fork 合并面（实测零冲突）

- `git merge-tree $(merge-base master rc.5) master rc.5` → 0 个冲突标记、0 行 `changed in both`。
- 本地 3 个提交的 6 个文件与 rc.2..rc.5 上游改动**无交集**（上游同期只动过 `packages/client/ui-workspace` 的版本号与一个 experimental bundle）。
- 结论：`master` 直接 merge `dsh-v0.2.2-rc.5`，保留 3 个本地提交，不重写历史。

### 4.6 生产 profile 面

- 两条钉值必须升：`@deepseek-ai/dsh-credentials`、`@deepseek-ai/dsh-home-paths` → `0.2.2-rc.5`。
- 其余 71 个已安装包逐个核对 `engines.dsh`：**没有任何包拒绝 rc.5**；`dsh-context@0.85.1` 的 `>=0.2.2-rc.1` 也受理 rc.5。
- profile 的 `cordis.patch.yml` 里被我们按 id 打补丁的宿主行（`agent-team`、`goal` 家族、`compaction-basic`、`sandbox`、`session-query-sqlite`、`web`）在 rc.5 中 id 与 config schema 均未变（scout 逐行核对，仅 `web` 的 `searchProvider` 默认值被上游撤销——我们显式钉了 `brave`，不受影响）。
- profile 必须重新安装：宿主包的新版本经由我们的包声明 range 解析进来；不重装会继续用 rc.2 的 npm 副本与 rc.5 的运行时拼在一起。

### 4.7 已核查、确认无需改动的清单（避免执行时重查）

`packages/core`、`api`、`host`、`subagent`、`jobs`、`schedule`、`fs`、`plan`、`skill`、`compaction`、`todo`、`deliverables`、`interaction`、`context`、`preset` 在 rc.2→rc.5 间**只有版本号变化**；13 个录制事件仍存在且属主未变；29 个 rowId 仍被声明；30 个 service 属主未变；`apps/cli/src`、`packages/client/modules`、`packages/client/web`（`__ModuleLoader__` 加载器）未变；slot 目录只有新增。

## 5. 方案

```text
D1 工作区升级 ──┬─> D4 E2E 载具 spike ─> D5 端到端验证（隔离实例）
                │                                │
D2 fork 合并 ───┼─> D3 构建（--build-only）──────┤
                │                                v
D6 profile 方案 ┘                       D7 切换包交付（所有者执行）
                                                 │
                                        D8 只读复核 + 记录
```

关键顺序约束（错了就要返工）：

1. **D1 必须在 D3 之前**：部署阶梯构建前会跑 `tools/harness-doctor.mjs --static`，它检查 linked 包是否干净、preset bundle 是否受版本控制、被禁用的上游行是否有替代者。工作区脏或声明不一致会直接 `refusing to build`。
2. **D5 必须在 D7 之前**：E2E 跑在隔离实例上，用 D3 产出的 rc.5 构建物与独立 `DSH_HOME`；生产在此期间继续用旧构建服务。
3. **profile 的钉值编辑与 `pnpm install` 必须与重启在同一条命令内**（§6.1 的 3→4→5 步）。原因：钉值改了但没装，任何一次意外重启都会用 rc.5 的声明去解析 rc.2 的 node_modules；装了但没重启，跑着的 rc.2 进程旁边躺着 rc.5 的宿主副本。两种半状态都要消除，所以这三步不可拆给人工。这也是 D6 只交付"方案 + 在隔离副本上验证过的脚本逻辑"、不直接改 live profile 的原因。
4. **D7 是一次性、不可并行的**，占用 3080 与全部 live session 流，由所有者串行执行。

## 6. 任务分解

| #   | 交付物                                                                                                                                      | 依赖        | 写入范围                                                                                                                                                                                      | 状态 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| D1  | 工作区声明与依赖升到 rc.5：§4.1 表格全部位置 + `dsh-better-*` 升档 + 重建 lockfile + `lib/` 重建；`just check` 7/7；在 worktree 里做并走 PR | —           | worktree `.agents/worktrees/rc5-upgrade`（分支 `rc5-upgrade`）内的 `tools/dsh-surface.json`、`packages/*/package.json`、`packages/*/*/package.json`、`packages/*/README.md`、`pnpm-lock.yaml` | 待做 |
| D2  | fork `master` 合入 rc.5 并推送（保留 3 个本地提交）                                                                                         | —           | `/data/user/nolanho/code/deepseek-harness`（git refs）                                                                                                                                        | 待做 |
| D3  | 生产 checkout 构建 rc.5（`dsh-deploy.sh --build-only`，零冲突合并后快进），doctor 通过                                                      | D1、D2      | `/root/dsh-web/app`（构建物）                                                                                                                                                                 | 待做 |
| D4  | E2E 载具 spike：确认脚本化驱动面（三选一，见 §6.2），产出可复用启动/停止/断言脚本                                                           | D1          | `/tmp/dsh-rc5-e2e/**`（脚手架），定型后落到 `packages/kagari/tests/e2e/**` + `just e2e`                                                                                                       | 待做 |
| D5  | 端到端验证：按 §7 矩阵在隔离实例上跑完全部 22 个 preset 插件 + 11 个 capability 包 + kagari 客户端产物，产出逐项记录                        | D1、D3、D4  | `packages/kagari/tests/e2e/**`、`.specs/rc5-upgrade/e2e-report.md`                                                                                                                            | 待做 |
| D6  | profile 升级方案：在隔离副本上把两条钉值改到 rc.5 并 `pnpm install`，证明宿主包单一解析（live profile 不动）                                | D1          | `/tmp/dsh-rc5-e2e/profile/**`                                                                                                                                                                 | 待做 |
| D7  | 切换包：profile 钉值编辑 + 安装 + 重启 + HTTP 探针 + 失败即回退打成**一条命令**（§6.1），由所有者执行                                       | D5、D6      | `/root/dsh-web/cutover-rc5.sh`（新脚本）                                                                                                                                                      | 待做 |
| D8  | 所有者执行切换后：只读复核（HTTP、会话列表、`harness-doctor --corpus`）+ 收尾记录与知识回流                                                 | D7 执行完成 | `.specs/rc5-upgrade/worklog.md`、`.agents/designs/`、Kanon                                                                                                                                    | 待做 |

### 6.1 切换包（D7）的内容与不变量

一条命令，顺序固定，任一步失败即停并报告：

1. **前置断言**：`/root/dsh-web/app` 的 HEAD = 已构建的 rc.5 提交、工作树干净、`process-launched` 与 HEAD 一致或明确说明待重启；`git -C /root/dsh-web/app status --porcelain -uno` 为空。
2. **备份**：`/root/.dsh/profiles/web/package.json` 与 `pnpm-lock.yaml` 复制到 `/root/backups/dsh-rc5-upgrade/<时间戳>/`。
3. **钉值编辑**：`@deepseek-ai/dsh-credentials`、`@deepseek-ai/dsh-home-paths` 改为 `0.2.2-rc.5`（写入前先断言当前值确实是 `0.2.2-rc.2`，不是就停）。
4. **profile 安装**：`pnpm install` 于 `/root/.dsh/profiles/web`，断言每个 `@deepseek-ai/dsh-*` 只解析出一份 rc.5（例：`pnpm why @deepseek-ai/dsh-subagent` 只有一个版本）。
5. **重启**：`/root/dsh-web/dsh-deploy.sh --no-build`（不重新构建，用已构建产物；它会顺带跑启动期 doctor）。
6. **验证**：`GET http://127.0.0.1:3080/` 200、`harness-doctor.mjs --corpus` 无 FAIL、`ss -ltnp` 上 3080 归属新 PID。
7. **失败即回退**：还原第 2 步备份 → 重装 profile → `dsh-deploy.sh --no-build` 再重启一次，并在输出里逐行说明回退到了什么。

为什么 3→4→5 必须同一条命令：见 §5 顺序约束 3。

### 6.2 D4 的载体选择（spike 决定，规则写死）

三个候选，按优先级实测；先在隔离实例上验证可行性，再定型：

1. **优先：隔离 web 实例 + 类型化 RPC 客户端**。`@deepseek-ai/dsh-api-gateway/client`（有 `node` 条件）与 `@deepseek-ai/dsh-api-session-controller/client` 能建会话、发 prompt、订阅事件；断言既取事件流，也取 `$DSH_HOME` 下的 session JSONL。优点：与生产同一条 bundle 栈（kagari preset 天然生效），无浏览器依赖。
2. **备选：SDK profile**。`packages/sdk/client` 以 `--profile sdk` 拉起子进程走 JSON-RPC；需要自建一个把 `sdk-app` 与我们的 bundle 栈拼起来的 profile。只有在候选 1 的握手（鉴权 boot token）不可脚本化时才用。
3. **兜底：隔离 web 实例 + Playwright**（浏览器在 nolan-debian，经 MCP 暴露）。慢，但也是**客户端插件**（chrome-tidy / personal / pwa-push / snooze / hub 的 UI）唯一能验的路径，所以它至少会作为 §7 的 L2b 层保留。

**不受载体影响的部分**：断言矩阵（§7）、隔离证明（`/proc/*/fd` 不碰生产 session 根）、按 pidfile 停、以及 L0 层的 `--dump-config` 对比。

## 7. 端到端验收

### 7.1 分层定义

| 层  | 含义       | 判据                                                                                                 |
| --- | ---------- | ---------------------------------------------------------------------------------------------------- |
| L0  | 组合       | 隔离 `DSH_HOME` 下 `--dump-config` 成功；与 rc.2 基线 1933 行逐行 diff，差异只有预期项；目标行在树中 |
| L1  | 启动       | 隔离实例起来、端口监听、日志零 plugin load error、`harness-doctor --static` 通过                     |
| L2a | 服务端行为 | 真实 turn（隔离实例）里该插件的工具/钩子被调用，断言落在 session JSONL 与工具结果上                  |
| L2b | 客户端行为 | 浏览器里 DOM 断言（无 console error、目标元素出现、交互可用）                                        |
| L3  | 外部依赖   | 真实第三方调用（GitHub 只读、web_search），仅在有凭据且只读时做                                      |

### 7.2 逐插件矩阵（规划时为 22 个，执行时以实际目录为准；下表已含并发新增的 `skill-index`）

| 插件            | 用户可见行为                                       | 断言                                                                                             | 层                         |
| --------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------- |
| constitution    | 会话系统提示带 kagari 宪法段                       | JSONL 的 system prompt 含 `kagari:constitution` 段与 `You are kagari`                            | L2a                        |
| discipline      | 调度纪律段、`Round: N/M` 改写                      | 提示含 discipline 段；目标续轮里出现 objective 而非预算数字                                      | L2a                        |
| admission       | 禁止命令被准入规则拦下                             | `rm -rf /` 类命令的工具结果为拒绝且点名规则                                                      | L2a                        |
| bash            | 唯一执行入口、60s 前景预算、作业注册、进度行       | `pwd` 前景成功；`sleep 70` 变后台并给 jobId；`timeoutMs` 抬高被忽略                              | L2a                        |
| runner          | `node` / `python` 执行器                           | 两者各跑一次并回显版本                                                                           | L2a                        |
| interactive     | 可交互 job                                         | 起交互 job → 写入 stdin → 读回 stdout                                                            | L2a                        |
| job-wait        | `job_output` 等待上限                              | 请求 `timeout_ms` 60000 以上被拒或按策略重写                                                     | L2a                        |
| job-condition   | 等条件工具                                         | 等一个文件出现，条件满足后返回                                                                   | L2a                        |
| job-watchdog    | 静默/超期各一次提醒                                | 长静默作业收到恰好一次静默提醒                                                                   | L2a                        |
| watchdog        | stalled 策略取消卡死子会话                         | 卡死 child 被取消一次、记录一次、通知父一次                                                      | L2a                        |
| shell-adopt     | 远端 run 归到发起它的会话                          | 起一个远端 run（`shell --host`）后在**新会话**里 `job_list` 能看到它；已结束未送达的直接收到结算 | L2a（无远端主机时标 SKIP） |
| spawn           | `subagent` 立即返回、结算 notice 一次              | 返回子会话 id；settlement notice 恰好一条                                                        | L2a                        |
| agent-wait      | `wait_agent` 状态行                                | 等待返回 `ended_earlier` / running 状态行                                                        | L2a                        |
| control         | `list_agents` / `send_message` / `interrupt_agent` | 三者各成功一次；interrupt 后子会话 inactive                                                      | L2a                        |
| turn-guard      | 有 child 在跑时不许收工                            | 有运行中子代理时结束回合出现提醒                                                                 | L2a                        |
| team-compaction | 压缩摘要带活跃 Team 任务                           | 有活跃任务时 `/compact` 摘要含任务标题                                                           | L2a                        |
| skills          | 随包技能目录可见、可加载                           | `skill` 列表含随包技能；加载返回正文                                                             | L2a                        |
| skill-index     | 技能索引在运行时派生（不是生成文件）               | `skill` 列表来自运行时派生的索引；`grep` 仓库里没有预生成的索引文件                              | L2a                        |
| plan            | 计划模式只允许写 spec、拒绝 exit                   | 写非 spec 文件被拒；`exit_plan_mode` 被拒                                                        | L2a                        |
| goal-prompt     | 目标续轮提示改写                                   | 目标创建后续轮提示带 objective                                                                   | L2a                        |
| goal-review     | 目标完成审查                                       | 未完成目标 `complete` 被拒或要求补证                                                             | L2a                        |
| web-search      | 带 channels 的 `web_search`                        | `channels:[brave]` 返回 sources；未知 channel 报错                                               | L3                         |
| worklog-guard   | 拒绝删减 worklog                                   | 覆写已存在 worklog 被拒                                                                          | L2a                        |
| （bundle 本体） | preset 可选中、可建会话                            | 新会话的 `agent-preset/selected` 为 kagari；L0 树里有 `kagari` 行                                | L0/L2a                     |

**矩阵与目录对账（硬规则）**：执行 D5 前先跑 `ls -d packages/kagari/presets/kagari/plugins/*/` 与 `grep -n 'name: \./plugins/' packages/kagari/presets/kagari/agent.cordis.yml`，把结果与本表逐行比对；表里有而目录里没有的项要在报告里说明为何消失，目录里有而表里没有的项**必须补进 E2E**。报告开头写明本次覆盖的插件个数，不允许用「覆盖全部」四个字代替计数。

### 7.3 逐包矩阵（11 个 capability 包 + kagari 客户端产物）

| 包                       | 断言                                                                                                       | 层         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- | ---------- |
| `dsh-agentport`          | 外部 provider 被注册；`list_agents` 能看到 agentport 子会话；一次外部 provider 调用（codex/agentport）成功 | L0/L1 + L3 |
| `dsh-hub`                | 收件箱 UI 出现；L0 有 hub 行；客户端 entry 加载无错                                                        | L0/L2b     |
| `dsh-hub-github`         | watch 行挂载；只读拉一次 GitHub（有 token）                                                                | L0/L3      |
| `dsh-session-optimize`   | `search` / `history` 子命令对隔离 session 目录跑通                                                         | L2a        |
| `dsh-session-snooze`     | 会话行出现 snooze 控件且可点击（DOM）                                                                      | L2b        |
| `dsh-shellout`           | `shell` 工具跑一次远端/本地命令；`--host` 失效时报错清晰                                                   | L0/L2a     |
| `dsh-shellout-protocol`  | 与上同一次运行里协议往返成功（构建产物被消费）                                                             | L2a        |
| `dsh-chrome-tidy`        | 页面通栏整理生效（DOM 断言）                                                                               | L2b        |
| `dsh-web-personal`       | 个人层主题/注入生效（DOM 断言 + `/index` 注入成功）                                                        | L2b        |
| `dsh-pwa-push`           | `sw.js` 可获取、manifest 合法、订阅端点 200/可预期错误                                                     | L2b        |
| `dsh-web-search`         | 三个 provider 注册成功（academic/brave/zhihu 出现在 channels 列表）                                        | L0/L2a     |
| `packages/kagari` client | `client.js` 客户端 bundle 在浏览器加载、无 console error、工具卡片渲染                                     | L2b        |

### 7.4 验收的四类判据

- **grep 能证明**：`node tools/check-versions.mjs` 输出 `versions: 0.2.2-rc.5 (>=0.2.2-rc.5 <0.2.3) across the workspace`；`grep -rc '0\.2\.2-rc\.2'` 在工作区与 profile 的非 node_modules 文件里为 0；`pnpm why @deepseek-ai/dsh-subagent` 只列 rc.5。
- **测试能跑**：`just check` 7/7；`just test` 全绿；新增 `just e2e` 全绿并产出 §7.2/§7.3 的逐项记录。
- **diff 能比**：`--dump-config` 在 rc.5 隔离实例与 `/tmp/dsh-rc5-probe/dump-config-rc2.txt` 的差异清单只有预期项（版本号、新增可选行）；fork `git diff dsh-v0.2.2-rc.5 master` 只剩 3 个本地提交的内容。
- **复现能观察**：隔离实例日志零 `plugin load error`/`skippedBundles`；`node tools/harness-doctor.mjs --corpus` 0 FAIL；切换后生产 `GET /` 200 且会话列表可读。

## 8. 已否决的方案

| 方案                                   | 否决理由                                                                                                                                |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 只升工作区、不动运行时                 | 半升级：`engines.dsh` 会接受 rc.5，但生产仍跑 rc.2，`check-versions` 的"被测版本"变成谎言，且 §4.2 的 better-* 门只在运行时升级后才暴露 |
| 追 `0.2.3-alpha.2`                     | 不是 rc；所有者要的是"最新 rc"                                                                                                          |
| 让 fork 停在 rc.2，只升 profile        | 运行时版本与 npm 宿主包版本分叉，`CONTENT_REFUSED` 等行为变更永不落地；fork 越拖越贵                                                    |
| 增量 `pnpm install`（保留 lockfile）   | 实测留下 rc.2 peer 副本，`pnpm peers check` 报错，且生产会同时存在两份宿主包                                                            |
| 用生产实例做端到端                     | 违反测试隔离：会创建会话、写生产 session 根、可能触发模型计费                                                                           |
| 把 3 个本地提交丢掉，直接对齐 upstream | 那是所有者最近的功能（工作区行活跃会话数），合并零冲突，没有理由丢弃                                                                    |
| 用 headless profile 直接跑插件行为     | 该 bundle 不组合 agent preset roster，kagari 的模型面行不会生效（源码注释明写），只能验到 base 行                                       |

## 9. 决策（2026-11-23 所有者答复，open questions 已清空）

| #   | 决策                                                                                                                           | 对计划的影响                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Q1  | **生产重启由所有者执行**：我停在"构建完成 + 隔离实例全绿 + 切换命令就绪"                                                       | D7 从"我执行重启"改成"交付一条命令的切换包"（§6.1）；我不碰生产进程                 |
| Q2  | **端到端允许真实模型 turn 与只读外部调用**（brave 搜索、GitHub 只读；模型走 `pai-ds`/`deepseek-flash`，预算 ~20–30 个短 turn） | §7 的 L2a 与 L3 都做，L3 仅限只读且有凭据的调用；无凭据时该项标 SKIP 并在报告里写明 |

没有剩余的待决问题。若执行中出现与上述决策冲突的情况（例如切换包的前置断言不成立），按 `QUESTION:` 上报而不是自行改计划。

## 10. 回滚

- 工作区：`git reset --hard origin/main` 即可回到 rc.2 声明面（E2E 与新文件都在 `tests/e2e/`，无生产依赖）。
- fork：`git reset --hard 5b0581a4b0`（推送前不发生远端改动；推送后需 revert 或强推——执行前会备份 branch ref）。
- 生产运行时：部署阶梯自带回退（`dsh-deploy-sync.sh` 的 install/build 回退路径）；另可用 `dsh-deploy.sh --no-build` 在 `DEPLOY_HOLD` 钉住旧提交后重启回到 rc.2。
- profile：切换包第 2 步把 `/root/.dsh/profiles/web/package.json` 与 lockfile 备份到 `/root/backups/dsh-rc5-upgrade/<时间戳>/`，回滚即还原 + 重装；第 7 步的自动回退用的就是这份备份。
- 切换本身：D7 未执行前，生产维持 rc.2 不变——这也是"重启交给所有者"带来的额外安全边界。

## 11. 执行记录与偏差（2026-11-23 追加）

执行期间按证据修正了本文件的三处结论，逐条记录以免后来者按旧版理解：

1. **§4.3「本仓库不需要为 rc.5 改任何插件代码」不再成立**——实际改了两处，都不是 rc.5 的契约变化引起的：
   - `packages/web/pwa-push` 的 `decodeKey`：锁文件重建把 TypeScript 抬到 5.9.2，其 DOM 类型拒绝 `Uint8Array<ArrayBufferLike>` 作为 `applicationServerKey`。改成在显式 `ArrayBuffer` 上分配，行为不变（PR #73）。
   - `job-condition` / `interactive` 的 `inject`：两个插件读 `ctx.tools` 等未声明服务，cordis 4.1 的服务代理直接抛错，preset 注册表把它变成 `agent-preset/invalid`，**任何新会话都建不起来**。两者都是升级当天才合入、从未被运行中实例加载过，所以这是「下一次重启就会坏」而不是升级回归（PR #74）。新增的 `tests/inject.test.mjs` 把这类错误变成可测的。
2. **§7.1 的 L0 判据改为「行集对比」而不是「全文 diff」**：生产 profile 与隔离 profile 的注释块里带着各自的路径，全文 diff 全是噪声。改为提取 `- id:` + `name:` 行集比较：生产 243 行、隔离 237 行，差异恰好是刻意排除的 6 个外部行（`hooks-claude-code`、`hooks-codex`、`lsp`、`lsp-stdio`、`tool-lsp`、`mcp-playwright`），无新增、无改名、无 disabled 变化。
3. **§6.2 的切换包路径固定为 `/root/dsh-web/cutover-rc5.sh`**，`--dry-run` 已实测（app HEAD 377ef9b、构建记录 377ef9b、profile 两条钉值仍是 rc.2）。

另：D6「profile 升级方案在隔离副本上验证」与 D5 的隔离实例是同一套产物——隔离 profile 就是切到 rc.5 的那份，所以 D6 的验证等于在 D5 里完成，没有单独的第二份。
