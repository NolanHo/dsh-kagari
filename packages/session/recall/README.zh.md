# dsh-session-recall

DeepSeek Harness Web 客户端插件：为每个会话增加第三个视图 **分析**（`recall`），
与 **对话**（`chat`）、**轨迹**（`trajectory`）并列；同时在宿主侧提供一个只读召回工具
`session_recall`，让 agent 用同一份投影检索历史会话。

## 展示内容

- **用户直连消息**：包括 steering 输入。`ask_user_question` 的回答会渲染成可读的
  问答文本，而不是原始答案批次 JSON。
- **助手文本**：按 Markdown 渲染。某个步骤还在流式生成时，先以「生成中」的助手记录
  显示增量文本；该步 `assistant/message` 落盘后以落盘文本为准。
- **模型交付的文件**：来自 `present` 工具的 `deliverables/presented` 事件，
  每个路径附带可选描述。
- **附件计数**：带图片或文件的用户消息会显示「附件 ×n」一行；纯附件消息不会被丢弃。
- **打开即载入近期历史**：进入视图时发起**一次**历史跳转（内部连续翻页、完成后
  一次性发布），回溯到覆盖 20 组 user+assistant 交换（或到日志头）；「再加载 20 轮」
  按钮同样只发一次跳转。读者不会看到逐页长出来的过程。
- **右侧回合轨道**：每个已载入回合一条刻度，当前可见回合高亮，点击跳转；与对话页签
  的轨道同一套规格。
- **关键字搜索**：视图顶部一个输入框，在当前会话已载入的投影里匹配 user/assistant 文本
  （工具输出不参与），命中列表点一条滚到该轮。

## 不展示什么

- 工具调用与工具结果（含工具输出）。
- 思维链 / reasoning 块。
- 注入的上下文（`AGENTS.md`、skill 内容、cron 通知、工作目录变更、goal 续轮等）。
- 压缩 / surface 替换副本（compaction copies）。

该视图只读：不写入会话、不新增 host 服务/路由/存储。会话 composer 由 Conversation
外壳常驻渲染，因此可以在「分析」tab 下直接继续对话。

## 版式

视图沿用对话页签的说话人区分方式，扫读「分析」和扫读「对话」是同一套视觉：

- **用户**记录是右对齐气泡：底色 `--dsw-specific-bubble`、圆角
  `--dsw-radius-xl`、内边距 10px/16px，宽度不超过列宽的 70%（本行宽度的
  82%）；说话人标签在气泡上方，同样右对齐。
- **助手**记录是整宽的 Markdown 正文，没有自己的边框或面板。
- **交付文件**保留自己的虚线卡片：对话页签没有对应的行，这张卡片是本视图
  唯一新增的形状。

回合之间用一个小号三级文字 `Turn N` 与一条细线分隔——它是扫读的锚点，不是压过
内容的标题。

轨道在 `--dsh-conversation-viewport-height` 减去 `--dsh-composer-height` 的视口带里
居中，不会跨过输入框。

列宽走外壳发布的共享宽度轴 `--dsh-chat-content-width`（与对话页签同一个 clamp），
气泡宽度也由它推导，因此两个视图在任何窗口下共用一列。气泡正文使用外壳的字号偏好
`--dsh-content-font-size` / `--dsh-content-font-delta`，行盒与对话气泡一致
（22px + 同一增量）；助手 Markdown 走对话页签同一个 `MarkdownText` 原语，所以
标题、正文、代码块、表格、脚注在两个视图里表现一致。滚动由外壳负责，视图自己不再
套一层滚动容器。

## 召回工具

宿主侧注册一个只读工具 `session_recall`（host 半边不再是空桩），给 agent 用同一份投影检索历史会话。两种调用形态：

| 形态 | 参数                                                                                                      | 返回                                                                                     |
| ---- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 检索 | `query`（必填）、`scope`（`all` / `workspace` / `session`）、`cwd`、`session`、`limit`（默认 5，上限 10） | 轮级片段：`sessionId`、`seq`、`speaker`、时间、`cwd`、片段文本（≤800 字符），总输出 ≤8KB |
| 展开 | `session` + `seq`（来自片段）                                                                             | 该 seq 所在的轮次投影（user 与 assistant 正文，必要时含交付文件）                        |

语义要点：

- 语料 = 索引里的 `user/message` 与 `assistant/message`，且只取 `surface = current`
  （compaction 副本不算），所以工具输出与 reasoning 在查询期就被排除了。
  注入上下文同样是 `current` 的 `user/message`，查询期挡不住：它在返回前被投影校验挡掉
  （命中必须落在该轮的可见记录里），统计在 `unprojectable` 里。
- 只返回 `surface = current` 的命中（provider 没报 surface 的命中直接丢弃），所以 compaction 之前的
  旧副本不会被当成当前对话。返回前还会对每条候选做一次展开校验：只保留「该轮投影里确实有这个 seq」
  的片段，被挡掉的（典型是注入上下文）计入 `unprojectable` 并把 `truncated` 置真。
  展开时保留该轮**全部**助手记录（视图里只留最后一条），命中的步骤才能被核验。
