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

## 2026-11-23 04:05 两轴审查

第一轴（契约/运行时安全）在 AgentPort 上流断、无输出（`neartoken: Invalid token`），按「载体重试」换成默认路由重派，保留独立性；第二轴（设计/卫生）返回 reject，6 条：

1. blocking：PR 结论「依赖已移除」不成立——harness 清理还在部署顺序之后。→ 收窄 spec 与 PR 措辞为「已自带独立实现，旧副本待重启用撤除」。
2. README 仍有「技能正文在 harness」的笼统说法（:48 / :74 / :99 / :256-257）。→ 逐处限定为「角色 prompt 与未随包的技能正文」。
3. `disable-model-invocation` 对随包技能无效，README 没写。→ 关系段与 README 都补该限制。
4. spec 可写范围漏了 `tools/` 与 `.specs/`。→ 补全，并披露 job-budget 那行格式化。
5. 工具描述的中文注释没覆盖「目录无匹配时才调」这条触发条件。→ 注释补第二句。
6. 子会话是否可见 `skill_index` 未核实。→ 查 `tools.register()` 的 scope 语义并写进 spec：preset 作用域、同 preset 子会话可见，标注「未做子会话实测」。

另修一处自查：原注释说 import `@deepseek-ai/dsh-tools`「会装第二份」，实测是从插件目录 `ERR_MODULE_NOT_FOUND`（宿主那份在 profile 里），声明依赖才会有第二份——已按实测改写。

## 2026-11-23 04:35 契约轴（换载体重派）归来

`approve-with-fixes`，无 blocking。两条 should-fix 都成立，已改：

1. **无 agent 分支静默答错**：本部署的 provider 全挂在 preset 层，无 scope 的 `snapshot()` 一条都读不到，会输出「0 个技能」——把错误答成空集。改成直接抛错，并删掉那条固化错误行为的测试（原 fake context 无条件返回技能，所以测试是绿的但事实是错的）。宿主有 `ToolContextUnavailableError`，本插件不 import（理由同 `defineTool`），用同义错误信息。
2. **spec 把挂载机制写反**：不是「每个 agent 各挂载一次」，而是每个 preset revision 挂载一次、选中它的 agent 共享（反证：逐 agent 挂载会撞同名重复注册）。spec 与 README 都改写，并引宿主源码与宿主测试。

低优先一条也修了：`defineTool` 会拒绝非对象参数，手写定义不会，于是补一行显式拒绝；顺带修了单条时的 "1 skills are"。`whenToUse` / `provider` / `resourceBase` 不进索引，作为接受的债写进 spec。

审查者未能验证的项（如实记录）：全量 `just check`（约束禁止）、子会话实测、生产 GUI 工具列表、PTC `run_code` 路径。前两项我另跑/另证：`just check` 在 `d61cc36` 上全绿；子会话可见性只有源码与宿主测试证据。

## 2026-11-23 18:40 部署完成（重启后）

所有者重启 `dsh-web`（进程起始 `18:32:02`）。随后按 spec 的部署顺序收尾：

- 新会话实测：`skill_index` 在工具列表里、无参数、描述与设计一致；调用返回 `29 skills … 22 resident, 7 on demand`，`skill-search` 那条已是 `(bundled)`。
- `skill` 工具加载 `skill-search`，`<skill_resources>` 的 Base directory 指向 `packages/kagari/presets/kagari/skills/skill-search`——即随包副本，不再是被 harness 遮蔽的那份。
- 按正文读一个 on-demand 的 path 成功（`handoff/SKILL.md`），端到端闭环。
- 之后才从 `nolanho-harness` 删掉旧副本（`skills/skill-search/`、manifest 条目、`render_skill_search_index` 与其生成物），并把 `rules/dsh/AGENTS.md` 与 `skill-writing-discipline.md` 里引用 `INDEX.md` 的两处改成 `skill_index`；harness 侧 `check-skills` / `render --check` / `drift` / 193 项测试 / 密钥扫描全过，提交 `78645ae`。
