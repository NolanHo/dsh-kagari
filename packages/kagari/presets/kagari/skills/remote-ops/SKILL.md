---
name: remote-ops
description: "远程主机、长后台作业与交互式 PTY 操作指南：`bash` 本地/远端/tmux/单脚本自动上传、`job_spawn`+`job_input` 交互终端、`job_output(wait/match)` 零轮询等待、远端安全与断线恢复。"
---

# Remote Ops — 远程执行、后台作业与交互式 PTY

远程安全门禁见宪法 `## Remote execution`，前景 60s 预算与调度器限制见宪法 `## Execution & runtime discipline`。本技能给出工具选型与实操模式。

## 1. 载体选型

- **本地/远端一次性命令**：`bash({ command, workdir, host })`——省略 `host` 走本机，传配置别名走远端 runner，不手写 `ssh` 包装。
- **本地/远端 Python/Node 脚本**：`bash({ language, code, host })` 或 `bash({ script, host })`——命中预装科学计算/绘图运行时并在 scratch 留痕；单个 `script` 自动上传目标机。
- **远端持久会话**：`bash({ command, host, tmux })`——绑定目标机 tmux session，适合长驻服务或保留远端环境。
- **超过 ~60s 的有限长任务**：`bash({ ..., run_in_background: true })`——构建、测试套、下载、训练提前进后台；前景 60s 硬顶不可抬高。
- **交互式 REPL / TUI**：先调 `tool_search("pty")` 激活延迟工具，再用 `job_spawn({ command, host })` + `job_input`——本机连 runner 时默认分配 PTY，远端走 `sup` PTY，不靠脆弱管道硬喂。
- **多文件同步**：单个 `script` 自动上传；代码目录或工作区变更必须先在本地改完，再显式 `rsync` 同步出去验证。未显式授权绝不带 `--delete`。

## 2. 零轮询等待与条件观测

- **增量读 + 等条件/等结算统一走 `job_output`**：
  - 常规增量读：`job_output({ job_id, tail? })` 推进消费游标，避免重复回放；遇到刷屏编译/训练日志传 `tail`（`1..2000` 行）只看末尾。
  - 等关键字或等结算：`job_output({ job_id, match, regex, timeout_ms })` 或 `job_output({ job_id, wait: true, timeout_ms })`（`1000..180000ms`，默认 `120000ms`）。命中即返并原子推进游标；作业提前结算也立刻返回，取代 `while ! grep ...; do sleep ...; done`。
- **超过 3 分钟的外部监控用 `schedule_create`**：按间隔巡检长跑训练/构建指标时建定时唤醒，完成后暂停或删除；不写长 `sleep`。
- **Watchdog 自动看护**：后台作业自动受 watchdog 监控（180s 静默、10m deadline）；读 `job_output` 重置静默时钟。被 admission 拦停（`held`）的命令带 `job_id` 返回，核实后用 `job_bypass` 放行或 `job_kill` 取消。

## 3. 交互式 PTY（`job_spawn` + `job_input`）

1. 激活并启动交互程序：先调 `tool_search("pty")` 激活 `job_spawn`（`job_input` 在 spawn 后自动解锁），再调 `job_spawn({ command, workdir, host })` 返回 `job_id`。
2. 先等提示符就绪再输入：用 `job_output({ job_id, match: "..." })` 确认程序已就绪，不盲猜延时。
3. 发送输入与控制字节：`job_input({ job_id, text })`——回车用 `\r`，中断用 `\u0003`（Ctrl-C），文件结束用 `\u0004`（Ctrl-D）。
4. 用完收尾：退出程序并确认结算，必要时 `job_kill({ job_id })` 清理，不遗留僵尸 PTY。

## 4. 远端安全与断线恢复

- **变更前四确认**：远程写入、重启服务、带删除语义的同步或高耗长任务前，先核对 `host`、远端绝对路径、影响面与回滚方案。
- **断线不丢作业**：远端长任务托管在目标机 runner（`sup`）中，SSH 瞬断或本地重启不杀远端进程；恢复后按 `job_id` 用 `job_output` 接管（`kagari-shell-adopt` 负责恢复在途作业）。
- **窄例直连 SSH**：仅 `bash` 覆盖不到的只读探测才直连 `ssh`，且须带 `BatchMode=yes` 与有界 `ConnectTimeout`。
