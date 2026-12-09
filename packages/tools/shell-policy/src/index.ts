/**
 * `dsh-shell-policy` — POSIX shell command-position lexer, structural admission
 * policy evaluator, and source-code file path classifiers.
 *
 * Layer-0 zero-dependency library shared by `dsh-kagari`, `dsh-code-structure`,
 * and `dsh-kagari-telemetry`.
 * @module dsh-shell-policy
 */

export {
  extractCommandSubstitutions,
  extractSubshellScript,
  findUnquotedRedirectTargets,
  parseShellStatements,
  type ShellStatement,
} from "./shell-lex.ts";

export {
  commandFamilyOf,
  isReadOnlyBashCommand,
  judgeInlineCode,
  judgeShellStatements,
  type AdmissionVerdict,
} from "./shell-policy.ts";

export {
  CODE_FILE_EXTENSIONS,
  codeFilePathsOf,
  editedPathsOf,
  hasCodeFilePath,
} from "./code-files.ts";
