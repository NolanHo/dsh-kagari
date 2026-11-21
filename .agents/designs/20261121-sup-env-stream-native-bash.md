# sup 补齐三件事：环境来源、流式读取、bash 回归原生

状态：提案，2026-11-21。上位决策见 [ADR](../adrs/20261120-execution-plane-supervisor.md)；
本文取代 [debt：本地兼容路径](../debts/20261121-sup-local-compat-path.md) 里"何时退役"的判断
（退役方式与本文件 §4.3 不同，落地后该 debt 改为 ADR 条目）。
作用域：`packages/shellout/*`、`packages/kagari/presets/kagari/plugins/bash/`、部署侧 profile 的
`ctx.shell` 一行。

## 1. 目标与动机

### 1.1 要做什么

三件事，互相独立但共用一个前提（`sup` 是 host 侧唯一执行载体）：

1. **`sup` 拿到环境来源**：现在它 `clearenv` 后只设 9 个固定变量，任何"这台机器上命令能跑"的
   前提（`PATH` 里的 node/pnpm、代理变量、locale、项目 `.env`）都丢了。
2. **`supRun` 之外有流式读取**：现在一次调用只返回终态，长命令在跑的过程中对调用方不可见。
3. **`bash` 回归原生、做薄**：`ctx.shell` 不再由 shellout 承担，`bash` 用宿主原生实现，
   命令完整生命周期（detach、落盘、可恢复、可接管）只由 `shell` 工具承担。

### 1.2 为什么

- **环境是第一条**：实测这台机器 `node` 在 `/root/.local/bin/node`、`pnpm` 在
  `/root/.nvm/versions/node/v25.9.0/bin/pnpm`，都不在 `sup` 的基线
  `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` 里。今天 `shell` 工具
  能干活只是因为命令写了绝对路径或碰巧在基线里；一旦模型写 `pnpm test`，它找不到。
  这不是配置问题，是"执行载体没有环境概念"。
- **流式是长命令的可见性**：`sup` 已经把输出写成文件、读出是幂等偏移（ADR 的构造保证），
  但 wire 上只有"阻塞到 settle"一个方法。设计里的长命令恰恰是 `shell` 的主场，看不见过程
  等于把问题从"命令会不会死"换成"它还活着吗"。
- **bash 原生化解决的是托底**：今天 `ctx.shell` 由 shellout 实现（`startLocalDirect` 进程内跑，
  `registry/exec/shim/capture` 管后台），共 2,797 行；它和 `sup` 是两套执行面，各有各的
  可移植问题（darwin 的 `/proc` 身份、`waitid`、admission 全套都只在这一侧）。把 `bash` 还给
  原生实现之后：**sup 坏了不影响 bash**（结构上不经过它），那 2,797 行可以整体删除——
  A17「删除 ≥3000 行」的目标同时达成。

### 1.3 不做的代价

- 不做环境来源：`shell` 在真实机器上继续"命令找不到"，模型被迫写绝对路径或 `bash -lc`；
  远程与本地行为继续分叉（本地 baseline 固定，远程 ssh 会话环境不可预测）。
- 不做流式：长命令只能等终态，或者模型自己包 `timeout N | tail`——这正是上一版设计想消灭的
  绕行手段。
- 不做 bash 原生化：两套执行面继续并存，每次修可移植问题都要修两遍，2,797 行继续背着。

## 2. 现状快照（2026-11-21，均已核实）

