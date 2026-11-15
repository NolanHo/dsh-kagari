# .agents/

Repository-level records for decisions and working standards. Package-local
facts stay in the owning package README; this tree holds only facts that span
packages or govern repository maintenance.

## Layout

| Path              | Contents                                          |
| ----------------- | ------------------------------------------------- |
| `GLOSSARY.md`     | Shared terms used by the repository records.      |
| `GLOSSARY-MAP.md` | Where each term and context is owned.             |
| `standards/`      | How to write and how to verify changes.           |
| `designs/`        | Cross-package designs.                            |
| `adrs/`           | Decisions that are costly to reverse.             |
| `debts/`          | Known, accepted gaps with a retirement condition. |

Names are `<YYYYMMDD>-<slug>.md`; files do not carry sequence numbers.

## Rule

Find the existing home before creating a file. If a fact already lives in a
package README, link to it instead of restating it.
