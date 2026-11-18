# dsh-web-personal

DSH Web 的个人表现层：黄昏蓝 palette、默认关闭动效，以及可显式挂载的前置代理认证旁路。

它替代 fork 里原先写死的三块代码：

- `packages/client/web/src/fork/deployment-theme.ts`（启动时打 `data-dsh-theme` 标记）
- `packages/client/web/src/fork/themes.css`（黄昏蓝 palette 与元素级规则）
- `packages/client/web/src/fork/reduce-motion.ts` 与 `base.css` 的 `data-reduce-motion` 块（默认关闭动效）

fork 里只剩通用的「插件可注入」能力，具体配色与动效策略由本插件提供。

## 它做什么

- **第一帧就是部署配色**：host 半在每个 index 页面的 `<head>` 注入一段 `<style>`，在 `<body>` 开头注入一段 classic script；脚本在任何 bundle 加载前给 `<html>` 打上 `data-dsh-theme="harbor"` 与 `data-reduce-motion`，样式表只认这两个标记，因此首帧就带配色、也不会播放入场动画。
- **theme 服务同步**：client 半注入 `theme`，激活时把同一张 palette 表通过 `ctx.theme.overrideTokens('web-personal', tokens)` 叠加到当前主题上（每个 token 的 `light`/`dark` 都是同一个黄昏蓝值），并在读者没有主动退出部署主题时把基础配色切到 `dark`。
- **默认关动效**：`data-reduce-motion` 只把动画压缩成一步完成（`animation-duration: 1ms !important; animation-iteration-count: 1 !important`），**不动** `transition-duration`——右侧栏的 panel 机制会把「所有 transition 都是 1ms」判定为不可用。
- **fork 的 boot patch 不再需要**：原先 `AppWebEntry` 构造函数里的 `applyReduceMotion(document.documentElement, location.search)` 与 `applyTheme(document.documentElement, location.search)` 由注入脚本在 bundle 加载前等价完成，两个标记的写入顺序也与 fork 保持一致（先动效、后配色）。

## 退出方式（per-browser，存在 localStorage）

| 想恢复上游默认   | 一次性 URL                               | 之后持久保存                              |
| ---------------- | ---------------------------------------- | ----------------------------------------- |
| 上游配色         | `?theme=default`（也接受 `0` / `false`） | `localStorage['dsh:theme'] = 'default'`   |
| 重新启用部署配色 | `?theme=harbor`                          | 清除 `dsh:theme`                          |
| 恢复动效         | `?reduce-motion=0`（也接受 `false`）     | `localStorage['dsh:reduce-motion'] = '0'` |
| 重新关闭动效     | `?reduce-motion=1`                       | 清除 `dsh:reduce-motion`                  |

URL 参数优先并会写回 localStorage。退出部署配色后，client 半**既不加 token 覆盖层、也不写 dark 偏好**，整页走上游渲染；动效退出只影响 CSS 标记。localStorage 被禁用（隐私模式等）时只丢失持久化，部署默认值照常生效。

## 注入结构

`apply(ctx)` 监听 `webserver/index-inject`，按顺序 push 两行：

1. `{ kind: 'style', text: deploymentStyle() }` —— 进入 `<head>`：
   - 标记门控的 token 块：`:root[data-dsh-theme="harbor"], :root[data-dsh-theme="harbor"] body { ... }`（0-2-1 特异性，压过上游 `body[data-ds-dark-theme]` 的 0-1-1），同时给出 `color: #eaf2ff`、`color-scheme: dark`、`background-color: #141a2e`；
   - 元素级规则（均以标记选择器开头）：聊天流/插件 markdown 面的 `h1`/`h2`、`h3`–`h6`、inline code、表头，`[id="root"]` 背景归零，移动端抽屉按钮的文字色；
   - 动效块：`:root[data-reduce-motion] *` 及其 `::before` / `::after`。