| 事实                                                | 位置                                                                                    | 用途             |
| --------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------- |
| `sup` 清空环境后设 9 个变量                         | `runner-rs/src/sup/process.rs:377`（`baseline_environment`）                            | 改造点           |
| `start` 的 stdin 只有脚本一份载荷                   | `runner-rs/src/sup/commands.rs:76` 起（`cmd` 落盘）                                     | 环境块的入口     |
| `list` 无参数时逐行打印 job（9 列 TSV）             | `commands.rs:240`（`list`）、`:277`（`emit_list_line`）                                 | 版本协商的挂点   |
| `supRun` 一次调用返回终态                           | `runner-rs/src/server.rs:222`                                                           | 流式的对照面     |
| `sup_runs` 已有 `out_offset`/`err_offset`/`carrier` | `runner-rs/src/store.rs:189-207`                                                        | 流式续读点已就绪 |
| 本地 `ctx.shell` 走进程内 `bash -c`                 | `host/src/dsh/local-direct.ts:84`（`startLocalDirect`）                                 | 待退役           |
| 前台分派：`foregroundDirect && onExpiry === "kill"` | `host/src/dsh/provider.ts:396`                                                          | 待退役           |
| 本地兼容路径行数                                    | `capture.rs`+`exec.rs`+`registry.rs`+`shim.rs` = **2,797 行**                           | 删除面           |
| `shell` 工具已统一走 `supRun`                       | `host/src/dsh/tool.ts:157`（`runOn`）                                                   | 不动             |
| 单命令耗时（本机 load≈14，release）                 | 进程内 `bash -c true` **1.66 ms**；`sup start` **7.26 ms**；`sup read` 快照 **1.70 ms** | 选型依据         |

## 3. 决策

| #   | 决策                                                                      | 理由                                                                                                                     |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| D1  | 环境**由调用方给**，`sup` 只消费、不探测                                  | 探测（登录 shell、`/etc/environment`）会把策略与成本塞进一个刻意 flagless 的小程序；而且不同主机该继承什么只有调用方知道 |
| D2  | 环境块走 **`start` 的 stdin 第二段**，不加 flag、不加动词                 | 与"文件承载、零 flag"一致；一次 ssh 调用仍是启动一次调用                                                                 |
| D3  | 应用顺序：**固定基线 → 环境块**，块内值覆盖基线；`DSH_JOB_ID` 不可覆盖    | 基线保证最小可运行性，块表达"这台机器额外需要什么"                                                                       |
| D4  | 流式用 **pull（`supStart`+`supRead`）**，不做 push 帧                     | 偏移幂等、可重连、不需要新的连接生命周期；push 会把刚删掉的重连语义请回来                                                |
| D5  | `supRun` 保留，语义不变（阻塞到终态），实现改为 `supStart`+读循环         | 现役调用方零改动；新旧两条路共享同一实现                                                                                 |
| D6  | `bash` 回归**宿主原生**实现；shellout 不再提供 `ctx.shell`                | 托底靠结构而非策略：sup 挂了 bash 照常可用                                                                               |
| D7  | 结果里带 **`carrier`**（`bash`/`sup`），失败信息带 `phase`                | 同一件事在不同载体上跑，模型与看板都必须看得见                                                                           |
| D8  | 退役后 **删除** `local-direct.ts` 与 Rust 的 `registry/exec/shim/capture` | A17 目标达成；保留只会重新长出两套语义                                                                                   |

## 4. 设计

### 4.1 `sup` 的环境块（D1–D3）

**`start` 的 stdin 变成带版本的两种形态**：

```
v2（新）:
  dsh-sup\t2\t<env_len>\t<script_len>\n
  <env_len 字节：环境块><script_len 字节：脚本>

v1（旧）:
  整个 stdin 就是一个脚本（今天的形态，保持可用）
```

判定：读第一行；以 `dsh-sup\t` 开头的按 v2 解析长度，否则整个 stdin 当脚本。长度不足或
多余字节 ⇒ `phase: env, <事实>`，退出码 1，不启动命令。

**环境块编码**：重复的 `KEY\0VALUE\0`。空块为 0 字节。键必须匹配 `[A-Za-z_][A-Za-z0-9_]*`；
块内出现非法键、缺少结尾 NUL、`KEY` 重复 ⇒ `phase: env`。

**应用**：在固定基线之后逐条 `setenv(overwrite=1)`；`DSH_JOB_ID` 被忽略（强制等于 job 名），
因为它是扫杀逃逸进程的唯一标记（`process.rs` 的 environ 扫描依赖它）。

**落盘**：`jobs/<name>/env`，权限 **0600**，在 `cmd` 之前写；`cmd` 保持 0755 且**不含**环境
内容（脚本里不出现 `export`）；`remove` 一并删除；`list`/`read` 永不打印环境块。

**版本协商**：`list`（无参数）在 job 行之前打印一行 `#fmt\t2`。svc 的 ensure 步骤解析它：

