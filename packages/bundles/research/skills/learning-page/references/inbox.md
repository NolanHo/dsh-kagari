# Inbox

User feedback and observations to consider for future skill iterations. Promote items to SKILL.md rules when they recur or become clear patterns.

## Active

- [2026-08-04] 用户设计定稿：课件是知识图的节点而非封闭主线；旁路知识要“尽可能多收集 + 每个都讲清”，不能折叠摘要藏缺口。处理机制：小且紧耦合 → inline 全写；大或可复用 → 独立 prereq 页节点（option B，图累积不复制）。递归 base case = 读者知识 floor，默认“本科生课程标准”（高数/线代/概率/离散/数据结构/算法/操作系统/编译/机网 + ML 基础）；floor 以下声明 prereq 不重推，floor 之上拿不准就写（保守=都写，过错解释=读者滚屏，欠解释=逻辑缺口，不对称偏向写），floor 只随交互单向上调、永不下调。crossLinks 升级为有向 prereq 边（`kind: "prereq"` + `gap`），可指向未写节点（stub）。生成物落盘成节点 → decay 三步降级链（个人页 → 外部 → JIT 生成并落盘）。runtime agent + profile 存储是独立基础设施，不在静态页面 skill 内。→ **Promoted** to SKILL.md 新增 *Tangent Knowledge: a Graph, Not a Mainline* 章节 + Content Principles “Build a knowledge graph, not a mainline” + Research Workflow “A jump” 条款 + dsl.md crossLinks prereq 边。

- [2026-06-20] "一点都不直观，没有直观的 insight；有大面积的文字信息流；复杂概念没有图" → led to Visual Before Text rule + 3 new SVG diagrams. **Promoted** to SKILL.md.
- [2026-06-20] Equation 3 公式渲染全是换行，完全没法看 → `\quad` causes line breaks in narrow containers. **Promoted** to SKILL.md TeX pitfalls.
- [2026-06-20] 1.1 节 `\#` 报错 "macro parameter character #" → `\#` invalid in MathJax math mode. **Promoted** to SKILL.md TeX pitfalls.
- [2026-06-20] 公式 bug 漏修：只修了 FormulaCard 里的，没修 derivationSteps 数据源里的 → **lesson: grep all `tex=` occurrences, not just FormulaCard**. Consider adding to verification checklist.
- [2026-06-20] 强关联知识应该联系一下（比如 mLoRA）→ **Promoted** to SKILL.md "Link related knowledge" rule.
- [2026-06-21] CodeLens 代码块没有高亮，而且左右布局导致代码超出范围 → **Promoted** to SKILL.md Layout Rules + CodeLens CSS 改上下 + 加轻量语法高亮。
- [2026-06-21] "HTML 展示应该偏好上下排版，除非它明确有左右的意义" → **Promoted** to SKILL.md Layout Rules: "Top-to-bottom by default" 原则。
- [2026-06-26] 用户要求增强 HTML 找资料与筛选能力：①使用所有 research skill，不只 web-search；②多查关联知识，建立知识体系而非知识点，触类旁通；③讲清前因后果、研究脉络、逻辑递进，跳跃说明资料没找全 → **Promoted** to SKILL.md: 新增 "Research Workflow" 章节（以叙事逻辑为核心：故事脊柱 + 跳跃=研究缺口 + 多源工具服务叙事）、升级 "Link related knowledge" 为知识体系原则、新增 "Logical progression" 原则、Verification 增加 3 条叙事完整性检查项。**修订**：初版偏格式（技能表+checklist），用户指出"格式不是重点，逻辑和叙事性才是重点"→ 重写为叙事驱动 prose，去表格、去组件名、去 checklist 语气。
- [2026-08-01] qwen3-arch: MoE-only props（E/T/M）在 dense checkpoint 下是 undefined，直接写 `{props.E}`/`${props.E}` 会在 prose 和 tex 里渲染空值/undefined → 用静态值或 ctx 的格式化回退（Ef/Tf/Mf = "—"）。
- [2026-08-01] qwen3-arch: JSX 字符串 prop（title={"..."}）内误用 ASCII 双引号导致 acorn parse 失败、整页 MDX 加载失败；模板字符串 prop（prompt={`...`}）内引号合法。改完 MDX 先用 `@mdx-js/mdx evaluate()` 本地编译验证，再开浏览器（console 有缓存，可能读到旧日志误判）。
