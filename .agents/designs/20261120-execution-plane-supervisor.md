# 执行面重构：svc 常驻本机 + 每命令 supervisor

状态：**已实施**（2026-11-21，`8cbdb19` / PR #51），随后由本 PR 补齐验收收尾。决策记录见
[ADR](../adrs/20261120-execution-plane-supervisor.md)；唯一被接受的缺口（本地 `ctx.shell` 兼容路径）
见 [debt](../debts/20261121-sup-local-compat-path.md)。所有者决策见 §2。
作用域：`packages/shellout/*`；部署侧 `/root/.dsh/profiles/web/cordis.patch.yml`、supervisor 程序
`/root/dsh-web/supervisord.conf.d/{dsh-runner,dsh-shellout-hub}.conf`。

> 实施与本文的已知差异（均已核实并记录，不是推测）：§5.2 的 A17「删除 ≥3000 行」未达成，原因与
> 退役条件在 debt 里；本地 `bash`/`ctx.shell` 仍走旧执行面，`shell` 工具（带 host）已统一走 svc→sup。
> 部署侧 `/root/.dsh/profiles/web/cordis.patch.yml` 与 supervisor 程序名是本仓库之外的改动，
> **本 PR 未触碰生产配置**。

## 1. 目标与动机

### 1.1 要做什么

1. 本机执行面收成一个常驻服务 **`dsh-runner-svc`**（今天的 `--socket` executor 改名），hub 并入
   同进程，成为 dsh-web 的唯一对端、唯一 sqlite 写者、唯一 admission 点。
2. 新增**默认执行载体 `sup`**：每命令一个极小的 supervisor 进程，它 `fork` 出命令、`waitpid`
   收尸、把结果写进文件；本地与远程同一份代码。svc 通过**短 RPC**（每次一条独立 ssh）驱动它。
3. 今天的「推 3.39 MB 帧协议执行器 + 常驻连接 + 租约/接管」整套退役。

### 1.1.1 唯一承诺（agent 视角的判据）

> **对 agent 而言，这条执行通道看上去一直是连着的：一次调用给出输出与退出码，任何一次 ssh 断开都
> 不得改变这个结果。**

这条是本次重构的目的陈述，也是所有取舍的裁判：

- 断链、重连、安装、档位、切片、job 目录**全部是内部实现**，不出现在成功结果里；
- 成功结果里不出现 `name`、`jobs/`、`state`、档位名——只有 host、exit 与输出（与今天一致）；
- 链路不可用时**只报传输错误**（`phase: transport` + host + 一句事实），不带句柄、不带 `name`、
  不带 `state: running`：agent 看到的就是"这台机器现在连不上"，和任何 SSH 工具一样；
- 命令超过 agent 自己给的 `timeout_ms` 属正常结局（`timedOut`），不是故障；
- 任何"我们的实现细节"泄漏到成功输出，都算缺陷。

### 1.2 根问题

今天的执行面把三件不同的事綁在一条长连接上：**进程所有权**、**状态机（租约/接管/结算）**、
**传输**。于是：

- 交付物是 3.39 MB 静态产物（实测 `3390008` 字节），必须按 arch + 版本对齐；控制器指向错误
  构建形态就整台机不可用——2026-11-20 事故：`attach` 的静态检查（`runner-rs/src/attach.rs:182`）
  在 `:229` 失败，原因只写进 `/var/lib/dsh-web/supervisor-dsh-web.log`，工具结果只剩 `Premature close`。
- 冷启动要在 5 秒预算内推完 3.39 MB（`connectTimeoutMs ?? 5_000`，`host/src/core/client.ts:141`），
  折合 ≥9 Mbit/s；经 ProxyJump 双跳时易撞超时。
- 为了维持连接，必须实现 `bootId` 握手、租约 TTL、重连、结算回放、bridge——这些复杂度
  **只因为"连接要保持"**。

### 1.3 前提：ssh 必须被当作不可靠的

目标机是 `ProxyJump 47.94.214.197:27000` → `127.0.0.1:27003` 的反向隧道，链路随时会断。
因此设计原则不是"把连接维持住"，而是：

> **让连接只承载一次请求；请求之间靠磁盘上的幂等状态衔接。**

这条原则同时决定了载体形态：谁当命令的父进程，谁就能给出权威退出码。纯 shell 方案没有父进程
（只能靠 `$?`/文件/时间猜），也没有"命令不可能意外改写机器可读状态"的性质；常驻守护进程则相反
——它把"保活 + 租约 + 接管"那套代码请回来。**每命令一个 supervisor 是两者的最小交集**：
有父进程（`waitpid`），没有长连接状态（每动词一条短 ssh）。

### 1.4 不做的代价

每台新机器、每次版本变化都要重新回答"推哪个形态、跑不跑得起来、为什么失败"，且失败仍可能以
无信息量形式出现；同时长连接状态机（`attach/stdio/registry/exec/shim/capture` 约 3500 行）
是固定维护支出。

## 2. 所有者决策

| #   | 决策                                                                                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | hub 并入 svc：少一个 supervisor 程序、少一个 `--executor-socket` 参数、少一处 sqlite 打开点                                                                       |
| D2  | ~~保留无产物直连档 `tier: ssh`~~ **被 D10 取代**                                                                                                                  |
| D3  | ~~保留 `tier: proxy` 为可选档~~ **被 D6 取代**                                                                                                                    |
| D4  | svc 用 **Rust** 实现（不改为 Node）                                                                                                                               |
| D5  | 迁移直接切，不留 `--mode legacy` 兼容分支                                                                                                                         |
| D6  | **默认载体改为「每命令 supervisor」（`tier: sup`）**；shell 包装方案不采用；今天的帧协议执行器（`proxy`）随之退役                                                 |
| D7  | `proxy` **由 `sup` 取代**：这是角色继承（可分离、可重读的远程执行载体），不是能力放弃；不再保留独立 `proxy` 档                                                    |
| D8  | **去掉 `tty` 档**（连接绑定式 pty）：交互一律走 `tmux`；tmux 缺失即结构化报错并提示安装，不自动装                                                                 |
| D9  | **本地与远程同一档同一份代码**：本地只是把「起进程」换成 `spawn`（不推送、直接跑构建产物）；控制器平台因此也必须在构建矩阵内                                      |
| D10 | **删除 `tier: ssh`**：sup 装不上/跑不了时不再静默降级，而是给出「用 bash 工具自己 ssh 过去执行」的可直接拷贝命令                                                  |
| D11 | **本地也用 `sup` 二进制**：`<root>/bin/sup` 在本地由 svc 从同目录的 `dsh-runner-sup` **拷贝**（不是推送）得到，之后与远程完全同路径同代码                         |
| D13 | **远程编排放在 svc（Rust）**：install/start/read/重连/渲染/tmux 都在 svc 内完成；插件只做工具面与转发。`dsh-web ↔ svc` 的**帧格式不变**，按需新增方法（兼容扩展） |
| D12 | **`tty: true` 改名为显式 `tmux: true`**：让模型知道载体是 tmux，失败时能自己装/排障/找替代，而不是面对一个抽象的 `tty`                                            |

> D3 被 D6/D7 取代：`proxy` 的职责整体交给 `sup`，不设兜底档。若日后确实需要"字节级帧语义"，
> 再单独立项，而不是先留一个空档。

## 3. 现状快照（已核实，2026-11-20）

### 3.1 制品与模式

- Rust 只有一个 `[[bin]] dsh-shellout-runner`（`runner-rs/Cargo.toml:9`），6 个模式由
  `src/main.rs` 分派：`status`(:101)、`attach`(:106)、`shim`(:151)、`hub`(:159)、`stdio`(:181)、
  默认 executor（`--socket`）。
- 两种构建形态：`target/release/`（glibc 动态 PIE，**不可推**）、
  `target/x86_64-unknown-linux-musl/release/`（`packages/shellout/scripts/build-static.sh`，静态 pie，可推）。
- 部署把 `runnerPath` 指向了**动态**那份：`/root/.dsh/profiles/web/cordis.patch.yml:588`。

### 3.2 事故链（已复现）

`shell` + `host=mint-dev-2700x-worker-3` → 插件 spawn `runner --mode attach` → probe 发现
`$HOME/.dsh-shellout` 不存在 → `needs_push` → `push()` 读自身镜像做静态检查 → 动态链接 → 立即失败
（未发生任何远端写）→ attach 的 stderr 只进服务端日志 → Node 侧 `Duplex.from`
（`core/transport.ts:83`）看到子进程 stdout 在握手前关闭 → `ERR_STREAM_PREMATURE_CLOSE` →
工具结果 `Error: Premature close`。`worker-1` 不受影响：11-02 已推过静态版
（`bin/0.2.0-x86_64/runner`，`3390040` 字节）。

### 3.3 已测量数据（同源码，只改编译参数）

| 变体                                          |      字节 |
| --------------------------------------------- | --------: |
| 现状静态产物（opt=3, unwind, static-pie）     | 3 390 008 |
| `panic=abort`                                 | 3 144 520 |
| abort + `opt-level=z`                         | 2 492 584 |
| abort + z + `force-unwind-tables=no` + 非 PIE | 2 417 512 |
| 空 `main` + `println!`（static musl 地板）    |   346 696 |

符号归因（未 strip，`.text` 2.62 MB）：musl libc + builtins 846 KB、vendored SQLite 565 KB、
Rust std 363 KB、自有代码 355 KB、tokio 152 KB、serde_json 74 KB、backtrace ~80 KB。

### 3.4 今天为"维持连接"付出的复杂度

`attach.rs`(637) + `stdio.rs`(74) + `registry.rs`(1002) + `exec.rs`(817) + `shim.rs`(827) +
`capture.rs`(142) ≈ **3499 行**，其中相当部分服务于：`bootId` 握手、租约 TTL、断线重连、结算回放、
socket↔stdio 桥接、多 execution registry。D6 后这些都不再需要。

### 3.5 部署现状

- `dsh-runner`（supervisor）：`--socket /root/.dsh/shellout/control.sock --cwd /root/dsh-web/app
  --lease-ttl-ms 60000 --max-concurrent 64 --timeout-ms 60000`，`DSH_HOME=/root/.dsh-runner`
  ⇒ 活的历史在 `/root/.dsh-runner/shellout/history.sqlite`（399 MB + WAL）。
