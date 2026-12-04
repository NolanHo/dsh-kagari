# Kagari Prompt Architecture & Anti-Rot Principles

This document is the single architectural reference for `dsh-kagari`'s prompt layout, agent hierarchy, Sidecar isolation, model economics, and AgentPort injection rules. Every change to `persona.prefix`, `kagari:constitution`, role personas, or spawn injection must satisfy the invariants below so the prompt cannot rot back into duplicated, contradictory prose.

## 1. One Home Per Rule (Anti-Rot Layering)

Every rule or fact has **exactly one** authoritative home. Never copy a policy into two layers hoping the model will obey it twice — duplicated prose drifts and contradicts itself.

| Layer                       | Owner                                                       | Allowed Content                                                                                                                     | Forbidden Content                                                                            | Hard Gate                                                                                                  |
| --------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `harness:identity`          | DSH core (`order: -1000`)                                   | Stripped by `kagari-constitution` during `system-prompt/assemble` so Kagari owns its own opener                                     | Generic boilerplate                                                                          | Asserted stripped in `constitution.test.mjs`                                                               |
| `deployment:persona-prefix` | `agent.cordis.yml` (`order: 0`)                             | Identity anchor + 2-sentence exploration/autonomy philosophy; optional deployment `appendPrefix` for model economics table          | Tool arguments, spawn modes, repeated constitution rules, L0-only claims contradicted on L2  | Base prefix ≤ 600 bytes (`preset.test.mjs`)                                                                |
| `kagari:constitution`       | `presets/kagari/plugins/constitution/index.js` (`order: 1`) | Unified portable policy + scheduler discipline + Team coordination + workflow routing, filtered by runtime tier                     | Host paths, loopback endpoints, accounts, CJK, private model/vendor names, step-by-step SOPs | Per-tier byte caps (`L0 ≤ 23 KiB`, `L1 ≤ 20 KiB`, `L2 ≤ 13 KiB`) + `PERSISTENCE_SHA256` + portability gate |
| Tool schemas & descriptions | Tool plugins (`kagari-spawn`, `kagari-bash`, etc.)          | Exact parameter names, ranges, defaults, return shapes                                                                              | High-level strategic policy                                                                  | Tool unit tests                                                                                            |
| Bundled skills              | `presets/kagari/skills/`                                    | Multi-step workflows and methods (`dev-sop`, `delivery`, `git-workflow`, `remote-ops`, `search-sop`, `code-search`, `skill-search`) | Cross-skill pointers (links run one way: `constitution → skill` only)                        | `constitution.test.mjs` routing check                                                                      |
| Workspace instructions      | `~/.dsh/AGENTS.md`, repo `AGENTS.md`                        | Owner-specific paths, private services, accounts, personal preferences, local conventions                                           | Repealing host or constitution hard gates                                                    | Outside portable bundle                                                                                    |

**Admission test before adding any sentence to `kagari:constitution`:**

1. Would removing it cause a real failure mode across deployments (not just one repo)? If no → workspace `AGENTS.md` or a skill.
2. Is it an exact tool argument or default? If yes → tool description/schema.
3. Does it already live in `persona-prefix` or another section of `kagari:constitution`? If yes → edit that single home; never restate.
4. Is the block accompanied by a synced Chinese comment explaining _why_ it lives in the always-on layer?

## 2. Four-Class Agent Topology (L0 / L1 / L2 + Sidecar)

Task-bearing agents strictly belong to three tiers (`L0`, `L1`, `L2`). Infrastructure agents belong to `Sidecar` and stay outside the task hierarchy.

| Class                   | Runtime Tier Key    | Role & Authority                                                                                                                                                                                                                                                                                        | Team Board                                                                                               | `subagent` Tool                 | System Prompt View                                                                                         |
| ----------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **L0 — Root Lead**      | `root`              | Faces the owner; owns top-level goal, architecture decisions, heavy shared resources, and owner escalation. Currently L0 and L1 default to the same agent unless L0 delegates a sub-workflow.                                                                                                           | Always enabled (Lead authority: `create`/`list`/`get`/`update`/`reassign`)                               | Allowed                         | Full L0 view + explicit identity banner                                                                    |
| **L1 — Coordinator**    | `coordinator`       | Explicitly spawned (`role: coordinator` or `tier: "coordinator"`). Decomposes a bounded sub-workflow, orchestrates L2 teammates, integrates and verifies real outputs, reports strictly to superior (L0).                                                                                               | Always enabled (shared board: `create`/`list`/`get`/`update`; `task_id` spawn hands off via brief/claim) | Allowed (within `maxDepth`)     | L1 view (omits owner-facing UI/expression/deployment-isolation rules) + explicit identity banner           |
| **L2 — Leaf Worker**    | `worker`            | Default for every spawned task child (`implementer`, `tdd-tester`, `scout`, `researcher`, `reviewer`, `consult`, `code-quality-reviewer`, `roundtable`, external AgentPort children). Focused execution or specialist advice; reports upstream and proposes parallelization via `PARALLEL_SUGGESTION:`. | Hidden (`tool-gate`)                                                                                     | Hidden (`when` + runtime guard) | Lean L2 view (core invariants, execution/tool rules, upward collaboration) + explicit identity banner      |
| **Sidecar — Inspector** | `sidecar:inspector` | Ephemeral read-only oversight (e.g. `kagari-goal-review`, future compliance/safety inspectors). Verifies claims with strictly read-only tools and bounded latency.                                                                                                                                      | Read-only (`team_task_list`/`get`)                                                                       | Denied                          | Keeps L0 system prompt prefix verbatim to preserve prompt KV-Cache; role constraint injected via user turn |
| **Sidecar — Infra**     | `sidecar:infra`     | Background system infrastructure (e.g. `dsh-mnemon` memory/skill agents). Never carries task-agent business rules or user-facing gates.                                                                                                                                                                 | Exempt                                                                                                   | Exempt                          | Drops `kagari:constitution` and `deployment:persona-prefix`                                                |

