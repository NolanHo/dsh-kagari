# worklog — job-budget

只追加：每条一个时间戳 + 一行标题，事实与决定写在下面。改错也用新条目，不重写旧条目。

## 2026-11-20 09:12 计划落盘并进 worktree

- `.specs/job-budget/spec.md` 在 plan 阶段写完（D1–D6），owner 批准后 `git worktree add .agents/worktrees/job-budget -b job-budget` 建分支，spec 从主 checkout 移入。
- 主 checkout 仍有一个**不是我建的**未跟踪文件 `.agents/designs/20261120-execution-plane-supervisor.md`（另一个会话的 WIP），`check-docs` 因它而红；不触碰。

## 2026-11-20 09:40 D1：kagari 自建 `bash` 工具（未接进组成）

- 新增 `packages/kagari/presets/kagari/plugins/bash/index.js`（约 330 行）：同名 `bash`、同参数集、同结果三态；前景预算写死 60s，`timeoutMs` 接受即忽略；每次调用都先 `ctx.jobs.start`，超预算时转 promotion 而不是杀。
- 关键实现选择：照抄宿主 `tool-bash` 的「先注册作业再 `jobs.wait`」结构，而不是自己 race 定时器。理由：promotion 分支用 `jobs.read` 做一次消费式读，`job_output` 因此从结果停下的地方继续，不会重放字节。
- 进度行：`running 2m14s · 4.2 KB · pid 4242`，由 `run()` 里的 10 秒 interval 写 `job.updateProgress`——这是宿主从不做的那一步。
- 测试：`packages/kagari/tests/bash.test.mjs` 8 个用例（前景/后台/promotion/预算忽略/准备期超时/进度行/abort）。全仓 `node --test packages/kagari/tests/*.test.mjs` → 332 pass / 0 fail。
- 环境坑：worktree 没有 node_modules，`preset.test.mjs` / `skills.test.mjs` 因缺 `yaml` 直接 ERR_MODULE_NOT_FOUND；把主 checkout 的 `packages/kagari/node_modules` 软链进 worktree 后全绿（node_modules 是忽略项，不进提交）。
- 还没接进组成：`agent.cordis.yml` 里加行属于 D2，要和 profile 禁用宿主 `tool-bash` 同一次落地，否则重新组装时会注册两个同名 `bash`。
