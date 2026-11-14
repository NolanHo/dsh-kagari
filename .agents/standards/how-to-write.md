# How to write

- Write current-state facts, not a history of the change. Put rationale in a
  design or ADR and link to it.
- One physical line per paragraph in Markdown.
- Name exact files, package names, commands, ports, and paths. Do not use
  “the package” when two packages are in scope.
- Use `bundle`, `preset`, `capability package`, `host package`, `profile`, and
  `workspace` with the meanings in [`GLOSSARY.md`](../GLOSSARY.md).
- A link in backticks must resolve from the file that contains it. When moving
  a file, update every relative link and command in the same change.
- Do not restate a package README in the repository index; link to it.
