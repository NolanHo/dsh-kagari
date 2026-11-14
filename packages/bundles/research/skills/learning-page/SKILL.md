---
name: learning-page
description: Create interactive learning pages — courseware, paper deep-reads, guided tutorials, visual explainers, and animated lectures. Use when the user asks to create or edit a learning page under courses/, build a course module, explain a paper visually, or simplify complex knowledge into an interactive visual page without losing rigor.
---

# Learning Page Skill

Generate interactive learning pages: simplify complex knowledge through visualization, keep rigor.

## Page Types

Match the user's request to a page type. For detailed patterns and examples, load `references/page-types.md`.

| Type | When | Key components |
|------|------|----------------|
| **Courseware** | Course module / curriculum | `LearningShell`, module map, `Checkpoint` self-tests |
| **Paper Deep-Read** | Explaining a research paper | Problem→Insight→Method→Results→Transferability→Limits |
| **Guided Tutorial** | Step-by-step walkthrough | `ProcessDiagram`, `CodeLens`, progressive disclosure |
| **Visual Explainer** | Making one concept click | `WideDiagram` + cards, `ButtonGroup` toggles |
| **Animated Lecture** | Sequential reveal of process | Step-through states, before/after, timeline scrubber |

## Content Principles

- **Simplify without dumbing down** — every simplification needs a rigor note explaining what was abstracted away.
- **Intuition first, then formalize** — mental model (analogy/diagram/one-liner) before formula.
- **Make insights explicit** — `InfoBox tone="amber"` for "aha" moments, not summaries.
- **Track transferability** — always include "where else does this apply"; use `BoundaryBox` for breakdowns.
- **Formulas need context** — every TeX expression gets a plain-language explanation + variable reference. Break complex formulas into sub-expressions that map to diagram parts.
- **Checkpoints ask "why" not "what"** — conceptual questions with collapsible answers, 3-5 per section.
- **Build a knowledge graph, not a mainline** — a topic is never an isolated fact; a page is a node in a graph, not a closed linear narrative. Collect tangent neighbors aggressively (what came before, what competes, what it enabled, cross-domain analogies) and **write each one fully** — inline if small and tightly bound, or as its own prereq page node if substantial or reusable. Do not curate tangents away to protect a clean spine: a clean page that drops its neighbors is the online-tutorial failure mode (correct, clean, forgettable, full of logical gaps). Don't assume prior work is known — weave it in or link it as a prereq edge. See *Tangent Knowledge: a Graph, Not a Mainline*.
- **Logical progression — no knowledge jumps** — the page reads as a continuous argument, not a series of announcements. Each section earns its place because the previous one set it up. If introducing a concept feels like a jump, the connecting material wasn't found yet — go research it, don't handwave.
- **Discussions become textbook content, not Q&A** — when the user asks probing questions or a technical discussion emerges, the answers must be woven back into the HTML page at the appropriate location as natural prose, not as a "Q: ... A: ..." block. The page is a textbook chapter, not a transcript. Find the section where the insight fits, extend it with the new analysis, add diagrams/tables/formulas as needed. If no existing section fits, create a new subsection.

## Visual Before Text

- **Every core concept gets a diagram first.** If a reader can't understand the page's main idea by scanning diagrams alone, the page has too much text.
- Replace multi-paragraph explanations with before/after SVG comparisons, flow diagrams, or interactive toggles.
- A text wall of 3+ consecutive text blocks (Tier, InfoBox, ConceptCard) without a visual break is a signal to add a diagram.
- Use `CoreInsightDiagram` pattern: one SVG showing the "before → after" or "without → with" transformation that captures the paper's key idea.

## Technical Stack

MDX is the single content format for new and edited work; the repo still carries legacy pages in two old formats, being removed. Check the target page's format:

