# 快速开始

本文指导如何在本地构建 `dsh-kagari` workspace、安装到 DeepSeek Harness（DSH）profile、配置预装科学计算运行时与可选部署覆盖，并验证一切就绪。

## 1. 环境前提

- **Node.js**：`^22.19.0 || >=24.0.0`
- **pnpm**：workspace 包管理器（见根目录 `package.json` 的 `packageManager`）
- **DeepSeek Harness（DSH）**：`>=0.2.2-rc.5 <0.2.3`
- **Rust toolchain**（可选，仅在编译 `packages/shellout/runner-rs` 本地/远端守护进程时需要）

## 2. 安装与构建

所有 TypeScript 包的 `lib/` 均不入库；将包 link 进 DSH profile 之前必须先完成构建：

```sh
pnpm install --frozen-lockfile
pnpm build
```

如需验证整个仓库的测试与静态门禁：

```sh
pnpm test
pnpm typecheck
pnpm check:repo
```

## 3. 链接到 DSH Profile

将 KAGARI 整合包 link 到目标 profile（例如 `web` 或 `headless`）：

```sh
# 安装 KAGARI 整合包（已内置 dsh-agentport、核心预设、工作区扩展与社区插件）
dsh plugin --profile <profile> add 'link:<repo>/packages/kagari'
```

`dsh-kagari` 通过 `packages/kagari/package.json` 的 `dsh.bundle.patch` 按顺序挂载了 `packages/kagari/patches/agentport.cordis.patch.yml`、`packages/kagari/cordis.patch.yml`、`packages/kagari/patches/workspace.cordis.patch.yml` 与 `packages/kagari/patches/community.cordis.patch.yml`，已经完整包含 `dsh-agentport`（排在 `kagari` 之前）以及全部核心、工作区与社区依赖：

- **不要**在安装 `packages/kagari` 的同时再次运行 `dsh plugin --profile <profile> add 'link:<repo>/packages/agentport'`，否则会重复插入 `- id: agentport` 行导致装配冲突。
- 仅当你**不安装** `dsh-kagari`、只想独立使用跨 Harness 子代理适配层时，才单独执行 `dsh plugin --profile <profile> add 'link:<repo>/packages/agentport'`。

### 可选能力包：`packages/shellout/host` 与 `packages/session/optimize`

`packages/shellout/host`（`dsh-shellout`）与 `packages/session/optimize`（`dsh-session-optimize`）是**按需启用的能力包，不是 `dsh.bundle`**（它们不提供自动挂载的 bundle patch）。如需在 profile 中启用，先将包加入目标 profile 的依赖，再在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 中显式声明：

```sh
cd ~/.dsh/profiles/<profile>
pnpm add 'link:<repo>/packages/shellout/host'
pnpm add 'link:<repo>/packages/session/optimize'
```

在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 中按需加入对应插件行（完整参数见 [`packages/shellout/examples/host-profile.cordis.patch.yml`](../packages/shellout/examples/host-profile.cordis.patch.yml) 与 [`packages/session/optimize/README.md`](../packages/session/optimize/README.md)）：

```yaml
# 可选：启用 dsh-shellout 托管执行面
- insert:
    - id: shellout
      name: "dsh-shellout"
      config:
        socketPath: /srv/dsh/shellout/control.sock

# 可选：启用 dsh-session-optimize 窗口化冷历史与索引加速
- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-index
      name: "dsh-session-optimize/persistence"
      config:
        root: $DSH_HOME/sessions-jsonl
        indexPath: $DSH_HOME/session-index.sqlite
        corpusRoot: $DSH_HOME/sessions-jsonl
    - id: session-query-sqlite
      name: "dsh-session-optimize/query"
      config:
        path: $DSH_HOME/session-query.sqlite
        openAt: first-search
        includeSubagents: false
    - id: session-history-fast
      name: "dsh-session-optimize/history"
      config:
        cacheRoot: $DSH_HOME/storages/session_projcache/sessions
        activation: on-prompt
```

**补充依赖说明**：通过 `link:` 指向本地工作副本时，若目标 profile 的 `node_modules` 未自动解析 `dsh-better-goal`，可在 profile 目录手动安装一次（**不要用 `dsh plugin add`**，以免重复插入无配置行覆盖 kagari 的固定轮次策略）：

```sh
cd ~/.dsh/profiles/<profile>
pnpm add dsh-better-goal@0.4.5
```

## 4. 安装预装 Python / Node 科学计算运行时（推荐）

