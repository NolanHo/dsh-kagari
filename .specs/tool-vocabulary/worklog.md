# 工具词汇对齐 · 工作记录

只追加。每条以 `YYYY-MM-DD HH:MM` 开头，一条一个决策 / 事实 / 洞察 / 产物。

## 2026-11-19 06:05 开工：worktree 与 spec

- 从 `main@a90779c` 建独立 worktree（分支 `tool-vocabulary`）。**没有**在主工作区动手：那时主区已有 18 个未提交文件，其中 `packages/kagari/presets/kagari/plugins/control/index.js`、`packages/kagari/presets/kagari/plugins/wake/index.js`、`packages/kagari/tests/control.test.mjs` 等正是本次要改的文件，压在一起会互相污染。
- 基线：`node --test packages/kagari/tests/*.test.mjs` → 459 pass / 0 fail。首次运行撞上 `pnpm install` 的 `tsc prepare` 抢文件，出现 2 个假失败；装完再跑即全绿。

## 2026-11-19 06:12 门禁先行：先落基线，再改名

- 先写 `tools/tool-surface.mjs`（stub ctx 挂载插件、收集注册定义）与 `tools/check-tool-surface.mjs`，在**改名前**跑 `--update` 落基线，副本留 `/tmp`。
- 理由：改名之后就没有对照物了。这条决定的代价是那份基线没进 git，后来被审查正确地指出「不可复核」，见 07:0x 条。

## 2026-11-19 06:20 改名落地点比预想的窄

- 真正要改的只有三类：`ctx.tools.register({ name })`、模型可见的错误前缀、以及提示源/文档里的工具引用。
- 踩点一：`mode === "spawn"`、`enum: ["spawn","fork"]`、`provider: spawn` 都是**值或 provider 名**，不是工具名，不能一起替换。用逐条断言（`MUST count == 1`）代替全局 replace，两次拦截了错误的预计命中数。
- 踩点二：`"spawn requires a calling agent"` 这类**不带冒号**的字符串逃过了第一轮前缀替换，被契约审查抓出来。教训：前缀替换要按「模型可见错误文本」这一面整体扫，不能只扫带冒号的。

## 2026-11-19 06:40 图示要一起改，改完要重导出

- `docs/diagrams/teams-flow.drawio` 的四个标签含旧名；`drawio` CLI 在 root 下要 `--no-sandbox`，无 X 时还要 `xvfb-run`，1x 导出尺寸与原图一致。

## 2026-11-19 07:10 第一轮审查：两条轴，都给了 CHANGES_REQUIRED

- 契约轴（codex/gpt-6.1-sol）：三处 `requires a calling agent` 与 README 的 `spawn({ order })` 示例仍是旧名；并指出「快照只差三个 name」不可复核。
- 质量轴（内部）：门禁只覆盖 6/13 个模型可见工具（漏 `order_*`、`python`/`node`、`job_bypass`、`web_search`）；基线钉住的是 stub 配置渲染出来的 description；禁用词扫描漏掉 `preset.yml` 与 README；测试里有三条不可能失败的断言。
- 处理：捕获面扩到 8 插件 13 工具 + 静态覆盖检查；基线只钉 `plugin`/`parameters`/`outputSchema`；扫描面扩到组成文件、preset 描述、README、`docs/architecture.md` 与全部机制文档；删掉恒真断言。

## 2026-11-19 07:40 第二轮：剥注释把 Markdown 当注释剥

- 质量轴复审查出：按行首字符剥注释对 Markdown 是错的（`#` 是标题、`*` 是列表），实测剥掉 57 行正文；调用形状正则要求 `spawn({` 因而放过 `spawn(task_id)`；client 检查把宿主工具当非法字面量（`job_output`）。
- 处理：按扩展名分支剥注释；正则放宽到 `\bspawn\s*\(`；client 检查改成「正向：这些卡片的工具名必须还在」；`--update` 不再早退，写完基线继续跑其余检查。
- 契约轴同时抓出 `docs/architecture.md` 5 处旧名（我自己漏的，而且该文件本在我声明的可写范围里）。

## 2026-11-19 08:05 第三轮：跨文件模板

- 契约轴抓出 `packages/kagari/presets/kagari/plugins/orders/lib/order.js` 第 46 行 的 `orderTemplate()` 返回 `spawn: every dispatch needs a work order.`——由 `packages/kagari/presets/kagari/plugins/spawn/index.js` 抛出，光看工具文件扫不到。
- 处理：改前缀；门禁新增 `checkErrorPrefixes`，扫 `plugins/**/*.js` 的 `"spawn: "` 形态。用合成样本验过判别力（`"spawn: …"`/`` `interrupt: …` `` 命中，`"subagent: …"`/`"order_list requires …"`/`// spawn: …` 不命中）。

## 2026-11-19 08:20 终态

- `node tools/check-tool-surface.mjs` → `13 tools match the baseline`。
- `node --test packages/kagari/tests/*.test.mjs` → 462 pass / 0 fail。
- `node tools/check-repo.mjs` → 7 gates passed。
- 范围：31 个文件、+2387/−257；主工作区未被触碰（其中的未提交改动属于另一路并行工作）。
- 不合并、不推 main、不重启 profile——留给 owner。
