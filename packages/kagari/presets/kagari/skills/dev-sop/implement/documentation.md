# 文档领域细则

文档变更（README、API 文档、CHANGELOG、guides/tutorials）必须与代码状态一致，命令可复现，声明有证据。

通用开发原则见 `common.md`。本文件只留文档域特异规则。

## 强制规则

**文码同变。** 代码改了行为，文档必须同步；文档描述的能力必须在代码中存在。变更在同一个连贯变更单元内完成（见宪法 `一个连贯变更`）。

## README

答四个问题，无臆测：

- **what**：项目是什么、解决什么问题
- **run**：怎么跑——命令必须可复制即工作，不依赖作者本地未声明状态
- **test**：怎么测——命令同上
- **where**：东西在哪——入口、目录结构、关键文件路径

命令优先从 manifest/脚本取（`package.json` scripts、Makefile、`uv run` task），不手写臆造。见宪法 `可复现性`。

## API 文档

生成与手写各归其位：

- **reference 从 spec 生成**：类型签名、参数、返回值、错误码——从 OpenAPI/类型定义/docstring 自动生成，不手抄；spec 变则 reference 重生
- **手写 guides / tutorials / rationale**：怎么用、为什么这么设计、端到端示例——这些 spec 生成不了，必须手写并随行为变更同步

不把 reference 当 rationale 写，也不把 rationale 当 reference 抄。

## CHANGELOG

面向用户可见变更，不是 commit 流水账：

- 一条变更对应一个连贯变更，不混合无关条目
- 采 `Added` / `Changed` / `Fixed` 桶分类，格式对齐 Keep a Changelog
- 内部重构、依赖升级等用户不可见的变更不进 CHANGELOG（归 commit）

## 通用纪律

- **不重复代码已有事实**：代码自明的（函数名、参数类型）不抄进文档；文档只加代码读不出来的东西（why、约束、示例）
- **doc 声明须证据**：文档声称的行为/性能/兼容性必须有代码或测试支撑，不臆测（见宪法 `证据先行`）
- **示例可复现**：README/教程里的命令和代码片段复制即能跑，不靠未声明的本地状态（见宪法 `可复现性`）
- **ADR 交叉引**：架构决策记录见 `architecture.md` 的 ADR 节制规则与格式；文档域不重复，只引用
- **TDD 不适用**：文档不是生产行为，不要求 Red-Green（见 `tdd.md` 适用范围、`common.md` TDD 指针）；但文档声明仍须有代码或测试支撑
