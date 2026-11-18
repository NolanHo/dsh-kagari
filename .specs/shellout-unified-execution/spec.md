# Shellout 统一执行面

状态：已实现（2026-11-17）

## 实施状态（2026-11-17）

已落地：

- `shelloutHosts`：host 解析、runner/direct-ssh 路径选择、连接缓存、`ShellExecRequest` 执行。
- `shell({ host, script, args })`：远程专用，`host` 必填，单脚本自动上传；本地命令仍由 native `bash` 承担。不再有 `sync` 参数或 rsync 依赖。
- 前台本地执行（`onExpiry: "kill"`）走 direct local `bash -c`，不创建 shim/state/spill；background 仍走 runner。
- `python({ host, code|script|file })` / `node(...)`：本地 inline code 走 scratch；远端 inline code 走 stdin；远端单脚本自动上传；后台仍进 `ctx.jobs`。
- 模型面 `rexec_*` 全部移除；host 能力归入 `shell` / `python` / `node`。
- 本地 scratch 使用 SQLite ledger 记录 owner/path/bytes/digest/active，终态后按年龄和总大小回收；agent 显式写出的文件不纳入 GC。
- `ctx.jobs`、completion、watchdog、PTY 的现有边界未改。

关键验证（2026-11-17）：

- `pnpm run test`：kagari 366 通过，shellout host 53 通过/5 skip，shellout runner 22 通过。
- `pnpm run typecheck`：全 workspace 通过。
- `pnpm run build`、`pnpm run check:repo`、`pnpm run fmt:check`：通过。
- `packages/shellout/scripts/e2e.mjs`：runner boot、退出码/两条流、lag、后台 descendant、隔离、lease、fallback、runner loss 全部通过。
- host-service 测试覆盖 direct-ssh 执行、live 输出、截断标记、单脚本上传/清理、远端 stdin python、connection loss 结算、per-host cwd。
- 双塔 review 已连续跑三轮；最终行为 review 无发现，安全 review 无新增可利用缺陷。SSH option 注入、allowlist 绕过、script 绕过 fs、stdin EPIPE、上传/清理 deadline、连接丢失结算、local TTY、direct 截断标记、job admission 泄漏、per-host cwd、显式 cwd、IPv6 target、truncation render、per-root ledger、abort 竞态均已修复并有回归测试。

与文字草案的偏差：上游 native `bash` 不可修改，仍是本地工具；远程 bash 由 `shell` 工具承担（同一 transport/服务），且 `shell` 不接受本地调用。没有给上游 `bash` 增加 `host` 参数，也没有重写 native bash 的 background/sandbox/promotion 语义。多文件同步仍由 agent 的 `bash`/`rsync` 完成。

## 目标

把 kagari 的执行面收敛到一个 execution backend：

- 模型面继续保留 `bash`、`python`、`node` 等 tool，但 tool 只做参数校验和结果渲染；
- shellout 的 executor/shim 负责进程生命周期：spawn、stdout/stderr、超时、取消、spill、后台提升；
- 宿主的 `ctx.jobs` 继续拥有 durable job id、输出游标、wait/kill、completion 和 watchdog 语义；
- Python/Node 不再各自维护一套进程启动和后台逻辑；
- 远程执行通过同一套 execution spec 传输，不再维护独立进程生命周期；
- PTY 作为独立 runtime，而不是伪装成一次性命令。

## 非目标

- 不把模型面 tool 合并成一个通用 `exec`；参数、审批和结果卡片仍属于各 tool。
- 不重建 `ctx.jobs`；shellout 不拥有第二套 durable job registry。
- 不改 completion 的宿主权威地位。
- 不把 bash 的 shell 语义交给 shellout 自己解析。

## 现状

### Shellout

已有三层：

```text
hub       只读 dashboard / history
  executor  supervision，处理 host protocol、admission、execution 记录
    shim    每个 execution 的父进程，拥有进程组、deadline、状态文件
```

host 侧保留 `ctx.jobs` 的 records、ring、cursors；runner 通过 socket 执行命令。当前 README 明确把 PTY、MCP、subagent CLI 等排除在 shellout 之外，PTY 是后续独立决定。

### kagari 执行面

- `bash`：DSH 原生 tool；admission 在 pre-execute 阶段判定。
- `python` / `node`：kagari runner；tool 接收 inline code，先写 scratch 文件，再执行；后台走 jobs。
- `shellout`：out-of-process shell 执行包。
- `rexec`：远程 host、run、script、history；统一后由 bash/python/node transport 承担。
- `ctx.jobs`：所有长任务共享的 durable 记录和 completion。
- watchdog：观察 job/subagent，不替代 completion。

## 目标结构

```text
模型面 tools
  bash(host?) · python · node · pty · rexec 控制面
        ↓ 只做 tool schema / 参数 / 结果渲染
ExecutionCore
  ExecutionSpec / stream / timeout / cancel / spill / background
        ↓
executor + shim
  进程组、退出事实、状态文件、可恢复执行
        ↓
runtime adapters                 transport adapters
  bash                             local socket
  python                           shellout runner
  node                             SSH / remote runner
  pty
        ↓
宿主 ctx.jobs
  job id / output / wait / completion / watchdog
```

