# dsh-web-search

Three `WebSearchProvider` implementations plus an optional channel-aware `web_search` tool plugin for the DeepSeek Harness web capability seam (`ctx.web`):

- `./academic` — arXiv Atom API + Semantic Scholar Graph API.
- `./brave` — Brave Search API.
- `./zhihu` — Zhihu developer API (`zhihu_search` plus a `global_search` top-up).
- `./tool` — Optional preset plugin (`name: "kagari-web-search"`) exposing a channel-aware `web_search` tool when a preset disables the built-in search tool on `@deepseek-ai/dsh-tool-web`.

Each provider subpath is a separate cordis plugin that registers one provider into the host-owned `ctx.web` registry. The package bundle patch mounts only the three providers; `./tool` is mounted explicitly by presets that want per-call `channels` selection.

## Install

```sh
dsh plugin --profile <profile> add dsh-web-search@0.1.0
```

For local development:

```sh
dsh plugin --profile <profile> add link:/root/code/dsh-kagari/packages/web/search
```

The bundle patch inserts three rows. Disable a row, or remove its config, when
the deployment should not expose that backend.

## Configuration

### Academic

| Key                  | Default                                    | Meaning                                                   |
| -------------------- | ------------------------------------------ | --------------------------------------------------------- |
| `arxivBaseURL`       | `https://export.arxiv.org/api/query`       | arXiv Atom query endpoint.                                |
| `s2BaseURL`          | `https://api.semanticscholar.org/graph/v1` | Semantic Scholar base; `/paper/search` is appended.       |
| `count`              | `5`                                        | Per-backend result count; must be positive.               |
| `minS2IntervalMs`    | `1500`                                     | Minimum interval between Semantic Scholar requests.       |
| `minArxivIntervalMs` | `3000`                                     | Minimum interval between arXiv requests (`0` disables).   |
| `maxRetries`         | `2`                                        | Maximum retries on HTTP 429/503 responses (`0` disables). |

No credential is required.

### Brave

| Key             | Default                        | Meaning                                                                    |
| --------------- | ------------------------------ | -------------------------------------------------------------------------- |
| `apiKey`        | `$BRAVE_API_KEY`               | Empty/absent makes the provider unavailable.                               |
| `baseURL`       | `https://api.search.brave.com` | `/res/v1/web/search` is appended.                                          |
| `count`         | `10`                           | Default result count when the request carries no `maxResults` (`[1, 20]`). |
| `minIntervalMs` | `1100`                         | Minimum interval between Brave requests (`0` disables).                    |
| `maxRetries`    | `2`                            | Maximum retries on HTTP 429/503 responses (`0` disables).                  |

### Zhihu

| Key             | Default                       | Meaning                                                   |
| --------------- | ----------------------------- | --------------------------------------------------------- |
| `apiKey`        | `$ZHIHU_ACCESS_SECRET`        | Empty/absent makes the provider unavailable.              |
| `baseURL`       | `https://developer.zhihu.com` | `/api/v1/content/<backend>` is appended.                  |
| `count`         | `5`                           | Per-backend result count and request fallback.            |
| `minIntervalMs` | `500`                         | Minimum interval between Zhihu requests (`0` disables).   |
| `maxRetries`    | `2`                           | Maximum retries on HTTP 429/503 responses (`0` disables). |

Rows are named `dsh-web-search/academic`, `dsh-web-search/brave`, and
`dsh-web-search/zhihu`. The package patch mounts all three; a deployment that
needs only one backend can disable the other two rows.

## Failure behavior

Provider failures surface as `WEB_PROVIDER_ERROR` through the seam; aborted
requests surface as `WEB_ABORTED`. Academic requires no credential; Brave and
Zhihu report themselves unavailable when their credential is absent.
