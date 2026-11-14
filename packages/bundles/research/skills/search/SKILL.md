---
name: search
description: "Unified search across multiple sources. Use when the user needs to search for information — web pages, academic papers, Chinese-language content, library docs, or LLM-powered web summaries. Select channel based on intent. For local/private knowledge base, use the kanon skill instead."
---

# Search

Unified search skill with 5 channels. Pick the channel based on what the user is looking for.

## Channel Selection

| Channel | Use when | Tool |
|---------|----------|------|
| `web` | General web search, news, URLs, source discovery | `web-search` CLI |
| `codex` | LLM-powered web search with summary (slower, 30-120s) | `codex exec` via script |
| `academic` | Papers, citations, author lookup, reading lists | Python script (arXiv + Semantic Scholar) |
| `zhihu` | Chinese-language content, opinions, discussions | Python script (知乎 3 backends) |
| `docs` | Library/framework API docs, latest package docs | `ctx7` CLI |

## Channel: web

```bash
web-search "query terms" --json --max-sources 8
```

- `--backend`: brave (default), tavily, exa, or auto
- `--json`: machine-readable output
- `--max-sources N`: limit results (default 5)

Output: JSON with `.results` array (title, url, snippet) and `.sourceCount`.

API keys: `BRAVE_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY` from env or `~/.codex/plugins/web-search/config.json`.

## Channel: codex

```bash
bash {baseDir}/scripts/codex-search.sh "query terms"
```

LLM-powered web search via Codex CLI non-interactive mode. Returns a summary with source URLs. Slower (30-120s), `Shell` timeout should be 180s+.

## Channel: academic

```bash
python3 {baseDir}/scripts/academic-search.py '{"query":"speculative decoding","count":5,"backend":"auto","sort":"relevance"}'
```

| Parameter | Default | Options |
|-----------|---------|---------|
| `query` | required | search terms |
| `count` | 5 | 1-20 results per backend |
| `backend` | auto | `arxiv`, `semantic`, `auto` (arXiv + S2 enrichment) |
| `sort` | relevance | `relevance`, `date`, `citations` |

Returns JSON array of papers with: title, authors, year, abstract, url, pdf_url, citation_count, venue, tldr, category, doi.

No API key required (public APIs). S2 has 1 req/sec rate limit (handled automatically).

## Channel: zhihu

```bash
python3 {baseDir}/scripts/zhihu-search.py '{"query":"关键词","backend":"zhihu","count":5,"offset":0,"summary_length":200}'
```

| Backend | Use for | Output |
|---------|---------|--------|
| `zhihu` (default) | 知乎站内搜索 | title, url, author, summary, votes, comments |
| `global` | 全网搜索 (includes non-Zhihu) | same + HasMore pagination |
| `zhida` | AI-generated answer with cited sources | answer text + sources |
| `auto` | zhihu + global merged | deduplicated results |

Auth: `ZHIHU_ACCESS_SECRET` from env, `.env` file in skill dir, or `~/.xbot/config.json`. Get token at https://developer.zhihu.com/console.

## Channel: docs

```bash
ctx7 library <name> "<topic>"
ctx7 docs /<org>/<repo> "<topic>"
```

Use for recent library/framework APIs, migration guidance, package-specific examples. State the library ID and topic used.
