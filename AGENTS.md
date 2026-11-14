# AGENTS.md

## Read first

- Package layout and acceptance: [`docs/repo-layout.md`](docs/repo-layout.md)
- Commands and tool versions: [`justfile`](justfile), [`mise.toml`](mise.toml)
- Repository index: [`README.md`](README.md)
- Record-tree layout: [`.agents/README.md`](.agents/README.md)

## Boundaries

- The root `package.json` is a private workspace; it is not a DSH bundle.
- `packages/bundles/*` are preset bundles; `packages/subagent/agentport` is a
  capability package. Do not make the root resolve as a package or bundle.
- Package names, preset ids, and bundle order are public contracts. Renaming a
  package or changing its bundle patch requires updating the production profile
  and the package README in the same change.
- Do not edit generated `lib/`, `node_modules/`, or worktree state.
- Do not restart the production `dsh-web` process or touch port 3080 without
  explicit owner authorization. Verification against production is read-only.

## One fact, one home

- A package's purpose and usage live in its `README.md`.
- Repository-wide layout and acceptance live in `docs/repo-layout.md`.
- Decisions, standards, and accepted debt live under `.agents/`.
- Do not copy a rule into two files; link to its home.

## Commands

```sh
just install      # pnpm install
just check        # frozen install, lint, test, build, typecheck
just test         # all package tests
just lint         # oxlint .
just fmt          # oxfmt .
```

`pnpm test` fans out to package scripts. The kagari and eng suites use
`node:test`; AgentPort uses Vitest.

## Change discipline

- Keep changes inside the package that owns the behavior.
- Update the package README and the repository spec when a package boundary or
  command changes.
- For a dependency change, run frozen install, tests, build, typecheck, and
  `pnpm peers check`; report any remaining host-provided peer boundary.
- Commit English messages. Do not commit generated output.
