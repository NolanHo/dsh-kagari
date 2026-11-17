# dsh-session-index

A DSH `sessionPersistence` provider that answers `list()` from a **derived, incrementally
refreshed index** over the JSONL session corpus instead of re-reading every Session on each
listing.

Wired the way the other external providers are: the upstream row is disabled and this package
is inserted in its place, so nothing in the DSH repository changes.

```yaml
- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-index
      name: "dsh-session-index/persistence"
      config:
        root: $DSH_HOME/sessions-jsonl # the JSONL backend's root
        indexPath: $DSH_HOME/session-index.sqlite
        corpusRoot: $DSH_HOME/sessions-jsonl
```

`sessionQuery` keeps its upstream engine: it derives its session records from
`sessionPersistence.list()`, so it inherits the speedup without a second index.

## How the index stays correct

The JSONL logs are authoritative; the index stores, per Session, the snapshot `list()`
returned **and** the artifact identity (`size`, `mtime`) it was read from.

Each listing walks the corpus (one `stat` per Session, ~110–190 ms synchronously — the same
walk through the shared libuv pool measured 1.2–7 s) and compares identities:

- unchanged ⇒ the cached snapshot is returned as-is;
- changed or new ⇒ that one Session is re-read through the upstream backend (`stat`);
- vanished ⇒ its row is dropped;
- unreadable at this identity ⇒ the row is dropped once and the Session is not retried until
  its file changes, so a handful of broken logs cannot slow every listing.

Why per-Session identity instead of one corpus stamp: any event append touches a Session's
file, and a Session writes events on every turn, so a corpus-wide stamp invalidated on every
activity and re-listed all 9,694 Sessions — about three seconds even when only one Session
had changed.

## Measured (9,694 Sessions, corpus copy, isolated instance)

| call                                    | incremental index | stamp-based index | upstream only |
| --------------------------------------- | ----------------: | ----------------: | ------------: |
| `sessionPersistence.list()` cold / warm |  **132 / 112 ms** |  3,560 / 3,210 ms |         ~10 s |
| `sessionQuery.listSessions()`           |  **174 / 127 ms** |  3,410 / 2,973 ms |         ~10 s |
| `sessionController.list()`              |        **918 ms** |          3,791 ms |         7.7 s |

Note on `searchSessions`: upstream reads and replays every Session log, so a full-corpus
search is expensive regardless of this provider (it is not on the list path).

## Frames, not just bytes

The backend writes one Zstandard frame per record and requires the first frame to hold exactly
the header line. Rewriting a log as a single frame makes the file unreadable even though its
records are valid; `tools/repair-agentport-logs.mjs` therefore re-emits one frame per record and
validates each candidate with the shipped `assertReleasedV4Relationships` before writing.

## Known limits

- Only `list` is overridden. Reads, writes, search and traces stay upstream's.
- The index is derived and rebuildable: delete `indexPath` and the next listing rebuilds it.
- `corpusRoot` must be the JSONL backend's root; other persistence backends are out of scope.
