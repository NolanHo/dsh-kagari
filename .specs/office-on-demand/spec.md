# Office 技能：一条目录行 + 三条按需

状态：实现中（2026-11-23）。前置：`.specs/skill-index-tool/`、`.specs/skill-index-projection/`。

## 目标

宿主自带的四条 office 技能（`office` router + `office-docx` / `office-pptx` / `office-xlsx`）在会话目录里占 385 字符常驻描述，是本机目录里最显眼的一处重叠。用户要保留 Office 能力，且不允许改宿主（`/root/dsh-web/app`）。本单元在不碰宿主的前提下把目录压到 1 行。

关键事实（宿主源码）：三个 office 工具由**技能激活**——`tool-office` 在 `skill` 工具成功加载任一激活名后把 agent 记进 `marked`（`packages/document/tool-office/src/index.ts:144-159`），`activationSkills` 默认含 `office`。所以只要 router 常驻可加载，三条格式技能就可以转成按需（读文件），不必经 `skill`。

## 交付物

| 内容          | 位置                                                                                   |
| ------------- | -------------------------------------------------------------------------------------- |
| 遮蔽 provider | `presets/kagari/plugins/office-skills/index.js`（`inject: ["skills"]`，配置 `assets`） |
| 预设行        | `presets/kagari/agent.cordis.yml` 的 `office-skills`（紧跟 `kagari-skills`）           |
| 测试          | `packages/kagari/tests/office-skills.test.mjs`（8 项）                                 |
| 门禁基线      | `tools/assembly-expect.json` 的 rows                                                   |
| 文档          | `packages/kagari/README.md` 的「Office：一条目录行 + 三条按需」                        |

## 设计

- **只遮蔽、不复制**：候选在 preset 层注册（近层赢），`name` 与宿主四条相同；三条格式技能的 `description` 与正文在 list/get 时从配置的资产目录读，这三条随宿主升级自动跟随；router 的描述与正文由本仓库拥有，宿主改 router 规则时需要跟。唯一由本仓库拥有的文本是 router 描述（115 字符）与 router 正文（生成，内含真实路径与宿主 router 的两条 PDF 边界）。
- **router 必须自己写**：宿主 router 正文写「Load `office-docx`」，而按需形态下 `skill` 会拒绝该名字，模型会卡住。kagari 的 router 改成「按格式读 `<assets>/<name>/SKILL.md`」，并保留一条指向宿主 router 正文的说明，同时标注其中「Load office-docx」不适用。
- **失败即放手**：资产目录缺失或 router 资产读不到时，provider 返回空列表——不遮蔽，宿主继续服务四条；单条格式资产缺失只丢那一条。
- **配置门控**：`assets` 为空即 `apply` 直接返回，不注册 provider。仓库里不出现任何机器绝对路径。

## 验收

| 判据              | 证据                                                                  |
| ----------------- | --------------------------------------------------------------------- |
| 目录降到 1 行     | 测试：`office` resident、三条 `modelInvocable: false` 且带真实 `path` |
| 描述不落到本仓库  | 测试：改写资产 frontmatter 后 list 结果随之变化                       |
| router 正文可执行 | 测试：正文含配置目录下的绝对路径，并标注宿主那句不适用                |
| 正文原样          | 测试：`get` 返回去掉 frontmatter 的原文，且不含 `---`                 |
| 资产缺失不遮蔽    | 测试：无 router 资产 → 空列表；缺一条格式 → 只剩三条                  |
| 未配置即 no-op    | 测试：`apply(ctx, {})` 与空白 `assets` 都不注册 provider              |
| 描述预算          | 测试：`DESCRIPTION` 短于宿主那行（186 字符）                          |
| 门禁              | `just check`（含 assembly 基线）                                      |

## 数字

| 项                 | 字符                                                    |
| ------------------ | ------------------------------------------------------- |
| 宿主四条描述合计   | 385（office 186 / docx 56 / pptx 66 / xlsx 77，UTF-16） |
| kagari router 描述 | 115                                                     |
| 净省               | 270，目录 22 行 → 19 行                                 |

## 部署顺序

1. 合并本 PR；
2. profile patch 加 `- id: office-skills` + `config: { assets: /root/dsh-web/app/packages/skill/skill-office/assets }`；
3. 重启 `dsh-web`，新会话确认目录只剩一行 `office`，且 `skill_index` 里三条格式技能为 `on-demand` 并带路径；
4. 实跑一次 Office 任务：加载 `office` → 三个工具出现 → 读格式正文 → 能用。

## 风险

- **router 正文归本仓库**：宿主若改「加载任一激活名」这套准入，或改 router 的规则，本仓库的 router 需跟着改；正文里给了宿主原文路径，便于对照。
- **资产路径是配置事实**：`assets` 指向宿主安装目录，换安装位置要在 profile 里改一行；路径错了不报错，只是 provider 不遮蔽（宿主四条照旧）。
- **语言**：router 描述与正文用中文，沿用本仓库既有技能的写法（`dev-sop`、`skill-search` 都是中文）；仓库的「prompt 文本用英文」规则列举的是宪法/纪律/plan 段与工具描述，技能内容不在此列，这里明示该读法。
- **「资产缺失即退回宿主四条」是推理，不是端到端实测**：`listOfficeSkills` 返回空列表已有测试，但「注册表随后让宿主候选胜出」依据的是同名候选才遮蔽的合并规则（`/root/dsh-web/app/packages/skill/skill/src/index.ts:551-567`），要等部署后开新会话才算验证。
- **两条描述仍在宿主手里**：`office-docx/pptx/xlsx` 的描述归上游，本仓库只读，因此它们的措辞变化会直接反映到 `skill_index`（这是想要的，但也就意味着目录文案不完全由本仓库决定）。

## 非目标

- 不改 `dsh-skill-office` 或 `dsh-tool-office`；不给它们提补丁（所有者要求不动宿主）。
- 不做通用「任意宿主技能按需化」机制：本单元只处理 office，通用机制需要宿主支持 per-skill 调用策略。