1. 没有 `#fmt` 行或值 <2 ⇒ 说明装的是旧 sup，**因为 sha 已经不同，ensure 会覆盖**；
2. 覆盖后再读一次；仍 <2 ⇒ `phase: install`，并给出该主机上的二进制路径与大小；
3. `#fmt` ≥2 ⇒ 走 v2。

**谁产出环境块**（调用方，不是 sup）：

| 调用方                  | 来源                                                        | 说明                                                |
| ----------------------- | ----------------------------------------------------------- | --------------------------------------------------- |
| `shell` 工具的本地 host | 插件进程的 `scrubbedParentEnv()` + `ENV_OVERRIDES`          | 与今天 `local-direct.ts:93-97` 同一套来源，行为不变 |
| `shell` 工具的远程 host | **默认不带**；配置 `env: { … }` 或 `envFile: <路径>` 时带上 | 远程环境默认不猜；要继承就显式写                    |
| 未来任何宿主            | 自己决定                                                    | 契约只要求"给出 KEY=VALUE 表"                       |

> 明确**不做**登录 shell 探测。要 `~/.nvm` 那套环境，调用方自己在环境块里给
> `PATH=$HOME/.nvm/versions/node/<ver>/bin:$PATH`（值里的 `$HOME` 由调用方展开，sup 不做变量替换）。

### 4.2 流式读取（D4–D5）

新增两个方法（`dsh-web ↔ svc` 的**帧格式不变**，只加方法名；`sup` 的动词仍是五个）：

```
supStart { runId, host, command|script, args?, cwd?, timeoutMs, tmux?, env? }
  → { runId }                       // `sup start` 返回即返回；失败同今天的 phase
supRead  { runId, stream: "stdout"|"stderr", offset, maxMs }
  → { nextOffset, dataBase64, settled, exitCode?, signal?, timedOut? }
```

- `dataBase64`：输出可能是非 UTF-8，base64 保证不丢字节；渲染仍在 svc 侧（`render.rs`），
  插件拿到的仍是文本。
- `maxMs = 0` ⇒ 快照，立刻返回；`maxMs > 0` ⇒ 交给 `sup read <name> <stream> <offset> <limit> <maxMs>`
  的持有连接，svc 把 settle 映射成 `settled: true`。上限 180000，超出按 180000。
- 偏移：svc 用 `sup_runs.out_offset`/`err_offset` 记录"已交付到第几字节"；`supRead` 的 `offset`
  是**绝对偏移**，重复请求幂等。
- `supRun` = `supStart` + 读循环；对同一命令，它返回的文本必须与流式读满后渲染出的文本
  **逐字节相同**（验收 A9）。

### 4.3 bash 回归原生（D6–D8）

**结构改动**（一行配置 + 一批删除）：

```
今天:  profile 的 ctx.shell → dsh-shellout（startLocalDirect / registry+shim）
之后:  profile 的 ctx.shell → 宿主原生 bash 实现（dsh-bash-local）
       shellout 只提供 shell 工具 + svc + sup
```

**删除面**（全部在同一 PR 内完成，缺一项就算没做完）：

| 层   | 删除                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TS   | `packages/shellout/host/src/dsh/local-direct.ts`、`provider.ts` 里的 `ShellExecutor` 子类与其配置分支、`packages/shellout/host/tests/` 中只为该路径存在的用例 |
| wire | svc 的 `exec`/`readStream` 方法与其 handler                                                                                                                   |
| Rust | `runner-rs/src/{registry,exec,shim,capture}.rs`、`tests/{shim,admission,service}.rs` 中对应的用例、`store.rs` 的 `executions` 表与其读写                      |
| 看板 | 本地 `executions` 行的展示（改为只显示 `sup_runs`）                                                                                                           |

**prompt 指引**（模型可见面，按仓库规则配中文注释）：

- `shell` 工具描述补一句：命令在目标机上**脱离本次调用**执行，输出落文件、有 `rc`，
  适合长命令与需要跨连接存活的命令；短的前台命令用 `bash`。
- `packages/kagari/presets/kagari/plugins/bash/index.js` 的 `bash` 描述补一句：本工具是原生
  前台执行（60 秒硬预算 + 自身后台作业）；需要在某台机器上跑长命令、或要求命令脱离本次会话
  存活时，用 `shell`。

### 4.4 失败面与可见性（D7）

