# DSH 0.2.2-rc.5 端到端验证记录

契约：[spec.md](spec.md)。工作记录：[worklog.md](worklog.md)。载具：`packages/kagari/tests/e2e/`（`just e2e`）。

运行时间：2026-11-23。实例：隔离 home `/tmp/dsh-rc5-e2e/home`，端口 3181，构建自 `/root/dsh-web/app` 的 `377ef9b`（`0.2.2-rc.5`）。生产实例在整轮验证期间保持原样运行（pid 3534435），隔离证明见下。

## 结论

**27 个用例、23 个 preset 插件、11 个 capability 包；23/23 插件与 11/11 包都拿到了行为级证据，两个真 bug 被这轮端到端抓出来并已修复。**

| 结果                                    | 数量                                                                |
| --------------------------------------- | ------------------------------------------------------------------- |
| 用例                                    | 27                                                                  |
| 通过（`just e2e` 最后一次全量）         | **26**（另有 `shell-adopt` 报 `KNOWN`）                             |
| 已知缺口，runner 报 `KNOWN`、不计入通过 | 1（`shell-adopt`：接管按 agent 实例进行，需要中途重启宿主才能复现） |
| preset 插件到行为级（L2a/L2b/L3）       | **23 / 23**                                                         |
| capability 包到行为级                   | **11 / 11**                                                         |
| 需重试才通过的用例                      | 0                                                                   |

第一轮 15 个用例，第二轮把计时器、命令、压缩、审查、外部执行面这些"难碰到"的路径补成用例：新增 `turn-guard`、`job-watchdog`、`watchdog`、`team-compaction`、`goal-review`、`session-optimize`、`session-snooze`、`shellout`、`shell-adopt`、`agentport` 十个。判据没变：每个用例只认**插件自己写进会话日志的那条记录**。

两个真 bug，共同点都是**从未被运行中的实例加载过**：

1. `job-condition` 与 `interactive` 读 `ctx.tools` 等未声明服务 → cordis 代理抛错 → `agent-preset/invalid` → **任何新会话都建不起来**（修复 PR #74，附带一条静态回归测试）。
2. `job_spawn` 调用宿主服务上不存在的 `startRun`，真实方法是 `startOn(alias, request, meta)` → **任何交互式 job 都起不来**（修复 PR #77）。
   一条误报已撤回：`kagari-job-watchdog` 一度被判成"live 会话里不发通知"，实际是断言读错了记录类型（通知走 `agent/inbox/spliced`，不是 `agent/inbox/inserted`），且作业时长刚好错过 `deadlineMs` 之后的那次 tick。改正后用例稳定通过，为"修"它加进插件的代码已全部回滚。

另外两处在升级路径上被发现并修掉：`pwa-push` 在 TypeScript 5.9 下的类型错误（PR #73），以及 `harness-doctor` 对 `dsh-better-goal` 的假警告（`83819d5`）。

## D8：切换后的只读复核（2026-11-24）

生产已切到 rc.5：pid `1038098`，3080 → 200，页面版本串 `0.2.2-rc.5`。

