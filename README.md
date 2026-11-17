# dsh-kagari

Private pnpm workspace for the kagari scheduling preset, AgentPort, and the
personal DSH extension packages. The root is repository metadata only; every
installable bundle and capability package lives under `packages/`.

## Packages

| Family            | Directory                                                              | Packages                                                                                          |
| ----------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| KAGARI bundle     | [`packages/bundles/kagari`](packages/bundles/kagari/README.md)         | `dsh-kagari`                                                                                      |
| Subagent provider | [`packages/subagent/agentport`](packages/subagent/agentport/README.md) | `dsh-agentport`                                                                                   |
| Search backends   | `packages/web-search/*`                                                | `dsh-web-search-academic`, `dsh-web-search-bocha`, `dsh-web-search-brave`, `dsh-web-search-zhihu` |
| Inbox             | `packages/hub/*`                                                       | `dsh-hub`, `dsh-hub-session`, `dsh-hub-github`                                                    |
| Lark              | `packages/lark/*`                                                      | `dsh-lark-channel`, `dsh-lark-reactor`, `dsh-lark-reporter`                                       |
| Memory            | `packages/memory/*`                                                    | `dsh-memory-hindsight`                                                                            |
| Session           | `packages/session/*`                                                   | `dsh-session-controller-archive`, `dsh-session-index`, `dsh-session-snooze`                       |
| Web UI            | `packages/web/*`                                                       | `dsh-chrome-tidy`, `dsh-deployment-skin`, `dsh-pwa-push`, `dsh-web-auth-bypass`                   |

Every package keeps its own README, license, tests, and `cordis.patch.yml`.
Package names and versions are unchanged.

## Build artifacts

TypeScript packages build to `lib/`, which is **not committed**. Before linking
a package into a DSH profile, build the workspace:

```sh
pnpm install
pnpm build
```

`lib/` is needed by `main`/`exports` and `dsh.client`; a link to an unbuilt
checkout will fail to load. The same applies after changing any package source
and before restarting DSH.

## Commands

```sh
pnpm install
pnpm test       # every package's test script
pnpm build      # every package's build script
pnpm typecheck  # every package's typecheck script
pnpm lint       # oxlint
pnpm fmt        # oxfmt
just check      # frozen install + peers + lint + test + build + typecheck
```

`pnpm test` fans out to every package test: kagari uses `node:test`, the
TypeScript packages use Vitest.

## Install into a profile

```sh
pnpm install
pnpm build

# external roles need AgentPort; internal-only profiles may skip it
dsh plugin --profile <profile> add 'link:<repo>/packages/subagent/agentport'
dsh plugin --profile <profile> add 'link:<repo>/packages/bundles/kagari'

# extension packages, for example:
dsh plugin --profile <profile> add 'link:<repo>/packages/web-search/brave'
```

Profile links point at this workspace; after changing package source, rebuild
before the restart.

The eng and research presets were retired on 2026-11-15 after their sessions
were migrated to `standard`; no bundle link is needed for them.

The layout decision and acceptance criteria are in
[`docs/repo-layout.md`](docs/repo-layout.md). Repository working rules are in
[`AGENTS.md`](AGENTS.md); decisions and standards live under
[`.agents/`](.agents/README.md).