| 情形                  | 结果                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------- |
| 环境块非法            | `phase: env` + 事实；命令未启动                                                              |
| 装的是旧 sup（fmt<2） | ensure 覆盖；仍旧 ⇒ `phase: install`                                                         |
| `supStart` 失败       | 同今天的 `phase`（`install`/`start`/`transport`）+ 一条可直接执行的 `ssh <host> '<command>'` |
| `supRead` 超时        | 正常结果：`settled: false` + 空数据，不是错误                                                |
| `bash` 不可用         | 与 shellout 无关（原生实现归宿主）                                                           |

**不做运行时"降级到 bash"的策略**。托底是结构性的：`bash` 不经过 sup，`sup` 坏掉时 `bash`
照常可用；反过来，`shell` 失败永远是结构化错误 + 替代命令，不会偷偷改到本地执行
（远程命令跑错机器比失败更糟）。

## 5. 验收

三层，全部可执行；每层都能独立跑。

### 5.1 L1：`sup` 二进制（无 svc、无 DSH、无网络）

沿用 `packages/shellout/scripts/accept-l1.sh`，新增用例计入同一计数与证据行。

### 5.2 L2：svc（`stub-ssh.sh`，无网络）

沿用 `packages/shellout/scripts/accept-l2.sh`，新增环境块与流式两条场景。

### 5.3 L3：真实主机

沿用 `scripts/accept-l3.sh --host <alias>`，新增"环境块生效"与"长命令边跑边读"两条。

### 5.4 验收条目

| #   | 判据                                                                                                                       | 类型 |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ---- |
| A1  | v2 stdin：`dsh-sup\t2\t<env_len>\t<script_len>` 解析正确，`env_len=0` 时等价于无环境块                                     | test |
| A2  | v1 兼容：不带头的 stdin 仍被当作完整脚本执行                                                                               | test |
| A3  | 环境块生效：`PATH` 被覆盖后 `command -v <自建脚本>` 能找到                                                                 | test |
| A4  | 基线仍在：环境块只给 `FOO=1` 时 `TERM=dumb`、`PAGER=cat` 仍在                                                              | test |
| A5  | `DSH_JOB_ID` 不可覆盖：脚本里 `echo $DSH_JOB_ID` 等于 job 名                                                               | test |
| A6  | 非法环境块（缺 NUL / 非法键 / 重复键）⇒ `phase: env`，命令未执行（无 `stdout`）                                            | test |
| A7  | `jobs/<name>/env` 权限 0600，`cmd` 里不含任何 `KEY=VALUE`，`list`/`read` 输出里不出现                                      | test |
| A8  | `list` 无参数首行为 `#fmt\t2`；带 name 时不受影响                                                                          | test |
| A9  | `supRun` 与 `supStart`+读满 的渲染文本逐字节相同（同一命令、同一输出）                                                     | test |
| A10 | `supRead` 幂等：同一 offset 重复请求返回同一段；超界 offset 返回空且不报错                                                 | test |
| A11 | `supRead` `maxMs>0` 在长命令上返回 `settled:false` + 增量；命令结束后下一次返回 `settled:true` + `exitCode`                | test |
| A12 | base64 往返：含非 UTF-8 字节的输出经 `supRead` 交付后，`render.rs` 输出的字节数与原始一致                                  | test |
| A13 | 旧 sup（fmt=1）上场时 ensure 覆盖并最终 `#fmt\t2`；覆盖失败 ⇒ `phase: install`                                             | L2   |
| A14 | `ctx.shell` 不再由 shellout 提供：`grep -r "ShellExecutor" packages/shellout/host/src` 无命中                              | grep |
| A15 | `exec`/`readStream` 从协议与 svc 消失：`grep -rn "readStream\|\"exec\"" packages/shellout/{protocol,runner-rs}/src` 无命中 | grep |
| A16 | 删除面完成：`runner-rs/src` 总行数 < 6,920（重构前基线），且 `wc -l` 输出记录进 PR                                         | grep |
| A17 | `bash` 工具仍是原生前台执行：L3 里一条 60 秒内命令走宿主原生实现并返回正常结果                                             | L3   |
| A18 | `shell` 的 prompt 面两处都写明分工（工具描述 + preset 的 bash 描述），且中文注释随之更新                                   | grep |
| A19 | `sup` 仍是五个动词、零 flag：`grep -c "phase: usage"` 与动词表不变                                                         | grep |
| A20 | 帧格式未变：旧的 envelope 编解码器能解析 `supStart`/`supRead` 的应答                                                       | test |

