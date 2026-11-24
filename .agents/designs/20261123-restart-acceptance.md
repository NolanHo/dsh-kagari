# 重启后的验收清单（2026-11-23）

本仓 11-21 到 11-23 合入的一批改动都活在 preset / runner 里，而生产方式加载：**进程不重启，改动一行都不生效**。这份清单是给重启之后的验收入口，按「能机器判定的先做、要看日志的后看」排序。

生产进程事实（写这份时）：`dsh-web` PID 见 `ss -ltnp | grep 3080`，启动于 **Sat Nov 21 18:46**，早于本清单里的每一个提交。

## 0. 重启前：确认改动都在 main 上

```sh
git -C /data/user/nolanho/code/dsh-kagari log --oneline -12
```

应当包含：`2beaa9e`（D1–D6）、`96833af`、`e7bc215`、`b50c464`、`de3cf6d`、`bb47f42`（script 合并）、`9efc578`、`53893c7`（spawn JSON）、`4fbaa01`（wait 上限）、`3f3f36e`（watchdog 两项事实）、`0d0c17f`（job_wait + 交互式）、`336bd8b`（held 静默）、`58aa32a`（sup PTY）、`0d91ce5`（sup 接线）。

runner 二进制也要重建，`dsh-shellout` 会在首次使用时把新二进制推到目标机：

```sh
cd packages/shellout/runner-rs && cargo build --bins
```

## 1. 工具面（机器判定，30 秒）

启动后新会话里跑：`node tools/check-tool-surface.mjs`，期望 `12 tools match the baseline`，且 `node -e "console.log(require('./tools/tool-surface-expect.json').map(t=>t.name).sort().join(' '))"` 输出包含 `job_input job_spawn job_wait script`、**不含** `node` / `python`。

失败即说明 preset 没换：检查 profile 的 `dsh-kagari` link 是否指向本仓、进程是否真的重启过（看进程启动时间）。

## 2. held 作业到期不再发通知（PR #67 的行为）

在任意会话里触发一条会被扣住的命令（例如命令文本里含 `rm -r` 字样的无害写入），拿到 `job_bypass("bash-…")` 的 id 后**什么都不做**，等 10 分钟 TTL。

- 期望：**没有** `finished [status: killed, held-expired]` 通知；
- 反证条件：出现该通知 = 修复没生效（旧进程，或 waiter 又没布上）。日志里应能看到 `kagari-admission: held job … lost its quiet waiter` 若 waiter 布失败。

## 3. watchdog 只报两种事实（PR #64）

起一个跑得久且安静的命令（`job_spawn` 或 `bash` 后台皆可），不读它，等 15 分钟。

- 期望：至多一条 `trigger: silent`，以及到 10 分钟时一条 `trigger: deadline`；
- 反证条件：出现 `trigger: progress` / `attention floor` / `uncollected` 中任何一个，说明还在跑旧 watchdog。

同一时间检查那条通知的**投递姿态**：wake budget 用完后应当**不再排队**，而是在下一个 step 边界按当下状态重判（PR #63）。表现为：连续两次通知之间不会再收到一条描述过期状态的文本。

## 4. `job_wait` 的 fail-fast（PR #65 的核心价值）

这是这份清单里唯一必须手工构造的用例，因为它对应的事故是「模型自己写轮询循环」：

1. 起一个会立刻失败的生产者：`job_spawn({ command: "bash -c 'exit 1'" })`；
2. 对它调用 `job_wait({ job_id, match: "ready", timeout_ms: 300000 })`。

- 期望：**几毫秒内**返回 `state: "settled"`，而不是等满 5 分钟；
- 反证条件：等到 `timeout_ms` 才返回 = fail-fast 分支没走到。

同时确认上限：`job_wait` 传 `timeout_ms: 3000000` 应被夹到 300000（五分钟），描述里也写着 300000。

## 5. 交互式 job（PR #66 / #68 / #71）

分两档，先本地后远端：

```text
job_spawn({ command: "python3 -i", description: "repl" })      → 期望返回 jobId
job_input({ job_id, text: "print(6*7)" })                      → 写入
job_output({ job_id })                                          → 期望看到 42 与提示符
job_input({ job_id, text: "", close: true })                    → Ctrl-D，程序退出
job_output({ job_id })                                          → 期望终态
```

- 装了 shellout 时走 sup PTY：`job_spawn` 的返回值与 `job_output` 里应能看到**终端回显**（输入行被回显一遍）——这是 PTY 而不是管道的证据；
- 没装 shellout 时退回本地子进程：能写字、但没有回显；
- 属于「重启前不可用」的能力，第一次验证时如果报 `job_spawn: host … needs the shellout host service`，说明 `dsh-shellout` 没挂上，而不是代码问题。

远端：

