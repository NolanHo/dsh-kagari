# Page Types Reference

Detailed patterns and recommendations for each learning page type.

## Courseware

**When:** Teaching a course module, curriculum overview, or structured learning path.

**Example:** `docs/cs188/cs188-guide.jsx` — CS188 AI course guide with module map, dependencies, and project mapping.

### Recommended Structure
1. **Overview map** — one SVG showing all modules and their relationships
2. **Module details** — `ConceptCard` per module with: what it teaches, key questions, linked projects
3. **Dependency graph** — which modules require which prerequisites
4. **Project mapping** — which course projects exercise which concepts
5. **Learning roadmap** — suggested order, checkpoints, self-test nodes

### Key Components
- `LearningShell` + `CourseSidebar` for navigation
- `ConceptCard` with `intuition`, `misconception`, `boundary` props
- `Checkpoint` with collapsible answers (3-5 per section)
- `CompareMatrix` for comparing algorithms/methods

### Tips
- Use `ButtonGroup` to let learners toggle between module overview and dependency view
- Tag each module with `Pill` (e.g. "规划路径", "多智能体") for quick scanning
- Include `MisconceptionBox` for common student errors

---

## Paper Deep-Read

**When:** Explaining a research paper, making its core ideas accessible.

**Examples:** `docs/dpo/dpo-paper.jsx`, `docs/bytecheckpoint/bytecheckpoint.jsx`

### Six-Axis Structure
1. **Problem & Motivation** — What gap exists? Why does it matter? Use `InfoBox tone="red"` to highlight the pain point.
2. **Core Insight** — The single most important idea. One `InfoBox tone="amber"`, not buried in text. If you can't state it in two sentences, the page isn't ready.
3. **Method Walkthrough** — Step-by-step with `ProcessDiagram`. Each step shows input → operation → output. Break formulas into sub-expressions with cross-references to diagram parts.
4. **Results & Evidence** — `CompareMatrix` for experiment tables. Don't just copy numbers — explain what they mean. Use `Metric` for key metrics.
5. **Transferability** — Where can this method/insight apply beyond the original context? Use `BoundaryBox` to mark where it breaks down.
6. **Limitations & Open Questions** — `InfoBox tone="red"` for hard limits, `InfoBox tone="blue"` for open questions.

### Formula Handling
- Place formula and its diagram side by side, explicitly cross-reference (e.g. "the softmax in step 2 = the gate box in the diagram")
- Use `MathJaxFormula` with `label` prop to name formulas
- Break long derivations into a sequence of `FormulaNote` blocks

### Tips
- Include a timeline of related work using `ProcessDiagram`
- Use `CodeLens` to show the key code snippet with annotations
- Add a "key takeaway" `Checkpoint` at the end

---

## Guided Tutorial

**When:** Step-by-step walkthrough of a concept, tool, or process.

### Recommended Structure
1. **Goal statement** — what the learner will be able to do after this tutorial
2. **Prerequisites** — `Pill` tags for required knowledge
3. **Steps** — `ProcessDiagram` with `input`, `output`, `explanation` per step
4. **Code walkthrough** — `CodeLens` with `points` array annotating each part
5. **Practice** — `Checkpoint` with hands-on prompts

### Tips
- Use progressive disclosure: show one step at a time, let learner click "next"
- `CodeLens` points should explain *why*, not just *what* each line does
- End with a "put it together" checkpoint that combines all steps

---

## Visual Explainer

**When:** Making a single concept or architecture click visually.

**Example:** `docs/qwen3/qwen3.5-model-arch.jsx` — model architecture explainer.

### Recommended Structure
1. **Full-width diagram first** — `WideDiagram` with the complete picture
2. **Layer-by-layer breakdown** — `ButtonGroup` to toggle between layers/phases
3. **Detail cards** — `SoftCard` or `ConceptCard` for each component in the diagram
4. **Comparison** — `CompareMatrix` if contrasting with alternatives

### Tips
- Use `ButtonGroup` as a layer selector — clicking a layer highlights it in the SVG and shows its detail card
- Keep SVG labels short; move explanation to HTML
- Use color coding consistently across the diagram and the detail cards

---

## Animated Lecture

**When:** Sequential reveal of a process, computation, or transformation.

### Recommended Structure
1. **Timeline scrubber** — `ButtonGroup` or custom slider to step through states
2. **State snapshots** — SVG showing the system state at each step
3. **Before/after comparison** — side-by-side or toggle view
4. **Annotation** — text explaining what changed at each step transition

### Tips
- Each step should show one change only — don't jump multiple states
- Use `ProcessDiagram` with `onSelect` to drive the animation
- Highlight what changed (added/removed/modified) with color or emphasis
- Include a "play through" mode that auto-advances (optional)
