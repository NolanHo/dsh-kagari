# 随包技能 · 工作记录

只追加，每条以 `YYYY-MM-DD HH:MM` 开头。

## 2026-11-19 09:10 开工：先建机制，再搬技能

- 分支 `bundle-skills`（从合并后的 `origin/main@396f6e0` 建）。第一次建 worktree 时把目录建在了上一个 worktree 里面，已 `git worktree remove` 并重建在仓库根下——嵌套的 worktree 虽然能用，但注册表会混。
- 技能服务接口在宿主 skill 包的 index.ts：`ctx.skills.registerProvider(control => provider)`，provider 是 `{ name, list(options), get(candidate, options) }`；candidate 需要 `rank` / `locator` / `source` / `provider` / `invocation` / `path` / `resourceBase`。参考实现是宿主的 skill-badge 实验包（自带正文的 bundled provider）。
- 决定自己写 provider 而不是复用 `skill-filesystem`：后者的 `bundledSkillDir` 是静态配置，没法指向包内路径；而 `import.meta.url` 能算出来，且不需要新增宿主依赖。

## 2026-11-19 09:40 插件与技能落位

- `packages/kagari/presets/kagari/plugins/skills/index.js`：扫描 `presets/kagari/skills/`，frontmatter 用 `yaml`（kagari 已有依赖）解析，rank 600，`source: bundled`，`resourceBase` 指向技能目录。
- 预设行 `kagari-skills` 紧跟 `skill-filesystem`；`tools/assembly-expect.json` 与 `tools/dsh-surface.json` 同步更新（surface 只新增 `skills` 一个服务）。
- `dev-sop` 搬进 `presets/kagari/skills/dev-sop/`：`SKILL.md` 重写成 6 KB 路由（分工表 / 问题分类 / 三档路由 / 执行六步 / 独立性下限 / 领域选择器 / 交付前清单），11 份领域包逐字保留，仅把 `git-workflow` / `kanon` / `agent-browser` 的引用改成「部署了就用，否则按项目约定」。

## 2026-11-19 10:05 验证与部署顺序

- `packages/kagari/tests/skills.test.mjs` 7 项：frontmatter 拆分、真实目录里找到 dev-sop、路由 < 8 KiB、领域包随行、provider 的 list/get 分离、坏目录跳过、缺 SKILL.md 返回 undefined。
- 全套 459 项测试、6 道 repo 门、`fmt:check` 全绿。
- **部署顺序**：harness 里的 `dev-sop` 暂时保留 dsh 部署——随包版本要等合并 + 重启才生效；提前撤会空窗。合并后单独一次把 `runtimes` 改成 `["codex"]` 并 sync。

## 2026-11-19 10:30 独立性证据：把部署软链拿掉，技能仍然加载

- 做法：把 `~/.dsh/skills/dev-sop`（指向 `nolanho-harness` 的软链）临时移走，用 `DSH_HOME=/tmp/no-such-home` 跑 `packages/kagari/tests/skills.test.mjs`，7 项照过；随后立刻把软链移回。
- 这说明随包 provider 只读 `packages/kagari/presets/kagari/skills/`，与 harness 的部署无关；技能正文、领域包、resourceBase 全部来自包内。
- 软链已恢复（`ls -l` 确认仍指向 harness），当前 dsh 的 `dev-sop` 没有空窗。
