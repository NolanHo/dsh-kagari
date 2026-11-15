# Workspace layout

Status: implemented 2026-11-14.

The repository moved from a root-level bundle that also contained one workspace
package to a private workspace with two packages:

```text
packages/bundles/kagari
packages/subagent/agentport
```

The temporary `eng` and `research` bundles were retired on 2026-11-15 after
their sessions were migrated to `standard`.

The motivation was the reference repository's separation between a repository
boundary and package boundaries: the root should not be installable as a bundle,
and every package should own its manifest, README, assets, and tests.

The implementation contract and acceptance list are in
[`docs/repo-layout.md`](../../docs/repo-layout.md). The durable decision is in
[`adrs/20261114-pnpm-workspace.md`](../adrs/20261114-pnpm-workspace.md).

Deliberately excluded: TypeScript/tsdown conversion, vendoring the DSH source
tree, splitting the kagari plugins into individual packages, and npm
publication. Those are separate decisions, not prerequisites for this layout.
