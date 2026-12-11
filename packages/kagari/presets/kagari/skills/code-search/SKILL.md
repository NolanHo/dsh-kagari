---
name: code-search
description: "本地代码与文件检索、AST 结构导航（优先 `code_structure`）、符号引用追踪、Git 历史检索及 `ast-grep` 只读语法匹配规范。先定检索目标再选工具，避免文本近似误判结构归属。"
---

# Code Search

本地检索与结构化定位规范。搜索范围、忽略目录与编辑工具优先级遵循宪法，本技能不重复。

## 工具选型

- **AST 符号导航与结构检查（首选）**：内置 `code_structure({ action: "outline", path })` 看单文件真实 AST 父子嵌套树或目录导出符号 Repo Map；只读 AST 语法/节点类型检索用 `code_structure({ action: "search", pattern | node_kind, language, path })`。
- **字符串/注释/配置键/日志**：内置 `grep`（或 `rg`）。
- **路径/文件名定位**：内置 `glob`（或 `rg --files -g`、`fd`）。
- **跨文件精确符号引用**：LSP `findReferences`。
- **自定义语法形状检索（可选回退）**：`ast-grep` CLI（`code_structure` 覆盖不到的自定义语法形状检索或只读改写预览；落盘修改一律走 `edit` / `apply_patch`）。
- **Git 跟踪文件与历史**：`git grep`；`git log -S <text>`（增减次数）、`git log -G <regex>`（diff 匹配）。

## 三条硬规则

1. **结构归属靠 AST 父子关系**：优先用 `code_structure({ action: "outline" })` 或解析器遍历 AST 父子关系；`grep -B1` 会误中 docstring 伪类，行号区间包含会误判嵌套类/局部函数，`documentSymbol` 可能扁平，均不可替代 AST 父子遍历。
2. **空结果复核后才能宣告不存在**：单次 0 命中只说明当前查询未中；须换模式、换工具或直读目标文件复核。
3. **引用位置不等于改动安全**：`findReferences` 仅覆盖 LSP 可解析引用，行为影响以类型检查、测试与 diff 为准。注意当前 stdio LSP 仅接受查询源文件位于 session workspace 内（`outside the workspace` 是边界限制，非无引用）。

## 检索流程与工具差异

1. **先定边界**：限定到具体 repo / package；先 `glob` / `rg --files` 列文件，再 `rg -c` / `rg -l` 看命中规模。
2. **常用收窄**：`-t <lang>`、`-g '!<glob>'`、`-F`（字面量）、`-w`（整词）、`-S`（smart case）；命中后读上下文或整文件。
3. **默认忽略差异**：`rg` / `fd` 遵守 `.gitignore` 并跳过隐藏文件，而内置 `glob` 默认包含隐藏与未忽略文件，切勿混推。搜依赖源码时显式限定目录（如 `rg -uu <pat> node_modules/<pkg>`）。

```bash
rg -n -t py '^\s*(async\s+)?def foo\b' src     # 文本近似（会命中字符串伪定义）
ast-grep run -k function_definition -l py src  # 按 AST 节点类型匹配
ast-grep run -p 'foo($$$ARGS)' -l ts src       # 语法形状匹配（泛型/可选链不匹配）
git log -S 'oldName' --oneline -- src          # 出现次数变化的提交
```

## `ast-grep` 踩坑与只读定位

- **命令名**：Linux 上 `/usr/bin/sg` 可能是切组命令，直接用 `ast-grep`。
- **模式加尾巴易静默漏匹配**：如 `def $N($$$A): $$$B` 会漏掉带返回注解 `-> $R:` 的 Python 定义。先用短模式或 `-k <node_kind>` 验证命中数，再逐步收紧。
- **元变量**：`$NAME` 匹配单节点，`$$$ARGS` 匹配零或多个节点，同名变量要求结构相等，`_` 前缀不捕获；显式传 `-l <lang>`。
- **只读定位 + 编辑工具改写**：
  1. 只读搜确认命中数与文件：`ast-grep run -p '<pat>' -l <lang> <dir>`（可加 `-r '<repl>'` 仅预览改写草稿，不落盘；严禁使用 `-U` 绕过编辑工具直接改写源码）。
  2. 读取目标文件后，统一通过 `edit` 或 `apply_patch` 落地修改，并核查 `git diff` 与测试。
- **无命中排查**：核对是否误跑 `/usr/bin/sg` → `-l` → `.gitignore`/路径 → 缩短模式或 `--debug-query` → `rg` 确认文本存在 → 需类型/符号解析时换 LSP。

## 报告事实

汇报精确观察（如命中文件数与处数）；不把语法形状匹配说成“全部引用”，空结果写明复核方法与范围。
