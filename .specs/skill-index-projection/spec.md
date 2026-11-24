# 索引投影：whenToUse / provider / resourceBase

状态：实现中（2026-11-23）。上一单元：`.specs/skill-index-tool/`。

## 目标

首版 `skill_index` 只投影 `name` / `description` / `state` / `source`（+ `path`），把 `SkillSummary` 里另外三个字段丢了。本次补齐它们的投影，并顺手把「provider 没报 path」这条退化路径做成可执行提示：

- `whenToUse`：目录为省每轮成本刻意不带的路由提示，索引是唯一该展示它的地方；
- `provider`：说清正文由谁提供（`source` 只说来源桶），给非模型的消费方；
- `resourceBase`：provider 没给 `path` 时的读取目标——URL、目录，或「由 provider 托管」的说明。

## 交付物

| 内容        | 位置                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------- |
| 投影与渲染  | `presets/kagari/plugins/skill-index/index.js`（`indexEntries` / `entryLine` / `normalizeResourceBase` / `reachText`） |
| 输出 schema | 同上 `OUTPUT_SCHEMA`：新增 `provider`（必填）、`whenToUse`、`resourceBase`                                            |
| 测试        | `packages/kagari/tests/skill-index.test.mjs`（13 项）                                                                 |
| 门禁基线    | `tools/tool-surface-expect.json`（`--update` 重新生成）                                                               |
| 文档        | `packages/kagari/README.md` 的「渐进式发现」                                                                          |

## 渲染规则

- `whenToUse` 存在时追加一个 ` — when: <text>` 段，与描述同样归一化、同样 240 上限；
- on-demand 条目按「最具体的定位器」给读取方式：`path` → `read: <path>`；否则按 `resourceBase` 描述——`url` 是相对资源的基址（不是正文本身）、`directory` 是资源目录（可列出找正文）、`opaque` 说明由 provider 托管；都没有 → 明说打不开。`resourceBase` 按注册表定义只作基址，从不冒充正文位置；
- resident 条目不加读取段。

## 验收

| 判据              | 证据                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------- |
| 三个字段都投影    | 测试：`provider` / `whenToUse`（归一化后）/ `resourceBase` 逐字段断言                        |
| 退化路径可执行    | 测试：三种 `resourceBase.kind` 各一条 + 无 `resourceBase` 一条，且都不出现 `read: undefined` |
| 渲染带 when 段    | 测试：`when: <text>` 出现在列表行里                                                          |
| schema 与渲染一致 | 测试断言 `required` 含 `provider`、`resourceBase.kind` 的 enum                               |
| 门禁              | `just check`（含 tool-surface 基线重生成）                                                   |

## 非目标：office 四条收成一条

`office` + `office-docx` / `office-pptx` / `office-xlsx` 合计 385 字符（描述 199），是最显眼的一处重叠，但**本次不做**，因为上游没有开关：

- `dsh-skill-office` 的 Config 只有 `assetRoot` 与 `pythonEnvironment`（`/root/dsh-web/app/packages/skill/skill-office/README.md`），没有按技能过滤的字段；
- provider 对四条技能硬编码 `invocation: { modelInvocable: true, userInvocable: true }`（`src/index.ts:117-121`），不读 frontmatter 的 `disable-model-invocation`；
- 而 `office/SKILL.md:8` 明写「Load `office-docx`, `office-pptx`, or `office-xlsx`」——把三条从目录移走没问题，但必须仍能被 `skill` 工具加载，否则 router 指向死路。

也就是说：要么上游加一个 per-skill 调用策略（或读 frontmatter），要么在 kagari 里复制上游正文另起 provider（内容双份、升级即漂移）。两者都不是本单元的价值对得上成本的做法，留待上游提供开关。

## 风险

- 投影让每条多几个字段，列表变长（本部署当前 0 个技能设置 `whenToUse`，实际不增行）。
- `resourceBase` 只用于「没有 path」时，正常路径下不渲染，避免噪声。
