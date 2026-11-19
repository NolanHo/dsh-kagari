# 子代理层换回原生 · 工作记录

只追加。每条以 `YYYY-MM-DD HH:MM` 开头，一条一个决策 / 事实 / 洞察 / 产物。

## 2026-11-19 09:34 开工：spec 定稿并提交

- 契约：`.specs/subagent-adoption/spec.md`，六个阶段，无待定项。
- 开工前定下的六件事：守卫默认开且同一 turn 最多 steer 一次；`wait_agent` 只回状态、数组 id、下限 5 分钟；删工单、留 Team 任务板（派发后 reassign）；控制面换回宿主原生；派发工具瘦身为 role 自动拼接；wake 保留但按实测范围记录。
- 基线 `08136fa`（`drop-skill-filter` 分支 tip），worktree `.agents/worktrees/subagent-adoption`。

## 2026-11-19 09:34 事实：in-process provider 没有 system 槽

- 宿主 `subagent-spawn-in-process` 的 `capabilities` 只有 `agentOptions` / `agentPreset` / `outputSchema` / `depthLimit`；请求里没有 `systemPrompt` / `appendSystemPrompt` 字段，provider 也不读它们。
- 推论：native 子会话的 role persona 只能进 user 消息；AgentPort 外部子会话相反，支持 `agentOptions.agentport.appendSystemPrompt`。
- 这决定了「派发工具不能删」：自动拼接 persona 是唯一零 token、零额外工具调用的投放方式。

## 2026-11-19 09:41 阶段 1 落地：`wait_agent` 取代 `subagent_read`

- 新增 `plugins/agent-wait/index.js`（约 430 行，含注释与渲染），删除 `plugins/read/`（1,001 行）与两份测试（`read-tool.test.mjs` 861 行、`read.test.mjs` 140 行）。
- 契约：`agent_id` 接受 `string | string[]`（名字或 durable id，去重保序）；默认 300000ms、下限 300000ms、上限 3600000ms；返回 `{ timedOut, results }`，每项只有 `id` / `ref` / `state` / `stopReason`，**永不返回原文**。
- 状态词：`done` / `ended_earlier` / `not_started`（30 秒启动宽限）/ `unconfirmed`（读不到 durable 日志）/ `timed_out`；内部的 `running` / `pending` / `awaiting` 表示继续等。
- 证据：`node --test packages/kagari/tests/*.test.mjs` → 440 pass / 0 fail；`node tools/check-tool-surface.mjs` → 13 tools match the baseline；`node tools/check-docs.mjs` 只剩 worktree 未 build 导致的既有 `lib/client.js` 失败。

## 2026-11-19 09:43 决定：返回语义是「任一就绪即返回」，不是等全部

- spec 写的是「任一就绪即返回，并把当时所有就绪目标一起返回」；上游 `wait_subagent` 相反，等全部结算。
- 按 spec 实现：`decide()` 拿到第一个终态就返回，`results` 只列已就绪的 target；超时与部分就绪都返回当时的结果，调用方靠 `state` 判断谁还没结算。
- 理由：kagari 的调用形态是「派三个，谁先回就先处理谁」，等全部会把最快的那个拖到下最慢的那个结束。

## 2026-11-19 09:44 连带改动：工具面基线、客户端 toolview、提示源

- `tools/tool-surface-expect.json` 重新生成后必须再跑 `oxfmt`：生成器写的是展开数组，仓库里的基线是紧凑格式，否则 diff 会膨胀到 400 行。
- `packages/kagari/client.js` 的 wait toolview：key 与 `toolName` 从 `subagent_read` 改为 `wait_agent`，上限 600000 → 3600000，删掉 `peek` 分支（能力不存在了），摘要按 `agent_id` 是字符串还是数组计数。
- 提示源：constitution 的「`subagent_read` peek」改成「`wait_agent` 状态行 + notice 带原文」；discipline 新增「One content channel」一句、等待上限改为 300000/3600000；watchdog 提醒文案改成 `wait_agent({ agent_id })`。

## 2026-11-19 09:44 坑：append-only 的 worklog 与 docs 门禁

- worklog 里写了 `.agents/worktrees/subagent-adoption`（我自己所在的 worktree），`tools/check-docs.mjs` 会当成解析不了的 inline path；而 worklog 是只追加的，删不掉那行。
- 解法：走仓库既有的 `tools/docs-allow.json` 白名单，写明理由。没有改门禁规则，也没有改写历史。

## 2026-11-19 09:45 阶段 0：NOTICE 署名

- `NOTICE` 增一节：上游仓库 `omdsh-dev/dsh-better-dsh`、包 `@oh-my-dsh/dsh-better-subagent`、commit `676af7673ef0`、Apache-2.0、衍生文件清单，以及四处改动（下限 5 分钟、本 preset 的参数与返回形状、用 session persistence 而不是 host session query、未取 CLI adapter 与设置面板）。
