# dsh-session-snooze

在会话行右侧的 **⋯ 菜单**里加一组「延后」动作：`延后 1 小时 / 8 小时 / 1 天 / 3 天 / 延后自定义…`，把不想现在处理的会话按下；延后中的会话，菜单里会多一条「取消延后（剩余 …）」。

## 它做什么（v2）

- 入口只有一处：会话行 `⋯` 菜单（内置的置顶 / 重命名 / 分叉 / 归档之后），本插件注册五行自己成组的菜单行；
- 四个预设档位：`1 小时 / 8 小时 / 1 天 / 3 天`，点一下即写入记录；
- 「延后自定义…」打开一个小弹窗：输入正整数 + 选择单位（小时 / 天），回车或「确定」提交；只接受纯数字（不接受符号、小数点、指数），上限 876000 小时 / 36500 天（一个世纪），非法或超限时「确定」禁用；
- 该会话已有延后记录、且记录仍然有效时，菜单末尾多一条 `取消延后（剩余 3 小时）`；已到期则显示 `取消延后（已到期）`；
- 会话在延后期间出现**新的人类输入**时，记录自动失效（会话又活了）；此时不再显示取消行。

## 不做什么（v2 明确不做）

- **没有任何主动提醒**：没有铃铛、没有徽章、没有到期通知；到期后不会自己亮起来，只有再打开该会话的 `⋯` 菜单才能看到「已到期」并重新处理；
- 不改 DSH 源码本身：只依赖上游自带的槽位（见下），不硬编码本插件；
- 不做服务端持久化：记录在浏览器 `localStorage`（键 `dsh-session-snooze:v1`）；
- 不显示会话行内的标记，也不改原生绿点。

## 依赖的上游扩展位

入口是 `@deepseek-ai/dsh-client-ui-workspace` 客户端声明并占用的列表槽位
`sidebar.workspaces.session.menu.item`（`kind: 'list'`、`scope: 'root'`，owner 为 `{ sessionId, displayTitle }`）：
内置的置顶（order 100）/ 重命名（200）/ 分叉（300）/ 归档（400）就是这个槽位的普通条目，本插件按 `order`
把自己的一组行排在 500–550，排序落在内置动作之后。每行渲染一个 `role="menuitem"` 按钮
（ui-primitives 的 `MenuItemButton`，与内置行同一套宿主样式），点击后先经槽位注入的 `useMenuOpenState`
收起菜单，再执行动作。声明不存在时 `ctx.slots.inject` 只是等待、不报错；声明折叠时贡献随之移除。

取消行按**渲染时**判定可见性：它从注册项自己的 `hooks` 舱位（本插件的记录实例与 `ctx.sessions.list`）
读取当前记录与会话 `updatedAt`，记录不再有效就直接 `return null`——该行连同它的分组细线一起消失。

## 安装

```sh
# 需要自带该槽位的构建：dsh-v0.1.7-rc.1 及以上（更早的 fork 构建没有这个槽位）
dsh plugin --profile web add link:/path/to/packages/session-snooze
```

组合（`dsh.profile.bundles`）变化后需要重启 dsh；之后只改 client 半时刷新页面即可。

## 设计要点

- 纯客户端插件：host 半是空 `apply`，只为让 client-modules 扫描到 `dsh.client` 声明；
- 浏览器 bundle 只 require React 家族 + `@deepseek-ai/dsh-client-ui-primitives`（菜单行与弹窗用的 `MenuItemButton` / `Modal` / `Input` / `Button`，baseline 平台模块）；构建期纯度门禁会拒绝任何其它 `@deepseek-ai/` 值导入；
- 服务切片按结构声明（dsh-rewind 的写法）集中在 `services.ts`，一个切片只写本插件真正读到的成员；
- 业务规则全是纯函数：`records.ts`（档位、deadline、剩余时间、stale 判定）与 `menu.ts`（行表与顺序、动作文案、取消行是否适用、自定义时长解析），由单测覆盖；
- 存储引擎在 `store.ts`：读改写提交（多标签不互丢）、写盘失败不丢内存记录、不复活他人已删记录；
- 行文案按**渲染时**取字典，因此「剩余 …」和语言切换总是当前值。

## 已知限制

- 记录在浏览器 `localStorage`：换浏览器或清 storage 会丢；多标签写入合并但不实时同步；
- v1 的「到期重新亮起」提醒已按需求移除；若之后想要行内标记/提醒，需要在宿主 UI 里再加一块行渲染补丁；
- 语言切换后菜单文案在下一次渲染时跟随；
- 客户端产物 require 的 `MenuItemButton` 从 `@deepseek-ai/dsh-client-ui-primitives@0.1.7-rc.1` 起才有；在更早的构建上槽位本身也不存在，因此菜单行不渲染（不会报错），但也没有任何入口；
- 菜单行的可见性由注册项的 `hooks` 驱动，没有针对组件的单测：组件只做 `cancelApplies` 的分支，规则本身由纯函数测试覆盖。

## 开发

```sh
pnpm install && pnpm test && pnpm typecheck && pnpm build
```

契约与验收记录见仓库 `docs/plans/2026-09-22-session-snooze-v2.md`（v1 的旧契约保留在同目录，已被取代）。