### 5.5 验收归属与交接物

- **签收方不是实施方**：A1–A20 由所有者指定的审查 session 独立复跑判定；实施方自己的重跑
  不构成门禁通过（作者不审自己的改动）。
- 实施方必须在 PR 里逐条附证据，缺一条即视为未交付：
  | 证据               | 形式                                                                                             |
  | ------------------ | ------------------------------------------------------------------------------------------------ |
  | A1–A12             | `accept-l1.sh` 的 `checks=<n> pass=<n> fail=0` 摘要行 + 新增用例的 PASS 行                       |
  | A13、流式场景      | `accept-l2.sh` 的 `L2 PASS` 与场景 JSON                                                          |
  | A17                | `accept-l3.sh --host <alias>` 的 summary 与证据目录路径                                          |
  | A14、A15、A18、A19 | 对应的 `grep` 命令**与输出**（不是"已删除"的陈述）                                               |
  | A16                | `wc -l packages/shellout/runner-rs/src/*.rs packages/shellout/runner-rs/src/sup/*.rs` 的前后对比 |
  | A20                | 解析新方法应答的那条测试名与通过输出                                                             |
- **T7 不在实施方的写集里**：profile 那一行由所有者执行。审查只看只读证据——配置行内容、
  一次真实的 `bash` 调用（原生路径）、一次真实的 `shell host=…` 调用。审查方不重启任何服务。
- 审查会独立复跑的是：L1、L2、删除面 grep、行数统计、以及 §4.1 的三条边界用例
  （`DSH_JOB_ID` 不可覆盖、`env` 文件 0600、`cmd` 不含环境内容）——这四条最容易在实现里走偏。

## 6. 约束与非目标

- `sup` 保持**零 flag、位置参数、只读自身 root**；环境块是新载荷，不是新参数。
- 不引入 push/订阅式流；不做 websocket、不做 SSE。
- 不在 `sup` 里做环境探测、变量展开、`~` 展开。
- 不改 `shell` 工具的模型面参数（`command`/`host`/`timeout_ms`/`tmux` 保持原样）。
- 不动生产实例：切 profile 的一行由所有者执行，验证只读。
- 非目标：让 `bash` 支持远程；让 `shell` 取代 `bash` 的 60 秒前台语义。

## 7. 任务分解

| #   | 交付物                                                                                                 | 依赖     | 写集                                                                                                                      | 状态 |
| --- | ------------------------------------------------------------------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1  | `sup` 解析 v2 stdin + 环境块应用 + `jobs/<name>/env`(0600)                                             | —        | `runner-rs/src/sup/{commands,process}.rs`                                                                                 | 待办 |
| T2  | `list` 输出 `#fmt\t2` 头行                                                                             | T1       | `runner-rs/src/sup/commands.rs`                                                                                           | 待办 |
| T3  | L1 新用例 A1–A8                                                                                        | T1,T2    | `packages/shellout/scripts/accept-l1.sh`                                                                                  | 待办 |
| T4  | `supStart`/`supRead` 方法 + 偏移落库 + base64                                                          | T1       | `runner-rs/src/{server,supclient}.rs`、`packages/shellout/protocol/src/index.ts`                                          | 待办 |
| T5  | `supRun` 改为 `supStart`+读循环，保持输出逐字节一致                                                    | T4       | `runner-rs/src/supclient.rs`                                                                                              | 待办 |
| T6  | 插件侧：环境块组装（本地 host 用进程环境、远程默认空）、`supStart/supRead` 客户端                      | T4       | `packages/shellout/host/src/dsh/`                                                                                         | 待办 |
| T7  | `ctx.shell` 交回原生：profile 一行 + shellout 侧摘除                                                   | T4       | 部署 profile（所有者执行）、`packages/shellout/host/src/dsh/provider.ts`                                                  | 待办 |
| T8  | 删除面（TS/wire/Rust/看板）                                                                            | T7       | `packages/shellout/host/src/dsh/local-direct.ts`、`runner-rs/src/{registry,exec,shim,capture}.rs`、`store.rs`、相关 tests | 待办 |
| T9  | prompt 两处分工 + 中文注释                                                                             | —        | `packages/shellout/host/src/dsh/tool.ts`、`packages/kagari/presets/kagari/plugins/bash/index.js`                          | 待办 |
| T10 | 验收脚手架：L2 场景、L3 两场景、A9–A20 的用例                                                          | T3,T4,T8 | `packages/shellout/scripts/`、`packages/shellout/scripts/`、Rust/TS tests                                                 | 待办 |
| T11 | 文档：ADR 追加一段、debt 改为 ADR 决定、`packages/shellout/docs/execution-plane.md` 更新、架构图重渲染 | T8       | `.agents/**`、`packages/shellout/docs/**`                                                                                 | 待办 |

