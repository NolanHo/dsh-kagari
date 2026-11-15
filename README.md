# dsh-kagari

Private pnpm workspace for the kagari scheduling preset and its companion
packages. The root is repository metadata only; every installable bundle and
capability package lives under `packages/`.

## Packages

| Package         | Directory                                                              | Role                                                |
| --------------- | ---------------------------------------------------------------------- | --------------------------------------------------- |
| `dsh-kagari`    | [`packages/bundles/kagari`](packages/bundles/kagari/README.md)         | The kagari (篝火) agent preset bundle.              |
| `dsh-agentport` | [`packages/subagent/agentport`](packages/subagent/agentport/README.md) | External-provider implementation for DSH subagents. |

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

`pnpm test` fans out to every package test: kagari uses `node:test`, AgentPort
uses Vitest.

## Install into a profile

```sh
# install the workspace and build AgentPort's ignored lib/ entrypoint first
pnpm install
pnpm --filter dsh-agentport build

# external roles need AgentPort; internal-only profiles may skip it
dsh plugin --profile <profile> add 'link:<repo>/packages/subagent/agentport'
dsh plugin --profile <profile> add 'link:<repo>/packages/bundles/kagari'
```

The eng and research presets were retired on 2026-11-15 after their sessions
were migrated to `standard`; no bundle link is needed for them.

The layout decision and acceptance criteria are in
[`docs/repo-layout.md`](docs/repo-layout.md). Repository working rules are in
[`AGENTS.md`](AGENTS.md); decisions and standards live under
[`.agents/`](.agents/README.md).
