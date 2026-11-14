#!/usr/bin/env bash
# codex-search.sh — Non-interactive web search via CodeX CLI
# Usage: codex-search.sh <query>
# Outputs only the final agent message (clean text, no intermediate process).
set -euo pipefail

QUERY="${1:-}"
if [[ -z "$QUERY" ]]; then
  echo "Usage: codex-search.sh <query>" >&2
  exit 1
fi

TMPDIR_WORK="$(mktemp -d)"
OUT_FILE="${TMPDIR_WORK}/result.txt"
trap 'rm -rf "$TMPDIR_WORK"' EXIT

# Run codex in non-interactive mode, write last message to file.
# --ephemeral: no session persistence
# --skip-git-repo-check: allow running anywhere
# -s danger-full-access: needed for web access
# -o: write final message to file
codex exec \
  --skip-git-repo-check \
  --ephemeral \
  -s danger-full-access \
  -o "$OUT_FILE" \
  "Search the web for the following query and provide a comprehensive summary with source URLs. Query: ${QUERY}" \
  > /dev/null 2>&1

# Output only the final result
if [[ -f "$OUT_FILE" && -s "$OUT_FILE" ]]; then
  cat "$OUT_FILE"
else
  echo "Error: CodeX web search produced no output." >&2
  exit 1
fi
