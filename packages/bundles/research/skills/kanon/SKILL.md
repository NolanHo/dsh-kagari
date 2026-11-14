---
name: kanon
description: "Read and write /root/docs as the agent's memory. Use for private project, environment, infrastructure, workflow, decision, incident, product, and personal-domain knowledge. Search via Kanon API; record new knowledge in OKF format. Does not replace public web search: 公共信息走 `web_search` / `agent-reach`，Kanon 只存私有事实。"
---

# Kanon

Kanon is the agent's memory, rooted at `/root/docs`. It stores private project, environment, infrastructure, workflow, decision, incident, product, and personal-domain knowledge.

**Kanon is your memory.** It is not an alternative to memory — it IS the memory. Use it before project work, debugging, planning, or answering any question about the user's projects, machines, services, repo history, operational context, decisions, or preferences.

**Kanon does not replace public web search.** Private-domain questions go to Kanon; public information (library APIs, framework docs, general knowledge) goes to the `search` skill. They serve different domains and complement each other.

## Scope

Primary knowledge base root:

```text
/root/docs
```

Kanon implementation and project docs:

```text
/root/docs/personal-proj/kanon
/root/docs/maintenance/kanon
/root/code/kanon
```

## Search — Use Kanon API

The primary search method is the Kanon HTTP API. Do not use `rg` or `grep` as the primary search tool.

### Search binary

A Go binary is provided at `/root/code/kanon/bin/kanon-search`. Prefer it over raw `curl`:

```bash
# Basic search — outputs path:lineNumber for each match
/root/code/kanon/bin/kanon-search "kanon architecture"

# Filter by path prefix (scopes are dynamic — discover with --list-scopes)
/root/code/kanon/bin/kanon-search "homelab network" --path-prefix ops/ --status active

# Discover available scopes
/root/code/kanon/bin/kanon-search --list-scopes

# Health check
/root/code/kanon/bin/kanon-search --health

# Raw JSON output
/root/code/kanon/bin/kanon-search "kanon" --json --limit 1
```

Supported flags: `--server`, `--limit`, `--path-prefix`, `--status`, `--doc-type`, `--tags`, `--kind`, `--json`, `--health`, `--list-scopes`.

Source: `/root/code/kanon/cmd/kanon-search/main.go`. Rebuild: `cd /root/code/kanon && go build -o bin/kanon-search ./cmd/kanon-search`.

### Raw curl (when binary is unavailable)

Health check:

```bash
curl -sS http://127.0.0.1:39090/healthz
```

Query:

```bash
curl -sS -X POST http://127.0.0.1:39090/v1/query \
  -H 'Content-Type: application/json' \
  -d '{"query":"kanon architecture","limit":5}'
```

List scopes:

```bash
curl -sS http://127.0.0.1:39090/v1/scopes
```

### Query parameters

| Parameter | Type | Description |
|----------|------|-------------|
| `query` | string | Required. Search terms. |
| `limit` | int | Max results (default 10). |
| `pathPrefix` | string | Filter by path prefix, e.g. `"ops/"`, `"personal-proj/kanon/"`. Use this instead of scope — scopes are dynamic, discover with `--list-scopes`. |
| `scope` | string | Server-side filter by scope. Values are dynamic — do not hardcode. |
| `docType` | string | Filter by document type: `doc`, `readme`, `agents`. |
| `status` | string | Filter by status: `active`, `archived`. Prefer `active` unless researching history. |
| `tags` | string | Filter by tag (comma-separated). |
| `kind` | string | Filter by file kind (e.g. `markdown`). |

Use `pathPrefix` to narrow results when the task already names an area. Example — search only in ops:

```bash
curl -sS -X POST http://127.0.0.1:39090/v1/query \
  -H 'Content-Type: application/json' \
  -d '{"query":"homelab network","limit":5,"pathPrefix":"ops/","status":"active"}'
```

### Response fields

Each match in `matches[]` contains:

| Field | Meaning | How to use |
|-------|---------|------------|
| `path` | Relative path from `/root/docs` | Open this file to read the actual content |
| `title` | Document title | First signal of relevance |
| `heading` | Matched heading | Section within the document |
| `score` | Relevance score (higher = better) | Rank results; title/heading matches score much higher than body |
| `matched` | Which fields hit: `title`, `heading`, `body` | `title`/`heading` hits are strong signals; `body`-only hits need manual verification |
| `scope` | Top-level scope (e.g. `personal-proj`, `ops`) | Confirms the result is in the right area |
| `doc_type` | `doc`, `readme`, `agents` | `agents` = AGENTS.md routing file; `readme` = human overview; `doc` = regular content |
| `status` | `active` or `archived` | Prefer `active`; `archived` is in `_archive/` or `_shelf/` |
| `snippet` | First few lines of matched content | Preview only — do not treat as the answer |
| `tags` | Document tags | Cross-cutting categorization |

