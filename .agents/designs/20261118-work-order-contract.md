# Work order: the dispatch contract

Status: proposed 2026-11-18; awaiting owner review before any code.

Two observations drive this design. First, nearly every collaboration rule in the
preset is prose: a brief "should" carry six fields, a change "should" get two
reviewers, a child "should" report its verification. Nothing refuses a dispatch
that carries none of them, so the rules hold only as long as the model re-reads
them. The `goal-review` row is the counter-example that proves the pattern: it
forks a reviewer before a goal may be paused or completed, and the model cannot
talk its way past it.

Second, neither side of a dispatch holds a shared picture of the organization.
The parent knows what it wants but not how the child fits; the child knows the
prompt and nothing else — not who consumes its output, not what it is upstream
of, not where its write set ends. Coordination therefore degrades into
politeness.

This document fixes one entity that both sides hold, exists before the work
starts, and is checkable field by field.

## The entity

A **work order** is a seat, a contract, and a position:

| Face | Answers | Example |
| --- | --- | --- |
| Seat | who does this | role `implementer`, model alias, cwd or worktree |
| Contract | what makes it done | acceptance items, each with a way to verify |
| Position | where in the organization | upstream inputs, downstream reviewers, blockers |

The organization is then not a new concept: it is the set of seats, the DAG of
orders, and the audit edges between them. A parent issues an order; a child
receives one as part of its identity; a reviewer signs one.

## Fields

Requiredness is per order kind: `single` (one child, one artifact) may omit
`reviewers`; `chain` (multi-unit, cross-turn) may not.

| Field | Type | Required | Written by | Read by | Gate |
| --- | --- | --- | --- | --- | --- |
| `orderId` | string | always | scheduler | both | — |
| `revision` | integer | always | scheduler | both | CAS on every update |
| `parent` | orderId \| sessionId | always | dispatcher | child | exists |
| `seat` | `{role, model?, cwd?, skills?}` | always | dispatcher | child, scheduler | role resolves; model alias resolves |
| `goal` | string | always | dispatcher | child, reviewer | non-empty, one sentence |
| `acceptance` | `{claim, verify{kind, spec}}[]` | always | dispatcher | child, reviewer | non-empty; every item has an executable `verify` |
| `inputs` | `{orderId \| path}[]` | when upstream exists | dispatcher | child | resolves; no inlined content |
| `deliverable` | `{path, format}` | always | dispatcher | child, scheduler | path inside `writeSet` |
| `writeSet` | string[] (path prefixes) | always | dispatcher | child, scheduler | non-empty or explicit `readOnly` |
| `forbidden` | string[] | recommended | dispatcher | child | — |
| `interaction` | `{ask, report}` | always | dispatcher | child | report schema named |
| `reviewers` | `{axis, role, required}[]` | `chain` | dispatcher | scheduler | roles resolve; ≥2 distinct axes when required |
| `blockedBy` | orderId[] | when dependent | dispatcher | scheduler | every entry exists and is `accepted` before assignment |
| `report` | see below | produced | child | parent, reviewer | schema match |
| `state` | enum | always | scheduler | both | transitions only as below |
| `outcome` | `{acceptedBy, closedAt, notes}` | on close | scheduler | both | written once |

The child's report is the one field it writes:

```json
{
  "status": "complete | blocked",
  "commit": "<sha or artifact id>",
  "verification": ["<command + result, one line each>"],
  "open": ["<what could not be verified and why>"],
  "decisions": ["<what it decided on the dispatcher's behalf, and the reversal condition>"]
}
```

`verification` is not optional: an empty list is a valid report only with
`status: "blocked"`.

## State machine

```
draft ──G1──▶ ready ──G2──▶ assigned ──▶ running ⇄ blocked
                                            │
                                        G3  ▼
                                        delivered ──▶ reviewing ──G4──▶ accepted
                                            ▲                        │
                                            └── changes_required ◀───┘
accepted ──G5──▶ closed
running ──reclaim──▶ cancelled        (child died; the judgment is recorded)
```

