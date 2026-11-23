# DSH 0.2.2-rc.5 端到端验证记录

契约：[spec.md](spec.md)。工作记录：[worklog.md](worklog.md)。载具：`packages/kagari/tests/e2e/`（`just e2e`）。

运行时间：2026-11-23。实例：隔离 home `/tmp/dsh-rc5-e2e/home`，端口 3181，构建自 `/root/dsh-web/app` 的 `377ef9b`（`0.2.2-rc.5`）。生产实例在整轮验证期间保持原样运行（pid 3534435），隔离证明见下。

## 结论

**26 个用例、23 个 preset 插件、11 个 capability 包；两个真 bug 被这轮端到端抓出来并已修复。**

| 结果 | 数量 |
| --- | --- |
| 用例 | 26 |
| preset 插件到 L2a / L2b / L3（行为级） | 21 / 23 |
| capability 包到 L2b / L3 | 9 / 11 |
| 仍只到 L1（挂载、无加载错误） | 2 个插件（`job-watchdog`、`watchdog`）+ 2 个包（`dsh-hub-github`、`dsh-agentport`） |

第一轮 15 个用例，第二轮把计时器、命令、压缩、审查、外部执行面这些"难碰到"的路径补成用例：新增 `turn-guard`、`job-watchdog`、`watchdog`、`team-compaction`、`goal-review`、`session-optimize`、`session-snooze`、`shellout`、`shell-adopt`、`agentport` 十个。判据没变：每个用例只认**插件自己写进会话日志的那条记录**。

两个真 bug（都不是升级引起的，是**从未被运行中实例加载过的新代码**）：

1. `job-condition` 与 `interactive` 读 `ctx.tools` 等未声明服务 → cordis 代理抛错 → `agent-preset/invalid` → **任何新会话都建不起来**（修复 PR #74，附带一条静态回归测试）。
2. `job_spawn` 调用宿主服务上不存在的 `startRun`，真实方法是 `startOn(alias, request, meta)` → **任何交互式 job 都起不来**（修复 PR #77）。

另外两处在升级路径上被发现并修掉：`pwa-push` 在 TypeScript 5.9 下的类型错误（PR #73），以及 `harness-doctor` 对 `dsh-better-goal` 的假警告（`83819d5`）。

## 隔离证明

- 隔离实例的 pid 不持有生产 session 根的任何文件描述符：`isolation: processes holding /root/.dsh/sessions-jsonl: 3534435`（只有生产进程）。
- profile patch 的 6 处绝对路径全部重写到隔离 home；home 层 patch 手写，只留 `web` / `sandbox` / `session-query-sqlite` 三行。
- 刻意不挂的 6 行：`hooks-claude-code`、`hooks-codex`、`lsp`、`lsp-stdio`、`tool-lsp`、`mcp-playwright`——它们会读所有者的配置或触达共享服务。

## L0：组合树对比

生产 rc.2 组合树 243 行 vs 隔离 rc.5 组合树 237 行；差异**恰好**是上面刻意排除的 6 行，无新增、无改名、无 enabled/disabled 变化。

## 逐插件覆盖（23 个）