## Ownership

| 事                                                      | Owner                        |
| ------------------------------------------------------- | ---------------------------- |
| tool schema、参数、结果卡片                             | 各 tool adapter              |
| ExecutionSpec、stream、timeout、cancel、spill、后台提升 | ExecutionCore                |
| bash/python/node/pty 命令或会话构造                     | runtime adapter              |
| local/remote 通信、host 选择、认证                      | transport adapter            |
| durable job id/output/wait                              | 宿主 `ctx.jobs`              |
| completion                                              | 宿主 `tool-jobs`             |
| admission                                               | 执行前策略，可挂在 tool/core |
| watchdog                                                | job/subagent/progress policy |

## ExecutionSpec / Result 草案

```text
ExecutionSpec
  kind: shell | python | node | pty
  source:
    command?      shell 命令
    code?         inline python/node code
    file?         target-side script path（local=本地，remote=远端已有文件）
    script?       local single script to auto-upload（remote 单文件）
  cwd
  env
  timeoutMs
  background
  transport: local | ssh(host)
  tty?: { rows, cols }
  capture: { stdout, stderr, spill }

ExecutionResult
  executionId
  jobId?
  exitCode / signal
  stdout / stderr / spillPath
  timedOut / aborted
  startedAt / finishedAt
```

具体字段在实现前定稿；不要先造两套近似 schema。

## 讨论点 1：PTY runtime

建议增加 `pty` runtime，但它不是普通一次执行：

- 需要双向 stdin；开始后仍持续接收输入；
- 需要 resize、信号、终端模式和屏幕/行缓冲；
- 生命周期比 `exec` 长，可能跨越多个 agent turn；
- detach/reattach 与会话释放需要单独定义；
- shellout 当前明确排除 PTY，加入它会扩大 executor/shim 的职责。

结论倾向：把 PTY 作为独立 runtime/capability，复用 execution core 的 job 身份和状态文件，但保留独立的 API，不把它伪装成一次性 result。

## 讨论点 2：REXEC 融入 bash/python/node

倾向合并：

```text
bash({ command, host? })
python({ code, host? })
node({ code, host? })
```

- `host` 缺省 = 本地；
- 有 `host` = 远程 transport；
- `rexec_hosts`、`rexec_history` 不再作为模型工具；
- `rexec_run`、`rexec_script`、`rexec_python` 不再作为独立执行面；
- `rexec_plan` 移除；transport 错误/trace 足以定位路由和部署问题。

必须保留：

- host registry、SSH/认证、cwd/env；
- approval/审计/失败 trace；
- 远程 stdout/stderr、timeout、cancel、background；
- 远程文件上传/scratch 策略；
- 远程错误分类和 history。

不能把远程执行简化成“本地 bash 多一个字符串参数”，否则会丢掉认证、审批和审计。

## 讨论点 3：Python/Node 是否写文件

当前事实：

- agent 调 `python` / `node` tool 时传 inline code；
- tool 自己写 scratch 文件，再执行；
- agent 不需要先调 `write`。

所以现在已经是“tool 内部写文件”，不是“agent 先写文件”。

需要决定的是 core 的策略，而不是让 agent 多一步：

- 本机短 code：可直接 `python -c` / `node -e` 或 stdin，避免额外文件；
- 本机大脚本、需要审计/复现/spill：写本地 scratch；
- `script_path`：local 目标执行本地文件，remote 目标执行远端已有文件；core 不复制、不上传；
- remote inline code 走 transport 的 stdin/远端临时 scratch，不经过 rsync；
- remote 单脚本自动上传到远端 scratch；多文件依赖由 agent 先用 bash/rsync 同步；
- 由 ExecutionCore 统一 materialize，不要 python/node 各写一套。

倾向：本地 inline code 默认 scratch；remote inline code 不落本地文件；remote 单脚本自动上传，
但 core 不递归同步目录。

## 讨论点 4：Bash 的边界

- 不重新实现 shell builtin、环境、`cwd`、approval、promotion；
- 把 native bash executor 当作 bash runtime adapter；
- shellout execution core 只负责启动、流、超时、取消、spill、后台；
- 先 adapter + delegate，再评估是否替换 native tool。

## REXEC 工具审计

当前模型面有 7 个 rexec 工具：

| 工具            | 作用                                    | 建议                                                      |
| --------------- | --------------------------------------- | --------------------------------------------------------- |
| `rexec_hosts`   | 列出 SSH host / 过滤                    | 可移除；host allowlist 放进 bash tool 配置/描述和错误提示 |
| `rexec_history` | list/show/grep/stats/fetch 本地运行历史 | 可移除模型入口；改用 shellout SQLite history / job 输出   |
| `rexec_init`    | 检查/安装远程运行依赖                   | 改为 remote transport 内部 provisioning；不再依赖 rsync   |
| `rexec_python`  | 安装/查看远程 CPython runtime           | 改为 runtime adapter 的内部能力                           |
| `rexec_plan`    | 传输计划：路由/部署/launch command      | 移除；只保留在 transport 的错误/verbose trace             |
| `rexec_run`     | 远程执行命令                            | 合并为 `bash({ host })`                                   |
| `rexec_script`  | 上传脚本并远程执行                      | 合并为 `bash({ host, script })`                           |

