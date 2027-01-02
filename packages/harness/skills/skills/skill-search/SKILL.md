---
name: skill-search
description: '会话目录里没有匹配的技能，或任务是专门领域（云资源/集群、GPU kernel、benchmark、多机训练等）时加载：先用 `tool_search("skills")` 激活 `skill_index`，再调用 `skill_index` 拿到全集与读取路径，按返回的 path 读正文。不要替代核心入口（dev-sop/delivery/git-workflow 等）。'
---

# Skill Search — 渐进式发现

会话目录只列常驻技能。专门领域的技能按需加载，**刻意不进目录**：看不到不等于不存在。

1. 先调 `tool_search("skills")` 激活延迟工具 `skill_index`（已激活可跳过）。
2. 调 `skill_index`（无参数）。它从运行时注册表现读，返回本会话可见的全部技能，标明 `resident` 还是 `on-demand`。
3. `on-demand` 命中后直接 `read` 它给的 `path`；正文里的相对引用按该文件所在目录解析。
4. `resident` 已经在目录里，直接用 `skill` 工具加载，不必经这一步。
5. 没有匹配 → 回核心入口或直接做。

`skill` 工具会拒绝 `on-demand` 技能——那是目录开关，不是权限；读文件是模型侧的唯一入口。用户仍可用 `/name` 手势直接调用。
