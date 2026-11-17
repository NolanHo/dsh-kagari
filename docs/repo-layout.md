# Repository layout

Status: accepted; extended with the personal extension-package migration on 2026-11-17.

## Goal

Make `dsh-kagari` a conventional private pnpm workspace instead of a
deployable bundle that also contains a workspace. The root becomes the
repository boundary; every installable bundle and capability package owns its
manifest, sources, assets, tests, and README.

## Non-goals

- No behavior change to the kagari preset or AgentPort. The eng and research
  presets were retired on 2026-11-15; their sessions now use `standard`.
- No conversion to the reference repository's TypeScript, tsdown, oxc, or
  `vendor/` toolchain. The existing JavaScript plus `node:test` / Vitest split
  stays.
- No split of `presets/kagari/plugins/` into one package per plugin. Those
  plugins remain private implementation of the kagari bundle.
- No package renames. Public capability packages keep their npm names and independent versions; publication remains per package.

## Package boundaries

| Directory                      | Package            | Role                                                                                                                |
| ------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `packages/bundles/kagari/`     | `dsh-kagari`       | The kagari preset bundle: `src/`, `presets/kagari/`, `tests/`, `cordis.patch.yml`, README, and its historical SPEC. |
| `packages/subagent/agentport/` | `dsh-agentport`    | External-provider implementation and its bundle patch.                                                              |
| `packages/web-search/*`        | `dsh-web-search-*` | Search providers registered into `ctx.web`.                                                                         |
| `packages/hub/*`               | `dsh-hub*`         | Inbox host, Session ingestion, and GitHub watch.                                                                    |
| `packages/session/*`           | `dsh-session-*`    | Session archive, index, and snooze packages.                                                                        |
| `packages/web/*`               | `dsh-*`            | Web UI, PWA push, deployment skin, and auth bypass packages.                                                        |

The `eng` and `research` bundles were removed after their session corpus was
migrated to `standard`; the production profile no longer links either bundle.

## Root

- `package.json` is private workspace metadata only. It has no `main`,
  `exports`, `files`, or `dsh.bundle`; it does not resolve as a DSH bundle.
- `pnpm-workspace.yaml` owns `packages/*/*`.
- Root scripts fan out to package scripts:
  - `test` runs every package's test script;
  - `build` runs every package's build script;
  - `typecheck` runs every package's typecheck script.
- `tools/` owns the repository gates: `check-surface.mjs` compares the derived
  host surface with `tools/dsh-surface.json`, `check-versions.mjs` enforces the
  tested DSH release and range, `check-docs.mjs` checks links and package
  indexes, `check-deps.mjs` checks runtime imports, `check-locale.mjs` checks
  bilingual dictionaries, and `check-assembly.mjs` checks bundle/preset row
  invariants. `pnpm run check:repo` runs all six.
- Root `README.md` is the repository index. The kagari bundle README lives at
  `packages/bundles/kagari/README.md`.
- Every TypeScript package builds to an ignored `lib/`; no generated output is
  committed. A profile link is usable only after `pnpm build`.
- `docs/repo-layout.md` is this specification.
- Empty historical files `MATCH 890177` and `NONE` are deleted.
- `.worktrees/` is ignored.

## Relocation rules

1. Root `src/`, `presets/kagari/`, `tests/`, `cordis.patch.yml`, `README.md`,
   and `SPEC.md` move together into `packages/bundles/kagari/`. Their internal
   relative paths remain unchanged, except for references to sibling
   checkouts.
2. `packages/agentport/` moves to `packages/subagent/agentport/`.
3. The kagari package keeps the name `dsh-kagari`, so the profile bundle name,
   row ids, and preset id do not change.
4. The AgentPort package keeps the name `dsh-agentport`, so the profile bundle
   name and provider ids do not change.
5. Sibling-checkout references are adjusted for the new depth:
   `nolanho-harness` role sources and the harness settlement-notice import.
6. The production profile links are updated to the new package directories;
   bundle order stays `dsh-agentport` before `dsh-kagari`.
7. Every personal package moves into a family directory under `packages/*/*`,
   keeps its package name/version/README/license, and loses the per-package
   lockfile and nested `pnpm-workspace.yaml`.
8. The old repository is not a second source of truth; profile paths and
   deployment tooling name only this workspace.

## Acceptance

- `pnpm install --frozen-lockfile` succeeds from a clean checkout.
- `pnpm run check:repo` passes: the host surface matches its snapshot, every
  host dependency uses the tested DSH release and range, documentation and
  package indexes resolve, runtime imports are declared, locale keys agree, and
  the recorded bundle/preset compositions are unchanged.
- `pnpm test` runs the kagari `node:test` suite and the AgentPort Vitest suite
  from their package scripts; all tests pass.
- `pnpm build` builds AgentPort and every TypeScript capability package;
  `pnpm typecheck` passes for packages that declare it.
- Every profile link resolves to a built `lib/` entry; no `dsh-ext-nolan`
  path remains in a profile or deployment script.
- The kagari package still exposes `./wake-supervisor`, resolves its preset
  assets, and loads roles from the sibling harness checkout.
- The production profile imports `dsh-kagari` and `dsh-agentport` from the new
  paths, both bundle names remain in `dsh.profile.bundles`, and the service
  starts with no plugin load errors.
- No old root-level `src/`, `presets/`, `tests/`, `cordis.patch.yml`, or
  `SPEC.md` remains.
