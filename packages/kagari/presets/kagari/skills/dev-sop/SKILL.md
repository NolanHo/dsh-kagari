---
name: dev-sop
description: "MUST activate before any software development task. The development SOP for the code itself: problem classification, the three routes, execution discipline, the independence floor, and the per-domain packs under implement/ and verify/. The always-on principles and hard gates live in the prompt's constitution section, not here; how to dispatch, split, or review work lives in the delivery skill when the runtime deploys it. Not for explanation, research, translation, or any task that changes no software."
---

# Dev SOP

代码怎么写、怎么验，本技能只回答这一件事。它不重复宪法，也不当派发手册。

## 先看分工

| 要回答的问题                               | 去哪儿看                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| 原则、硬 Gate、语言、证据分级、编辑与产物  | 常驻层（提示词的宪法段，以及全局 `AGENTS.md`）——本技能不重复           |
| 怎么派、派给谁、写集怎么切、怎么观测与回收 | 部署了 `delivery` 就用它；没部署时，本技能 §4 的独立性下限就是唯一要求 |
| git、分支、PR、仓库分级、暴露检查          | 部署了 `git-workflow` 就用它；没部署时按项目自己的约定                 |
| 一次代码变更怎么算做完                     | 本技能                                                                 |

跨技能引用一律按「部署了才适用」处理：缺哪个技能就按项目约定做，并在交付里说明，不当阻塞。

## 1 问题分类

选路之前先分类，一次可以命中多个领域：

| 现象                         | 先读                                                       |
| ---------------------------- | ---------------------------------------------------------- |
| 根因未知、行为与预期不符     | `verify/debugging.md`                                      |
| 视觉 / 交互 / 浏览器行为     | `implement/frontend.md`                                    |
| API 契约、业务逻辑、数据形状 | `implement/backend.md`                                     |
| 部署、CI、环境、基础设施     | `implement/infrastructure.md`                              |
| 包管理器、lockfile、工具链   | `implement/dependencies.md`                                |
| 模块边界、公开接口、抽象     | `implement/architecture.md`                                |
| 先写测试再实现               | `implement/tdd.md`                                         |
| 代码注释或文档               | `implement/code-comments.md`、`implement/documentation.md` |
| 需要证据计划或昂贵的实验     | `verify/evidence.md`                                       |

任何实现开始前都先读 `implement/common.md`：它是共性操作规则（工作区、日志、结构、代码质量），不是宪法。

## 2 三档路由

| 路由          | 什么时候                                                                                      | 怎么做                             |
| ------------- | --------------------------------------------------------------------------------------------- | ---------------------------------- |
| **直接**      | 目标与方法都清楚，一个连贯可逆变更，不需要持久记录，**且单文件 <20 行、无测试影响、无需审查** | 自己改完、自己跑最窄验证、披露自检 |
| **设计-执行** | 有未解决的关键决策，或需要一份可审的 spec                                                     | 先写 spec 再执行                   |
| **完整**      | 明确要求；或需要多单元、跨会话、可交接的状态                                                  | spec + 分阶段 + 独立审查           |

修饰符：`full` / `全套` 把完整路由设为下限，不得降级；`light` / `轻量` 只影响边界任务的路由倾向，不放松任何 gate。

**设计-执行与完整路由的 spec 至少写四件事**——目标与验收（每条带验证方式）、可写范围、被否决的方案、失败时怎么退回。部署了 `delivery` 时用它的 `spec` 篇，没部署就用这条清单，不要另立格式。

## 3 执行纪律

每个实际动代码的人都走这六步，无论他是主 agent 还是被派来的执行者：

1. 读清楚要改的那一面，以及它的测试；
2. 在授权的工作区里做完一个连贯变更（不夹带无关改动）；
3. 跑最窄的直接验证（一个测试、一个命令、一次渲染）；
4. 看实际 diff，修正自己发现的问题；
5. 按变更面扩展检查（受影响的调用方、集成点、生成的产物）；
6. 报告改了什么行为、跑了什么验证、还剩什么缺口。

## 4 独立性下限

| 阶段       | 必须独立？           | 载体                                                   |
| ---------- | -------------------- | ------------------------------------------------------ |
| 研究与侦察 | 是                   | 独立会话（`researcher` / `scout`，或运行时的同类角色） |
| 测试先行   | 是（TDD 路由）       | 独立会话写测试，再实现到绿                             |
| 实现       | 否                   | 自己，或被派来的执行者                                 |
| 验收审查   | 是（非「直接」路由） | 全新的只读会话，两个轴                                 |

- **作者不自审**：自己跑一遍检查不算独立审查。
- **能力不足就披露**：跑不了两轴 → 写「单塔」；两轴只能同模型 → 写「单模型双塔」；连独立会话都没有 → 写「非独立自检」，不得冒称 gate 通过。
- **模型按运行时配置选**：本技能不钉死模型名；跨 provider 取第二票是为了去相关，拿不到就如实说明。
- **gate 在交付前**，不在提交后补。

## 5 领域选择器

只读命中的领域；每个包是一份独立文件，按需加载：

| 领域     | 文件                          | 一句话规则                                        |
| -------- | ----------------------------- | ------------------------------------------------- |
| 前端     | `implement/frontend.md`       | UI 变更必须在浏览器里验证，不能只读代码           |
| 后端     | `implement/backend.md`        | 验证请求/响应契约、错误路径与向后兼容             |
| 基础设施 | `implement/infrastructure.md` | 在目标环境验证，并确认回滚路径                    |
| 调试     | `verify/debugging.md`         | 没有根因就不做持久修复；一次只验一个假设          |
| TDD      | `implement/tdd.md`            | 先看测试失败，再写最小实现                        |
| 架构     | `implement/architecture.md`   | 边界变更要证明组装后的边界成立                    |
| 依赖     | `implement/dependencies.md`   | manifest 与 lockfile 一起改，不引入第二个包管理器 |
| 注释     | `implement/code-comments.md`  | 注释解释为什么，不复述代码                        |
| 文档     | `implement/documentation.md`  | 文码同变，示例可复现                              |
| 证据     | `verify/evidence.md`          | 昂贵的实验先写证据计划，只报告证据支持的内容      |

领域包由实际写代码的人读：自己实现就自己读；派出去时随派发材料一起给出。

## 6 交付前

- 变更行为说清楚（改了什么、为什么、影响面）；
- 验证来自本轮的实际运行，附命令与结果；
- 看不到的东西写成未验证，不写成结论；
- 审查按 §4 走过，或如实披露降级；
- 有值得留下的经验（踩坑、方法、环境事实）就沉淀到项目文档或记忆，不留在会话里。

## 不适用场景

纯解释、研究、翻译、只读排查，或任何不改软件及其交付状态的任务。这类工作转入实现时再回来加载本技能。
