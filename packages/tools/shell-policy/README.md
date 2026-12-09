# dsh-shell-policy

Zero-dependency POSIX shell lexer, structural admission rule evaluator, and source-code file path classifiers shared across workspace packages (`dsh-kagari`, `dsh-code-structure`, `dsh-kagari-telemetry`).

## Exports

- **POSIX shell lexer (`src/shell-lex.ts`)**: `parseShellStatements`, `findUnquotedRedirectTargets`, `extractCommandSubstitutions`, `extractSubshellScript`, `ShellStatement`.
- **Shell policy & classifiers (`src/shell-policy.ts`)**: `judgeShellStatements`, `judgeInlineCode`, `commandFamilyOf`, `isReadOnlyBashCommand`, `AdmissionVerdict`.
- **Code-file path helpers (`src/code-files.ts`)**: `CODE_FILE_EXTENSIONS`, `editedPathsOf`, `codeFilePathsOf`, `hasCodeFilePath`.

## Development

```sh
pnpm --filter dsh-shell-policy build
pnpm --filter dsh-shell-policy typecheck
pnpm --filter dsh-shell-policy test
```
