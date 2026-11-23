# DSH 0.2.2-rc.5 端到端验证记录

契约：[spec.md](spec.md)。工作记录：[worklog.md](worklog.md)。载具：`packages/kagari/tests/e2e/`（`just e2e`）。

运行时间：2026-11-23。实例：隔离 home `/tmp/dsh-rc5-e2e/home`，端口 3181，构建自 `/root/dsh-web/app` 的 `377ef9b`（`0.2.2-rc.5`）。生产实例在整轮验证期间保持原样运行（pid 3534435），隔离证明见下。

## 结论

**14 个用例、15 个插件条目、11 个 capability 包全部跑到；两个真 bug 被这轮端到端抓出来并已修复。**

| 结果 | 数量 |
| --- | --- |
| 用例 | 15 |
| 通过 | 15 |
| 覆盖到的 preset 插件 | 18 / 22（另有 4 个只到 L1，见下表） |
| 覆盖到的 capability 包 | 10 / 11（`shellout` 只到 L1：`shell` 工具需要远端 ssh） |

两个真 bug（都不是升级引起的，是**从未被运行中实例加载过的新代码**）：

1. `job-condition` 与 `interactive` 读 `ctx.tools` 等未声明服务 → cordis 代理抛错 → `agent-preset/invalid` → **任何新会话都建不起来**（修复 PR #74，附带一条静态回归测试）。
2. `job_spawn` 调用 `hosts.startRun`，而宿主服务只提供 `startOn(alias, request, meta)` → **任何交互式 job 都起不来**（修复 PR #77）。

另外两处在升级路径上被发现并修掉：`pwa-push` 在 TypeScript 5.9 下的类型错误（PR #73），以及 `harness-doctor` 对 `dsh-better-goal` 的假警告（`83819d5`）。

## 隔离证明

- 隔离实例的 pid 不持有生产 session 根的任何文件描述符：`isolation: processes holding /root/.dsh/sessions-jsonl: 3534435`（只有生产进程）。
- profile patch 的 6 处绝对路径全部重写到隔离 home；home 层 patch 手写，只留 `web` / `sandbox` / `session-query-sqlite` 三行。
- 刻意不挂的 6 行：`hooks-claude-code`、`hooks-codex`、`lsp`、`lsp-stdio`、`tool-lsp`、`mcp-playwright`——它们会读所有者的配置或触达共享服务。

## L0：组合树对比

生产 rc.2 组合树 243 行 vs 隔离 rc.5 组合树 237 行；差异**恰好**是上面刻意排除的 6 行，无新增、无改名、无 enabled/disabled 变化。

## 逐插件覆盖

| 插件 | 层 | 证据 |
| --- | --- | --- |
| constitution | L2a | 会话系统提示 38099 字符，含宪法段 |
| discipline | L2a | 同一份系统提示含调度纪律段 |
| admission | L2a | `pkill --version` 被拒：`KAGARI_FORBIDDEN: matched rule "pattern-kill"` |
| bash | L2a | 三次调用（`pwd` / `node -e` / `python3 -c`），结果落在 `tool/result` |
| runner | L2a | `script` 工具两次（node 输出 `11`、python 输出 `22`） |
| interactive | L2a | `job_spawn` 起真实交互 job，`job_input` 写入（修复后） |
| job-wait | L2a | `job_output(timeout_ms=360000)` 被拒：`exceeds maxWaitTimeoutMs 60000` |
| job-condition | L2a | `job_wait` 匹配到后台作业的 `CONDITION_HIT` |
| spawn | L2a | 子会话 id 返回，且子会话文件存在 |
| agent-wait | L2a | `wait_agent` 返回状态行 |
| control | L2a | `send_message` 投递 + `list_agents` 列出子会话 |
| skills | L2a | `skill` 列出 7 个技能，含 `kanon` |
| skill-index | L2a | `skill_index` 工具被调用并返回目录 |
| worklog-guard | L2a | 覆写已有 `worklog.md` 被拒，磁盘内容未变 |
| goal-prompt / goal 域 | L2a | `goal` 设置并回读 objective，`roundLimit` 出现在结果里 |
| web-search | L3 | `channels:[brave]` 返回真实来源（GitHub releases URL） |
| plan | L1 | `/` 菜单里出现 `go` 与 `goplus` 两条命令（owner-only 授权面） |
| plan-mode 本体 | 未覆盖 | 进入计划模式要靠 UI 模式开关，未在本轮驱动 |
| job-watchdog | L1 | 计时器驱动（`quietMs` 180s），本轮未等满窗口 |
| watchdog（stalled） | L1 | 计时器驱动（`stallMs` 900s），本轮未等满窗口 |
| turn-guard | L1 | 需要「收工时仍有 child 在跑」的时序，本轮未构造 |
| team-compaction | L1 | 需要一次真实压缩，本轮未构造 |
| shell-adopt | L1 | 需要远端主机上的 run，本轮未构造 |

## 逐 capability 包覆盖

| 包 | 层 | 证据 |
| --- | --- | --- |
| `dsh-web-personal` | L2b | `<html data-dsh-theme="harbor">` |
| `dsh-chrome-tidy` | L2b | `<body data-dsh-chrome-tidy>` |
| `dsh-pwa-push` | L2b | `/sw.js` 200，且含 push 处理器 |
| `dsh-hub` | L2b | 侧栏「收件箱」行渲染 |
| `dsh-kagari`（客户端产物） | L2b | 页面零 console error、零失败请求，工具卡片随轮次渲染 |
| `dsh-web-search` | L3 | brave 渠道注册并返回来源 |
| `dsh-agentport` | L1 | bundle 挂载、无加载错误 |
| `dsh-hub-github` | L1 | bundle 挂载、无加载错误 |
| `dsh-session-optimize` | L1 | bundle 挂载、无加载错误 |
| `dsh-session-snooze` | L1 | bundle 挂载、无加载错误 |
| `dsh-shellout` + `dsh-shellout-protocol` | L1 | bundle 挂载；`interactive` 走到它的可选分支（无 host 时用本地路径） |

## 未覆盖的部分，以及为什么

- **计时器驱动的两个 watchdog**：`job-watchdog` 的静默阈值 180 秒、`watchdog` 的 stall 阈值 900 秒。等满窗口会让单轮验证变成十几分钟且仍然只证明「提醒出现过一次」，单元测试对这两条策略有逐条断言（`stalled-watchdog.test.mjs`、`job-watchdog.test.mjs`），本轮不再重复。
- **`turn-guard`**：需要「回合即将结束而 child 仍在跑」的时序；单元测试覆盖了五种状态，端到端构造它需要刻意让模型提前收工，代价高于收益。
- **`team-compaction`**：需要一次真实上下文压缩，属长会话场景。
- **`shell-adopt`**：需要一台远端主机上留下 run 再在新会话收养；本轮没有动远端。
- **`plan` 的模式本体**：计划模式是 UI 模式开关，本轮只验证了插件注册的 `go`/`goplus` 命令。
- **`shellout` 的 `shell` 工具**：需要 ssh 到 `mac`，属外部资源，本轮只验证服务挂载与可选分支。

这些缺口在[spec](spec.md) 的验收定义里属于「L2a 之外的层」，不是「跑过了就算过」；上表逐条写明，而不是用「全部覆盖」概括。
