# 工单视图的隔离复现

证据：`orders-view.png`，由本目录的 `index.html` 在 headless Chromium 里渲染得到，加载的是仓库里的 `packages/kagari/src/client/index.tsx` 本体（不是副本）。

复现步骤：

```sh
google-chrome --headless=new --disable-gpu --no-sandbox --window-size=900,420 \
  --virtual-time-budget=4000 --screenshot=/tmp/orders-view.png \
  "file://$PWD/index.html"
```

`index.html` 提供最小的 `window.__ModuleLoader__` 与 React 垫片，喂给客户端插件一段合成的会话事件流（一次带内联订单的 `spawn`、它的结果、一条 `order_comment`、一次 `order_list` 快照），然后调用插件注册的 `conversation.view`，渲染出订单行。

它证明的是：**打包进浏览器的客户端插件会注册「工单」视图，并能把订单、状态、验收、verdict 和评论渲染成 DOM**。它不证明运行中的 dsh 实例里页签的位置与观感——那需要合并后由所有者重启，属于本 spec 划定的授权边界。

渲染出的内容与 `orders-view.png` 一致：`工单` 标题、`W-1 已阻塞 风险: normal`、目标、`verdict: APPROVED_WITH_NOTES`、一条验收、`[question]` / `[answer]` 两条评论。