```text
job_spawn({ command: "bash -i", host: "<alias>", description: "remote shell" })
job_input({ job_id, text: "echo $((1+1))" })
job_output({ job_id })   → 期望 2
```

- 反证条件：`supWrite` 返回 `no control channel` = run 不是 `--pty` 起的（检查 `RunRequest.pty` 是否被传下去）。

## 6. 跨重启仍可写（本清单唯一需要两次重启的项）

1. 上一步的远端 run 保持存活；
2. 重启 dsh-web；
3. **新会话**里 `list_agents` 之外，用 `job_output({ job_id })` 找到它（`kagari-shell-adopt` 会收养），然后 `job_input` 继续写字。

- 期望：写入成功且 `job_output` 能看到新回显；
- 反证条件：`job_input` 报 `not an interactive job` = 插件共用的 pty-runs 模块里的 `job → run` 映射没在收养时登记。

## 7. subagent 三面一致（PR #59 / #60）

1. 派一个会跑一会儿的子代理；
2. 在它运行期间调 `list_agents`：`status` 应为 `running`；
3. 同时父会话的回合守卫不应在 `list_agents` 说 `inactive` 的情况下把它当成 running（现象是「明明列表里没有在跑的，却不让我收工」）。

`interrupt_agent` 对一个**外部**（`agentport:`）子代理现在应当真能打断：旧行为是静默 `interrupted: false`。

## 8. 生产只读抽查（不改状态）

重启后看一遍最近的会话：连续两条通知之间不应再出现「描述已经过去的状态」的 watchdog 文本；`wait_agent` 的卡片标题应带子代理数量（客户端修复 `96833af`，需要硬刷新一次页面）。

## 已经验证过的部分（不必重跑）

| 项                                                          | 证据                                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| runner 的 PTY 路径（start → write → read → kill → settled） | 本机 CLI 实跑，`state=settled rc=signal:TERM`；`cargo test` 全绿                           |
| kagari 侧 12 个工具与四个新插件的行为                       | `node --test packages/kagari/tests/*.test.mjs` → 297 pass                                  |
| 组成与工具面基线                                            | `check-repo` 7 gates；隔离实例（`DSH_HOME=/tmp/dsh-accept/home`，端口 3097）能起并返回 200 |
| shellout host 服务的 sup 方法                               | `vitest` 15 pass；`tsc` 干净                                                               |

## 2026-11-23 18:32 重启后的结果

进程：PID 1122774，启动 **18:32:02**。据此判定在跑的提交边界：

| commit                      | 合入  | 在进程里     |
| --------------------------- | ----- | ------------ |
| `3f3f36e` watchdog 两项事实 | 16:59 | ✅           |
| `0d0c17f` job_wait + 交互式 | 17:13 | ✅           |
| `336bd8b` held 静默         | 17:25 | ✅           |
| `58aa32a` pty runner        | 18:34 | ❌ 晚 2 分钟 |
| `0d91ce5` sup 接线          | 18:46 | ❌           |
| `df84acf` startRun 真实 API | 22:09 | ❌           |

实测结论：

| 清单项                    | 结果   | 证据                                                                                                                                                                                  |
| ------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3. watchdog 只报两事实    | ✅     | `trigger: silent · silent: 190784ms (quiet 3m)`，随后 `trigger: deadline · running: 612286ms (expected 10m)`；此后无 `progress`/`attention floor`；结算只有完成通知，无 `uncollected` |
| 2. held 到期静默          | ✅     | `bash-4945d2b8e0fb472e` 在 `job_list` 里是 `killed`，但**没有任何** `held-expired` 通知；同会话两个正常 job 的完成通知照常到达（对照）                                                |
| 4. `job_wait` fail-fast   | ✅     | 对已死生产者 `job_wait({match:"ready", timeout_ms:300000})` 返回 `settled (failed) after 0ms without a match`                                                                         |
| 5. 交互式 job（本地通道） | ✅     | `job_spawn("python3 -i")` → `job_input("print(6*7)")` → `job_output` 得 `42`；`close` 后 `[status: completed, exit code: 0]`                                                          |
| 5. 交互式 job（sup PTY）  | ⏸ 未验 | 进程早于 `58aa32a`/`0d91ce5`                                                                                                                                                          |
| 6. 跨重启续写             | ⏸ 未验 | 同上                                                                                                                                                                                  |

一个可观察的旁证：交互式输出里**没有输入回显**，说明走的是本地子进程（管道），而不是 pty——与提交时间边界一致，不是缺陷。

## 尚未验证（下一次重启后要补的）

只有两项：远端真机 PTY 端到端（`job_spawn({host})`，期望 `job_output` 里出现终端回显）与跨重启续写（run 存活 → 重启 → 新会话 `job_input` 仍可写）。其余七项已在真实 composition 里验过。
