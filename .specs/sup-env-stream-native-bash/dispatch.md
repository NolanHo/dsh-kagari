# 派发：sup 环境来源 / 流式读取 / bash 回归原生

这是一份**派发工单**，不是设计。契约只有一份：
[`.agents/designs/20261121-sup-env-stream-native-bash.md`](../../.agents/designs/20261121-sup-env-stream-native-bash.md)。
凡本文与设计不一致，以设计为准；本文只写"谁做什么、怎么算完、什么不许碰"。

## 1. 目标

在 `/data/user/nolanho/code/dsh-kagari` 实现该设计的全部内容：

1. `sup` 拿到**环境来源**：`start` 的 stdin 带版本（`dsh-sup\t2\t<env_len>\t<script_len>`），
   环境块 `KEY\0VALUE\0` 应用在固定基线之后，`jobs/<name>/env` 权限 0600，`list` 首行
   `#fmt\t2` 供 ensure 协商。
2. **流式读取**：新增 `supStart`/`supRead`（pull，偏移幂等，`dataBase64`），`supRun` 改为
   `supStart` + 读循环且输出逐字节不变；帧格式不变、`sup` 动词仍是五个。
3. **bash 回归原生**：`ctx.shell` 交回宿主的 `dsh-bash-local`，shellout 只剩 `shell` 工具 +
   svc + sup，随之删除本地兼容执行面（`local-direct.ts`、`exec`/`readStream`、Rust
   `registry/exec/shim/capture`、`executions` 表，共 2,797 行）。

为什么这样做、被否掉的替代路径、风险的缓解办法，全部在设计的 §1、§3、§9、§10——**开工前读完**。

## 2. 必读（按顺序）

1. 上述设计（唯一契约；§11 未决问题为空，定死的点不要再确认）
2. `.agents/adrs/20261120-execution-plane-supervisor.md`（现役架构与既有决策）
3. `.agents/debts/20261121-sup-local-compat-path.md`（本文的删除面取代它的退役判断）
4. `packages/shellout/docs/execution-plane.md`（架构事实来源）

## 3. 交付物与顺序

交付物 = 设计的 §7 任务表 T1–T11（含写集与依赖），顺序 = §8。三点必须遵守：

- `T1→T2→T3`（环境，L1 可独立验收）与 `T4→T5→T6→T10`（流式，L2 可独立验收）可并行。
- **`T7` 不在你的写集里**：部署 profile 那一行由所有者执行。你只能改仓库内代码与文档；
  在 `T8`（删除面）之前，先确认 T7 已由所有者完成。
- `T8 + T10 + T11` 落在同一个 PR。

## 4. 怎么算完

判据 = 设计的 §5.4 A1–A20，证据要求 = §5.5。三层脚本必须真跑：

```sh
bash packages/shellout/scripts/accept-l1.sh --sup <bin>      # checks=… pass=… fail=0
bash packages/shellout/scripts/accept-l2.sh --svc <bin>      # L2 PASS
bash packages/shellout/scripts/accept-l3.sh --host <alias>   # 含新增两场景
cargo test --manifest-path packages/shellout/runner-rs/Cargo.toml -- --test-threads=1
pnpm --filter dsh-shellout test
pnpm peers check && pnpm lint && pnpm fmt:check && node tools/check-repo.mjs && pnpm typecheck
```

**签收方不是实施方**：验收由一个独立 session 复跑 A1–A20（作者不审自己）。你交的是证据，不是结论。

## 5. 约束（违反即返工）

- `sup` 保持**五个动词、零 flag、只读自身 root**；环境块是新载荷，不是新参数。
- 不做 push 流、websocket、SSE；不在 `sup` 里做环境探测、变量展开、`~` 展开。
- 不改 `shell` 工具的模型面参数（`command`/`host`/`timeout_ms`/`tmux` 保持原样）。
- 不重启任何服务、不碰生产实例、不改部署配置。
- 仓库纪律：worktree + PR + squash merge；**结束时不留本地改动**；prompt 面改动配中文注释。

## 6. 报告格式

结算时给这些，缺一条视为未交付：

| 项              | 内容                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------- |
| PR              | 链接 + squash 后的 commit                                                                      |
| A1–A12          | L1 摘要行（`checks=/pass=/fail=`）与新增用例的 PASS 行                                         |
| A13、流式       | L2 `PASS` 与场景 JSON                                                                          |
| A17             | L3 summary 与证据目录路径                                                                      |
| A14/A15/A18/A19 | 四条 grep 的**命令与输出**（不要"已删除"的陈述）                                               |
| A16             | `wc -l packages/shellout/runner-rs/src/*.rs packages/shellout/runner-rs/src/sup/*.rs` 前后对比 |
| A20             | 解析新方法应答的测试名与通过输出                                                               |
| 出入            | 你认为实现与设计有偏差的地方，以及原因                                                         |

## 7. 交互

遇到歧义、与目标冲突、或需要扩大写集时，用 `send_message` 向父会话发 `QUESTION:` / `CONFLICT:`
并等待回复；不要自行猜测，也不要自行扩大范围。
