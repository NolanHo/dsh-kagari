# Repository layout

Status: accepted; implemented in one change on 2026-11-14.

## Goal

Make `dsh-kagari` a conventional private pnpm workspace instead of a
deployable bundle that also contains a workspace. The root becomes the
repository boundary; every installable bundle and capability package owns its
manifest, sources, assets, tests, and README.

## Non-goals

- No behavior change to the kagari preset, the eng/research presets, or
  AgentPort.
- No conversion to the reference repository's TypeScript, tsdown, oxc, or
  `vendor/` toolchain. The existing JavaScript plus `node:test` / Vitest split
  stays.
- No split of `presets/kagari/plugins/` into one package per plugin. Those
  plugins remain private implementation of the kagari bundle.
- No npm publication. All workspace packages remain `private: true`.

## Package boundaries

| Directory | Package | Role |
| --- | --- | --- |
| `packages/bundles/kagari/` | `dsh-kagari` | The kagari preset bundle: `src/`, `presets/kagari/`, `tests/`, `cordis.patch.yml`, README, and its historical SPEC. |
| `packages/bundles/eng/` | `dsh-preset-eng` | The eng preset bundle. |
| `packages/bundles/research/` | `dsh-preset-research` | The research preset bundle. |
| `packages/subagent/agentport/` | `dsh-agentport` | External-provider implementation and its bundle patch. |

`eng` is retained. The production profile still mounts `dsh-preset-eng` and
historical sessions use it; only the default preset is kagari.

## Root

- `package.json` is private workspace metadata only. It has no `main`,
  `exports`, `files`, or `dsh.bundle`; it does not resolve as a DSH bundle.
- `pnpm-workspace.yaml` owns `packages/*/*`.
- Root scripts fan out to package scripts:
  - `test` runs every package's test script;
  - `build` runs every package's build script;
  - `typecheck` runs every package's typecheck script.
- Root `README.md` is the repository index. The previous kagari bundle README
  moves to `packages/bundles/kagari/README.md`.
- `docs/repo-layout.md` is this specification.
- Empty historical files `MATCH 890177` and `NONE` are deleted.
- `.worktrees/` is ignored.

## Relocation rules

1. Root `src/`, `presets/kagari/`, `tests/`, `cordis.patch.yml`, `README.md`,
   and `SPEC.md` move together into `packages/bundles/kagari/`. Their internal
   relative paths remain unchanged, except for references to sibling
   checkouts.
2. `presets/eng/` and `presets/research/` move to `packages/bundles/` as
   workspace packages.
3. `packages/agentport/` moves to `packages/subagent/agentport/`.
4. The kagari package keeps the name `dsh-kagari`, so the profile bundle name,
   row ids, and preset id do not change.
5. The AgentPort package keeps the name `dsh-agentport`, so the profile bundle
   name and provider ids do not change.
6. Sibling-checkout references are adjusted for the new depth:
   `nolanho-harness` role sources and the harness settlement-notice import.
7. The production profile links are updated to the new package directories;
   bundle order stays `dsh-agentport` before `dsh-kagari`.

## Acceptance

- `pnpm install --frozen-lockfile` succeeds from a clean checkout.
- `pnpm test` runs the kagari and eng `node:test` suites and the AgentPort
  Vitest suite from their package scripts; all tests pass.
- `pnpm build` builds AgentPort; `pnpm typecheck` passes for packages that
  declare it.
- The kagari package still exposes `./wake-supervisor`, resolves its preset
  assets, and loads roles from the sibling harness checkout.
- The production profile imports `dsh-kagari` and `dsh-agentport` from the new
  paths, both bundle names remain in `dsh.profile.bundles`, and the service
  starts with no plugin load errors.
- No old root-level `src/`, `presets/`, `tests/`, `cordis.patch.yml`, or
  `SPEC.md` remains.