- **MDX (`courses/<id>/`, the target for new + edited work)**: content authored as `chapters/*.mdx` (Markdown + semantic JSX components). **Runtime-compiled via `@mdx-js/mdx evaluate`** — edit `.mdx` → reload → no rebuild. Shell (`courses/shared/mdx-shell.jsx`) built once via `node scripts/build-course.mjs`. Dims via `{props.X}` (prose) or `${props.X}` (tex/data template literals); formula tex uses template literals (`<FormulaCard tex={`\omega = ${props.rope}...`}/>`). Components: `FormulaCard`, `InfoBox`, `CodeBlock`, `CompareMatrix`, `ConceptCard`, `SvgDiagram`, `Checkpoint`, `Control`, `Diagram` — passed via the `components` prop. Read `AGENTS.md` for the full edit/rebuild matrix.
- **Bundled `.jsx` pages (`courses/<id>/`, most pages)**: React + esbuild per page. `LearningShell` mandatory (sidebar via `CourseSidebar`). Reuse `courses/shared/v1/ui.jsx` + `math.jsx` (the legacy shared deps, namespaced under `shared/v1/`). Build: `npm run build:<id>` (esbuild CLI).
- **JSON block pages (`courses/attention`, `courses/delta-mem`)**: block DSL in `chapters/*.json`, rendered by `courses/shared/dsl-runtime.jsx`. Convert to MDX via `scripts/convert-dsl-to-mdx.mjs`.

Math via KaTeX (`Formula`/`FormulaCard`) — **never** Unicode pseudo-formulas (`≈`, `∈`, `Σ`) or `<sub>`/`<sup>` inside formula components. TeX gotcha in MDX: backslashes in template-literal tex must be doubled (`\in`, not `\in`) or the template literal eats them — the `[katex]` gate check catches this.

## Research Workflow

A learning page is a narrative, not a collection of facts. The research phase exists to discover the complete story — the logical arc that carries a reader from "why does this problem exist" to "what did people try" to "why did it fail" to "what's the new idea" to "why does it work" to "what does it change." If you can't tell this story without jumps, the research isn't done.

### Research builds the narrative, tools are just how you find material

Don't think "I need to use N skills." Think "I need to understand this topic from every angle so the story I tell is complete and honest." Different sources serve different narrative purposes — papers give you the rigorous *what* and *why it works*, engineering blogs give you the practitioner's *why it matters in practice*, community discussions give you the intuitions and disagreements that make a concept *click*. A page that only has one of these is flat. Use all available research skills (`academic-search`, `web-search`, `zhihu-search`, `codex-web-search`, `context7-docs`, `kanon`, `Fetch`) not because a checklist says so, but because each one fills a different gap in the story you're trying to tell.

### The story has a spine — find it before writing

Every topic has a natural logical arc. Before writing a single section, you should be able to answer these questions in order, each answer building on the previous:

- **What problem exists and why does it matter?** Not "the paper addresses X" — but *what real pain or limitation* made someone care enough to work on this.
- **What was already tried, and why wasn't it enough?** Prior work isn't background noise — it's the setup. The reader needs to feel the frustration of the old approach before the new one makes sense. If you don't know what came before, you can't explain why this work is needed.
- **What is the new idea, and why does it work where others didn't?** This is the turning point of the narrative. It should feel inevitable in hindsight — like the natural next step given everything before it. If it feels arbitrary, you haven't found the connecting logic yet.
- **What does it change, and where does it lead?** A topic doesn't end at the paper's results. What did it enable? What did people build next? What problems remain? The reader should leave seeing the topic as part of an ongoing story, not a closed chapter.
- **Where do the same ideas appear elsewhere?** Cross-domain connections (speculative decoding ↔ CPU branch prediction; LoRA ↔ compressed sensing; attention ↔ database joins) are what make knowledge transferable. These aren't decoration — they're how readers build a *system* of knowledge rather than memorizing a *point*.

If any link in this chain is fuzzy, that's not a writing problem — it's a research gap. Go find the material. The narrative quality of the final page is determined entirely by whether you found the complete story before you started writing.

### A jump means the story is broken

