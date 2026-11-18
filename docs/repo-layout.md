# Repository layout

Status: accepted; flattened single-child package families on 2026-11-17.

## Goal

Keep the repository a conventional private pnpm workspace. The root is the
repository boundary; every installable bundle or capability package owns its
manifest, sources, assets, tests, and README. Package ids, preset ids, and
bundle order remain public contracts; directory names describe roles, not
duplicate package ids.

## Tree

```text
packages/
  kagari/                    # dsh-kagari bundle; src/, presets/kagari/, tests/
  agentport/                 # dsh-agentport external-provider package
  hub/
    host/                    # dsh-hub
    github/                  # dsh-hub-github
  session/
    optimize/                # dsh-session-optimize
    snooze/                  # dsh-session-snooze
  shellout/
    host/ protocol/ runner/ testapp/   # dsh-shellout* packages
    docs/ examples/ scripts/           # family-owned material
  web/
    chrome-tidy/ personal/ pwa-push/   # dsh-* web packages
    search/                            # dsh-web-search
```

Single-child families (`bundles/`, `subagent/`, `web-search/`) were removed.
`hub/hub` became `hub/host`; `web-search/search` became `web/search`.

## Package boundaries

| Directory              | Package          | Role                                                                  |
| ---------------------- | ---------------- | --------------------------------------------------------------------- |
| `packages/kagari/`     | `dsh-kagari`     | Preset bundle: `src/`, `presets/kagari/`, tests, patch, README, SPEC. |
| `packages/agentport/`  | `dsh-agentport`  | External-provider implementation and its bundle patch.                |
| `packages/hub/host/`   | `dsh-hub`        | Inbox host with the bundled Session producer.                         |
| `packages/hub/github/` | `dsh-hub-github` | GitHub watch integration.                                             |
| `packages/session/*`   | `dsh-session-*`  | Session optimize and snooze.                                          |
| `packages/web/*`       | `dsh-*`          | Personal web layer, chrome tidy, PWA push, and search.                |
| `packages/shellout/*`  | `dsh-shellout*`  | Shell execution host, protocol, runners, and test app.                |

The `eng` and `research` bundles were removed after their sessions moved to
`standard`; the production profile links neither.

## Root

- `package.json` is private workspace metadata only. It has no `main`,
  `exports`, `files`, or `dsh.bundle`; it does not resolve as a DSH bundle.
- `pnpm-workspace.yaml` covers the two flattened packages directly and the
  family packages under `packages/*/*`.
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
  `packages/kagari/README.md`.
- Every TypeScript package builds to an ignored `lib/`; no generated output is
  committed. A profile link is usable only after `pnpm build`.
- `docs/repo-layout.md` is this specification.

## Migration record

The 2026-11-17 flattening changed directories only:

1. `packages/bundles/kagari` → `packages/kagari`
2. `packages/subagent/agentport` → `packages/agentport`
3. `packages/hub/hub` → `packages/hub/host`
4. `packages/web-search/search` → `packages/web/search`
5. Empty `packages/bundles`, `packages/subagent`, and `packages/web-search`
   were removed.
6. Ignored root compatibility symlinks `src`, `presets`, and
   `cordis.patch.yml` were removed.
7. Package ids (`dsh-kagari`, `dsh-agentport`, `dsh-hub`, `dsh-web-search`),
   preset id `kagari`, row ids, and bundle order did not change.
8. The production profile `link:` paths were updated to the new directories;
   `dsh-agentport` remains before `dsh-kagari` in bundle order.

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
- Every profile link resolves to a built `lib/` entry; `dsh-session-optimize`
  continues to launch from source through tsx as the recorded exception.
- The kagari package still exposes `./wake-supervisor`, resolves its preset
  assets, and loads roles from the sibling harness checkout.
- The production profile imports `dsh-kagari` and `dsh-agentport` from
  `packages/kagari` and `packages/agentport`, both bundle names remain in
  `dsh.profile.bundles`, and the service starts with no plugin load errors.
- No root-level `src/`, `presets/`, `tests/`, `cordis.patch.yml`, or `SPEC.md`
  remains.