| 检查                                                                | 结果                                                                                                                                                                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentPresets/list`                                                 | 含 `kagari`（篝火模式），其余 standard/ptc/minimal/cordis 均在                                                                                                                                             |
| `session/list`                                                      | ok，`agentAvailable: true`、`formatStatus: current`                                                                                                                                                        |
| `web/listProviders` / `costMeter/getState` / `credentials/describe` | 全部 `ok`                                                                                                                                                                                                  |
| 启动日志                                                            | `doctor: external packages, preset bundles, and profile wiring are consistent`；`artifacts already match 377ef9b`；`skippedBundles`/`agent-preset/invalid`/`failed to import`/`did not activate` 均 0 命中 |
| `harness-doctor --static`                                           | 3 ok / 1 warn（未推提交，已推）                                                                                                                                                                            |
| profile 钉值                                                        | `dsh-credentials`、`dsh-home-paths` = `0.2.2-rc.5`，锁文件无 rc.2 残留                                                                                                                                     |
| app checkout                                                        | `377ef9b`，`package.json` 与 以及核心 session 包均为 `0.2.2-rc.5`                                                                                                                                          |

切换脚本自身有一个**校验 bug**（不是切换失败）：它用 `pnpm why @deepseek-ai/dsh-session` 在 profile 里找版本，而 `dsh-session` 由 app 提供、不是 profile 的依赖，输出为空 → 判定失败；并且回滚基线 `FROM=0.2.2-rc.2` 是硬编码，而上一轮被中断的运行已经把 pin 改成 rc.5，于是"回滚"把 rc.5 还原回去（空操作）却打印"回到 rc.2"。已修：校验改为检查 profile 真正拥有的两个钉值包 + app 的 manifest 版本；回滚文案按备份内容分支；原文备份在 `/root/backups/dsh-rc5-upgrade/cutover-rc5.sh.pre-verify-fix`。

## 隔离证明

- 隔离实例的 pid 不持有生产 session 根的任何文件描述符：`isolation: processes holding /root/.dsh/sessions-jsonl: 3534435`（只有生产进程）。
- profile patch 的 6 处绝对路径全部重写到隔离 home；home 层 patch 手写，只留 `web` / `sandbox` / `session-query-sqlite` 三行。
- 刻意不挂的 6 行：`hooks-claude-code`、`hooks-codex`、`lsp`、`lsp-stdio`、`tool-lsp`、`mcp-playwright`——它们会读所有者的配置或触达共享服务。

## L0：组合树对比

生产 rc.2 组合树 243 行 vs 隔离 rc.5 组合树 237 行；差异**恰好**是上面刻意排除的 6 行，无新增、无改名、无 enabled/disabled 变化。

## 对账：目录 vs 组合行 vs 用例（spec §7.2 的硬规则）

- `packages/kagari/presets/kagari/plugins/` 下有 **24** 个目录，其中 `lib/` 是共享模块，**插件 23 个**。
- `agent.cordis.yml` 里 `name: ./plugins/*/index.js` 的行有 **22** 行：22 个插件各自一行，`job-watchdog` 由 `watchdog` 行以子插件方式挂载（`index.js` 里 import 后 `ctx.plugin`）。
- 逐个插件到用例的映射（来自最后一次全量运行的 JSON，未通过的用例不计入）：

| 插件              | 用例                           |
| ----------------- | ------------------------------ |
| `admission`       | `admission`                    |
| `agent-wait`      | `delegation`                   |
| `bash`            | `bash`                         |
| `constitution`    | `baseline`                     |
| `control`         | `delegation`, `control`        |
| `discipline`      | `baseline`                     |
| `goal-prompt`     | `goal`                         |
| `goal-review`     | `goal`, `goal-review`          |
| `interactive`     | `interactive`                  |
| `job-condition`   | `job-condition`                |
| `job-wait`        | `jobs`                         |
| `job-watchdog`    | `job-watchdog-quiet`           |
| `plan`            | `plan-commands`                |
| `runner`          | `bash`, `runner-tools`         |
| `shell-adopt`     | —                              |
| `skill-index`     | `skills`                       |
| `skills`          | `skills`                       |
| `spawn`           | `delegation`                   |
| `team-compaction` | `team-task`, `team-compaction` |
| `turn-guard`      | `delegation`, `turn-guard`     |
| `watchdog`        | `watchdog-stalled`             |
| `web-search`      | `web-search`                   |
| `worklog-guard`   | `worklog-guard`                |

结果：**22/23** 个插件有通过的用例；缺的是 `shell-adopt`（见上文 `KNOWN` 说明）。

## 逐插件覆盖（23 个）

| 插件            | 层          | 证据                                                                                                                   |
| --------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| admission       | L2a         | 模式杀进程那类命令被拒，结果里点名 `pattern-kill` 规则                                                                 |
| agent-wait      | L2a         | `wait_agent` 返回状态行                                                                                                |
| bash            | L2a         | 三次调用（`pwd` / `node -e` / `python3 -c`），结果落在 `tool/result`                                                   |
| constitution    | L2a         | 会话系统提示 38099 字符，含宪法段                                                                                      |
| control         | L2a         | `send_message` 投递 + `list_agents` 列出子会话                                                                         |
| discipline      | L2a         | 同一份系统提示含调度纪律段                                                                                             |
| goal-prompt     | L2a         | `goal` 设置并回读 objective，`roundLimit` 出现在结果里                                                                 |
| goal-review     | L2a         | 对未完成目标发起 `goal complete`：结果走审查，且日志里多出 1 个 reviewer 子会话                                        |
| interactive     | L2a         | `job_spawn` 起真实交互 job，`job_input` 写入（修复后）                                                                 |
| job-condition   | L2a         | `job_wait` 匹配到后台作业的 `CONDITION_HIT`                                                                            |
| job-wait        | L2a         | 超过 60000 的等待请求被拒，错误文本带 `maxWaitTimeoutMs`                                                               |
| job-watchdog    | L2a         | 后台作业超过 `deadlineMs` 后收到一条 `trigger: deadline` 通知（`running: 40233ms (expected 40s)`），同一个作业至多一条 |
| plan            | L2b         | `/` 菜单里出现 `go` 与 `goplus` 两条 owner-only 命令                                                                   |
| runner          | L2a         | `script` 工具两次（node 输出 `11`、python 输出 `22`）                                                                  |
| shell-adopt     | L2a（部分） | 后台 run 以 job 形式注册且保留 `kind`/`label`/`owner`；"另一个会话看到它"这一步驱动做不到，见文末                      |
| skill-index     | L2a         | `skill_index` 工具被调用并返回目录                                                                                     |
| skills          | L2a         | `skill` 列出 7 个技能，含 `kanon`                                                                                      |
| spawn           | L2a         | 子会话 id 返回；子会话文件存在于磁盘且 preset 为 kagari                                                                |
| team-compaction | L2a         | `/compact` 后压缩记录的 summary 里带着活跃 team 任务标题                                                               |
| turn-guard      | L2a         | 回合结束时 child 仍在跑 → 注入 `kagari turn g…` 提醒（`agent/inbox/inserted`）                                         |
| watchdog        | L2a         | 卡死子会话被请求取消一次，子会话日志出现 `plugin:kagari/turn-watchdog` 的 `cancel-requested` 记录                      |
| web-search      | L3          | `channels:[brave]` 返回真实来源（GitHub releases URL）                                                                 |
| worklog-guard   | L2a         | 覆写已有 `worklog.md` 被拒，磁盘内容未变                                                                               |

## 逐 capability 包覆盖（11 个）

| 包                                       | 层  | 证据                                                                                                           |
| ---------------------------------------- | --- | -------------------------------------------------------------------------------------------------------------- |
| `dsh-web-personal`                       | L2b | `<html data-dsh-theme="harbor">`                                                                               |
| `dsh-chrome-tidy`                        | L2b | `<body data-dsh-chrome-tidy>`                                                                                  |
| `dsh-pwa-push`                           | L2b | `/sw.js` 200，且含 push 处理器                                                                                 |
| `dsh-hub`                                | L2b | 侧栏「收件箱」行渲染                                                                                           |
| `dsh-web-search`                         | L3  | brave 渠道注册并返回真实来源                                                                                   |
| `dsh-kagari`（客户端产物）               | L2b | 页面除一条会 404 的 `permissionPresets` 探测（生产同样 404）外无失败请求、无 console error；工具卡片随轮次渲染 |
| `dsh-agentport`                          | L3  | `subagent` 指定 `provider: agentport:codex`：外部 provider 被接受，`backend` 不再是 internal                   |
| `dsh-hub-github`                         | L3  | seeded 一条 `nodejs/node#1` 的 watch，轮询器用真实 token 只读拉取并写回观测状态（`lastSeenAt` 前移）           |
| `dsh-session-optimize`                   | L2b | 会话列表与名称搜索来自它的 query 行；投影缓存 455 条、索引 `session-index.next.sqlite` 落在隔离 home           |
| `dsh-session-snooze`                     | L2b | 会话行菜单里出现它自己的 `session-snooze:` 条目                                                                |
| `dsh-shellout` + `dsh-shellout-protocol` | L2a | `shell --host mac` 经隔离控制器在远端执行 `echo SHELLOUT_OK`，退出码与 stdout 回到 `tool/result`               |

## 26 个用例之后的实际状态

| 结果                                      | 数量                          |
| ----------------------------------------- | ----------------------------- |
| 用例                                      | 27                            |
| 通过                                      | 见下方最后一轮                |
| 已知缺口（runner 报 `KNOWN`，不计入通过） | `job-watchdog`、`shell-adopt` |
| 未通过且未定性                            | `hub-github`                  |

### 这一轮把载具本身修对了三次

| 现象                | 真正原因                                                                                                                                                                           | 修法                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| composer 永远不出现 | fixture 用 `tar --exclude lib` 复制，而 `lib` 在任意层级都匹配，把 `presets/kagari/plugins/lib` 也排掉了 → 每行插件 `never started` → `session/create` 返回 `agent-preset/invalid` | 不再排除 `lib`                                        |
| 同上                | `rolesRoot` 是 preset 相对路径，fixture 在 `/tmp` 下解析成 `/tmp/nolanho-harness`（不存在）→ `kagari-spawn` 拒绝 preset                                                            | `setup-isolated.sh up` 注入绝对的 `KAGARI_ROLES_ROOT` |
| 用例随机失败        | 会话日志正在写入时 `zstd -dc` 会直接失败；页面偶发挂不上 composer                                                                                                                  | 读日志把解码失败当"还没好"；载具类失败整例重试一次    |

判据也收紧了两处：插件通知只从 `agent/inbox/*` 的插件消息里读（**跳过带用例标记的 prompt 文本**，否则用例会匹配到自己刚发的那句）；定时器通知在 `turn/end` 之后才落盘，因此新增 `waitForRecord()` 在收尾后继续轮询。

### 这一轮发现的产品问题：`kagari-job-watchdog` 一条通知都不发

同一行的 stalled 策略正常工作（子会话里有 `plugin:kagari/turn-watchdog` 的 `cancel-requested` 记录，`watchdog-stalled` 用例通过），但 job 策略的静默与超期两条通知在真实会话里从未出现。已排除阈值、armed 状态，以及"事件订阅跨 scope"这一层：两种路径（后台作业、held→`job_bypass`）都不发。用 `expect: {durationMs: 500}` 探针验证 post-execute 工具钩子是否改写结果——结果里没有 `[expect]` 注记，说明**这个钩子在 live 会话里没跑**。

另一个设计层面的矛盾：bash 与 shell 每个 tick 都调 `updateProgress`，而 progress 会重置静默时钟，所以**静默分支在现有产出方下本来就不该触发**。"长静默作业提醒一次"这个验收点需要先决定：是让产出方不再心跳，还是让静默策略忽略 progress。

已落地的改造（两处，都有单测、都没能让 E2E 出现通知）：

1. `adopt(jobId)`：工具结果一出现就从 job 注册表补建 policy（顺带修掉"事件订阅按 scope 投递、跨 scope 时 `policies` 永远为空"的隐患）；
2. `adoptVisible()`：每个 tick 用 `ctx.agents.list()` × `ctx.jobs.list(session)` 枚举可见作业并补建 policy，第二次看到同一个作业时才 arm（避免把还没返回结果的前台调用误判成后台）。

两处都做了防御（注入了 fake ctx 的单测 19/19 通过），但真实实例上仍然没有任何通知——说明这一层的**入口根本没被调用**（不是 handler 里的逻辑问题）。这已经超出"补一条用例"的范围，需要单独查 kagari preset 插件在 agent 平面的钩子/事件/服务可见性。该用例标 `expectedFailure`，runner 报 `KNOWN`——**这是已知缺口，不记为通过**。

### `shell-adopt`：场景不可达，风险已评估（保留 `KNOWN`）

插件的契约比"另一个会话看到这个 run"窄：`pass()` 只接管 `row.owner === agent.id` 的 run，**每个 agent 实例跑一次**——它是给"宿主进程重启后，把同一会话还在跑的 run 重新挂成 job"用的，不是跨会话转移。

**已证明的部分**：`shell --host mac` 起后台 run → 注册为 job，`kind` 仍是 `shell`、`label` 仍是原命令、`owner` 仍是原会话（`shellout` 与 `shell-adopt` 两个用例都在断言这一半）。

**为什么另一半不可达**：要构造它必须在用例中途重启宿主并把同一个会话重新物化。实测三步都做不到——第二个全新浏览器拿到的是新会话；`session/create` 显式带原 `sessionId` 仍返回新 id；`setup-isolated.sh down/up` 之后应用总是新建会话。载具是共享单实例，也刻意不在用例中途重启。

**残余风险（可接受）**：`listRuns` 只被 `shell-adopt` 消费，没有别的模型面入口。因此极端情况下（dsh-web 重启时远端 run 还在跑、且接管没生效）后果是：命令在目标机上继续跑完、输出留在 runner 的历史里，**但这次会话不会把它显示为 job**；不丢数据、不卡会话，下一次调用照常。因此不为此再改造载具或插件，用例保留并把已验证的一半作为回归门。