The single most reliable quality signal: read the page start to finish. Every time you feel the urge to write "as mentioned earlier" or "it goes without saying" or skip an explanation because "the reader probably knows" — stop. That's a jump. A jump doesn't mean you need a better transition sentence. It means the connecting material was never researched, so the logic has a hole in it. Go fill the hole. Don't paper over it with handwaving. Filling the hole means **writing** the connecting material (inline, or as a prereq node) — see *Tangent Knowledge*. Cutting the tangent to protect the spine is not an option: the spine is this page's through-line, not a license to drop neighbors.

### Paper deep-reads: read the source PDF first

arXiv 论文必须先下载 PDF 再阅读——PDF 包含完整的图表、公式和实验细节，网页摘要只是二手过滤。下载到 `assets/` 后用 `Read` 读取，或用 `Fetch` 抓取 HTML 版本补充。读完原文再写页面，确保叙事基于论文本身。

## Tangent Knowledge: a Graph, Not a Mainline

A learning page is a **node in a knowledge graph**, not a closed linear narrative. The spine (see Research Workflow) is this node's internal through-line — it stays. But the spine is not a license to drop tangents. The failure mode of most online tutorials is exactly this: a clean correct single-spine page that drops its neighbors, leaving the reader unable to understand the surrounding knowledge. Correct, clean, forgettable, and full of logical gaps (concepts named but never explained).

### Collect tangents aggressively; write each one fully

A topic touches neighbors. Muon touches Newton-Schulz iteration, orthogonal matrices, spectral norm, Shampoo, SOAP, AdamW, momentum. Each touched neighbor is part of the page's job. **Collect them; don't curate them away.** Every touched neighbor gets a full explanation, in one of two places:

- **Inline**, if small and tightly bound to this page's argument (a property, a one-line aside, a tightly-coupled sub-concept). Explain it fully in prose/diagram — do not summarize it away.
- **As its own page node**, if substantial or reusable across other pages. Link it as a prereq edge (below). The graph accumulates reusable nodes instead of duplicating the same tangent inside every page that touches it.

**Anti-pattern: the folded summary.** A collapsible aside whose collapsed form is a one-line summary is forbidden as a substitute for explanation. Folding hides the gap; it doesn't fill it. A reader who skips the fold still has the gap. `Checkpoint` (self-test) and `DetailPanel` (progressive disclosure of an already-complete explanation) are fine — they are not tangent containers. A tangent, once the author decides to cover it inline, is fully written; once decided to be a node, is its own page. Collapsing may only present an already-complete explanation, never replace one.

### Prereq declaration is the recursion's base case

Each page declares its assumed-prior explicitly, as **directed prereq edges** in `course.json` `crossLinks` with `kind: "prereq"`. An edge says "read A before B; without A, B breaks at `<gap>`." A prereq edge may point to a not-yet-written node (a stub) — that is the graph scaffold; fill the stub when it's reached. Declaring the edge is required even when the target page is pending, so the gap is visible and trackable, not silently dropped.

### Floor: where recursion stops

Recursion stops at the reader's knowledge floor. Default floor = **undergraduate curriculum standard**: calculus, linear algebra, probability, discrete math, data structures, algorithms, operating systems, compilers, networks, + ML basics.

- **Below the floor**: declare as prereq, link, do not re-derive. Re-deriving 高数 inside a Muon page is waste.
- **Above the floor, if uncertain the reader knows it**: write it. The default is conservative — "都写". The cost of over-explaining is a reader who scrolls; the cost of under-explaining is a logical gap. The asymmetry favors writing.
- The floor is a **conservative low-line, adjusted upward per-node via interaction** (when a reader demonstrably knows a specific node, stop deriving it for them). The floor never lowers.

### Persist as nodes; serve decay by linking

Every tangent the author explains becomes a page node in the KB — written to disk, not generated ephemerally. This is what makes the graph accumulate and makes decay cheap: when a reader finds they have forgotten a prereq X, link in three descending steps:

1. The personal-KB page for X (already written, depth-tuned to this reader).
2. An external source (blog / paper / textbook chapter).
3. If neither fits the reader's level, generate a personal page for X (and persist it — it is now step 1 for the next reader).

