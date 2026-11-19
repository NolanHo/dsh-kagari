# 随包技能与 dev-sop 重做

状态：实现完成（2026-11-19），待合并。

## 目标

`dev-sop` 是唯一「任何下载 kagari 的人都必须有」的技能，但它过去只存在于所有者自己的 `nolanho-harness` 仓库，靠软链部署。这让新下载者拿不到开发 SOP，也让 `dev-sop` 的正文随着所有者环境漂移（引用 `orchestration`、`combined-fleet`、`collective-intel` 等 dsh 已不再部署的技能）。

本次交付两件事：kagari 自带一套技能分发机制；`dev-sop` 重做成薄路由 + 领域包，随包分发，不依赖任何外部仓库。

## 交付物

| 内容           | 位置                                                                                                            |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| 技能提供方插件 | `packages/kagari/presets/kagari/plugins/skills/index.js`（`inject: ["skills"]`，`ctx.skills.registerProvider`） |
| 预设行         | `presets/kagari/agent.cordis.yml` 的 `kagari-skills`（紧跟 `skill-filesystem`）                                 |
| 随包技能       | `presets/kagari/skills/dev-sop/`：`SKILL.md`（6–8 KB 路由）+ `implement/*.md`（9 份）+ `verify/*.md`（2 份）    |
| 测试           | `packages/kagari/tests/skills.test.mjs`（7 项）                                                                 |
| 文档           | `packages/kagari/README.md` 的「随包技能」一节                                                                  |

## 设计要点

- **技能就是一个目录**：`SKILL.md` 带 `name` / `description` frontmatter，正文是提示词；子文件留在磁盘，`resourceBase` 指向技能目录，模型按需读。
- **排名 600**：与内置技能同级，项目内技能（更低 rank）仍然优先；`~/.dsh/skills` 的用户副本无法覆盖它。
- **不引入宿主改动**：插件只依赖现有的 `skills` 服务；`tools/dsh-surface.json` 里新增的 `skills` 服务是这次唯一的面变化。
- **路由瘦身**：入口只留分工表、问题分类、三档路由、执行六步、独立性下限、领域选择器、交付前清单；原来的「开发原则」「标准流程细节」「双塔细节」不复述宪法与 `delivery`。
- **外部引用条件化**：包里对 `git-workflow` / `kanon` / `agent-browser` 的引用改成「部署了就用，否则按项目约定」；`orchestration` / `combined-fleet` / `collective-intel` 的引用清零。

## 验收

| 判据                   | 证据                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| 随包技能能被列出与加载 | `tests/skills.test.mjs`：`listSkills()` 找到 `dev-sop`，`provider.get()` 返回去掉 frontmatter 的正文 |
| 路由 ≤ 8 KiB           | 测试断言 `Buffer.byteLength(body) < 8192`（当前 8,175 B）                                            |
| 领域包随行             | 测试断言 `implement/common.md`、`verify/debugging.md`、`verify/evidence.md` 存在                     |
| 坏目录不会半列出       | 测试：无 frontmatter 的目录被跳过，`SKILL.md` 缺失返回 `undefined`                                   |
| 套件与门禁             | 459 项测试全过；`node tools/check-repo.mjs` 6 道门；`fmt:check` 干净                                 |
| 不依赖 nolanho-harness | 技能文件全部在 `packages/kagari/presets/kagari/skills/` 内，插件用 `import.meta.url` 解析路径        |

## 部署顺序（重要）

`nolanho-harness` 里 `dev-sop` 的 dsh 部署**暂时保留**：随包版本要等这次合并 + 重启才生效，提前撤掉会出现「dsh 没有 dev-sop」的空窗。

**排名顺序决定了必须撤掉旧部署**：宿主 `skill-filesystem` 的 rank 是 project-dsh 100 / project-agents 200 / custom 300 / **user-dsh 400** / user-agents 500 / **bundled 600**。`~/.dsh/skills/dev-sop`（user-dsh）排在随包副本（bundled）之前，所以只要 harness 还在部署它，合并重启后拿到的仍是旧版 18 KB 文件。合并后的完整收尾是：

1. 合并本 PR；
2. 所有者重启 `dsh-web`；
3. 把 harness 的 `dev-sop` 改成 `runtimes: ["codex"]`，`workbench.py sync --target dsh`；
4. 新会话里确认 `dev-sop` 来自 `packages/kagari/presets/kagari/skills/dev-sop/`（不是 `~/.dsh/skills` 的软链）。

第 3、4 步归我，但要等第 1、2 步完成后才能做，否则会出现空窗或仍被软链遮蔽。

## 非目标

- 不把 `delivery` / `git-workflow` 搬进包（它们依赖所有者环境的角色与账号事实，等下一轮）。
- 不改 `dev-sop` 的方法论内容（`implement/*` 与 `verify/*` 除引用条件化与格式化外逐字保留）。