- `dsh-shellout-hub`（supervisor）：`--mode hub --listen 127.0.0.1:3979 --history … --executor-socket …`。
- 另有一份 20 KB 的 `/root/.dsh/shellout/history.sqlite`（10-31 起未动），是 `DSH_HOME` 分叉的遗留。

## 4. 目标架构

```
              ┌─────────────────── dsh-web (node 进程) ───────────────────┐
   agent ───▶ │ shell 工具：host / command / timeout_ms / tmux            │
              └──────────────────────────┬─────────────────────────────────┘
                                         │ unix socket（线协议不变）
                                         ▼
              ┌──────────────── dsh-runner-svc（Rust，常驻）───────────────┐
              │ admission · 超时策略 · sqlite(索引/历史) · 看板 :3979      │
              │ 安装缓存与自愈 · 重连（封顶 30 s）· 行渲染 · 失败整形       │
              └──┬──────────────────────────────┬─────────────────────┬────┘
      本地（默认）│                     远程（默认）│         tmux:true    │
                 ▼                                ▼                      ▼
  spawn <root>/bin/sup start …       ssh ──▶ [worker]            ssh ──▶ tmux
      <svc> sup start …                 /root/.dsh-shellout/bin/sup   dsh-<name>
      setsid、写 rc、写完即退            jobs/<name>/{cmd,stdout,      pipe-pane→日志
      （不安装、不推送、不版本化）        stderr,rc,pid,start_ticks}
                 ▲                                ▲
                 └──────── start：1 条调用，父退出即返回 ────────┘
                           read ：每条流 1 条连接，远端 push 字节，
                                  ≤180 s 切片后续连；settle 由 stderr 告知
                 命令由 supervisor fork+execve 后 setsid 自立，与连接、与 svc 都无关
```

三条要点：①本地与远程用同一份 `sup`，区别只是本地**拷贝**、远程**推送**；②装不上时**不静默降级**，
直接告诉模型用 bash 工具自己 `ssh` 过去跑（§4.6）；③只有显式 `tmux: true` 才走 tmux（D12）。

### 4.1 角色

|          | `dsh-runner-svc`（Rust，常驻）                                                                      | `dsh-runner-sup`（Rust，每命令一个）                                            |
| -------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 生命周期 | 常驻（supervisor 一个程序）                                                                         | **等于命令**（命令结束即退出）                                                  |
| 持有     | sqlite 索引/历史、admission、超时、GC、看板 HTTP、**ssh 编排（install/start/read/重连/渲染/tmux）** | 一个进程组、一个 job 目录                                                       |
| 进程组   | **不持有** ⇒ 可随时重启                                                                             | 持有（自己对命令 `waitpid`）                                                    |
| 对外     | unix socket（线协议不变）+ `127.0.0.1:3979`                                                         | 无监听端口；每个动词一个进程，结果写 stdout                                     |
| 远端依赖 | —                                                                                                   | **只有 `/proc` 与可写目录**（无 coreutils、无 shell、无 util-linux）            |
| 体积     | 全量（本机，不推）                                                                                  | 估 **0.35–0.45 MB**（锚点：空 main 346 696 B；无 serde/tokio，只剩 std + libc） |

### 4.2 两种载体（没有 `tier` 配置项）

| 载体   | 怎么起                                                                                                                                               | 依赖                     | 产物                                            | 分离/可重读                  | 何时用            |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------- | ---------------------------- | ----------------- |
| `sup`  | 远程：`ssh <words> -- <root>/bin/sup start <name> <cwd> <deadline_ms>`（stdin = 命令脚本）<br>本地：`<root>/bin/sup start …`（同一路径、同一二进制） | 远程只需 `/proc`；本地无 | 同一份 ~0.4 MB 产物；远程**推送**、本地**拷贝** | ✓                            | 默认              |
| `tmux` | `tmux new-session -d -s dsh-<name> …` + `pipe-pane` 落日志，退出码由 wrapper 写 `rc`                                                                 | **需 tmux**              | 无                                              | ✓（人能 `tmux attach` 接管） | 显式 `tmux: true` |

选择规则只有一条：**`tmux: true` ⇒ `tmux`；否则 `sup`**。没有 per-host 档位配置，也没有静默降级
（D10）——装不上就报错并给出可执行的替代做法，见 §4.6。

**本地与远程是同一份 `sup` 二进制、同一个路径 `<root>/bin/sup`**，区别只在 ensure 的传输方式：
远程**推送**（ssh + stdin），本地**拷贝**（svc 从自己同目录的 `dsh-runner-sup` 复制）。除此之外完全同路径、
同代码、同判活、同渲染。

为什么本地也 fork 一个 supervisor 而不是让 svc 自己当父进程：**退出码需要一个活着的父进程 `waitpid`**。
svc 若重启，内核会把孤儿 reaped，状态永久丢失（今天本地靠脱离的 shim 才有 `rc`）。所以 fork 出来的是
`sup` 进程：它 `setsid`、写完 `rc` 才退出，与 svc 的生命周期彻底分离。

本地因此没有"供应链"可失败：唯一的失败点是那次本地拷贝（同目录文件缺失/权限），svc 重拷一次即可，
且失败会以 `phase: install` 明确报出。

`tmux` 档的三个坑（都必须按此实现，否则"看起来能用但结果是错的"）：

1. **环境陈旧**：tmux server 常驻，新 session 继承 server 启动时的环境。必须用
   `tmux -e KEY=VALUE`（≥3.2）或 `setenv`/`send-keys` 显式带环境；否则 `PATH`、代理变量会静默错。
2. **退出码不直接可见**：用 wrapper 写 `rc` 文件（与 `sup` 同一套语义）；或 `remain-on-exit on` +
   `display -p '#{pane_dead_status}'`（**需 tmux ≥3.0**，低版本只能走 wrapper）。
3. **回读保真**：`capture-pane` 是终端内容（按 pane 宽度折行、受 `history-limit` 截断、带控制序列）。
   逐字节必须用 `pipe-pane -O 'cat >> <log>'`，且要在命令产生输出**之前**设好——标准做法：
   先建会话占位、设 `pipe-pane`，再 `send-keys` 发真命令。

缺 tmux 时按结构化错误返回并提示安装（策略：不自动装）：

```
host: mint-dev-2700x-worker-3  phase: install
cannot run commands there: tmux is not installed
install: dnf install -y tmux   (interactive commands need a terminal; no fallback carrier)
```

**这一档是唯一的 pty，且受益方是人，不是 agent**：需要终端提示的程序会让 agent 阻塞等人回答；
agent 更该用无 tty 的 `sup` 档快速失败。`tmux` 档的价值是"agent 起个头、人后来自个儿 attach 接管"，
而那条链路不经过 DSH——人只要有 ssh 权限即可。

**构建矩阵与平台依赖**

| 平台          | target                       | 链接           | 备注                                                                                                                                 |
| ------------- | ---------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Linux x86_64  | `x86_64-unknown-linux-musl`  | 静态 pie       | 无 libc 依赖                                                                                                                         |
| Linux aarch64 | `aarch64-unknown-linux-musl` | 静态 pie       | 同上                                                                                                                                 |
| macOS arm64   | `aarch64-apple-darwin`       | 动态 libSystem | macOS 不能全静态；libSystem 系统自带，无 glibc 那种匹配问题                                                                          |
| macOS x86_64  | `x86_64-apple-darwin`        | 动态 libSystem | 同上                                                                                                                                 |
| Windows       | —                            | —              | **不支持**：没有 `setsid`/`fork`/`/proc`，进程组要 Job Object。命中即结构化报错，并把「用 bash 工具自己 ssh 过去跑」作为替代（§4.6） |

**唯一的平台移植点**：进程身份（pid + 起始时刻）用于 pid 复用判定。
Linux 读 `/proc/<pid>/stat` 第 22 字段；macOS 用 `proc_pidinfo(pid, PROC_PIDTBSDINFO)` 的
`pbi_start_tvsec/usec`。其余（`setsid`/`fork`/`execve`/文件原子写）两平台一致。
远端依赖因此按平台表述：Linux 只需 `/proc`，macOS 只需 libSystem。

### 4.3 一个 job 的目录（生命周期 = 命令 + 保留期）

```
<root>/jobs/<name>/
  cmd            # 命令本体：stdin 的字节原样落盘（含 shebang），0755
  stdin          # 可选；存在就成为命令的 fd 0
  state          # "starting" | "running" | "settled"（原子写）
  pid            # 命令的 pid（supervisor 的直系子进程）
  start_ticks    # /proc/<pid>/stat 第 22 字段，pid 复用判定
  stdout
  stderr
  rc             # "<code>" 或 "signal:<NAME>"；由 waitpid 之后写入
  timed_out      # 仅当 supervisor 自己触发期限时存在
```

**没有 spec.json**：命令就是一个可执行脚本文件，`cat jobs/<name>/cmd` 就是"它到底跑了什么"。
这一点是刻意的——载荷本来就是 shell 文本，套 JSON 只会多一层转义，还要在 `sup` 里塞一个 JSON 解析器。

`<root>` 是每台机器上的**唯一**执行面根目录，规则与本次落到实机的值：

| 位置       | 规则                              | 本机实值                                                                     |
| ---------- | --------------------------------- | ---------------------------------------------------------------------------- |
| 远端主机   | `$HOME/.dsh-shellout`             | mint worker（root 用户）⇒ `/root/.dsh-shellout/`                             |
| 控制器本地 | `<=>` svc 的 `$DSH_HOME/shellout` | supervisor 已给 `DSH_HOME=/root/.dsh-runner` ⇒ `/root/.dsh-runner/shellout/` |

因此每台机器的结构都是：

```
<root>/
  bin/sup              # 固定路径，永远覆盖成当前产物（不保留旧版本）；本地直接用构建产物/安装路径
  jobs/<name>/          # 见上
  history.sqlite        # 仅控制器（svc 的索引/历史）
  control.sock          # 仅控制器（dsh-web ↔ svc）
```

**顺带修掉今天的一处路径分裂**：现在 socket 在 `/root/.dsh/shellout/control.sock`，而 state/history
在 `/root/.dsh-runner/shellout/`（`DSH_HOME` 分叉），还留着一份 10-31 起没动过的
`/root/.dsh/shellout/history.sqlite`。新设计下三者统一进同一个 `<root>`；那份旧文件随 T3 退役。
`--remote-root` 仍可覆盖，用于不能写 `$HOME` 的主机（此时 svc 显式传入，取值写进 sqlite 行）。

