# dsh-code-structure

DSH Cordis preset plugin registering the read-only `code_structure` tool for AST file outlines, directory Repo Maps, and syntax pattern / node-kind search backed in-process by `@ast-grep/napi` (with built-in TS/TSX/JS grammars and official `@ast-grep/lang-*` dynamic grammars for Python, Rust, Go, C, C++, and Java), plus automatic `ast-grep` CLI fallback and a one-shot KV-Cache-safe JIT exploration hint after repeated raw shell searches.

## Cordis Plugin Contract

- `name`: `"kagari-code-structure"`
- `inject`: `["tools", "workingDirectory"]`
- Tool registered: `code_structure` (`isConcurrencySafe: () => true`)
- Backends:
  - Default: in-process `@ast-grep/napi` (single-pass combined rule outline + Rust `findInFiles` directory walker, zero subprocess spawn overhead).
  - Fallback / opt-out: falls back cleanly to the `ast-grep` CLI when `config.binary` is explicitly configured, `DSH_CODE_STRUCTURE_BACKEND=cli` is set, or a native grammar is unavailable on the host platform.
- Zero dependency on `dsh-kagari`.

## Development

```sh
pnpm --filter dsh-code-structure build
pnpm --filter dsh-code-structure typecheck
pnpm --filter dsh-code-structure test
```
