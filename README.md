# dsh-kagari

Private pnpm workspace for the kagari scheduling preset and its companion
packages. The root is repository metadata only; every installable bundle and
capability package lives under `packages/`.

## Packages

| Package | Directory | Role |
| --- | --- | --- |
| `dsh-kagari` | [`packages/bundles/kagari`](packages/bundles/kagari/README.md) | The kagari (篝火) agent preset bundle. |
| `dsh-preset-eng` | [`packages/bundles/eng`](packages/bundles/eng/README.md) | The eng (工程模式) preset bundle. |
| `dsh-preset-research` | [`packages/bundles/research`](packages/bundles/research/README.md) | The research (研究模式) preset bundle. |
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

`pnpm test` fans out to every package test: kagari and eng use `node:test`,
AgentPort uses Vitest.

## Install into a profile

```sh
# install the workspace and build AgentPort's ignored lib/ entrypoint first
pnpm install
pnpm --filter dsh-agentport build

# external roles need AgentPort; internal-only profiles may skip it
dsh plugin --profile <profile> add 'link:<repo>/packages/subagent/agentport'
dsh plugin --profile <profile> add 'link:<repo>/packages/bundles/kagari'
```

For the eng and research presets, link `packages/bundles/eng` and
`packages/bundles/research`. Bundle names and load order stay unchanged.

The layout decision and acceptance criteria are in
[`docs/repo-layout.md`](docs/repo-layout.md). Repository working rules are in
[`AGENTS.md`](AGENTS.md); decisions and standards live under
[`.agents/`](.agents/README.md).