| Transition | Who may trigger | Gate |
| --- | --- | --- |
| `draft → ready` | dispatcher | **G1 completeness**: goal, acceptance with executable verify, deliverable inside write set, `interaction.report` named; `chain` orders also need `reviewers` |
| `ready → assigned` | dispatcher via `spawn({order_id})` | **G2 dispatchability**: seat resolves, every `blockedBy` is `accepted`, no write-set overlap with a `running` order |
| `assigned → running` | child | — |
| `running → blocked` / back | child reports `QUESTION:` / `CONFLICT:`; parent answers | the answer is recorded on the order |
| `running → delivered` | child settlement | **G3 report**: schema match, verification non-empty unless blocked |
| `delivered → reviewing` | scheduler | required reviewer seats are free |
| `reviewing → accepted \| changes_required` | reviewers | **G4 review**: each required axis has a verdict from a session that is neither the author nor the other axis |
| `accepted → closed` | dispatcher | **G5 close**: no open questions, report attached, outcome written |
| `running → cancelled` | dispatcher via `interrupt` | reclaim judgment recorded |

Terminal states are `closed` and `cancelled`; a cancelled order keeps its report
and its judgment so a later reader can tell why it stopped.

## What stays prose

Whether an acceptance item is *meaningful*, how to split a goal into orders,
when to escalate to consultation, whether a reviewer's finding is blocking —
these are judgment. The order makes them visible (the field exists, someone had
to write it) but does not automate them. The rule of thumb from the existing
gates: **decidable → gate; judgment → prose**.

## Mapping onto what exists

| Today | Becomes |
| --- | --- |
| `team_task` subject / description / blockedBy / write_scopes / owner / revision | order `goal` / `acceptance`+`inputs` / `blockedBy` / `writeSet` / `seat` / `revision` |
| `spawn` brief in the prompt (six fields, three views) | the order's fields; `spawn({order_id})` binds a seat to an existing order |
| `goal-review` fork reviewer | the shape of G4: a forked reader verdict the code can check |
| `worklog-guard` edit interception | the shape of write-set enforcement |
| `list` today (sessions only) | orders and their states, which is also the gap reported in issue #35 for external children |

Nothing new is needed on the host surface: `team_task` already persists
subject/blockers/scopes/revision, so the order can be its extension rather than
a second table.

## The identity card

At child start the scheduler renders the order into the prompt. This is the
"you are part of an organization" half of the design — the child is told its
seat, its contract, and its neighbors:

```
ORDER W-20261118-3f2a (revision 2)
Seat: implementer (deepseek-flash), cwd <worktree>
Goal: <one sentence>
Acceptance:
  1. <claim> — verify: <command / diff / repro>
Inputs: W-20261118-1c07 report; <path>
You may write: <prefixes>. Never touch: <forbidden>.
Upstream: W-…-1c07 (accepted). Downstream: reviewer on axis "contract".
If blocked: report QUESTION:/CONFLICT: to <parent> and stop.
Report: {"status","commit","verification","open","decisions"}
```

## Open questions for the owner

1. **Scope of enforcement.** Every `spawn` carries an order (recommended: yes,
   with a `single` kind that requires only goal / acceptance / writeSet /
   interaction), or only multi-unit work does?
2. **Write-set violations.** Hard refusal at the file-edit seam (like
   `worklog-guard`), or a recorded deviation the reviewer weighs?
3. **Review grading.** Always two axes for `chain` orders, or a `risk` field
   that decides how many axes are required?
4. **Storage.** The team journal as the source of truth with a rendered
   `worklog.md` projection, or the file as the source and the journal as a
   cache?
5. **Order edits.** Dispatcher-only after `ready`, or may a child file a
   change request that the dispatcher approves?
6. **Relationship to `goal`.** One goal per session, many orders per goal —
   confirm, and confirm that an order may outlive the goal that spawned it.

## Phases and acceptance

| Phase | Work | Acceptance |
| --- | --- | --- |
| P0 | this document | owner approves the field table and gates |
| P1 | order data model + identity-card rendering, no gates | a dispatched child receives the card; `list` shows order state; existing dispatches keep working |
| P2 | G1 + G3 | a dispatch without acceptance is refused before the child starts; a settlement without verification is not `delivered` |
| P3 | G2 | a blocked or write-set-conflicting dispatch is refused, naming the conflicting order |
| P4 | G4 + G5 | `accepted` requires the required verdicts from distinct non-author sessions; `closed` requires the outcome |
| P5 | merge `team_task` into the order table | one table; the old task fields survive as order fields; the compatibility tests pass |

## Boundaries

- No new prompt layer. The order is data; the constitution keeps policy and the
  `delivery` skill keeps the form of filling an order in.
- No host-surface change in P1–P4: the fields live in the preset's own schema.
- The report schema constrains settlement only, not the child's working notes.
- Existing `team_task` callers keep working until P5; the console keeps
  rendering whatever the projection provides.