### Search workflow

1. **Read `/root/docs/AGENTS.md` first** — it is the root routing contract. It tells you which scope to search and what rules apply.
2. **Query with filters** — use `scope`, `pathPrefix`, or `status` to narrow results instead of searching the entire corpus.
3. **Open the file** — Kanon returns paths, not answers. Always `Read` the matched file before drawing conclusions.
4. **Follow AGENTS.md routing** — if a match is an `AGENTS.md` (`doc_type: "agents"`), read it and follow its routing links. If both `AGENTS.md` and `README.md` exist for a scope, use `AGENTS.md`.
5. **If no relevant hit** — state which query and scope missed, then use the `search` skill (channel=web/academic/zhihu/docs) for public information.

### If the API is unavailable

If the health check fails or the query returns a connection error:

1. **Report to the user** that Kanon API is not running.
2. Do not silently fall back to `rg` or `grep`.
3. The user can start the server:
   ```bash
   cd /root/code/kanon && ./bin/kanon-server -addr :39090 \
     -root "$(readlink -f /root/docs)" \
     -state-dir "$HOME/.local/state/kanon/server" \
     -filter-config ./config/filter.json
   ```

## Recording Knowledge — OKF Format

Agents should actively record reusable knowledge into `/root/docs`. Write to the appropriate scope subdirectory when you know where it belongs. If unsure — usually because no existing scope fits — ask the user. Writing to `/root/docs` root is allowed but must be reported to the user.

### Where to write

Existing top-level directories in `/root/docs`:

| Directory | Purpose |
|-----------|---------|
| `dev/` | Cross-project working methods, architecture decisions, API design |
| `ops/` | Runtime debugging, observability, runbooks, incident notes, host/service config |
| `maintenance/` | Upkeep logs, upgrade notes, Kanon maintenance docs |
| `personal-proj/` | Project-specific specs, decisions, work logs (one subdirectory per project) |
| `research/` | Research reports, benchmarks, comparisons |
| `source-study/` | Codebase analysis, pattern extraction |
| `deep-research/` | In-depth research projects |
| `mint/` | Mint-related work |
| `plans/` | Plans |
| `repo-notes/` | Repository notes |
| `_archive/` | Archived/superseded documents (status=archived) |
| `_shelf/` | Shelved documents (status=archived) |

Read the scope's `AGENTS.md` before writing to understand its specific rules. If unsure which scope fits, ask the user.

### OKF (Open Knowledge Format)

Write **new** knowledge files as OKF concept documents — markdown files with YAML frontmatter. Existing docs that don't use frontmatter should be left as-is; don't reformat them unless the user asks.

**Required frontmatter:**

```yaml
---
type: <concept type>              # REQUIRED — short string, e.g. Decision, Runbook, ArchitectureNote
title: <display name>              # Recommended
description: <one-line summary>    # Recommended
tags: [<tag>, <tag>]              # Optional
timestamp: <ISO 8601 datetime>    # Optional, last-modified time
---
```

`type` is the only required field. Pick descriptive, self-explanatory values: `Decision`, `Runbook`, `ArchitectureNote`, `IncidentReport`, `APIDesign`, `Workflow`, `FailurePattern`, `Preference`, `DeliberationRecord`.

`DeliberationRecord`：多 agent 圆桌审议的结构化记录（persona 清单/方案/投票/最终决策/被放弃方案及理由），由 `collective-intel` skill 产出；原始 transcript 不入 kanon，进工作子目录 `log.md`。

### Example: recording a decision

```markdown
---
type: Decision
title: Use SQLite FTS for Kanon index
description: Chose SQLite FTS5 with jieba tokenization over Postgres FTS for local-first deployment.
tags: [kanon, architecture, search]
timestamp: 2026-05-28T14:30:00Z
---

# Context

Kanon needs a local lexical index that supports Chinese token expansion and path-first reranking.

# Decision

Use SQLite FTS5 with jieba tokenizer (CGO_ENABLED=1). Fallback to Go gse when CGO is unavailable.

# Rationale

- Zero-ops deployment (no external database)
- FTS5 supports custom tokenizers
- jieba handles Chinese segmentation well
```