推荐模型面 **0 个 rexec 专用工具**：远程 host 是 `bash` 的参数，控制面进入
transport：host 解析、认证、approval、history、首次 provisioning 都由
transport/核心处理。

`plan` 对模型没有决策价值：它只解析 transport，不执行命令，也不能证明命令安全
（`rm`、`git push`、`systemctl restart` 等无法被通用 dry-run 验证）。因此移除
模型工具；需要诊断时从 transport 错误或 verbose trace 读取路由/部署事实。
`python({ host })` 和 `node({ host })` 使用同一个 remote runtime adapter；
`rexec_python` 的运行时安装不再是模型工具。

这不等于砍掉远程能力：远程能力仍是 bash/python/node execution 的一种 transport，
只是不再有独立的 rexec 执行生命周期。

## Scratch 生命周期与 GC

Python/Node 的脚本文件是**执行核心的透明实现**，不是 agent 的工作步骤：

- tool 继续接收 inline code；agent 不需要先 `write`；
- execution core 决定 materialize 策略；默认选择最鲁棒的一条，避免两套实现；
- `script_path` 模式用于 agent 已显式写好的文件，不复制、不纳入 scratch GC；
- scratch 文件放在 shellout 的 state 目录，权限 0600；
- shellout host 持有 SQLite 元数据（可复用 history.sqlite 或独立 scratch.sqlite）：
  `execution_id / owner_session / language / path / bytes / digest / created_at /
  last_used_at / remote_host / retention_class`；
- 活跃 execution 不可回收；终端 execution 按年龄、总大小、owner 释放和
  retention class 回收；
- 启动时、执行结束后、定时 tick 都做 GC；文件缺失时只清 SQLite 行；
- 远程 scratch 由 transport 在终态/过期后清理，不能只清本地；
- 不在 SQLite 存脚本正文，正文只存在文件；SQLite 存路径和摘要；
- 模型结果不要求暴露 scratch 路径；路径可以进入审计/调试元数据，但不成为
  调用方的必填步骤。

推荐默认：**本地 Python/Node 总是 materialize 到 scratch**；远程 Python/Node 使用
transport 的 stdin/远端临时 scratch，不做脚本上传。脚本同步不是核心能力。

## 单脚本自动 materialize；多文件同步不归 core

这是两种不同的动作：

### 单脚本：core 自动处理

- `python({ host, code })` / `node({ host, code })`：inline code 进入 remote transport，
  由 transport 写入远端临时 scratch 或走 stdin；
- `python({ host, script })` / `node({ host, script })`：**单个本地脚本**自动上传到
  远端 per-host scratch，chmod 后执行；不需要 agent 再调一次 rsync；
- `bash({ host, script })` 同理：单脚本自动上传，省掉一次工具调用；
- 上传路径按 content digest 命名；每次执行独立目录，终态后由 transport 清理；
- `file` / `remote_path` 表示远端已有文件，不自动上传；
- 单脚本上传失败在执行前终止，不创建 job、不启动进程；
- host 没有单独的“open”工具；第一次 remote execution 激活 transport、建立 per-host
  scratch，并在同一次 tool call 内完成单脚本上传和执行。

### 多文件 / 工作区：agent 自己做

- 脚本依赖同目录的多个文件、数据、虚拟环境、workspace 时，core 不猜测依赖；
- agent 自己用 `bash` 执行 `rsync` / `git`，和普通本地命令一样受 admission、approval、
  timeout、background 约束；
- core 不依赖 rsync，也不提供 `sync` 字段；
- 单脚本自动上传不会递归带目录，避免静默上传 secrets、`node_modules`、`.git`。

这样“执行一个脚本”只需要一次 tool call；“准备一个工作区”仍然是 agent 的显式动作。

## 迁移顺序

1. 定义 `ExecutionSpec` / `ExecutionResult` / host service；现有 tool 行为不变。
2. python/node 改走 shellout core；保留 scratch 策略作为 core 选项。
3. bash adapter 委托 native bash executor；跑齐 builtin/approval/promotion/cancel。
4. rexec transport 接入统一 spec；保留控制面。
5. 增加 pty runtime，单独定义交互生命周期。
6. 删除重复 process/lifecycle 代码；`ctx.jobs` 与 watchdog 不动。

## 验收方向

- 同一 `ExecutionSpec` 在 local/remote 返回同一 `ExecutionResult` 形状。
- bash 的 shell 语义、approval、后台 promotion 不回归。
- python/node 的 inline code、scratch、远程执行和后台 job 使用同一 core。
- rexec 的 host/approval/history 不丢失；plan 移除，只在内部 trace。
- 核心不依赖 rsync；大工作区同步由 agent 的 bash 命令完成。
- PTY 的输入、resize、信号、detach/reattach 有独立测试。
- `ctx.jobs` completion 与 watchdog 仍按现有契约工作，不出现第二套生命周期。
