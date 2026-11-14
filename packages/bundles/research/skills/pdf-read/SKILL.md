---
name: pdf-read
description: Read a paper PDF in full — metadata, text, and rendered pages — using the poppler CLI tools (pdfinfo/pdftotext/pdftoppm). Use before authoring a learning page: a PDF carries the complete figures, formulas, and experiment details that web abstracts filter out.
---

# PDF Read

Read the source PDF before writing about it. Prefer the poppler tools (already on PATH) over the web HTML version of a paper.

## Workflow

1. **Metadata** — page count and title first:

   ```bash
   pdfinfo <file>
   ```

2. **Full text** — extract to a `.txt`, then read it with the `read` tool:

   ```bash
   pdftotext -layout <file> <file>.txt
   ```

3. **Figures / rendered formulas** — when layout or math matters, render a page range to PNG and read with `read_image`:

   ```bash
   pdftoppm -png -r 150 -f <firstPage> -l <lastPage> <file> /tmp/<slug>
   ```

## Notes

- `pdftotext -layout` keeps two-column and table layout readable; without `-layout` the output is raw reading order.
- Formulas come out as linear text. When a formula's structure is load-bearing, render the page with `pdftoppm` and read the image instead of guessing from the text form.
- Download the PDF into `assets/` first (per the `learning-page` rule), then run these against that path. arXiv PDFs are at `https://arxiv.org/pdf/<id>`.