- 检索本身是两步：`searchSessions` 排序出候选会话（每会话一条最强证据），再逐候选
  `searchEvents` 取事件级命中；`limit` 放大到要交付条数的 3 倍以抵消过滤损失。
- 展开用有界回读（锚点前 35、后 14 条原始事件；被更小的 `readWindowMax` 拒绝时重试 10/5）跑同一份投影，
  跨度写在返回里；超出 8KB 预算时先保住锚点记录，其余用 `omitted seq …` 列出。
- 工具不按 `cwd` 校验目标会话：这是本项目 owner 的单用户部署取舍，不是通用安全模型。
  给别人装之前必须先补回「目标会话 cwd 与调用方精确相等」的授权规则。

## 安装

```sh
dsh plugin --profile <profile> add link:<repo>/packages/session/recall
```

插件在 Web 启动时编入 boot graph；安装后需要重启该 profile 的 `dsh web` 进程
（运行中的部署只能由人类 owner 重启）。host 半边只是一个空的 cordis row，
全部功能在 client bundle 中。

## 开发与验证

```sh
cd <repo>
pnpm install --frozen-lockfile
pnpm --filter dsh-session-recall build     # lib/index.js（host 工具）+ lib/client.js（浏览器闭包）
pnpm --filter dsh-session-recall test
pnpm --filter dsh-session-recall typecheck

# 用一份真实会话日志跑端到端管道（默认跳过，需要本机日志）
RECALL_LIVE_LOG=~/.dsh/sessions-jsonl/<ws>/<session>/session.v4.jsonl.zstd \
  npx vitest run tests/live-pipeline.spec.ts
```

`pnpm build` 还会在 `lib/types/` 下产出 `.d.ts`。

## 实现说明

- 通过客户端 slot `conversation.view` 注册，`id: 'recall'`、`order: 20`，
  locale namespace 为 `recall`（`分析` / `Analysis`）。
- 数据来自已有的客户端 Session binding：
  `ctx.sessions.binding(sessionId).eventSource` 提供连续事件窗口；
  `session.loadOlder()` 每点一次「加载更早」加载一个更早的 user turn。
- `src/shared/projection.ts` 是纯函数：事件窗口 → 按 turn 分组的记录，单测不依赖 React；
  浏览器与宿主共用同一份规则与类型，客户端不再镜像一份。
- 宿主侧：`src/host/recall.ts` 是召回管道（两步检索 + 有界回读 + 投影），`src/host/tool.ts`
  是工具定义（手工构造 ToolDefinition，不依赖 `@deepseek-ai/dsh-tools`），`src/host/session-query.ts`
  是它消费的 `ctx.sessionQuery` 结构化切片。
- `src/client/styles.ts` 幂等注入一个 `<style id="dsh-session-recall-style">`，只使用 `--dsw-*` 设计 token。
- client bundle 的值引用只允许平台模块表（`react`、`react/jsx-runtime`、
  `@deepseek-ai/dsh-client-ui-primitives`）；其余模块一律 inline。构建期 purity gate
  会拒绝其它 `@deepseek-ai/*` 值引用。

DOM 测试钩子：根元素 `[data-recall-view]`，每条记录 `[data-recall-record]`
（`user` / `assistant` / `present`），流式助手记录额外带 `[data-recall-streaming]`，
交付文件行为 `[data-recall-file]`。

## 已知限制

- `/goal` 带附件时，宿主会注入一条用户消息，其文本固定为
  `Reference attachments for the goal objective.`（位于附件块之后）。本视图会把它
  当作普通用户记录显示，并显示对应的附件计数。
- 图片与文件附件只显示计数，不做预览。
- **跨会话的人类检索不在本插件的界面里**：浏览器的跨会话内容检索需要一条宿主 RPC，本版
  分析 tab 只搜当前会话已载入的部分；跨会话召回走 `session_recall`（给 agent）。
- **片段不带轮次号**：事件索引不暴露 turn，所以检索结果只给 `seq`；要轮次就展开
  （`session` + `seq`）。
- **片段与展开的助手记录口径不同**：视图每轮只留最后一条助手记录，工具展开时保留该轮全部助手
  步骤——前者是为了读，后者是为了核验命中。
- **内容索引是惰性构建的**：provider 配 `openAt: first-search`，所以一个全新索引的第一次
  内容检索要付一次冷建（每个会话日志一次冷读）。索引热之前，工具会在执行器的超时预算内失败；
  热了之后是毫秒级。

## 兼容性

- dsh `>=0.2.2-rc.5 <0.2.3`（`engines.dsh`），针对 `0.2.2-rc.5` 的 Web 部署验证。
- 构建需要 Node `>=20`。

## License

MIT
