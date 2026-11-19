# implement/ 共性开发规则

非宪法重复——开发宪法已上移到全局 `AGENTS.md` 的「工作宪法」节（对所有任务常驻，先于此文件生效）。本文件是各 domain 共享的**通用开发操作规则**，宪法的操作投影只留 how 不重复原则。

## Git

- 一个可独立验证的功能 = 一个 commit；commit message 写 **why**（不只 what）；Conventional Commits（`feat:`/`fix:`/`refactor:` 等）仅在仓库没有显式约定且历史也无法推断时使用，完整优先级与 upstream 模板见 `git-workflow` 的 `repo-profile.md`（该技能未部署时按仓库现有约定）
- 宪法"一个连贯变更"的 git 操作投影——不在此重复原则

## 工作区

- 开发前先看 git 状态；不在主分支/主工作区攒改动；用 worktree/隔离工作区避免主工作区冲突
- 细节见 `git-workflow` 的 `worktree.md`（创建/平台工具/清理）；未部署时用 `git worktree`；宪法"权限边界"的原则不在此重复

## 日志

- 分级语义：`debug`=诊断细节、`info`=业务进度、`warn`=可恢复异常/降级、`error`=需介入故障
- 结构化 key-value（非拼接字符串）；关联 trace/请求 id
- 绝不藏 bug——见下"代码质量·禁静默失败"

## 项目结构

- colocation：同领域/同变更放同位置（局部性，利于检索）
- 深度平衡：不宜过深（导航难）也不宜全扁平（同目录堆太多丢局部性）
- 同领域同位置，跨领域分层

## 代码质量

- 参数过多 -> 用结构体/parameter object；返回值过多 -> 对象/拆函数
- **禁空占位实现**：用语言提供的不实现标记（Python `raise NotImplementedError`、Rust `unimplemented!`/`todo!`、Go `panic("unimplemented")`）——占位会绕过测试伪装完成
- **禁静默失败**：要么报用户（取决于产品语义 fail-fast vs 降级），要么记日志；绝不藏 bug。后台不可静默——不告知用户必告知系统（日志）
- **禁静默默认**：合理经验值（如连接池数）可默认；不合理假定（如 vLLM GPU 数）须 config/脚本指示 -> 可复现性宪法
- 小函数 + 单一职责 + 清晰命名；fail fast；DRY 带 caveat（宁可重复勿错误抽象——错误抽象比重复更贵）

## 工具操作

- **edit 前重读**：文件被后台任务、rebase 或其他 agent 改过后，内存中的内容已过期。edit 失败（`Could not find the exact text`）时先 `read` 刷新再重试，不要靠记忆猜 oldText。同一文件的多处邻近改动合并到一次 edit 调用，避免重叠 edit。oldText 要足够长以保证唯一匹配——重复出现的代码块（minified、generated、boilerplate）会匹配多处，报 non-unique；确认改动确实有变化再 edit，no-op（oldText==newText）会被拒绝。
- **heredoc 定界符**：用 `<<'EOF'` 或带唯一后缀的 `<<'PYEOF'`/`<<'JSEOF'`，不用 `<<PY`/`<<JS`——定界符出现在 body 内会导致 heredoc 提前结束。
- **git worktree 冲突**：`git worktree add` 报 `already checked out at` 时，先 `git worktree list` 确认占用，用 `git worktree remove` 清理 stale worktree，不要直接 `--force`。
- **不 edit 产物文件**：minified/compiled dist 文件（`dist/*.js`、`*.d.ts`、打包产物）里 oldText 会匹配多处。改源码再 build，不直接 edit 产物。
- **worktree clone 后 bootstrap**：新 clone 的 worktree 没有 `.venv` 也没有 `node_modules`，共享文件（`AGENTS.md`、`tsconfig.json`）也不在 worktree 内。clone 后先跑 install（`uv venv && uv pip install` / `pnpm install`），共享文件用主 checkout 的绝对路径读，不要假设环境就绪。
- **inline bash for 循环**：`VAR=val for p in ...; do` 单行写法会语法错误。`for` 前用 `;` 或换行，`do` 前必须有 `;` 或换行。复杂循环写到 `/tmp` 脚本文件再 `bash /tmp/x.sh`，不用 inline `-c`。
- **git name flag 互斥**：`git diff --name-only --name-status` 会报 mutually exclusive。每次只用一个 name flag：`--name-only` 或 `--name-status` 或 `--check`，不组合。
