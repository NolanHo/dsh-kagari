# dsh-code-structure

DSH Cordis preset plugin registering the read-only `code_structure` tool for AST file outlines, directory Repo Maps, and syntax pattern / node-kind search backed by `ast-grep` (Tree-sitter), plus a one-shot KV-Cache-safe JIT exploration hint after repeated raw shell searches.

## Cordis Plugin Contract

- `name`: `"kagari-code-structure"`
- `inject`: `["tools", "workingDirectory"]`
- Tool registered: `code_structure` (`isConcurrencySafe: () => true`)
- Depends only on `dsh-shell-policy` (zero dependency on `dsh-kagari`).

## Development

```sh
pnpm --filter dsh-code-structure build
pnpm --filter dsh-code-structure typecheck
pnpm --filter dsh-code-structure test
```