**命令的运行环境（固定基线，不继承 ssh 会话）**

`sup` 在 `execve` 前 `clearenv`，只设置下面这些，其余由 `cmd` 自己 `export`：

| 变量                  | 值                                                             | 为什么必须有                                                                     |
| --------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `PATH`                | `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` | ssh 的 `PATH` 不可预测，`bash -c` 里的命令找不到                                 |
| `HOME`                | 该账号的 home                                                  | `~` 展开、工具配置                                                               |
| `LANG` / `LC_ALL`     | `C.UTF-8`                                                      | 避免排序/大小写/日期因 locale 漂移                                               |
| `TERM`                | `dumb`                                                         | 防止程序输出 ANSI 控制序列污染日志（与今天 `legacy.rs` 的 `ENV_OVERRIDES` 同义） |
| `NO_COLOR`            | `1`                                                            | 同上，现代工具的显式开关                                                         |
| `PAGER` / `GIT_PAGER` | `cat`                                                          | 防止 `git`/`systemctl` 之类等分页器而挂住                                        |
| `DSH_JOB_ID`          | `<name>`                                                       | 逃逸进程扫杀的唯一标记                                                           |

**不继承 ssh 会话的环境**是刻意的：继承会让"同一条命令在不同机器上行为不同"，且 `TERM`/`PAGER`
这类变量会直接把命令挂死。`tmux` 档另有环境陈旧问题（见 §4.2）。

**完整性由构造保证**：`rc` 只在 `waitpid` 返回之后写入，而写入时命令已死 ⇒ 读到 `rc` 就等于
"输出已完整"，不需要哨兵、不需要 drain 等待、不需要 `tail --pid`。

#### 4.3.1 断线重连之后为什么还能读（机制，不是巧合）

四件事配合，缺一不可：

1. **命令的 fd 1/2 在 `execve` 之前就指向文件**（`open(O_WRONLY|O_CREAT|O_APPEND, 0600)` + `dup2`）。
   字节由内核写进 `<root>/jobs/<name>/{stdout,stderr}`，**命令感知不到有没有读者**。所以读者断开
   不会产生 `EPIPE`/`SIGPIPE`，也不丢字节——这是与管道（今天的执行器）最本质的差别。
2. **读者只持有绝对字节偏移，不持有流**。重连＝"从第 N 字节继续"，文件只追加、偏移绝对 ⇒ **读是幂等
   的**，同一段读两次无副作用。偏移记录在 svc 的 sqlite（每 job 每流一个）；svc 若自己也丢了记录，
   从 0 重读即可——代价只是带宽。
3. **`rc` 是"输出已完整"的标记**：它由 supervisor 在 `waitpid` 之后写入，此刻文件不会再长。因此不需要
   哨兵、不需要等 flush、不需要猜超时。
4. **跨行切片由渲染层的 `carry` 兜**：字节窗口可能切在半行上，svc 每流保留 `carry`，只输出完整行，
   settle 时吐出残行并标 `\ No newline at EOF`。

由此可以整块删掉今天的 **1 MiB 环形窗口 + `lossy` 标记**：文件本身是完整的，不存在"丢了"这个状态。

边界（不粉饰）：`rc` 落盘 ≠ 数据已到物理介质（内核页缓存）。进程崩溃不影响；**整机掉电**可能丢最后
一段。要更严格就在写 `rc` 前 `fsync`——当前未做，作为风险登记（见 §10）。

#### 4.3.2 进程树与生命周期（谁会活多久）

```
sshd ── ssh 会话 ── sh -c '… sup start …'        ① 短命：ssh 一断就没
                       └─ sup start (父)           ② 毫秒级：打印 started 后立即退出
                          └─ sup supervisor        ③ = 命令的生命周期 + 收尾写 rc
                             └─ 命令（进程组）       ④ 由命令自身或远端 deadline 决定
```

| 进程             | 生命周期绑到                           | 谁能让它死                                                    |
| ---------------- | -------------------------------------- | ------------------------------------------------------------- |
| ① ssh 会话       | 那条连接                               | 连接断开、RST、超时                                           |
| ② `sup start` 父 | 毫秒级，`started` 之后即退出           | 无需任何人                                                    |
| ③ supervisor     | **命令**（`setsid` 自立，忽略 SIGHUP） | 命令结束 ⇒ 写 `rc` 后自己退出；或 `sup kill`；或它的 deadline |
| ④ 命令           | 自身                                   | 自身结束、`deadline`、`kill`（TERM→KILL）                     |

要点：

- **①②④ 的死活与 svc 无关**：svc 只发起 ②；③ 在独立会话里，ssh 断开、svc 重启都碰不到它。
- **③ 死了而 ④ 还活着**（例如被 `kill -9`）：命令会被 init 收养继续跑，但没人写 `rc`；recon 依据
  `pid`+`start_ticks` 判活，最终落 `lost`（不猜 0）。
- **③ 正常死亡**：先 `waitpid` 收 ④，再写 `rc`，再退出——所以"`rc` 存在"就等于"③ 已收尸"。
- 本地与远程的树完全一样，只是 ①② 之间没有 ssh（svc 直接 `spawn` ②）。

### 4.4 supervisor 的命令面（目标：一眼看懂、没有选项、没有策略）

三条硬规则，先于任何实现细节：

1. **没有 flag**。只有位置参数，顺序固定；不认识的参数一律 exit 1。
2. **stdout 只承载两种东西**：原始字节（`read`），或**一行 TSV**（其余动词）。
   不输出 JSON，不做嵌套结构——一行一份事实，`cut -f` 就能用，出问题时肉眼可读。
3. **二进制不懂策略**。TTL、容量预算、"该不该杀"、"该不该留"全在 svc；`sup` 只回答事实、
   只执行明确的单条指令。

**透明 = 每一步都能用 `ls`/`cat`/`ps` 手工复现。** `sup` 只做一件事：把
"`fork` + `waitpid` + 重定向到文件"做对。所以它的动词就是 unix 动作的直译，**5 个**：

| 动词                                                           | 一句话                                                                                                                                                                                                                                                             | 手工等价物                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `sup start <name> <cwd> <deadline_ms> [<arg>…]`                | 把 stdin 收到的脚本变成在跑的命令（`<arg>` 成为它的 argv[1..]）                                                                                                                                                                                                    | `cd <cwd> && <root>/jobs/<name>/cmd <arg>…`、`ps -p $(cat pid)` |
| `sup list [<name>]`                                            | 有什么、各自到哪一步（`state`/`rc`/已写字节数）；给名字就只看一个。**不做心跳用**，只在 recon/GC/人工排查时用                                                                                                                                                      | `ls <root>/jobs` + `cat state rc pid`                           |
| `sup read <name> <stdout\|stderr> <offset> <limit> [<max_ms>]` | `max_ms=0`（默认）= 立即快照；`max_ms>0` = **持有一条连接**把新字节推过来，直到 settle、字节到 `limit` 或 `max_ms` 到点。**stdout 是纯字节**（无帧无头），settle 时把 `state/rc` 打在 stderr；退出码 `0`=已 settle，`10`=到点/到量仍在跑（调用方带新 offset 重连） | `tail -c +<N+1>`；想持续看就自己 `tail -f`                      |
| `sup kill <name>`                                              | 让它停                                                                                                                                                                                                                                                             | `kill -TERM -$(cat pid)`                                        |
| `sup remove <name> [<name>…]`                                  | 删掉它的目录（活着拒绝；可一次给多个，供 GC 批量）                                                                                                                                                                                                                 | `rm -rf <root>/jobs/<name>`                                     |

stdout 形态：`start`/`kill`/`remove` 一行一个词；`list` 每行一条 TSV
`<name>\t<state>\t<rc>\t<timed_out>\t<alive>\t<pid>\t<out>\t<err>\t<mtime>`；`read` 是原始字节。

**没有轮询器，也不需要新参数。** settle 由被持有的连接**推**过来：`read` 带 `max_ms>0` 时保持
一条 ssh 连接，远端把新字节推上来，settle 时在 stderr 给出 `state/rc` 并退出 `0`；`max_ms`（默认
180 s）或 `limit` 到点则退出 `10`，调用方用新 offset **重连**——连接因此**永远不会无限堆积**。
svc 不维护任何运行中的后台周期任务：状态只在 sqlite 的行里。人想看实时就直接
`tail -f <root>/jobs/<name>/stdout`，一个文件，不需要任何工具。

被去掉的五个（都是为了少一层要理解的东西）：

- `version` → 路径固定为 `bin/sup`，"要不要装"由 svc 的产物哈希缓存决定，"装好没好"由随后那次
  `sup list` 能不能跑通证明；不需要一个专门问版本的动词；
- `selftest` → 同上；
- `status` → 就是 `list <name>`；
- `follow` → 删掉：`read` 的 `max_ms>0` 已经是"持有连接、有数据就推"，不需要第二个动词；
- `gc` → 策略在 svc（`list` 取事实、逐条 `remove`），删目录这件事不需要另一个动词。

**名字是输入而不是输出**：svc 自己生成并传入，`sup` 不回显。于是"重试 start"天然幂等——同一个
名字再来一次只会得到 `exists`，svc 随后用 `list <name>` 拿真值，不需要解析回包里的动态字段，
也不需要"断链后不知道是谁"的补救逻辑。

`<name>` 的定义与约束（三条都要有单测）：

- **由谁生成**：svc，在下发之前；"记录先于执行"是断链不丢的前提——sqlite 行先落，命令才可能存在。
- **形状**：svc 用 uuid（时间有序，如 `0190f3a2-7c41-7b3e-…`）；人工调试可用任意短名（`my-test`）。
  字符集 `[A-Za-z0-9._-]`，长度 ≤ 64。
- **校验**：`sup` 必须拒绝含 `/`、`..`、空串、控制字符或超长的名字（exit 1）。名字是**路径里唯一
  来自外部的字符串**，不校验就等于把 `remove` 的删除范围交给调用方。
- **禁止复用**：pid 会复用、时间戳在并发下会撞、命令哈希会让"同一条命令跑两次"变成同一个 job，
  因此不复用任何既有标识。

**一个完整例子（人工调试视角，可直接敲）**

