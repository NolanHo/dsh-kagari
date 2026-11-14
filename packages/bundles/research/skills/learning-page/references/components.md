# Component Reference

Source: `courses/shared/v1/ui.jsx` (20+ components). Import as `import { ... } from "../shared/v1/ui.jsx"`.

## Layout & Navigation

### `LearningShell`
Page root with sidebar + main content. Use for all multi-section pages.
```jsx
<LearningShell sections={sections} brand={{ title: "...", subtitle: "..." }}>
  {/* page content */}
</LearningShell>
```
`sections` accepts shorthand arrays: `[["id", "Title", [["child-id", "Child Title"]]]]`

### `CourseSidebar`
Standalone sidebar (used by `LearningShell` internally). Props: `sections`, `brand`, `status`, `className`.

### `Section` / `Subsection` / `ChapterHead`
Content structure with anchor IDs for sidebar navigation.
```jsx
<Section id="method" title="Method" kicker="Core">
  <Subsection id="step1" title="Step 1: Encoding">...</Subsection>
</Section>
```

## Cards & Containers

### `Card`
Basic container. `<Card>...</Card>`

### `SoftCard`
Card with optional badge and title. Props: `title`, `badge`, `badgeTone`, `children`.

### `ConceptCard`
Rich card for teaching a concept. The most useful card for learning pages.
```jsx
<ConceptCard
  title="Attention Mechanism"
  badge="概念" badgeTone="blue"
  intuition="Like a lookup where relevance determines weight."
  details={["Q·K^T computes relevance", "Softmax normalizes to probabilities"]}
  misconception="Attention is NOT memory; it's a routing mechanism."
  boundary="Quadratic cost limits very long sequences."
/>
```

### `DetailPanel`
Collapsible detail with badge. Used internally by `ProcessDiagram`.

### `WideDiagram`
Full-width container for SVG/diagrams. Always use for diagrams.
```jsx
<WideDiagram><svg viewBox="0 0 800 400">...</svg></WideDiagram>
```

## Callout Boxes

### `InfoBox`
Colored callout. Tones: `blue` (info), `amber` (insight), `green` (tip), `red` (warning).
```jsx
<InfoBox tone="amber" title="Key Insight">
  The softmax temperature controls how sharp the distribution is...
</InfoBox>
```

### `MisconceptionBox`
Common errors with optional correction. Props: `title` (default "常见误区"), `correction`.

### `BoundaryBox`
Where a method/concept breaks down. Props: `title` (default "适用边界").

### `Checkpoint`
Self-test with collapsible answer. Always wrap answers in `<details>`.
```jsx
<Checkpoint prompt="Why does dropout prevent overfitting?" answer="It prevents co-adaptation by randomly dropping neurons..." />
```

## Interactive Components

### `ButtonGroup`
Tab/chip selector for toggling views. Drives interactivity.
```jsx
const [view, setView] = useState("overview");
<ButtonGroup items={[{label: "Overview", value: "overview"}, {label: "Details", value: "details"}]} value={view} onChange={setView} />
```

### `ProcessDiagram`
Step-by-step flow with clickable steps and detail panel.
```jsx
<ProcessDiagram
  steps={[
    { id: "encode", label: "Encode", input: "tokens", output: "embeddings", explanation: "..." }
  ]}
  activeId={active} onSelect={setActive}
/>
```
Pass `onSelect` to make steps clickable (drives state). Without `onSelect`, renders static.

### `CompareMatrix`
Comparison table from data.
```jsx
<CompareMatrix
  columns={[{key: "name", label: "Method"}, {key: "speed", label: "Speed"}]}
  rows={[{name: "A*", speed: "O(b^d)"}, {name: "BFS", speed: "O(b^d)"}]}
/>
```

## Code & Formulas

### `CodeLens`
Code with annotated explanation points.
```jsx
<CodeLens
  title="Forward Pass"
  code={"def forward(x):\n  return W @ x + b"}
  points={[{label: "W @ x", text: "Linear transformation"}, {label: "+ b", text: "Bias term"}]}
/>
```

### `CodeCard`
Simple code block with title. Props: `title`, `code`.

### `FormulaNote`
Formula with explanatory note. Wrap `MathJaxFormula` inside.
```jsx
<FormulaNote note="τ controls distribution sharpness">
  <MathJaxFormula tex="\text{softmax}(x_i) = \frac{e^{x_i/\tau}}{\sum_j e^{x_j/\tau}}" />
</FormulaNote>
```

## Tags & Labels

### `Pill` / `Badge`
Inline tags. Tones: `""`, `blue`, `green`, `amber`, `red`, `purple`.
```jsx
<Pill tone="blue">规划路径</Pill>
<Badge tone="green">已完成</Badge>
```

### `Metric`
Key-value display for numbers/specs.
```jsx
<Metric label="Parameters" value="7B" />
<Metric title="GPU" body="8× H100 80GB" />
```

## SVG Helpers

### `SvgLines`
Multi-line SVG text with consistent spacing.
```jsx
<SvgLines x={100} y={50} lines={["Line 1", "Line 2"]} size={12} gap={16} />
```

## Math (`docs/shared/math.jsx`)

### `MathJaxFormula`
Renders TeX via MathJax. Props: `tex`, `inline`, `label`, `as`.
```jsx
<MathJaxFormula tex="S_t = \text{softmax}(Q K^T / \sqrt{d}) V" label="Attention" />
<MathJaxFormula tex="\alpha_t" inline />
```

### `legacyToTex`
Converts Unicode math strings to TeX. Use for migrating legacy content.
```jsx
const tex = legacyToTex("X ∈ ℝ^(B×T×5120)");
```
