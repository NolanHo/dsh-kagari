# dsh-hub-github

跟踪 GitHub issue / PR 上需要人接的活动——人类回复、issue 关闭、PR 合并或关闭——并投递进 [`dsh-hub`](../host/README.md)。另给 agent 一个 `hub_watch` 工具，把正在等待的上游线程登记进收件箱。

## 它做什么

- **轮询**：对一份小型 watch 注册表按 `pollSeconds` 轮询 GitHub API；只读，从不写 GitHub。
- **过滤**：只通知人类的活动，bot 不响；`orgDenylist` 里的组织直接拒绝；只支持公开仓库。
- **投递**：命中的活动变成 hub 条目，`kind` 区分回复与终态，`link.url` 指回线程。
- **工具**：`hub_watch(action, repo, number, note?)`，`add` / `remove` / `list`。

## 安装

```sh
cd packages/hub/github && pnpm build
dsh plugin --profile web add link:/root/code/dsh-kagari/packages/hub/github
```

需要同一 profile 已装配 `dsh-hub`。装完重启 dsh。

## 配置

写在 profile 的 `cordis.patch.yml` 的 `hub-github` 行下，全部可选：

| 字段          | 默认                              | 含义                   |
| ------------- | --------------------------------- | ---------------------- |
| `token`       | `$GITHUB_TOKEN` → `gh auth token` | 公开仓库读权限即可     |
| `pollSeconds` | `300`                             | 轮询间隔               |
| `orgDenylist` | `["MindLab-Research"]`            | 永不通知的组织         |
| `botDenylist` | 内置列表                          | 额外忽略的 bot login   |
| `stateDir`    | `$DSH_HOME/hub-github`            | watch 注册表与轮询状态 |

## 边界

- 只读 GitHub API；不评论、不改状态。
- 只接受公开仓库；私有仓库与 denylist 组织在 `add` 时即被拒绝。
- 条目的未读状态仍由 hub 持有，本插件只负责生产。
