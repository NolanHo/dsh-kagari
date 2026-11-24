# 渐进式发现的宿主内实现

状态：实现完成，待合并（2026-11-23）。两轴独立审查已过，findings 见 worklog。

## 目标

`skill-search` 现在住在所有者自己的 `nolanho-harness` 仓库：技能文件在那里，`INDEX.md` 由它的 `render-index.py` 从 `config/runtimes.json` 生成，表头给的是仓库相对路径。按需加载因此绑死在一个私人仓库上——换机器、换部署、仓库里改一行清单，索引和真实技能面就会对不上。

本次把这条链路搬进 kagari：技能随包分发，索引在运行时现读，不再有任何生成文件。

**本分支交付的是替代实现，不是依赖的最终移除**：harness 侧的删除按「部署顺序」在合并 + 重启之后完成。在那之前说「依赖已移除」不成立，只能说「kagari 已自带独立实现，旧副本仍在遮蔽它」。

## 交付物

| 内容     | 位置                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------ |
| 索引工具 | `presets/kagari/plugins/skill-index/index.js`（`inject: ["skills","tools","workingDirectory"]`） |
| 预设行   | `presets/kagari/agent.cordis.yml` 的 `skill-index`（紧跟 `tool-skill`）                          |
| 随包技能 | `presets/kagari/skills/skill-search/SKILL.md`（改为调 `skill_index`）                            |
| 路由     | `plugins/constitution/index.js` 末行改成「目录里没有匹配 / 专门领域 / 不知道用哪个」             |
| 测试     | `packages/kagari/tests/skill-index.test.mjs`                                                     |
| 文档     | `packages/kagari/README.md` 的「渐进式发现（按需技能）」                                         |

## 设计要点

- **索引是运行时事实，不该是生成文件**：`ctx.skills.snapshot()` 已经给出每个技能的 `name` / `description` / `path` / `invocation`；工具每次调用现读，天然跟着部署、层级与 cwd 变，没有可漂移的副本。
- **不 import `defineTool`**：preset 插件 import `@deepseek-ai/dsh-tools` 会在宿主已运行的那份实例旁再装一份工具系统。`tools.register()` 在运行时校验 `name`、`description`、JSON-Schema 参数与 `output.render`，所以直接按它接受的形状写普通对象。
- **两种状态，一个入口**：`resident` 走原有 `skill` 工具；`on-demand` 只有 `read path`（首版行为；后续单元 `.specs/skill-index-projection/` 补了 `resourceBase` 回退）。工具只列举、不加载——`disable-model-invocation` 是目录开关不是权限，绕过它的加载入口不该存在。
- **不点名技能**：工具描述与技能正文都不列举具体技能，名单只来自注册表。

## 可写范围

只动 `packages/kagari`（插件、预设行、随包技能、测试、README、宪法一行）与 `tools/`（工具面与组合两处门禁基线，新增工具必然要动），外加 `.specs/skill-index-tool/` 记录。另有 `.specs/job-budget/worklog.md` 的一行格式化——它在 `HEAD` 上就未格式化、让 `fmt:check` 恒红，与本次功能无关，PR 里已披露。不碰 `packages/agentport`、`packages/shellout`、宿主源码、`nolanho-harness`。

## 否决的方案

- **继续在 harness 生成 `INDEX.md`**：漂移源不变，新下载者仍然拿不到索引。
- **技能正文用 shell 枚举**：等于用 `grep` 重建宿主的发现逻辑，只覆盖文件系统 provider，项目级与 bundled 技能会漏。
- **让工具直接加载 on-demand 技能**：那会让 `disable-model-invocation` 失去含义；宿主刻意把「列举」与「加载」分开，这里保持分开。

## 验收

| 判据             | 证据                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------- |
| 工具契约正确     | 测试断言 `name` / `description` / `parameters` / `output.render` / output schema 的形状     |
| 两种状态与路径   | 测试：on-demand 带 `path` 且排在前，resident 无 `path`                                      |
| 不可达技能不外露 | 测试：`modelInvocable` 与 `userInvocable` 双 false 的条目被丢弃                             |
| 描述有界         | 测试：240 上限、以 `...` 结尾、换行折叠                                                     |
| 列举文本可执行   | 测试：含 `read: <path>`、resident 段说明用 `skill` 工具、无 path 时明确说明                 |
| 发现不完整要披露 | 测试：`complete: false` → listing 带警告                                                    |
| 作用域正确       | 测试：有 agent 时传 `cwd` / `scope` / `signal`，无 agent 时只传 `signal`                    |
| 随包技能可达     | 测试：`listSkills()` 找到 `skill-search`，描述与正文都提 `skill_index`                      |
| 套件与门禁       | `just check`（frozen install / peers / lint / fmt / test / build / repo gates / typecheck） |

## 部署顺序（重要）

和 `dev-sop` 搬包时一样：**先合并 + 重启，再从 harness 撤旧**。

1. 合并本 PR；
2. 所有者重启 `dsh-web`（新工具与新技能在组合期生效）；
3. 新会话确认 `skill_index` 在工具列表里、`skill-search` 来自随包副本；
4. 之后再在 `nolanho-harness` 删除 `skills/skill-search/`、manifest 条目、`render_skill_search_index`，并撤掉 `rules/dsh/AGENTS.md` 里引用 `INDEX.md` 的那段。

第 3、4 步要等前两步；提前撤会出现「提示词说去读 INDEX，但 INDEX 已经没了」的空窗。

## 限制与披露

- **随包技能不吃 `disable-model-invocation`**：`kagari-skills` provider 把两项调用开关都固定为 `true`，所以这个字段只对文件系统 provider 的技能生效。本次不扩这个 provider（见非目标），README 已写明该限制。
- **可见性是 preset revision 层**：`mountPreset` 每个 revision 只 `createScope` 一次，agent 的 scope 挂在 generation 之下，子 agent 加入父的同一 revision（`/root/dsh-web/app/packages/preset/agent-preset-registry/src/index.ts:118-137,282,311-331`）——反证是「每个 agent 各挂载一次」会当场撞同名重复注册（`/root/dsh-web/app/packages/core/tools/src/index.ts:68-70`）。`ToolsService.view()` 合并 global + 整条 scope 链（同文件 `:199-227`），所以同 preset 的所有 agent 与子会话都可见，各按自己的 scope/cwd 取列表（宿主 `core/tools/tests/scoped.spec.ts:216-232` 演示同形结构）。未做子会话实测。
- **没有 agent 上下文时抛错**：本部署的 provider 都挂在 preset 层，无 scope 的读会一条都找不到，返回「0 个技能」就是把错误答成空集。`execute` 直接抛错（`ToolContextUnavailableError` 同义，不 import 该类以免引第二份工具系统）。
- **索引不投影 `whenToUse` / `provider` / `resourceBase`**：首版如此，已由后续单元 `.specs/skill-index-projection/` 补上。

## 非目标

- 不给 `kagari-skills` provider 加 `disable-model-invocation` 解析（随包技能目前恒为常驻）。
- 不改宿主的 `skill` 工具与技能注册表。