```sh
# 1) 命令就是一段脚本：写进去的字节会原样成为 jobs/<name>/cmd
printf '#!/bin/bash\nls -l /opt | wc -l\n' | sup start my-test /root 60000

# 1b) 也可以直接喂一个现成的脚本文件（shebang 由文件自己决定）
sup start deploy-check /root 60000 < ./deploy-check.sh

# 2) 看它到底跑了什么（逐字节，就是上面 stdin 的内容）
cat ~/.dsh-shellout/jobs/my-test/cmd

# 3) 看事实：一行 TSV
sup list my-test
# my-test  settled  0  0  0  8231  1234  0  1795174994

# 4) 取输出：从第 0 字节；不带 limit 就一直跟到它结束
sup read my-test stdout 0

# 5) 清理
sup remove my-test
```

五个要点：

1. **命令不会出现在命令行上**，所以没有任何 quoting 层：stdin 的字节原样落盘，`sup` 只是
   `chdir(<cwd>)` 后 `execve` 这个文件；参数里的引号、空格、换行、管道、变量全由 shell 自己解释；
2. **第一行是 shebang**，`#!/bin/bash`、`#!/bin/sh`、`#!/usr/bin/env python3` 都行，由写脚本的一方决定
   （harness 路径由 svc 写 `#!/bin/bash`）；解释器不存在时 `execve` 失败会报
   `phase: start, missing: <interpreter>`，不会静默；`ENOEXEC`（无 shebang 也不是 ELF）退回 `sh cmd`，
   与 shell 里直接执行一个脚本文件的行为一致；
3. **脚本参数走位置参数尾巴**：`sup start <name> <cwd> <deadline_ms> arg1 arg2` ⇒ 命令的 argv 是
   `[cmd, arg1, arg2]`。参数因此也不需要"嵌进脚本文本里"；
4. **原「上传脚本到 `/tmp/dsh-shellout-scripts-…` 再执行再清理」整段可删**（sup 档）：脚本本身就是
   `jobs/<name>/cmd`，没有第二份副本，也没有清理动作；
5. **`sup start ls` 是错的用法**——那只会得到一个名叫 `ls` 的 job，而它的命令仍然来自 stdin。

**已知限制（明说不做）**：`start` 的 stdin 被脚本占用，所以"给命令本身喂 stdin"在 sup 档暂无通道；
将来需要时加第 6 个动词 `sup input <name>`（读 stdin 落盘成 `jobs/<name>/stdin`）。`shell` 工具
当前不暴露 stdin，因此不影响任何现有用法。

退出码只有五个，全部与"人类能看懂的 stderr 一行"配对（stderr 由 svc 收进
`{phase, message}`，绝不吞掉）：

| 码  | 含义                                                                      |
| --- | ------------------------------------------------------------------------- |
| 0   | 成功                                                                      |
| 1   | 用法错误（参数个数/取值）                                                 |
| 2   | 没有这个 job                                                              |
| 3   | 冲突（`remove` 遇到仍在运行；`start` 遇到已存在的目录**不算冲突**，见下） |
| 4   | 内部 I/O 或 `/proc` 不可读                                                |

**实现约束**（都是为了"少一个能出错的地方"）：

- **单线程、阻塞 I/O，不引入 tokio**（每命令一个进程，没有并发需求；`read` 的 `max_ms>0` 用 100 ms 轮询文件与 `rc` 来决定何时推送/退出，这是进程内的，不是 svc 侧的周期任务）；
- 只依赖 `std` + `libc`：**没有 JSON、没有 shell 解析**——stdin 的字节原样落盘成 `cmd`，之后只做
  `chdir` + `execve` + `waitpid`（因此 `J=jq` 之类的依赖和解析分支都不存在）；
- 先 `signal(SIGHUP, SIG_IGN)` 再 `setsid()`：ssh 断开不会顺带杀掉 supervisor；
- 所有状态写都走 `tmp + rename`；`rc` 只在 `waitpid` 之后写；
- 每个动词都能被 `kill -9` 打断后重跑（见 A20）。

`start` 内部序列（核心算法，约 120 行）：