### OKF rules

1. **One concept per file** — each file expresses a single knowledge unit.
2. **`type` is required** — Kanon and consumers use it for routing and filtering.
3. **Cross-link with markdown links** — use bundle-relative paths starting with `/` (e.g. `[orders](/dev/orders.md)`).
4. **Citations go at the bottom** — under a `# Citations` heading, numbered.
5. **`index.md`** may appear in any directory to list its contents for progressive disclosure.
6. **`log.md`** may appear at any level to record update history (newest first, ISO 8601 dates).
7. **Root directory writes require reporting** — prefer scope subdirectories. Writing to `/root/docs` root is allowed but must be reported to the user. When unsure where to write, ask the user (usually because no existing scope fits).
8. **Do not reformat existing docs** — add new OKF files; leave non-OKF files unchanged unless the user asks.

## crate（工作子目录）原则

每干一件非平凡的事，开一个 crate（工作子目录）保持局部性，co-locate 该工作单元的全部产物。

**crate** 借自 [RO-Crate](https://www.researchobject.org/ro-crate/)（Research Object Crate，W3C 社区规范；大小写不敏感）——定义：把数据聚合并描述成一个带外部 manifest 的自描述单元。一个 crate = 不透明 payload + 一个外部 manifest（描述它是什么）；内部细节只在 crate scope 内索引。

本地映射：

- 工作子目录 = crate（不透明 locality 容器）
- 外界只索引到 crate 这一层（一个 summary/index）——不在外部做文档式显示索引（浪费写 agent 上下文）
- crate 内部文件如何索引只在 crate scope 内工作（progressive disclosure）
- kanon 仍可搜到 crate 内全部文件（可搜，只是不外显索引）

crate 内可能含：spec.md（按 dev-sop `references/spec.md`）、`DeliberationRecord`（按 `collective-intel`）、其他 skill 产物、`log.md`、`index.md`。spec 和圆桌记录都是 crate 内并列内容物；crate 是父容器。

## Read & Write Norms

### Reading — Follow Hierarchical AGENTS.md Routing

The AGENTS.md hierarchy is a deliberately designed routing system. Reading kanon is NOT "search and read the first hit" — it is a guided traversal:

1. Start at `/root/docs/AGENTS.md` — the root routing contract.
2. Follow its links to the relevant scope's `AGENTS.md`.
3. The scope's `AGENTS.md` may further route to subdirectory `AGENTS.md` files.
4. Only after understanding the routing context should you read specific documents.

This hierarchy ensures you understand the organizational rules, naming conventions, and cross-references before consuming content. Skipping levels leads to misplaced context and missed relationships.

### Writing — Know Before You Write

1. **Write only when you know where it belongs.** Read the scope's `AGENTS.md` first to understand its rules and conventions.
2. **When unsure, ask the user.** This usually means no existing scope fits — the user can confirm whether to create a new scope or use an existing one.
3. **Root directory writes are allowed but must be reported.** Prefer scope subdirectories; use root only when there is genuinely no better location.

### Maintenance — Actively Curate Your Memory

Kanon is your memory, and memory degrades without maintenance:

- **Findability**: Ensure documents have clear titles, descriptions, and tags. Update `index.md` files when adding documents to a directory.
- **Timeliness**: Archive outdated content (move to `_archive/` or set `status: archived`). A stale document is worse than no document.
- **Cross-references**: When writing new docs, link to related existing docs. When reading, note broken links and fix them.
- **Deduplication**: If you find overlapping content across scopes, consolidate or cross-link rather than leaving duplicates.

## Docs Workspace Contract

- `/root/docs/AGENTS.md` is the agent-facing root routing contract. Read it first.
- Scope-local `AGENTS.md` files choose capability entries and execution rules.
- `README_zh.md` files are human-facing observer overviews.
- `README.md` files are optional English human overviews or generated/legacy indexes; do not use them as required agent routing gates unless a scope explicitly says so.
- `/root/docs` repository history is human-managed. Do not run git commands that change repository state.

## Boundaries

- Do not treat search snippets as evidence. Open files and inspect the relevant section.
- Private-domain questions -> Kanon first. Public information -> `search` skill. They complement, not replace.
- Use `search` (channel=docs) for library/framework APIs when local docs are stale or absent.
- Actively maintain kanon: archive stale docs, fix broken links, update indexes — this is your memory, keep it healthy.