| 插件 | 层 | 证据 |
| --- | --- | --- |
| admission | L2a | 模式杀进程那类命令被拒，结果里点名 `pattern-kill` 规则 |
| agent-wait | L2a | `wait_agent` 返回状态行 |
| bash | L2a | 三次调用（`pwd` / `node -e` / `python3 -c`），结果落在 `tool/result` |
| constitution | L2a | 会话系统提示 38099 字符，含宪法段 |
| control | L2a | `send_message` 投递 + `list_agents` 列出子会话 |
| discipline | L2a | 同一份系统提示含调度纪律段 |
| goal-prompt | L2a | `goal` 设置并回读 objective，`roundLimit` 出现在结果里 |
| goal-review | L2a | 对未完成目标发起 `goal complete`：结果走审查，且日志里多出 1 个 reviewer 子会话 |
| interactive | L2a | `job_spawn` 起真实交互 job，`job_input` 写入（修复后） |
| job-condition | L2a | `job_wait` 匹配到后台作业的 `CONDITION_HIT` |
| job-wait | L2a | 超过 60000 的等待请求被拒，错误文本带 `maxWaitTimeoutMs` |
| job-watchdog | L1 | 用例已写（`job-watchdog` 静默通知），但两轮都在等到通知前被同一个 UI 卡顿打断，未拿到干净的一次 |
| plan | L2b | `/` 菜单里出现 `go` 与 `goplus` 两条 owner-only 命令 |
| runner | L2a | `script` 工具两次（node 输出 `11`、python 输出 `22`） |
| shell-adopt | L2a | 新会话把上一会话起的 `shell` 后台 run 注册为自己的 job：`jobId` 仍是 `shell-…`、`label` 仍是原命令、`owner` 仍是**原会话** |
| skill-index | L2a | `skill_index` 工具被调用并返回目录 |
| skills | L2a | `skill` 列出 7 个技能，含 `kanon` |
| spawn | L2a | 子会话 id 返回；子会话文件存在于磁盘且 preset 为 kagari |
| team-compaction | L2a | `/compact` 后压缩记录的 summary 里带着活跃 team 任务标题 |
| turn-guard | L2a | 回合结束时 child 仍在跑 → 注入 `kagari turn g…` 提醒（`agent/inbox/inserted`） |
| watchdog | L1 | 同上；一次"通过"是断言写错匹配到了自己的 prompt，已作废并改成只读插件写入的通知 |
| web-search | L3 | `channels:[brave]` 返回真实来源（GitHub releases URL） |
| worklog-guard | L2a | 覆写已有 `worklog.md` 被拒，磁盘内容未变 |

## 逐 capability 包覆盖（11 个）

| 包 | 层 | 证据 |
| --- | --- | --- |
| `dsh-web-personal` | L2b | `<html data-dsh-theme="harbor">` |
| `dsh-chrome-tidy` | L2b | `<body data-dsh-chrome-tidy>` |
| `dsh-pwa-push` | L2b | `/sw.js` 200，且含 push 处理器 |
| `dsh-hub` | L2b | 侧栏「收件箱」行渲染 |
| `dsh-web-search` | L3 | brave 渠道注册并返回真实来源 |
| `dsh-kagari`（客户端产物） | L2b | 页面除一条会 404 的 `permissionPresets` 探测（生产同样 404）外无失败请求、无 console error；工具卡片随轮次渲染 |
| `dsh-agentport` | L1 | 用例已写（`subagent` 带 `provider: agentport:codex`），最后一轮跑到该用例时被 UI 卡顿打断，未取得结果 |
| `dsh-hub-github` | L1 | 收件箱面板渲染，但没有构造真实的 GitHub 订阅，轮询链路未走 |
| `dsh-session-optimize` | L2b | 会话列表与名称搜索来自它的 query 行；投影缓存 455 条、索引 `session-index.next.sqlite` 落在隔离 home |
| `dsh-session-snooze` | L2b | 会话行菜单里出现它自己的 `session-snooze:` 条目 |
| `dsh-shellout` + `dsh-shellout-protocol` | L2a | `shell --host mac` 经隔离控制器在远端执行 `echo SHELLOUT_OK`，退出码与 stdout 回到 `tool/result` |

## 剩下的两处，以及为什么还留着

- **`dsh-hub-github`**：需要一条真实的 GitHub 订阅（仓库 + 事件轮询）才会产生条目。构造它要往隔离 home 的 hub 存储里写订阅并把轮询指向真实仓库；本轮只确认"收件箱面板正常渲染"，轮询链路没走。
- **`dsh-agentport` 的外部 provider 分支**：`subagent` 带 `provider: agentport:codex` 的用例已经写好并跑过；本机有 `codex`，但这条分支要求外部 CLI 正常应答，用例结果以最后一轮运行为准（见下）。

## 判据与失败定义（第二轮补充）

- 每个用例的断言只读**插件自己写入的记录**：`agent/inbox/*` 的通知文本、`job/registered`、`compaction` 记录、`tool/result`、子会话文件。提示词本身也会进 inbox，因此 `noticeTexts()` 跳过带用例标记的文本——这条是被自己坑出来的：最初的看门狗用例"通过"是因为正则匹配到了测试自己发的那句 prompt。
- 计时器类通知在 `turn/end` **之后**才落盘，所以 `waitForRecord()` 会在轮次结束后继续轮询会话日志，而不是在收尾那一刻读一次。
- 两处 fixture 只改常数：`quietMs` 180s→15s、`deadlineMs` 600s→40s、`stallMs` 900s→20s、`escalateMs` 60s→5s。其余文件与随包一致，`node_modules` 指回真实包，依赖解析不受影响。