```
1. jobs/<name>/ 已存在 → 打印 exists 并退出 0      （幂等；svc 随后用 list 拿真值）
2. mkdir jobs/<name>/；读 stdin 到 cmd.tmp（不解析、不改写），chmod 755，rename → cmd；
   若带了 stdin 段则落盘成 stdin 文件；state = "starting"
3. 建两条管道：`ready`（父读子写）、`exec_status`（`O_CLOEXEC`，孙写父读）
4. fork()
   **父**：阻塞读 `ready` → 读到 `ok` 就打印 `started` 并退出 0；读到错误就把它打到 stderr 并以非 0 退出
           （此时 ssh 才返回，所以"started"意味着 supervisor 已就位、错误也能同步报回）
   **子（supervisor）**：`signal(SIGHUP, SIG_IGN)`；`setsid()`；`chdir(<cwd>)`；打开 stdout/stderr
                       （0600, APPEND）并 `dup2` 到 1/2，`stdin` 文件或 `/dev/null` 到 0
                       fork；**孙（命令）**：`execve(jobs/<name>/cmd)`；失败时把 errno 写进 `exec_status`
                                            （`ENOEXEC` 退回 `sh cmd` 再试一次）
                       **子**：读 `exec_status`：EOF ⇒ 成功；有字节 ⇒ 结构化报缺解释器/权限并落 `state=failed`
                              写 `pid` / `start_ticks`；`state=running`；向 `ready` 写 `ok`
                              计时器到期 ⇒ TERM 进程组 → 宽限 → KILL，写 `timed_out`
                              `waitpid` ⇒ `rc` = 退出码 或 `signal:<NAME>`
                              `rc.tmp → rc`；`state=settled`
                              扫 `/proc/*/environ` 里仍带 `DSH_JOB_ID=<name>` 的幸存者并 TERM（best-effort）
                              退出
```

三条容易写错的地方，都靠上面这两条管道消除：

- **fd 竞态**：子必须先把 0/1/2 换成文件，否则它会一直持有 ssh 通道的写端，`start` 就永远不返回。
  `ready` 管道保证"父退出"发生在重定向之后。
- **exec 失败同步可见**：没有 `exec_status` 时，`execve` 失败只能表现为"命令瞬间退出 127"，
  分不清是解释器缺失还是命令自己返回 127。
- **快退命令不是问题**：`rc` 来自 `waitpid`，与 `start_ticks` 是否写成功无关；`start_ticks` 缺失时
  以"`rc` 存在"为准判 settled。

"命令自己 `setsid` 逃出去"由最后一步的 environ 标记扫描兜住（root 可读全部 `/proc/*/environ`）。

> `/proc/self/exe` 在本设计里**不需要**：只有"同一镜像再启动一份自己"时才需要它（旧的 `shim` 就是那样）。
> 现在本地与远程都从固定路径 `<root>/bin/sup` 起进程，`sup start` 内部 fork 的是 supervisor 与命令，
> 从不 re-exec 自己。

### 4.5 索引（svc 的 sqlite，唯一写者）

```sql
create table executions(
  id text primary key, host text not null, carrier text not null,   -- 'sup' | 'tmux'
  cmd text not null, cwd text, detached integer not null default 0,
  root text not null, pid integer, start_ticks text,
  out_offset integer not null default 0,   -- 已消费到第几字节（重连的续读点）
  err_offset integer not null default 0,
  started_at integer not null, finished_at integer,
  state text not null check (state in ('starting','running','exited','killed','lost')),
  exit_code integer, signal text, timed_out integer not null default 0,
  keep integer not null default 0
);
create table hosts(alias text primary key, last_gc_at integer, sup_sha text);
```

**两套状态词必须区分**（否则实现时一定对不上）：

| 层                           | 取值                                                  | 说明                                                                                                                             |
| ---------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| job 目录里的 `state` 文件    | `starting` / `running` / `settled` / `failed`         | `sup` 只写这四个；`failed` 表示启动阶段就失败（解释器缺失、cwd 不存在）                                                          |
| sqlite 的 `executions.state` | `starting` / `running` / `exited` / `killed` / `lost` | svc 由目录状态 + `rc` 推导：`settled`+正常码→`exited`；`settled`+`signal:`→`killed`；`failed`→`lost`；目录缺失或 pid 复用→`lost` |

看板（原 hub 的 `/api/*`）读这张表 + 对 `running` 行现查 `sup list <name>`。
`remote-settlements.jsonl` 取消（svc 自己就是记录者）。

### 4.6 失败可见性契约

这次事故的全部教训：**任何阶段失败都必须是结构化数据，不许沉到 stderr**。

**两个面，两套词汇**（这是本方案对 agent 的唯一可见影响）：

| 面                       | 读者                                    | 词汇                                                                                                                                                              |
| ------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shell` 工具的参数与返回 | agent                                   | `command` / `host` / `timeout_ms` / **`tmux`** / 输出 / 退出码。`tmux` 是**唯一显式的载体参数**（D12：让失败可行动）；成功路径不出现 `name`/`jobs/`/`state`/`sup` |
| 失败文本                 | agent（会看到），实现者（要能据此定位） | 用 agent 的词汇：host、阶段、人话事实。**不出现 `sup`、`spec`、job 目录等内部名词**                                                                               |

内部载体因此可以继续演进（今天是每命令 supervisor，将来若要 cgroup 隔离或换载体），
工具面不必跟着动。反过来，任何要进 tool schema 的东西（例如"按 id 续读"）是另一类决策——
它影响 agent 的词汇，必须单独论证。

```json
{
  "phase": "resolve|install|start|read|kill|gc|settle|transport",
  "host": "…",
  "name": "…",
  "message": "…",
  "missing": "…"
}
```

工具渲染（注意：不再出现档位名，也没有静默降级）：

```
host: mint-dev-2700x-worker-3  phase: install
exit: null
cannot run commands there: /root/.dsh-shellout is not writable (read-only filesystem)
alternative (run it yourself with the bash tool):
  ssh mint-dev-2700x-worker-3 'your command here'
```

**"无法在这台机器上执行"必须给出一条可执行的替代路径**（D10）：消息里带一条
`ssh <alias> '<command>'`，目标是 `~/.ssh/config` 里已配好的别名，agent 可以直接用 bash 工具跑。
这条替代路径的语义差别（不分离、不进索引）要一句话讲明，别让 agent 误以为它等价。

验收：任何可命名的失败都不得以 `Premature close`、空输出、或静默超时的形式出现。

### 4.7 与 dsh-web 的契约（保持）

`dsh-web` ↔ svc 仍是今天的 unix socket + `[u32 长度][JSON envelope]`。插件侧只改：删
`runnerPath`（改为内置：两边都是 `<root>/bin/sup`，远程推送、本地拷贝）、增 `remoteRoot`、
删 `mode`（不再有档位配置项）。
svc ↔ 远端在 `sup`/`ssh`/`tmux` 档**没有帧协议**，只有"一次请求一个进程"的 JSON/字节往返。

### 4.8 变更面

| 模块（行数）                                                       | 处置                                                     |
| ------------------------------------------------------------------ | -------------------------------------------------------- |
| `attach.rs` 637、`stdio.rs` 74                                     | 删（引导 + 桥接不再需要）                                |
| `registry.rs` 1002、`exec.rs` 817、`shim.rs` 827、`capture.rs` 142 | 删（进程所有权搬到 `sup`，索引搬到 svc）                 |
| `legacy.rs` 144（协议 1.0）                                        | 删（D5 直接切；先在 svc 记 1.0 客户端计数，为 0 后再删） |
| `server.rs` / `protocol.rs`                                        | 保留（svc 与 dsh-web 的 socket 面仍是这套帧）            |
| `store.rs` / `hub.rs` / `dashboard.rs` / `inspect.rs` / `lock.rs`  | 保留（svc），hub 并入同进程                              |
| **新增** `sup` bin（同 crate，第二个 `[[bin]]`）                   | start / list / read / kill / remove（5 个）              |
| **新增** svc 侧 sup-client                                         | 拼命令脚本、驱动动词、失败整形                           |

`sup` 用「同 crate 第二个 `[[bin]]` + 只引用所需模块」拿到"小体积"，不需要 feature cfg：
未引用的模块（store/hub/dashboard/sqlite）在静态链接 + LTO 下不会进 `sup` 的产物。

### 4.9 保证边界（不粉饰）

| 保证           | 依据                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------- |
| 命令不随连接死 | supervisor `setsid`，输出直写文件                                                           |
| 退出码权威     | supervisor 是父进程，`waitpid` 的真值（**只要 supervisor 自己在跑**）                       |
| 读操作幂等     | offset 读 + "`rc` 在输出之后写入"的语义                                                     |
| 期限生效       | supervisor 自计时；控制器全程不在场也能杀                                                   |
| 意外改写不可能 | 命令是逐字节落盘的脚本文件，`sup` 只 `chdir` + `execve`；没有"把命令嵌进另一个字符串"这一步 |

不保证：

- **同 uid 的故意伪造**：命令可以写 `rc`/`pid`。能做的是检测（A18）与跨 uid 根治。
- 命令清空自身 environ 后，env 标记扫描扫不到。
- 跨 uid 隔离（`runuser` + 控制目录 `root:0700`）**不在本次范围**，作为后续独立 spec。

### 4.10 与 pty 的边界（pty 只有一档：`tmux`）

- `sup` 给命令的 fd 0/1/2 是**普通文件**；今天的执行器给的是**管道**（`attach.rs:75/79/80`
  的 `Stdio::piped()`）。两者都**不是 tty**，所以"命令是否拥有终端"这一事实没有变化。
- **没有任何"无依赖 pty"档**（D8 去掉了 `ssh -tt`）：`pty` 只由 `tmux` 档提供。理由是交互本身
  就需要"人能接管"，而连接绑定式 pty（`ssh -tt`）恰恰做不到——链路一断会话就没了。
- 非 tty 的直接后果（与今天一致，不是 bug）：libc 默认块缓冲，稀疏输出的长命令可能"看起来没反应"。
  需要终端就用 `tmux` 档；不需要就别用（agent 用 `sup`，失败更快）。
- **不再考虑在 `sup` 里自开 pty**（`posix_openpt` 那条路）：能力被 `tmux` 档覆盖，而自研 pty
  要付流合并、控制序列、泵线程（放弃单线程）三个代价。此路径记为被否。
- **为什么 `tmux` 是显式参数而不是自动判断**（D12）：这是唯一一处刻意让 agent 看见载体的地方——
  因为 tmux 是外部依赖，缺了只有 agent 能决定「装它 / 换别的方式 / 放弃交互」。抽象的 `tty: true`
  会让失败信息变成"你需要一个终端"，而实际要做的是 `dnf install tmux`。

### 4.11 输出怎么到 agent 眼前（按行 + 截断 + 不静默）

`sup read` 只搬字节（offset 精确、幂等）；**分行、截断、过滤全在 svc**，因为这是"给人/给模型看"
的渲染问题，不是执行问题。把它们塞进那个 0.4 MB 的二进制只会让它变重（比如一个正则引擎）。

渲染规则（`ShellProcess.readOutput` 到工具输出的那一段）：

1. **按行输出**：svc 每流保留一个 `carry`（末尾未完结的行）——`carry + 新窗口` 里只取完整行，
   余下的留在 `carry`；job `settled` 时把 `carry` 作为最后一行输出，并标注 `\ No newline at EOF`。
2. **超长行截断且必须留痕**：单行超过 `maxCols`（默认 512 列）时截断，行尾追加
   `… [+<N> cols]`。截断**永远不能静默**，否则模型会基于错数据推理（与 `Premature close`
   同一类错误）。
3. **总行数预算**：最终结果默认保留最后 1500 行；超出时在开头插入
   `… <N> earlier lines omitted (full output: <root>/jobs/<name>/stdout)`。运行中的进度快照用更小的
   预算（200 行）。**尾部优先**——错误通常在最后。
4. **非 UTF-8**：按 UTF-8 解码，非法字节替换为 `U+FFFD`，但**offset 仍按字节推进**（不因为解码
   而漂移）。需要原始字节时读文件，不经过渲染。
5. **正则过滤：不进 `sup`，默认也不开**。想要过滤有两条零成本路径：①把 `grep` 写进命令里
   （`cmd 2>&1 | grep -E …`，推荐，语义最清楚）；②将来若确需在渲染层过滤，作为 svc 的配置项加，
   且必须在输出里标注"已过滤 N 行"。理由：在推送的二进制里塞正则引擎（Rust `regex` 或
   `regcomp` 绑定）代价与风险都大于收益。

### 4.12 一次调用的完整流程（连接式，无轮询器）

**A. 安装（幂等"确保"，不是"报错"）**

1. agent → `shell{host, command, timeout_ms}`。
2. svc 的 `hosts.sup_sha`（**我们上次推上去的那个产物的哈希**）只当 **cache**：与当前产物相同
   ⇒ 直接进 B（0 次 ssh）；不同/未知 ⇒ **1 次 ssh**：`mkdir -p bin && cat > bin/sup.tmp &&
   chmod 700 && mv bin/sup.tmp bin/sup && bin/sup list`。
   **固定路径、直接覆盖，不保留旧版本**——`mv` 只换目录项，正在跑的老进程继续持有旧 inode，
   覆盖对它们零影响。
3. **验证 = "能不能运行"，不是"哈希对不对"**：覆盖后那次 `sup list` 能跑通即算装好（截断的推送会
   在这里暴露）。因此**远端不需要 `sha256sum`/`shasum`/`shasum -a 256`**——今天 `attach` 因为校验
   而要求其中之一、缺了就报错的整条路径消失。
4. **自愈**：任何一次操作若因"二进制不在/不可执行"失败（远端被改动、被人删掉、半截文件），
   svc **重装一次并重试**，仅此一次；缓存因此永远不是真相。
5. 构建矩阵：Linux x86_64/aarch64（静态 musl）+ macOS arm64/x86_64（动态 libSystem）。矩阵外的平台
   （含 Windows）⇒ 返回 `phase: resolve` 的结构化说明 + 一条可执行的 ssh 替代命令（不静默降级）。
   **本地不推送**：用 svc 自身可执行文件的 `sup` 角色，因此控制器平台也必须在矩阵内。
6. 只剩四种真错误会冒到 agent：只读文件系统、无执行权、空间不足、架构不支持（最后一种附带 ssh 替代命令）。

**B. 起命令（1 次 ssh）**

7. svc 生成 `name`（uuid v7），**先写 sqlite 行** `state=starting`。
8. **1 次 ssh**：`sup start <name> <cwd> <deadline_ms>`，stdin = `#!/bin/bash\n` + 命令 ⇒ `started`。
9. 远端：写 `cmd` → `fork`（父立即退出，ssh 返回）→ 子 `setsid`、`chdir`、打开 stdout/stderr、
   `fork+execve(cmd)` → 写 `pid`/`start_ticks` → `state=running` → 计时 → `waitpid` → 写 `rc`。
   命令此后与连接、与 svc 都无关。

**C. 边跑边收（被持有的连接，settle 由远端推来）**

10. 每条流**一条连接**：`sup read <name> <stream> <offset> <limit> 180000`。
    远端把新字节推上来：**stdout 是纯字节（无帧无头）**；settle 时把 `state/rc` 打在 **stderr** 并退出 `0`。
11. `max_ms`（180 s）或 `limit` 到点 ⇒ 退出 `10` ⇒ svc 用**新 offset 重连**。连接因此有界，
    不会堆积；40 分钟的命令也只是 14 次切片。
12. settle ⇒ 两条流都追平 ⇒ 组装输出 ⇒ §4.11 渲染 ⇒ 工具返回。

**D. 断链与不可用**

13. 连接断掉 = 一次失败的重连：带 offset 重来，不重不漏（读是幂等的）。
14. 重连始终失败（策略见 §4.12.1；一旦命令已在跑，重试一直持续到调用预算耗尽）⇒ **只返回传输错误**：
    `phase: transport` + host + "ssh 连接不可用（已重试 N 次）；命令可能仍在远端运行"。
    命令确实还在跑，远端 `deadline` 仍会到点自杀；重发同一条调用会**新起一个 job**（不做隐式去重），
    这是"不给句柄"的代价，明写在此。

**E. 取消 / 超时 / 收尾**

15. agent 取消或到 `timeout_ms` ⇒ **1 次 ssh** `kill <name>`，两条流随之 settle 并返回。
16. GC：显式触发或每主机每小时的机会性检查——**1 次 ssh** `list`（全量事实）⇒ svc 决策
    （TTL 24 h、2 GiB、`keep`、判活）⇒ **1 次 ssh** `remove <n1> <n2> …`。

**F. 幻觉只在这三处破（其余异常都必须在内部消化）**

17. 命令超过 agent 给的 `timeout_ms` ⇒ 正常结局（`timedOut`），不是故障；
18. 重连策略（§4.12.1）判定放弃时 ⇒ 返回 `phase: transport` 的传输错误，
    只说明"这台机器现在连不上、命令可能仍在远端运行"；不给句柄、不给 job 名；
19. 真装不上（只读 FS / 无执行权 / 空间不足）⇒ `phase: install` + 远端原文。

**G. svc 重启后的对账（一次性，不是轮询）**

20. 启动时对每个有非终态行的主机发 **1 次 ssh** `list`（全量事实），逐行对账：
    - 有 `rc` ⇒ 落 `settled`（读最终字节，走 §4.11 渲染后入库）；
    - 无 `rc` 且判活为真 ⇒ 落 `running`（命令仍在跑，结果在磁盘）；
    - 目录不存在 ⇒ 落 `lost`（写明原因，绝不猜 `0`）；
    - `pid` 在但 `start_ticks` 不符 ⇒ `lost`（pid 复用）。
21. 对账**不会**恢复任何自动等待：svc 重启前启动的命令继续跑、结果落盘，但不再有调用等它；
    运维看板能看到，远端 `deadline` 会到点自杀，GC 按 TTL 清理。agent 若要知道结果，重新执行
    （新 job）。这是"不给句柄 + 无轮询器"的必然结论，明写在此。

**调用量**：3 s 命令 = 3 次；30 min 命令 = 1 + 2×10 = 21 次；40 min = 1 + 2×14 = 29 次。
全部有界、可预测，且**与命令是否沉默无关**（沉默期连接照样持有，不产生额外调用）。

#### 4.12.1 重连策略（间隔倍增封顶 30 s；两段式预算）

**间隔**：200 ms 起、每次 ×2、**封顶 30 s**，之后固定 30 s：

```
0.2 → 0.4 → 0.8 → 1.6 → 3.2 → 6.4 → 12.8 → 25.6 → 30 → 30 … （秒）
```

所以**链路一恢复，最多 30 s 内就会自动续上**，不需要人工干预，也不会因为间隔越拖越长而迟钝（30 s 是「宁可多等一会儿，也不频繁骚扰一台刚恢复的机器」的折中；它只影响续上延迟，命令本身不受影响——命令在远端照常跑）。

**预算分两段**，因为"还没起来"和"已经断在半路"是两件事：

| 阶段                       | 语义                                           | 预算                                                                                                                        |
| -------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 还没起（`start` 尚未成功） | 没有任何东西在跑，等待没有意义                 | **总计 ~15 s**（0.5/1/2/4/8……）后报 `phase: transport`                                                                      |
| 已起（job 在跑）           | 命令还在远端跑，结果在磁盘；**等待是有价值的** | **一直重试到调用预算**（= `timeout_ms` + 60 s 收尾宽限；未给 `timeout_ms` 时用主机配置上限 + 60 s），期间链路恢复即自动续上 |

区别的意义：第一段给 agent 一个快速的"这台机器现在连不上"，第二段把断链彻底降级成"这次调用慢了一点"——
这正是 §1.1.1 那条"看上去一直连着"的承诺在链路抖动下的实现。

**永不**在第二段里悄悄放弃：只要预算没耗尽，就继续重试；耗尽才报 transport，并且明确说"命令可能仍在
远端运行"。

### 4.13 为什么工具面不需要新增参数

早先的候选是把 `wait_ms`（这次调用最多等多久）做成新参数。改用"被持有的连接 + 3 min 上限 + 重连"
之后它就不需要了：

- 工具调用保持今天的语义：**等到命令 settle 才返回**；
- 内部按 `max_ms=180 s` 切片，到点主动断开、带 offset 重连——这是实现细节，agent 不可见；
- `timeout_ms`（唯一已有参数）继续只表示"命令最多跑多久"，到点由远端 supervisor 杀（`rc=124`）；
- 若重连连续失败（链路长时间不可用），工具返回 `phase: transport` 的传输错误——与任何 ssh 工具一致。
  这条是"链路不可用"的唯一出口，不需要额外参数，也不泄漏句柄。

## 5. 验收标准

验收分三层，**层与层的失败方式不同，所以不能互相替代**。全部判据必须可执行（`just test` / 脚本断言），
不接受"我看了下没问题"。

| 层                    | 覆盖                                                                                | 怎么验                                                                                                               | 依赖 DSH 运行?           |
| --------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| **L1 `sup` 独立**     | 二进制本身：fork/execve/waitpid、期限、判活、原子写、渲染无关的字节正确性、平台差异 | 纯脚本驱动二进制（scratch `<root>`，不经 svc、不经 DSH）：A4/A7/A10–A22/A27/A28/A30–A33                              | 否                       |
| **L2 svc 契约**       | 档位选择、安装/自愈、重连策略、phase 映射、渲染、sqlite 对账                        | 用**替身远端**（把远端命令换成本地脚本，见 `attach.rs` 已有的 stub 手法）跑完整路径；命令行级断言 ssh 计数与 `phase` | 否（进程内）             |
| **L3 端到端隔离实例** | 真实 ssh、真实 worker、真实 agent 回合                                              | **独立实例**：单独 `DSH_HOME`、单独 socket、单独端口、单独 profile；对 mint worker 跑真实任务                        | 是（隔离实例，不是生产） |

L1 是"能跑对"，L2 是"我们的编排对"，L3 是"放进真实链路也对"。L3 通过之前不得切生产。

### 5.1 实施隔离：不能在被替换的平面上施工

**事实**：控制器的 shellout 平面同时就是 agent 自己 `bash` / `shell` 工具的执行载体（`bash` 的每次调用
都会落进 `/root/.dsh-runner/shellout/history.sqlite`）。因此在生产实例上改它，等于**一边施工一边锯断自己
坐的那根树枝**——2026-11-20 我误顶掉 `control.sock` 让本地执行短暂不可用，就是这个小规模预演。

纪律（**外部实施方同样适用**，这是硬约束不是建议）：

1. 开发与测试一律在**隔离实例**：独立 `DSH_HOME`、独立 socket 路径（如 `/tmp/iso/control.sock`）、
   独立端口（`:3979` 之外的另一个）、独立 profile。生产实例不参与任何测试。
2. 新 svc 与旧 svc **并存**（不同 socket/端口），切换前两者互不可见；灰度期间只切一个会话的配置。
3. 实施者的执行路径**不得依赖正在被替换的平面**：给实施会话配本地 bash 直连（不经 shellout），
   或干脆在隔离实例里干活。否则会出现"改到一半工具没了"，`sup` 的改动尤其危险（它正是 `bash` 的载体）。
4. **切换** = 改一行配置 + supervisor 重启（由所有者执行）；**回滚** = 配置改回 + 重启。两者都不碰数据
   （`<root>` 下的文件两代兼容：新代码遇到旧 `jobs/` 只按文件语义读）。
5. 对生产的验证保持只读（看板、日志、构建产物），不创建会话、不改配置、不重启——与仓库既有规则一致。

**交给外部 AI 时，brief 必须携带**：本 spec 的路径、上面五条、以及 L1/L2/L3 各自的验收命令；
并明确"禁止在生产实例上执行任何测试"。

### 5.2 完成的定义（DoD，所有者据此签收）

| #   | 判据                                                                                                                                              | 证据形式                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 1   | **L1 全绿**：`sup` 在 Linux（x86_64/aarch64）与 macOS 上跑完 A4/A7/A10–A22/A27/A28/A30–A33，全程不经 DSH、不经 svc                                | 测试日志 + 退出码                      |
| 2   | **L2 全绿**：svc 契约测试通过，包含 ssh 调用计数断言（3 s 命令 ≤3 次、30 min ≤21 次）与 `phase` 映射断言                                          | 测试日志                               |
| 3   | **L3 场景通过**：隔离实例上完成 5 个真实任务——① 短命令 ② 30 min 命令中途断链 ③ 取消 ④ `tmux: true` 走 tmux、`tmux attach` 可接管 ⑤ svc 重启后对账 | 每场景的输出、`exit`、`jobs/` 目录快照 |
| 4   | **字节一致性**：同一命令在旧平面与新平面的 stdout/stderr/exit 逐字节一致（A4/A33）                                                                | 两份文件 `cmp` 无输出                  |
| 5   | **零泄漏**：成功与失败渲染里 `grep` 不到内部名词（A34）                                                                                           | grep 退出码 1                          |
| 6   | **回滚演练一次**：配置改回 + 重启，旧平面恢复服务，命令照常执行                                                                                   | 演练记录（时间、命令、结果）           |
| 7   | **文档与图**：`execution-plane.md` 按新结构重写、架构图由 ASCII 图渲染、`legacy` 相关章节删除                                                     | 文档 diff                              |
| 8   | **仓库纪律**：change 在 worktree 内、经 PR squash-merge、结束时无本地未推送改动                                                                   | `git status` 干净、PR 链接             |

**任何一项未达成即视为未完成**；其中 3 与 6 必须在生产切换之前完成。

| 编号 | 判据                                                                                                                                                                                            | 类型  |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| A1   | 任何主机上都不再 spawn `runner --mode attach/stdio`；`grep -rn "mode.*attach\|mode.*stdio" packages/shellout/host/src` 0 命中                                                                   | grep  |
| A2   | 命令 detach 后 `supervisorctl restart dsh-runner-svc`，重启后仍能读到完整 stdout 与真实退出码                                                                                                   | test  |
| A3   | 断连重读：`read` 中杀掉连接，重连后从上次 offset 续读，字节不重不漏（含 >1 MiB、非 ASCII、非 UTF-8 字节）                                                                                       | test  |
| A4   | 档位等价：同一命令在 `ssh` / `sup` 下退出码一致，stdout/stderr 逐字节一致；`tmux` 档在同一条命令上退出码一致（输出按 §4.4.1 的行规则渲染）                                                      | test  |
| A5   | 失败可见性：让 `<root>` 只读，输出必须含 `phase: install` 与具体 message，且不含 `Premature close`                                                                                              | repro |
| A6   | 无静默降级：`<root>` 不可写时返回 `phase: install`，消息里带一条**可直接拷贝执行的** `ssh <alias> '<command>'` 命令（用 bash 工具跑），且不自行降级到别的载体                                   | repro |
| A7   | pid 复用不误杀：构造"pid 同、start_ticks 不同"，判活必须返回死                                                                                                                                  | repro |
| A8   | `just check` 全绿（frozen install、peers、lint、fmt:check、test、build、repo gates、typecheck）                                                                                                 | test  |
| A9   | 部署面收敛：supervisor 程序 2 → 1（`dsh-runner-svc` 同时提供 socket 与 `:3979`），`/api/executions` 仍可用                                                                                      | diff  |
| A10  | settle 即时：命令结束时，工具在 ≤1 个 RTT 内拿到 `state/rc`（由连接推送，非询问）；沉默期不产生额外调用                                                                                         | test  |
| A11  | 连接有界：任何一条 ssh 连接的存活时间 ≤ 180 s（+宽限）；调用次数 = 1 + 2×⌈运行时长/180 s⌉（install 除外）                                                                                       | test  |
| A12  | 启动幂等：同 id 重复 `start` 只产生一个进程；`start` 期间断链后重试不双启动                                                                                                                     | repro |
| A13  | 期限：deadline 由 supervisor 计时，到期 TERM→KILL，`rc=124` 且 `timed_out` 存在；命令自己返回 124 时 `timed_out` **不**存在                                                                     | repro |
| A14  | 链路不可用期间不丢结果：断链 3 分钟后重连（仍在调用预算内），stdout/stderr 完整、退出码真实；恢复探测延迟 ≤30 s                                                                                 | repro |
| A15  | 逃逸清理：命令 `setsid` 后 `kill`，env 标记扫描仍杀净（`/proc` 无残留 `DSH_JOB_ID=<name>`）                                                                                                     | repro |
| A16  | 远端零工具依赖：只有 busybox 的最小镜像（无 coreutils/util-linux）上 `sup list` 通过并跑完一条命令                                                                                              | repro |
| A17  | 删除面：`wc -l packages/shellout/runner-rs/src/*.rs` 相对 6920 行下降 ≥ 3000 行，且两种构建都通过                                                                                               | diff  |
| A18  | 一致性检测：命令抢先写 `rc` 伪造退出码时，`list <name>` 报 `state`/`alive` 不一致并以 `phase: settle` 呈现，不得静默采信                                                                        | repro |
| A19  | 命令面收敛：`sup` 只有 **5 个子命令、零 flag**；`grep -c '"--' runner-rs/src/sup/*.rs` 为 0（除 `--` 终止符外无选项解析）；`list` 输出为单行 TSV                                                | grep  |
| A20  | 崩溃安全：对 `start`/`list`/`read`/`kill`/`remove` 逐个在任意时刻 `kill -9` 后重跑，最终状态与不打断时一致，且不产生第二个命令进程                                                              | repro |
| A21  | 字节保真：`cat jobs/<name>/cmd` 与 svc 发出的命令体逐字节相同（含引号、反引号、`$`、换行、非 ASCII 与中文），且 `read` 的输出证明它确实按该文本执行                                             | test  |
| A22  | 解释器缺失：shebang 指向不存在解释器时 `start` 必须报 `phase: start, missing: <interpreter>`，且不留下 `state=running`                                                                          | repro |
| A23  | 词汇分层：对 install/start/read/kill/settle 五类失败做固定样例，断言工具输出里不出现内部动词名（`sup start`/`sup read`/…）与 `spec.json`，只出现 host、阶段与人话事实                           | test  |
| A24  | 载体显式：`tmux: false/省略` 时 `sup` 档命令里 `test -t 1` 为假、`isatty(1)==0`；`tmux: true` 时为真，且结果头标注 `tmux: true`、不产生 `jobs/` 记录；工具签名里不再有 `tty` 参数               | test  |
| A25  | tmux 档：缺 tmux 时返回 `phase: install` + `tmux is not installed` + 安装提示（不自动装）；装好后同一条命令能跑通，`tmux attach -t dsh-<name>` 可接管，退出码由 `rc` 文件给出且与 `sup` 档一致  | repro |
| A26  | tmux 档保真：用 `pipe-pane` 落日志后，日志与 `sup` 档的 stdout 对同一条命令（不含 tty 相关输出）逐字节一致；`capture-pane` 不作为权威来源                                                       | test  |
| A27  | 行渲染：输出按完整行分；`settled` 时末尾残行有 `\\ No newline at EOF` 标记；超长行截断且带 `… [+N cols]`；被省略的行有摘要行并给出文件路径                                                      | test  |
| A28  | 非 UTF-8：二进制/坏字节的流不会让 offset 漂移或丢行，替换字符只出现在渲染层，`read` 的字节推进仍与文件大小一致                                                                                  | test  |
| A29  | 无轮询器：svc 在命令运行期间不产生周期性调用，连接数恒定（每条流至多 1 条）；`ss` 采样可见的连接总数 ≤ 2×并发命令数                                                                             | test  |
| A30  | 自愈：手工删掉/替换远端 `bin/sup` 后，下一次调用自动重推并成功，agent 不可见（无告警行）                                                                                                        | repro |
| A31  | 覆盖安全：在一条长命令运行中替换远端 `bin/sup`，该命令不受影响（旧 inode 继续跑），新调用使用新产物；且远端不需要任何 sha 工具即可完成安装                                                      | repro |
| A32  | 重连续读：命令输出跨 2 个 `max_ms` 切片，中途 kill 掉第一条连接，最终输出逐字节完整、顺序正确、无重复                                                                                           | repro |
| A33  | 透明性：同一条命令在链路被人为断开 3 次（期间正常重连）与链路完好时，输出逐字节一致、退出码一致；agent 侧只看到一次调用                                                                         | repro |
| A34  | 不泄漏：成功结果与失败结果的渲染里都搜索不到 `jobs/`、`sup `、`state=`、`running`、档位名与 `name`；只有 host、exit、输出或 `phase` + 一句事实                                                  | test  |
| A35  | 传输错误语义：链路彻底不可用时返回 `phase: transport`，且此时远端命令仍继续跑（恢复链路后 `list` 能看到它 settle 并带 `rc`）                                                                    | repro |
| A36  | macOS：darwin 构建的 `sup` 在 macOS 上 `start`/`read`/`kill`/`list` 全通，pid 复用判定用 `proc_pidinfo` 起效（A7 在 macOS 上同样通过）                                                          | repro |
| A37  | 平台矩阵：矩阵外平台（含 Windows）返回 `phase: resolve` 的结构化说明 + 可执行的 ssh 替代命令，不出现无法解释的失败                                                                              | repro |
| A38  | 重启对账：svc 重启后，之前的 `running` 行被正确落成 `settled`（有 `rc`）/ `running`（判活为真）/ `lost`（目录缺失或 pid 复用），不丢行、不猜 `0`；且重启只产生一次 `list`，不启动任何周期性任务 | repro |
| A39  | 重连间隔：人为断链后，重试间隔按 0.2→0.4→…→30 s 封顶增长（可用日志时间戳断言）；`start` 未成功时约 15 s 内报 transport，命令已在跑时不放弃直至调用预算耗尽                                      | test  |
| A40  | start 立即返回：命令持续 10 s 时，`start` 调用在 <1 s 内返回（无 fd 泄漏导致通道不关）；返回后无残留的 `sup start` 进程                                                                         | test  |
| A41  | 快退与 exec 失败：`true`/`exit 0`/`exit 127` 均得到正确 `rc`；解释器缺失（ENOENT）与命令自己返回 127 可由 `phase` 区分                                                                          | test  |
| A42  | 协议兼容：老插件（不发新方法）对新 svc 行为不变；新插件只调用新方法，帧格式未变（用旧的 envelope 编解码器解析新方法应答）                                                                       | test  |

### 5.3 交接清单（外部实施方按此开工，缺一不可）

| #   | 交付物                                                                                             | 验收命令（T0 负责创建）                                                                                |
| --- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1   | L1 脚本：纯二进制、不经 svc/DSH                                                                    | `packages/shellout/scripts/accept-l1.sh` → 退出码 0                                                    |
| 2   | L2 脚本：替身远端 + ssh 调用计数断言                                                               | `packages/shellout/scripts/accept-l2.sh` → 退出码 0                                                    |
| 3   | L3 手册：隔离实例 + 五个真实场景（含回滚演练）                                                     | `packages/shellout/scripts/accept-l3.sh --host <alias>` → 打印每个场景的证据路径                       |
| 4   | 单位测试                                                                                           | `pnpm --filter dsh-shellout test`、`cargo test --manifest-path packages/shellout/runner-rs/Cargo.toml` |
| 5   | 仓库门禁                                                                                           | `just check` 全绿                                                                                      |
| 6   | 文档：`packages/shellout/docs/execution-plane.md` 重写 + 架构图（archify，以 §4 ASCII 为唯一来源） | 人工签收 diff                                                                                          |

**实施方必须遵守的输入**：本 spec 路径、§5.1 五条隔离纪律、§5.2 DoD 八项、§5.3 六个交付物；
禁止在生产实例上跑测试、禁止重启 `dsh-web`、禁止改生产配置。
**不能自行决定的**：§5.4 那一项。

### 5.4 编排归属（已决：A）

**远程编排在 svc（Rust）**，即 install/ensure、`start`、`read` 连接与重连、行渲染、tmux 档全部由 svc
完成；`dsh-web` 插件只做工具面整形与转发。因此：

- 插件仍持有 host 配置（别名、ssh words、`remoteRoot`），每次调用把**解析后的 host entry** 交给 svc；
- `dsh-web ↔ svc` 的**帧格式不变**，新增若干方法（把 host entry 传下去 + 增量读 + kill），属兼容扩展——
  老插件对新 svc 只是不调用新方法，行为不变；
- 索引、admission、看板、安装缓存天然在同一进程，不存在两个 sqlite 写者；
- 代码落位因此确定：`runner-rs/src/sup/**`（含 `render.rs`、`tmux.rs`、`client.rs`），
  TS 侧不再新增 `render-lines.ts` / `tmux.ts` / `sup.ts`。

## 6. 约束与非目标

约束：

- `sup`/`ssh` 两档在远端只允许出现两样东西：`<root>/bin/sup`（固定路径，覆盖更新）与 `<root>/jobs/<name>/`；
  不装包、不改系统配置、不依赖远端 shell/coreutils。`tmux` 档是唯一例外：它要求远端**已有** tmux，
  缺了就结构化报错并给出安装命令，**不自动安装**。
- 链接纪律**按平台**：Linux 必须静态（推送前校验 `PT_INTERP` 缺失，与 `packages/shellout/scripts/build-static.sh` 同）；
  macOS 允许动态 libSystem（无法全静态），推送前校验是合法的 Mach-O 且 `cputype` 与目标 arch 一致。
- 命令必须由 supervisor `setsid` 并作为其直系子进程，退出码取自 `waitpid`。
- `dsh-web` ↔ svc 线协议不变；插件只改配置字段。
- 交付按仓库规则：feature 工作在 `.agents/worktrees/<slug>` 内完成，经 PR squash-merge，
  结束时不留本地未推送改动。
- 生产 `dsh-web` 不重启：重启与切流由所有者执行；本 spec 只到「构建产物 + 隔离实例验证」。

非目标：常驻远端守护进程、帧协议升级、跨主机调度、分布式锁、跨 uid 隔离。

## 7. 任务分解

| 任务 | 交付物                                                                                                                                                                                              | 依赖     | 写集                                                                                | 状态 |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------- | ---- |
| T0   | 验收脚手架：隔离实例（独立 DSH_HOME/socket/端口/profile）+ 替身远端（把远端命令换成本地脚本）+ ssh 调用计数探针                                                                                     | —        | `packages/shellout/scripts/`、`.agents/worktrees/<slug>/`                           | 待办 |
| T1   | `sup` bin：5 个子命令、零 flag（fork/waitpid/计时/原子写/environ 扫杀）                                                                                                                             | —        | `runner-rs/src/sup/**`（新）、`Cargo.toml`                                          | 待办 |
| T2   | 构建矩阵：Linux 静态两个 arch + darwin 两个 arch；`sup` 体积实测；`build-static.sh` 扩成多 target                                                                                                   | T1       | `packages/shellout/scripts/build-static.sh`                                         | 待办 |
| T2b  | 平台移植层：进程身份（Linux `/proc/…/stat`#22 / macOS `proc_pidinfo`）、`setsid`/`fd` 差异                                                                                                          | T1       | `runner-rs/src/sup/ident.rs`（新）                                                  | 待办 |
| T3   | svc 骨架：`--socket` 与 hub 并进程；删独立 hub 程序                                                                                                                                                 | —        | `runner-rs/src/{main,hub,server}.rs`、supervisor conf                               | 待办 |
| T4   | svc 侧客户端：拼命令脚本 + shebang、**自动安装（静默、可自愈）**、五个动词、`max_ms` 连接切片与重连、失败整形                                                                                       | T1,T2    | `runner-rs/src/sup/client.rs`（新）、`server.rs`（新增方法）                        | 待办 |
| T5   | 配置面收敛：删 `mode`/`tier`，只留 `remoteRoot`；工具参数 `tty` → `tmux`；把解析后的 host entry 透传给 svc                                                                                          | T4       | `packages/shellout/host/src/dsh/`、profile patch                                    | 待办 |
| T4b  | 输出渲染（§4.11）：分行 + carry、超长行截断、尾部优先的行预算、非 UTF-8 替换、省略摘要                                                                                                              | T4       | `runner-rs/src/sup/render.rs`（新）                                                 | 待办 |
| T5b  | `tmux` 档：探测并结构化报错（含安装提示，不自动装）、`pipe-pane` 落日志、`rc` wrapper、`tmux -e` 传环境、会话名 `dsh-<name>`                                                                        | T5       | `runner-rs/src/sup/tmux.rs`（新）                                                   | 待办 |
| T6   | 索引与看板：`executions` 表、`/api/*` 读表 + 现查 status                                                                                                                                            | T3       | `runner-rs/src/{store,hub,dashboard}.rs`                                            | 待办 |
| T7   | GC：svc 用 `sup list` 取事实、自己决策（TTL 24 h、每主机 2 GiB、判活为真不动），逐条 `sup remove`                                                                                                   | T1,T6    | svc 侧（`sup` 不含策略）                                                            | 待办 |
| T8   | 退役执行面：删 `attach/stdio/registry/exec/shim/capture`、`tty.ts`（由 `tmux.ts` 取代，D8/D12）、以及 sup 档不再需要的脚本上传路径（`host-service.upload()` 与 `/tmp/dsh-shellout-scripts-*` 清理） | T4 验收  | `runner-rs/src/**`、`packages/shellout/host/src/dsh/`                               | 待办 |
| T9   | 部署切换：supervisor 程序改名 1 个、profile 去 `runnerPath`、`lib/` 重建                                                                                                                            | T3,T5,T8 | `/root/dsh-web/supervisord.conf.d/**`、profile patch、`packages/shellout/README.md` | 待办 |
| T10  | 文档与 ADR：重写 `packages/shellout/docs/execution-plane.md`、`.agents/adrs/` 一页；**用 archify 重做架构图**（以 §4 的 ASCII 图为唯一事实来源）                                                    | T9       | 文档路径、`packages/shellout/docs/**`                                               | 待办 |
| T11  | 删 `legacy.rs`（先看 1.0 客户端计数为 0）                                                                                                                                                           | T9       | `runner-rs/src/{server,legacy}.rs`                                                  | 待办 |

## 8. 阶段顺序

```
T1 ── T2 ──┬─ T4 ── T5 ──┐
           │             ├─ T9 ── T10 ── T11
T3 ── T6 ──┴─ T7 ────────┤
           └─ T8（T4 验收后）┘
```

T1 是所有远程行为的前提；T3 可与 T1/T2 并行；T8 必须等 A2–A16 全绿；T9 之前不得改生产配置；
T10 与 T9 同批合并（包边界与命令变化要求同改 README）。

## 9. 被否的路径

| 路径                                        | 否的理由                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 纯 shell 包装（`setsid` + 重定向 + `tail`） | 没有父进程 ⇒ 退出码靠 `$?`/文件/时间猜；每个原语都要自己证明（quoting、`set -e`、drain 竞态、超时与 124 混淆）；远端还依赖 coreutils/util-linux                     |
| spec 用 JSON / argv 数组                    | 载荷本来就是 shell 文本；套一层 JSON 等于对同一段文本做二次转义，还要在 `sup` 里塞一个解析器。改成逐字节落盘的 `cmd` 文件后，`cat cmd` 就是真值，`sup` 连解析都不用 |
| 每主机常驻守护进程                          | 把"保活 + 租约 + 接管 + 多路复用"那套代码请回来；命令生命周期与守护进程耦合                                                                                         |
| 只把 `runnerPath` 指向静态产物              | 仍推 3.39 MB、仍 5 s 预算、仍三方对齐；引导期失败不可见也没修                                                                                                       |
| 保留 `tier: ssh` 静默降级                   | 它让"同一台机器上两种执行语义"并存（可分离 vs 不可分离），agent 看不见差别；装不上时更该明说并给出可执行替代（D10）                                                 |
| 让 svc 自己 fork 命令、不设 supervisor      | svc 重启后孤儿被内核 reaped，退出码永久丢失（今天本地靠脱离的 shim 才有 `rc`）。本地改为 fork 同一二进制的 `sup` 角色，生命周期照样分离                             |
| 为 `proxy` 保留独立档位                     | 它要解决的问题（可分离、可重读的远程执行）已由 `sup` 以更小的产物、更简单的协议接管；留一个空档只会多一条版本线                                                     |
| 拆两个二进制 / feature cfg                  | 现存产物砍 SQLite 只省 0.57 MB，不如纯编译参数（0.90 MB）；cfg 路径易腐烂。`sup` 用「同 crate 第二个 bin + 只引用所需模块」达到同等效果                             |
| 用 tmux 做**通用**载体（代替 `sup`）        | 不是所有机器都有；退出码/环境/保真都要另写一层壳（见 §4.2 的三个坑）。它只在 **pty** 这一档采用：那一档本就要求终端语义，而 tmux 是现成的常驻 pty server            |
| 在 `sup` 里自开 pty（`posix_openpt`）       | 能力已被 `tmux` 档覆盖；自研要付流合并、控制序列、泵线程（放弃单线程）三个代价                                                                                      |
| svc 改 Node/TS                              | D4 决定 Rust；保留 store/hub/dashboard 无需重写                                                                                                                     |

## 10. 风险与缓解

| 风险                                                  | 缓解                                                                                                                                                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sup` 在 `waitpid` 前崩溃 ⇒ 命令仍在但无人收尸        | job 目录已有 pid/start_ticks；`list <name>` 判活为"活但无 rc"⇒ `running`，`read` 可继续跟，`kill` 可杀；命令退出后无人写 rc ⇒ svc recon 依据 `/proc` 落 `lost`（绝不猜 0） |
| `sup` 崩在 `fork` 与写 `pid` 之间                     | 目录 `state=starting` 且无 pid；超 60 s 仍无 pid 且判活查不到 ⇒ `start_failed`（结构化），不自动重跑（避免双启动）                                                         |
| pid 复用误判为活 ⇒ 误杀                               | `pid` + `/proc/<pid>/stat` 第 22 字段双因子；A7 专测                                                                                                                       |
| 命令抢先写 `rc` 伪造退出码                            | 检测：`state`/`alive` 不一致报 `phase: settle`（A18）；根治需跨 uid                                                                                                        |
| 输出文件无限增长                                      | 每主机 2 GiB + TTL 24 h；超限前工具结果带 `residuePath`                                                                                                                    |
| 整机掉电可能丢最后一段输出（`rc` 已在页缓存但未落盘） | 接受为已知边界；如需强保证，在写 `rc` 前对 `stdout`/`stderr` 做一次 `fsync`（代价是每次 settle 多一次磁盘同步），作为可选开关                                              |
| 一次性切换（D5）出现混合版本                          | 切换与 svc 部署同批；T11 先看 1.0 客户端计数为 0 再删 `legacy.rs`                                                                                                          |
| `sup` 体积估计失准                                    | T2 用真实构建核对；若 >0.8 MB 重新评估（仍远小于 2.42/3.39 MB）                                                                                                            |

## 11. 未决问题

无。D1–D6 已在 §2 记录；默认值（`auto` ⇒ `sup`、GC TTL 24 h / 每主机 2 GiB、`ControlMaster` 复用、
`<root>` 默认路径）已在 §4 写明。D3 已被 D6/D7 取代：`proxy` 的职责由 `sup` 继承，不设兜底档。
