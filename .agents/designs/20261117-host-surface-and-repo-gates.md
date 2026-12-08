# Host surface, version pins, and repository gates

Status: implemented 2026-11-17.

The workspace composes host rows and imports host packages from a pre-stable
DSH release. Four mechanical gates now make that dependency reviewable: a host
surface inventory, one tested version and range, documentation/import/locale
checks, and full bundle/preset composition assertions.

The gates run in `pnpm run check:repo`; `just check` and CI call it after the
frozen install, peer checks, and build — the docs gate asserts that every
`package.json` `files` entry exists, and generated `lib/` exists only after a
build. The scripts are in `tools/`, and the data files they read are review
points, not generated output.

## Facts

- Tested release: `0.2.2-rc.2`. Supported range: `>=0.2.2-rc.2 <0.2.3`.
- `tools/dsh-surface.json` records 21 host packages, 20 official row names, 26
  upstream row ids, 28 injected service names, 11 events, and one client entry.
- `tools/assembly-expect.json` records the complete kagari patch and preset row
  lists, including order.
- `tools/docs-allow.json` records the current-state documents that intentionally
  reference a path outside this workspace, with the reason per entry.

## Gates

| Gate             | Judge                                                                                                                                                                               | Failure it catches                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `check:surface`  | Derived host packages/rows/services/events/client entries equal the snapshot; with a sibling harness, every recorded package and event still exists                                 | A new host dependency or a host rc that moved a row, event, or package          |
| `check:versions` | Every host devDependency is the tested release, every host peerDependency is the range, every composing package declares `engines.dsh`, and the kagari README records both          | A package tested against an older rc, an open-ended peer range, or README drift |
| `check:docs`     | Relative links and inline-code paths resolve from the file or the repository root; every package has a README and its `files` entries; the root package index matches the manifests | A moved package leaves stale links; the package index omits a package           |
| `check:deps`     | Every bare runtime import is declared by the owning package                                                                                                                         | A linked checkout works through hoisting while a profile install fails          |
| `check:locale`   | `const zh` and `const en` literals in one file have the same keys                                                                                                                   | A new client string falls back to its raw key in one language                   |
| `check:assembly` | Row ids are unique, local plugin names resolve, row names are workspace/dependency/host names, and the recorded kagari compositions are unchanged                                   | A row is renamed, dropped, reordered, or resolves to nothing                    |

## Version policy

A host package is a peer plus a dev dependency. The dev dependency is the exact
tested release so tests and types use the same build; the peer is the bounded
range so a consumer on a later patch fails loudly instead of loading an
untested host. `engines.dsh` repeats the range for every package that composes
rows or imports host packages.

The tested release and range live only in `tools/dsh-surface.json`.
`check:versions` derives the upper bound from the tested release (`0.2.2-rc.2`
→ `0.2.3`), so a bump cannot leave one package behind. A package that cannot
move yet goes into `exceptions` with a reason and prints a warning instead of a
failure.

## Assembly

`check:assembly` parses every `cordis.patch.yml` and preset composition. The
kagari bundle additionally has a full expected composition: adding or removing
a row requires updating `tools/assembly-expect.json`, which is the review
point. Local plugin names resolve from the patch's package root or the preset's
own directory, matching how the loader resolves them.

## Tradeoffs

The surface snapshot is manual by design: a new host row or event should be
reviewed once, not accepted because the source changed. The snapshot comparison
always runs; the sibling-harness existence check skips when no checkout is
present, the same policy as the existing settlement-contract tests.

The six gates run concurrently in one Node process (`check-repo.mjs`): they are
read-only and independent, so the wall time is the slowest gate rather than six
pnpm startups. Typecheck runs with `--parallel` because it is read-only. Build
runs in pnpm's topological order instead: a package's build reads its
dependencies' generated types, and `dsh-shellout-runner` failed with
`TS2307 Cannot find module 'dsh-shellout-protocol'` when the two built
concurrently. Tests stay at pnpm's default concurrency: the kagari suite has
process-liveness timing assertions and failed under full parallel execution.

`check:deps` is a source scan, not a resolver. It recognizes static imports,
re-exports, dynamic imports, and `require`, and it ignores generated output,
tests, and build configs. A false negative is preferable to failing on prose or
a template string.

`check:docs` deliberately accepts a repository-root-relative inline path as a
second form, because prose often names a path from the root. Links remain
file-relative. Historical records (`adrs/`, `debts/`, `SPEC.md`,
`CHANGELOG.md`, `PROVENANCE.md`) are excluded from inline path checks.

## Open questions

None.