### Key Collaboration Invariants

- **Self-awareness:** Every task agent sees both the topology overview and its own active tier (`You are currently running as L0/L1/L2`) so it knows whom it reports to and what authority it holds.
- **Organic superior-subordinate teamwork:** Subagents are durable teammates, not disposable one-shot scripts. L2 workers proactively message their superior (`QUESTION:`, `CONFLICT:`, `PARALLEL_SUGGESTION:`, or material risk/progress updates); superiors clarify, steer, and reuse settled children via `send_message` when context still matches. Fresh sessions remain mandatory only where independence prevents confirmation bias (`reviewer`, `tdd-tester`, `consult`, `scout`).
- **Explicit tiering, never accidental `maxDepth` inference:** `kagari-spawn` marks every native child's tier explicitly (`coordinator` only when the role or caller declares it; `worker` by default) so both `kagari-constitution` and `kagari-tool-gate` agree from Step 1.

## 3. Model Economics & Anti-Lossy-Handoff

Deployments commonly run an unlimited/cheap default model alongside a scarce, high-capability model pool (configured in the host's profile patch, never hardcoded in `dsh-kagari`).

- **Default unlimited pool:** Handles routine work — environment/cluster bring-up, dependency installs, broad code/log search, mechanical edits, standard tests, and scaffolding.
- **Scarce strong pool:** Reserved for tightly coupled deep reasoning, kernel/algorithm/concurrency implementation and debugging, high-stakes architecture trade-offs, independent code review, and second failures on the same problem.
- **Anti-Lossy-Handoff boundary:** Never dump bulk environment prep or noisy grep onto the scarce strong model, and never ask a weaker model to read, summarize, and relay tightly coupled code (such as a deep kernel) to the strong model — lossy paraphrasing destroys the mental model and wastes more tokens in repair loops. Hand the strong model a clean foundation (repro entrypoint, file list, constraints) so it reads, reasons, edits, and verifies the coherent core end-to-end (and skip handoff altogether when the strong model needs only one trivial lookup).

## 4. Expression Standard

The root expression contract blends direct technical reporting with cognitive-load principles inspired by `i-have-adhd`:

- Lead with the conclusion or next action; no preamble, no recap, no courteous closing.
- Make completed wins visible with concrete verifiable state; state errors matter-of-factly (`where / why / fix`).
- Suppress tangents (finish the primary issue first; surface side findings as one separate follow-up line).
- Cap final-response lists to ~5 ranked items per group (retain everything internally; never omit items when completeness is the answer).
- Restate current stage and next action on multi-turn work; break debug spirals after 3 fruitless iterations by naming the suspect assumption instead of blind-editing.
- Never estimate human labor hours; report concrete verification cost / machine latency scale instead of vague words.

## 5. AgentPort Injection & Default Harness Routing

External AgentPort children (`codex`, `omp`, `claude`) do not run DSH's `systemPrompt` service, so `kagari-spawn` enforces two strict contracts:

1. **System-first, user-fallback injection (zero silent drops):** Every external child's role persona (regardless of whether the role declares `channel: system`, `appendSystem`, or `user`) is combined with `externalAppendSystemPrompt` (L2 identity + core exploration/escalation philosophy). When the target adapter supports `appendSystemPrompt`, it travels via `agentOptions.agentport.appendSystemPrompt`; if an adapter lacks system injection or the deployment selects `user` fallback, it is prepended directly to the user prompt. The spawn result reports `promptInjection` (`"appendSystem"` | `"user"` | `"none"`) so delivery is always auditable.
2. **Model-family default harness:** Models belong to a default execution harness (e.g. `deepseek-*` → native DSH, `gpt-*` → `agentport:codex`, configurable via `modelHarnessDefaults` and `modelRoutes`). Callers normally specify `model` alone; passing explicit `provider` still overrides the default.
