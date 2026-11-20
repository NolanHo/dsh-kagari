# 前台超时预算：谁把命令拖成十分钟

状态：调查完成（2026-11-19），建议待决。证据来自 `~/.dsh/sessions` 全量会话日志（228 个有工具流量的会话、15,634 次工具调用）。

## 结论

模型自己抬高 `timeoutMs` 的那批调用里，**约 99% 不是交互式工作**——是测试、构建、类型检查、lint 和一次性脚本。它们本该用 `run_in_background` 或干脆留在默认超时上；抬高只是把「早转后台」这个设计绕过去了。

## 机制

宿主的超时三档（`@deepseek-ai/dsh-timeout` 里 `clampTimeout(requested, def, max) = min(requested ?? def, max)`）：

| 档位             | 当前值   | 落点                                                                        |
| ---------------- | -------- | --------------------------------------------------------------------------- |
| 默认 `def`       | 15s      | 生产 profile 的 `shellout.local.timeoutMs: 15000`，注释写明「超过就转后台」 |
| 上限 `max`       | 600s     | `maxTimeoutMs` 默认 600_000，profile 未覆盖                                 |
| 单次 `requested` | 模型自选 | `bash` 的 `timeoutMs`                                                       |

`requested ?? def` 是关键：**只要模型给了 `timeoutMs`，15s 默认就失效**，只剩 600s 上限。超过 600s 的请求被静默 clamp（历史里 900s 的请求 63 次、1200s 11 次、1800s 18 次，全部被压到 600s），模型看不到自己被压。

## 数据

- `bash` 调用 9,076 次，其中 **461 次（5.1%）显式把 `timeoutMs` 抬到 60s 以上**。
- 请求的 deadline：300s×108、120s×83、180s×78、900s×63、600s×54、1200s×11、1800s×18。
- 按命令族分类（461 次）：

| 家族                                                                                  | 次数 | 占比 |
| ------------------------------------------------------------------------------------- | ---- | ---- |
| `go test` / `go build`                                                                | 117  | 25%  |
| `pytest` / `python -m pytest`                                                         | 101  | 22%  |
| `cargo test/build/check`                                                              | 66   | 14%  |
| `pnpm` / `npm` / `yarn`                                                               | 64   | 14%  |
| 一次性脚本（`node x.js`、`python3 y.py`）                                             | 15   | 3%   |
| `uv sync` / `pip install`                                                             | 9    | 2%   |
| 检查类（`npx tsc`、`eslint`、`mocha`、`mypy`、`ruff`、`tsd`、`prettier`、`git fsck`） | 48   | 10%  |
| 轮询循环 / `sleep`                                                                    | 2    | 0.4% |
| 其他（heredoc 写文件后立刻读、`git commit`）                                          | 39   | 8%   |

- 真正交互式（需要输出决定下一步）的只有那 2 次 `for i in $(seq …)` 轮询。

## 另一条相关事实：转后台之后也没人说话

超时转后台（`promoteOnTimeout` 默认开）在历史里发生 12 次：3 次被 `job_output` 收割、8 次被 `job_kill`、1 次没人管；只有 3 次能看到任何后续通知。触发的命令集中在越界递归扫描（`grep -rIl … /root`、`grep -rIl … /data/user/nolanho`）和 `sleep 60`。这就是 `kagari-job-watchdog` 存在的理由：宿主只在任务结束时说话，长任务中途失声没人管。

## 建议（择一）

1. **把 `maxTimeoutMs` 降到 60s**（生产 profile 的 `shellout.local` 一行）。效果：任何超过 60s 的前台调用都会被转成 job 并产生事件；模型失去「把前台窗口拉到十分钟」的能力。改动面最小，且与 `timeoutMs: 15000` 的既有意图一致。
2. **admission 拒绝 `timeoutMs > 阈值` 的 bash**，回一句「改用 `run_in_background: true`」。效果更显式（模型学到正确用语），但需要模型改习惯，且多一轮往返。

两者都不需要改宿主代码。方案 1 的副作用是：确实需要长跑且必须等结果的调用（例如单次 `cargo test` 后马上看输出）会变成 job + 通知，调用方要么等通知、要么 `job_output(wait: true)`（kagari 侧上限 60s/次）。

## 命令级 `timeout`：防御式包装，不是失败来源

同一个 corpus 里还有一层：模型自己用 coreutils `timeout N cmd` 包命令，共 **217 次（2.4%）**。

- 包装时长：20s×20、30s×26、180s×41、240s×13、280s×15、300s×15、600s×24、900s×18，最长 1800s；
- 被包的对象：`pnpm` 69、`python` 42、`gh` 23、`curl` 19、`cargo` 17、`uv` 8、`node` 7、`git` 7；
- 其中 **190 次（88%）管道到 `tail`/`head`**，而 shell 会把退出码换成管尾命令的——`timeout` 杀进程产生的 `[exit code: 124]` 因此被吞掉；只有 **42 次**用 `PIPESTATUS` / `pipefail` 把退出码取回来；
- 实际发生：`[exit code: 124]` 记录到 **0 次**，结束时间落在包装 deadline ±2s 内的只有 1 次。也就是说这些包装基本是防御性冗余，而不是「必定超时」的来源；
- 唯一像重试螺旋的是 4 组「同一条命令、包装时长变大」：120→180（×2）、300→360、600→1800。

结论：命令级 `timeout` 是模型的自我保护手段，不是问题本身；真正把回合拖长的是上面那 461 次 `timeoutMs` 抬高。一个副作用值得知道——**管道会静默吞掉 deadline 信号**，除非显式 `PIPESTATUS`。

## 证据复现

`/tmp/dsh-history/{scan,classify,others,jobs}.py`：解压 `~/.dsh/sessions/**/session.v4.jsonl.zstd`，按 `callId` 配对 `tool/call` 与 `tool/result`，统计 duration、`timeoutMs`、转后台与后续收割。
