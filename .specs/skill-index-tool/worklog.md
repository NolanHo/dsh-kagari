# 渐进式发现 · 工作记录

只追加，每条以 `YYYY-MM-DD HH:MM` 开头。

## 2026-11-23 03:05 开工：先定形状，再写插件

- 分支 `skill-index-tool`，从 `origin/main@58aa32a` 建 worktree 于 `.agents/worktrees/skill-index-tool`。
- 先查了宿主的注册边界再动手：`tools.register()` 运行时只校验 `name` / `description` / JSON-Schema `parameters` / `output.render` / output schema（`packages/core/tools/src/index.ts:128`），`ToolDefinition` 的 `parameters` 已经是转换后的 JSON Schema。所以 preset 插件可以不 import `@deepseek-ai/dsh-tools`——那会在宿主已运行的那份实例旁再装一份工具系统。
- 用宿主已构建的 `lib/index.js` 里的 `assertSupportedJsonSchema` 对写死的 `parameters` 与 `output.schema` 跑了实测：`HOST VALIDATION: OK`。这是「不猜契约」这条的落地方式。

## 2026-11-23 03:20 两个卡点

- `just check` 先卡在 `fmt:check`：`.specs/job-budget/worklog.md` 在 `HEAD` 上就没格式化过（`git show HEAD:... | oxfmt --check` 复现），是存量失败，顺手在同一次提交里格式化了它，PR 里说明。
- 宪法路由表是 golden 断言：改末行触发条件后 `constitution.test.mjs` 的 `deepEqual` 立刻红，按新文案同步期望值。

## 2026-11-23 03:40 门禁基线

- 新增工具必然让 `check-tool-surface` 与 `check-assembly` 双红：前者要在 `tools/tool-surface.mjs` 的 `PLUGINS` 登记（并为 stub context 补 `skills` 服务），再 `--update`；后者手改 `tools/assembly-expect.json` 的 rows（该 gate 没有 `--update`）。
- `--update` 会把 JSON 重排成多行数组，先跑 `npx oxfmt` 再提交，diff 才只剩新增的那 45 行。
- `just check` 全绿：frozen install / peers / lint / fmt:check / test / build / 7 道 repo gate / typecheck。