2. `{ kind: 'script', placement: 'body', text: deploymentBootScript() }` —— 紧跟 `<body>` 之后执行：读取 `?theme=` / `?reduce-motion=` 与 localStorage，给 `<html>` 写/删 `data-dsh-theme`、`data-reduce-motion`。脚本**不读 cookie、不读用户内容、不读任何服务端状态**；解析逻辑就是 client 半 import 的同一个 `resolveDeploymentChoices`，host 半用 `Function.prototype.toString()` 内联进脚本，两边不会漂移。

## Token 清单（93 个，全部同时写入 CSS 与 overrideTokens）

- 表面：`--dsw-alias-bg-base/layer-1/layer-2/layer-3/overlay/module-platform/multi-select/skeleton`
- 边框：`--dsw-alias-border-l1`–`l4`
- 品牌与静态：`--dsw-alias-brand-primary`、`-invert`、`-new-colorprimary-new-color`、`--dsw-alias-brand-text`、`--dsw-static-deepseek-450`（抬到 `#8fbaff`）
- 按钮：`--dsw-alias-button-*`（contrast/elevated/floating/ghost/info/primary/tool-bar）
- 交互态：`--dsw-alias-interactive-bg-*`
- 文本：`--dsw-alias-label-*`
- 状态：`--dsw-alias-state-business/error/success/warn-*`
- 滚动条/浮层：`--dsw-alias-scrollbar-*`、`--dsw-alias-toast-bg`、`--dsw-alias-tooltip-bg`
- 组件：`--dsw-specific-*`（bubble/input/login/menu/selector/sidebar/tip）
- Markdown：`--dsw-alias-link`、`--dsw-alias-markdown-*`
- 语法高亮：`--shiki-foreground/background/token-*`

palette 值只维护在 `src/palette.ts` 的 `DEPLOYMENT_PALETTE` 一处；样式表由它渲染，`DEPLOYMENT_TOKENS` 也由它派生。

## 依赖的 DSH 能力

- host：`webserver/index-inject` 事件（`@deepseek-ai/dsh-host-webserver`）；
- client：`theme` 服务（`@deepseek-ai/dsh-client-ui-theme`，`overrideTokens` / `setTheme`），`dsh.client.inject` 声明该包边，client fiber 也会等待 `theme` 服务可用。

不需要 fork 补丁：两半都只使用上游已发布的扩展点。

## 安装

```sh
dsh plugin --profile web add link:/path/to/packages/web/personal
```

profile bundle 变化后重启 dsh；之后只改 client 半刷新页面即可。卸载插件即恢复上游配色与动效。

## 认证旁路子路径

`dsh-web-personal/auth-bypass` 是独立的 host-only 子路径，**不会被包的 bundle patch 自动挂载**。仅在监听器绑定 loopback、前置代理已经认证每个请求时，显式加入 profile patch：

```yaml
- insert:
    - id: web-auth-bypass
      name: "dsh-web-personal/auth-bypass"
```

它注入 `connection`，把 401 认证拒绝转给已有的 owner browser peer；Host/Origin fence 仍然先执行。没有前置认证边界时不要启用它。

## 开发

```sh
pnpm install && pnpm test && pnpm typecheck && pnpm build
```

- 纯 TypeScript，无 React、无 CSS import（CSS 是 host 半的字符串）；
- client bundle 的纯度门禁拒绝任何 `@deepseek-ai/*` **值**导入（`ThemeTokenOverrides` 是 type-only，编译期擦除）；
- `tests/deployment-theme.spec.ts` / `tests/reduce-motion.spec.ts` / `tests/palette.spec.ts` 由 fork 的 `deployment-theme.client.spec.ts` / `reduce-motion.client.spec.ts` / `deployment-palette.client.spec.ts` 改写，覆盖默认值、URL 覆盖、localStorage 持久化、被禁用的 storage、根标记与 markdown 对比度；
- `lib/` 随包提交。