## 8. 阶段顺序

```
T9 (prompt，随时可做)
  │
T1 → T2 → T3            ← 环境来源，L1 可独立验收
  │
T4 → T5 → T6 → T10      ← 流式，L2 可独立验收
  │
T7 (profile 一行，所有者执行) → T8 (删除面) → T11
```

- T1–T3 与 T4–T6 可并行（写集不重叠）。
- T7 必须在 T8 之前，且是一次可回滚的配置切换：切换后 `bash` 走原生，若行为不符预期，
  回退是"改回那一行 + 重启 supervisor"。
- T8 之后 `runner-rs` 行数才可能低于基线，A16 只在 T8 完成后判。

## 9. 被否的路径

| 路径                                        | 为什么否                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| 环境用 argv 传（`sup start ... KEY=VALUE`） | `ARG_MAX` 限制、`ps` 里可见、与命令参数占位冲突                           |
| 让 `sup` 继承 ssh 会话环境（不 `clearenv`） | ssh 的 `AcceptEnv` 不可靠，且同一命令在不同机器行为不同——这正是要消灭的病 |
| `sup` 自己跑 `bash -lc env` 探测登录环境    | 把策略塞进小程序；`-l` 会跑出 rc 文件的输出、拖慢每次启动；结果不可缓存   |
| push 式流（新帧、订阅）                     | 会把 ADR 刚删掉的重连与订阅状态请回来；pull + 偏移已经幂等                |
| 运行时"sup 失败就降级 bash"                 | 远程命令降级到本地执行是灾难性歧义；而本地路径已经不需要它（D6）          |
| 保留 `exec`/`readStream` 兼容层             | 没有消费方之后再留，就是两套语义重新分叉                                  |
| 在 `sup` 里做变量展开（`$HOME`）            | 展开规则一旦存在就要有引号语义，等于在 shell 之外再造一个 shell           |

## 10. 风险与缓解

| 风险                                     | 缓解                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 环境块可能含密钥（token）                | 文件 0600、`remove` 删除、`list`/`read` 不打印、`cmd` 不含；L1 A7 断言                           |
| `cmd` 与 `env` 两次写入的崩溃窗口        | 先写 `env`、再写 `cmd`、最后 `state=starting`；崩溃时 `state` 缺失 ⇒ recon 落 `lost`，不会半启动 |
| fmt 版本协商期间混跑                     | ensure 以 sha 为准覆盖；`#fmt` 缺失 ⇒ 覆盖一次 ⇒ 仍缺 ⇒ `phase: install`（不静默）               |
| 删除面过大导致行为回退                   | T7 单独一次可回滚切换；T8 与 T10 同 PR；`bash` 的原生行为由 L3 A17 验证                          |
| 长命令边读边渲染与终态渲染不一致         | A9 断言两者逐字节相同；不一致时以流式为准并修 `render.rs`                                        |
| `ctx.shell` 交回原生后本地命令不再进看板 | 接受并写进文档：看板只显示 `sup_runs`（host 命令）；本地前台命令归宿主                           |

## 11. 未决问题

无。以下均已在上文定死，实施方不需要再问：环境块的编码与判定（§4.1）、版本协商挂点（§4.1）、
流式方法签名与 base64（§4.2）、`supRun` 的兼容要求（A9）、删除面清单（§4.3）、
prompt 两处的位置（T9）、切换顺序与回滚（§8）。
