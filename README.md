# dsh-kagari

Private pnpm workspace for the kagari scheduling preset, AgentPort, and the
personal DSH extension packages. The root is repository metadata only; every
installable bundle and capability package lives under `packages/`.

## Packages

| Family            | Directory                                            | Packages                                                                               |
| ----------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------- |
| KAGARI bundle     | [`packages/kagari`](packages/kagari/README.md)       | `dsh-kagari`                                                                           |
| Subagent provider | [`packages/agentport`](packages/agentport/README.md) | `dsh-agentport`                                                                        |
| Search backends   | `packages/web/search`                                | `dsh-web-search`                                                                       |
| Inbox             | `packages/hub/*`                                     | `dsh-hub`, `dsh-hub-github`                                                            |
| Session           | `packages/session/*`                                 | `dsh-session-optimize`, `dsh-session-snooze`                                           |
| Web UI            | `packages/web/*`                                     | `dsh-web-personal`, `dsh-chrome-tidy`, `dsh-pwa-push`                                  |
| Shellout runner   | `packages/shellout/*`                                | `dsh-shellout`, `dsh-shellout-protocol`, `dsh-shellout-runner`, `dsh-shellout-testapp` |

Every package keeps its own README, license, tests, and `cordis.patch.yml`.
The 2026-11-17 consolidation merged the hub session producer into the hub
package, the three search providers into `dsh-web-search`, and the personal web
layer into `dsh-web-personal`; the old package names are no longer installed.

## Architecture

The repository map and ownership boundaries are in
[`docs/architecture.md`](docs/architecture.md). Mechanism docs:

- [execution and jobs](docs/mechanisms/execution-and-jobs.md)
- [subagents](docs/mechanisms/subagents.md)
- [watchdog](docs/mechanisms/watchdog.md)
- [waiting and scheduling](docs/mechanisms/waiting-and-scheduling.md)
- [context and compaction](docs/mechanisms/context-and-compaction.md)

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
pnpm check:repo # host surface, versions, docs, imports, locale, assembly
just check      # frozen install + peers + repo checks + lint + test + build + typecheck
```

`pnpm test` fans out to every package test: kagari uses `node:test`, the
TypeScript packages use Vitest.

## Install into a profile

```sh
pnpm install
pnpm build

# external roles need AgentPort; internal-only profiles may skip it
dsh plugin --profile <profile> add 'link:<repo>/packages/agentport'
dsh plugin --profile <profile> add 'link:<repo>/packages/kagari'

# extension packages, for example:
dsh plugin --profile <profile> add 'link:<repo>/packages/web/search'
```

Profile links point at this workspace; after changing package source, rebuild
before the restart.

The eng and research presets were retired on 2026-11-15 after their sessions
were migrated to `standard`; no bundle link is needed for them.

The layout decision and acceptance criteria are in
[`docs/repo-layout.md`](docs/repo-layout.md). Repository working rules are in
[`AGENTS.md`](AGENTS.md); decisions and standards live under
[`.agents/`](.agents/README.md).