`kagari-bash` 支持直接执行 `language: "python" | "node"` + `code` 内联脚本，按以下优先级自动探测解释器：

1. 部署配置 `bash.interpreters.{python,node}`
2. 环境变量 `KAGARI_PYTHON_BIN` / `KAGARI_NODE_BIN`
3. 预装运行时 `$DSH_HOME/runtime/{python,node}`
4. 系统 PATH 中的 `python3` / `node`

运行跨平台 Node 脚本安装并验证科学计算、中英文绘图与常见文档解析环境（`packages/kagari/scripts/setup-runtime.sh` 保留为薄 POSIX 包装脚本；可先加 `--dry-run` 预览安装清单）：

```sh
node packages/kagari/scripts/setup-runtime.mjs --verify
```

依赖清单定义在 [`packages/kagari/runtime-packages.json`](../packages/kagari/runtime-packages.json)。

## 5. 可选：部署侧路由与参数覆盖

仓库内置的 `packages/kagari/presets/kagari/agent.cordis.yml` 保持完全可移植：不含私有网关、本机路径或固定模型；未配置默认模型时，`subagent` 自动继承父会话当前激活的 provider/model。

如需在自己的 profile 中配置默认模型路由、多模型审查配对、角色默认工作目录或自定义解释器，在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 中追加 `- id: kagari` 覆盖段即可（无需改动本仓库文件）：

```yaml
- id: kagari
  config:
    persona:
      appendPrefix: "Model dispatch: default reviewer/consult to a second strong provider."
    spawn:
      defaultProvider: my-gateway
      defaultModel: group/fast
      modelRoutes:
        group/strong:
          provider: my-gateway-alt
          reasoningEffort: high
      roles:
        researcher:
          cwd: /srv/code
    bash:
      interpreters:
        python: /opt/venv/bin/python
```

如需将 kagari 设为默认预设，在 profile 配置中设置 `agent-preset-registry.selectedDefault: kagari`，或在 Web UI 预设选择器中切换为「篝火模式」。

## 6. Headless 与可选插件行（Optional rows）

为保证既有 `dsh-web` 部署开箱即用，`packages/kagari/patches/workspace.cordis.patch.yml` 默认挂载了一组 Web 界面增强、通知与记忆插件行。在 Headless、CLI 或极简 profile 中，可以在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 中用 `disabled: true` 按需关闭任意可选行：

```yaml
- id: web-personal
  disabled: true
- id: chrome-tidy
  disabled: true
- id: pwa-push
  disabled: true
- id: hub
  disabled: true
- id: mnemon-bundle
  disabled: true
# 若保留 mnemon-bundle 但本机未运行 kagari-memory HTTP 服务，也可仅关闭该行：
- id: kagari-memory
  disabled: true
```

**覆盖 `kagari-memory` 端点**：`packages/kagari/patches/workspace.cordis.patch.yml` 通过 `process.env.KAGARI_MEMORY_ENDPOINT || 'http://127.0.0.1:39090'` 读取服务地址。你既可以在启动 DSH 宿主进程前设置环境变量：

```sh
export KAGARI_MEMORY_ENDPOINT="http://127.0.0.1:39090"
```

也可以在 profile 的 `cordis.patch.yml` 中直接覆盖 `- id: kagari-memory` 的 `config.endpoint`。

## 7. 重启并验证

任何代码构建或 profile 配置变更后，必须重启对应 profile 的 DSH 进程（仅刷新浏览器页面不会加载新代码）。重启后检查：

1. 使用 `dsh --profile <profile> --dump-config` 确认 `kagari` preset、`kagari-watchdog` 与 `dsh-better-goal` 装配无报错；
2. 若装有 `dsh-shellout`，确认本地 runner socket 就绪且 `bash({ language: "python", code: "import numpy; print(numpy.__version__)" })` 命中预装运行时；
3. 在会话中确认模型工具面包含统一 `bash`、`job_output` / `job_spawn` / `job_input` / `job_list` / `job_kill` / `job_bypass`，以及 `subagent` / `wait_agent` / `list_agents` / `send_message` / `interrupt_agent`。

## 延伸阅读

- [架构总览](architecture.md)
- [执行与 job](mechanisms/execution-and-jobs.md)
- [Subagent 与三阶段监护](mechanisms/subagents.md)
- [协作与开发流程](mechanisms/collaboration.md)
- [kagari 包说明](../packages/kagari/README.md)