### Boundary of this skill

This skill authors pages that **declare** prereqs (the contract above). The runtime — an agent that holds the reader's knowledge profile, answers "I don't know X" by recursively following this page's prereq edges with the profile as base case, and adjusts the floor upward from interaction — is separate infrastructure, not static page authoring. Pages must declare prereq edges in a machine-readable form (`crossLinks` with `kind: "prereq"` + `gap`) so the runtime can consume them.

## Layout Rules

- **Top-to-bottom by default.** Stack content vertically. Only use side-by-side (grid/flex) when there is an explicit left-vs-right meaning (comparison, before/after, cause/effect). Never use two-column layout just to "fit more" — it creates ambiguous reading order and overflow on narrow screens.
- **Full-width for code and diagrams.** `CodeLens`, `WideDiagram`, `FormulaCard`, and tables should span the full content width. Do not squeeze them beside text or annotations.
- `CodeLens` renders code on top, annotation points below — never side-by-side.
- **Code highlighting is built-in.** `CodeLens` auto-highlights keywords, strings, numbers, comments. Do not pass raw unhighlighted code.

## Diagram Rules

- Full-width first (`WideDiagram`), cards below — never squeeze diagrams beside text.
- No text collisions: short SVG labels, arrows on boundaries, explanatory text in HTML cards.
- Narrow-screen safety: overflow container + min-width → scroll, not shrink.
- Review every SVG at normal **and** narrow widths before finishing.

## Verification

1. Build succeeds — for MDX: `node scripts/build-course.mjs <entry.jsx> <out.bundle.js>` (only when shell/`diagrams.jsx` change; `.mdx` content edits need NO rebuild). For bundled jsx / JSON-block pages: `npm run build:<id>`.
2. HTML, bundle JS, CSS, fonts → all HTTP 200
3. No Unicode math inside formula components
4. Diagrams clean at both widths
5. `Checkpoint` answers in `<details>`
6. Every formula has plain-language explanation
7. Grep all `tex=` and `tex:` occurrences for TeX pitfalls — not just `FormulaCard`, also check data arrays passed to `DerivationCheckpoints` or similar components
8. **Narrative arc is complete** — read the page top to bottom: does it tell a coherent story from problem → prior work → new idea → impact → open questions? If any section feels disconnected from the ones around it, the connecting research is missing — go find it, don't patch it with a transition sentence.
9. **No jumps** — every concept has a clear ancestor it builds on. Flag every spot where a reader would ask "wait, where did this come from?" Each one is a research gap to fill, not a handwave to smooth over.
10. **Knowledge feels connected, not isolated** — the page links this topic to prior work, competing approaches, successors, and cross-domain analogies. A reader should leave with a web of connections, not a single fact.
11. **`npm run lint:courseware courses/<course>` passes with 0 errors** — the hard gate. Checks JSON validity, block ID uniqueness, required fields per block type, formula brace balance, and template key validity. Must pass before marking a page as done.
12. **`?overflow` gate (4 checks, all must be 0)** — open the page with `?overflow` query; the in-browser checker logs to console: `[overflow] 0 elements` (no scrollWidth > clientWidth), `[stray] 0 literal brace text nodes` (no stray `}`/`)}`/`}}` from JSX/template-literal typos), `[katex] 0 render errors` (no `.katex-error` — catches malformed LaTeX, e.g. backslashes eaten by JS template literals), `[anchor] 0 broken nav anchors` (no `a[href="#X"]` without a matching `id=X` — catches TOC that won't scroll). Switch through every checkpoint/config state + re-check each. All four must be 0 before marking done — no manual visual inspection.

## Feedback Loop

- User feedback (complaints about clarity, rendering bugs, missing content) goes into `references/inbox.md`.
- When a pattern recurs or a fix is clearly generalizable, promote it from inbox to a rule in this SKILL.md.
- Before finishing any page edit, check inbox for relevant past feedback.
