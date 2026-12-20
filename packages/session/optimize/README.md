# dsh-session-optimize

Compatibility re-export shim for [`dsh-rust-optimize`](https://github.com/omdsh-dev/dsh-rust-optimize).

All session performance implementations (`persistence`, `query`, `history`, `projcache`, native Rust N-API acceleration, and `zstd_frames` SQLite storage) live in `dsh-rust-optimize`. Existing profiles referencing `dsh-session-optimize/{persistence,query,history,projcache}` continue to work without changes; new deployments may mount `dsh-rust-optimize/{persistence,query,history,projcache}` directly.

```yaml
- id: session-projection-cache
  disabled: true
- insert:
    - id: session-projection-cache-rust
      name: "dsh-rust-optimize/projcache"
      config:
        writeEveryEvents: 200
        writeIntervalMs: 5000

- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-index
      name: "dsh-rust-optimize/persistence"
      config:
        root: $DSH_HOME/sessions-jsonl
        indexPath: $DSH_HOME/session-index.next.sqlite
        corpusRoot: $DSH_HOME/sessions-jsonl

- insert:
    - id: session-query-sqlite
      name: "dsh-rust-optimize/query"

- insert:
    - id: session-history-fast
      name: "dsh-rust-optimize/history"
      config:
        cacheRoot: $DSH_HOME/storages/session_projcache/sessions
        indexPath: $DSH_HOME/session-index.next.sqlite
```
