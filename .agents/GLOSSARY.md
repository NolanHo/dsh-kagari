# Glossary

| Term               | Meaning                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| workspace          | The private pnpm repository rooted at `dsh-kagari-workspace`; it is not a deployable bundle.                                                  |
| bundle             | A package with a `dsh.bundle.patch` entry that composes host rows or a preset.                                                                |
| preset bundle      | A bundle whose patch registers an agent preset; currently `kagari`.                                                                           |
| capability package | A package that provides behavior or a subagent provider without owning a preset; currently `agentport`.                                       |
| host package       | A `@deepseek-ai/dsh-*` package mounted by the DSH application, not by a profile.                                                              |
| host surface       | The host row ids, packages, injected services, events, and client seams this workspace depends on; its inventory is `tools/dsh-surface.json`. |
| profile            | A `DSH_HOME/profiles/<name>` composition of linked bundles and host rows.                                                                     |
| preset id          | The stable id used by sessions and the picker, independent of the package directory.                                                          |

The authoritative package list is in [`README.md`](../README.md).
