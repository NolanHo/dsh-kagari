# 角色树随包：DSH 不再需要兄弟 harness 才能起会话

## 目标

把 9 个角色里依赖外部文件的 8 份正文搬进 `packages/kagari/presets/kagari/roles/`，`agent.cordis.yml` 的 `rolesRoot` 指回 preset 自己的目录。做完之后：**一个没有 `nolanho-harness` 的 checkout 也能起会话、能加载全部 9 个角色。**

## 为什么现在做

- 这是 DSH 对 `nolanho-harness` 唯一「缺了就起不来」的依赖：`loadRoles` 在 `spawn` 插件 apply 时读文件，读不到就抛错，整份 preset 挂不上，新会话 `agent-preset/invalid`。
- 体积很小：`subagents/` 全部文件 27.2 KiB，运行时实际只读 PERSONA 正文（约 14 KiB）。
- 所有者已明确 `kagari` 会维护好分叉（2026-11-23），分叉成本可接受。

## 交付物

| #   | 内容                                                                                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `presets/kagari/roles/<role>/PERSONA.md` × 7（researcher / scout / tdd-tester / implementer / reviewer / code-quality-reviewer / lark），正文取自 harness 同名文件的 **body**（剥掉 YAML frontmatter） |
| 2   | `presets/kagari/roles/roundtable/PERSONA.md`，正文取自 harness `skills/collective-intel/SKILL.md` 的 body                                                                                              |
| 3   | `presets/kagari/roles/README.md`：来源 commit、逐文件 sha256、为什么剥 frontmatter、谁维护                                                                                                             |
| 4   | `agent.cordis.yml`：`rolesRoot: roles`；8 个 `source` 改成 `<role>`（目录源，`roles.js` 读其中的 `PERSONA.md`）；`consult` 仍是 inline，不动                                                           |
| 5   | 测试：shipped registry 测试去掉 skip 与 `findSibling` 依赖；新增「bundle 自带每个角色的正文」与「绑定正文不出现兄弟仓库名」两条                                                                        |
| 6   | e2e：`setup-isolated.sh` 不再解析 harness 路径、不再设 `KAGARI_ROLES_ROOT`；`tests/e2e/README.md` 同步                                                                                                 |
| 7   | 文档：`packages/kagari/README.md`（邻居表、依赖方向、许可）、`SPEC.md` R5、`NOTICE`、`docs/mechanisms/subagents.md` 里「frontmatter 的 models/dsh_models 属于别的 runtime」那段                        |

## 验收规则（机器可判）

| 编号 | 判据                                | 怎么验                                                                                                                                  |
| ---- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| A1   | 没有兄弟 checkout 也能加载 9 个角色 | 把 `packages/kagari` 拷到只有自己 `node_modules` 的临时树，跑 `node --test tests/preset.test.mjs`：通过且 **0 skip**                    |
| A2   | 包内不再出现兄弟仓库名              | `rg -n 'nolanho-harness' packages/kagari` 只允许出现在拒绝它的断言里（skill/角色可移植性测试），`agent.cordis.yml` 与 roles 正文 0 命中 |
| A3   | **渲染结果**与来源一致              | `loadRoles` 渲染出的 prompt 与 harness 同名文件剥 frontmatter 后 trim 相等（8/8）；README 记录的是**文件**的 sha256 与字节数            |
| A4   | 角色面行为不变                      | `roles.size === 9`；`reviewer` / `consult` 的 channel 与描述断言、`KAGARI_ROLES_ROOT` 两条优先级测试全部保留并通过                      |
| A5   | 闸门全绿                            | `just check`、`node tools/check-repo.mjs`、`pnpm fmt:check`、`pnpm lint`                                                                |
| A6   | e2e 不再需要 harness                | `setup-isolated.sh` 里 roles 路径指向包内目录，不存在时 `die` 的信息改为包内路径                                                        |

## 可写范围

- `packages/kagari/presets/kagari/roles/**`（新建）
- `packages/kagari/presets/kagari/agent.cordis.yml`
- `packages/kagari/tests/preset.test.mjs`
- `packages/kagari/tests/e2e/setup-isolated.sh`、`packages/kagari/tests/e2e/README.md`
- `packages/kagari/README.md`、`packages/kagari/SPEC.md`、`NOTICE`、`docs/mechanisms/subagents.md`
- `.specs/bundled-roles/`

不动：`nolanho-harness` 任何文件、其他插件、宪法与纪律正文、生产进程。

## 关键决定

- **剥掉 frontmatter**：`roles.js` 本来就会剥，留着只会让 harness 专用的 `models:` / `dsh_models:` / `tools:` 字段看起来像 kagari 的配置。逐文件 sha256 与来源 commit 写进 `roles/README.md`，可复查。
- **目录源而非文件源**：`source: researcher` 比 `source: researcher/PERSONA.md` 更能保住「角色载体」的形状，未来加同级文件不必改组件。
- **`KAGARI_ROLES_ROOT` 语义不变**：仍压过相对默认值（fork 仍可用）。因此 e2e 必须**停止**设置它，否则测试会继续读兄弟仓库，把这次解耦悄悄抵消。
- **角色正文可以带本机路径**：`lark` 的 `/root/.dsh/lark-agent`、`researcher` 提到 `/root/docs` 属于部署事实，与宪法那种「不得出现本机路径」的要求不同；不套用同一条闸门。
- **正文必须躲开仓库格式化器**：`PERSONA.md` 是模型输入，不是文档。把 `**/presets/kagari/roles/**/PERSONA.md` 加进 `.oxfmtrc.json` 的 `ignorePatterns`，否则 `oxfmt` 会插空行、重排表格，静默改写提示词（第一版就被它改了 6 份，见 worklog）。

## 被否决的方案

- **继续从兄弟 diff 自动同步**：需要跨仓脚本与 CI，而且每次 harness 改动都会变成 kagari 的隐式构建步骤。否决。
- **把 9 个角色全改成 `consult` 那样的 inline prompt**：`agent.cordis.yml` 会涨到难以审阅，且 persona 是多段长文。否决。
- **只搬 PERSONA 不搬 roundtable**：`roundtable` 的 `source` 仍指向兄弟仓库，A2 通不过，依赖也没断干净。否决。

## 失败时怎么退回

单个 squash 提交；`git revert` 回到「rolesRoot 指兄弟仓库」的旧状态。不涉及数据与部署。
