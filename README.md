# PaperForge-Ingestion-Lab (EXP-05)

Reproducible technical laboratory investigating **local native PDF extraction, deterministic visual-region detection, crop/fallback preparation, and page routing** for PaperForge (`DEC-002`).

> **Privacy & Isolation:** All PDF processing runs strictly locally with zero external AI API calls. Private examination/educational PDFs (`fixtures/*.pdf`), rendered pages, crops, JSON dumps (`outputs/`), temporary safety fixtures (`tmp/`), and virtual environments (`.venv-*`, `node_modules/`) are excluded via `.gitignore`.

## Verified Reference Environment

- **Node.js:** `24.22.3` (ESM)
- **pnpm:** `11.29.0`
- **TypeScript:** `6.0.3`
- **Python:** `3.12.10` (isolated venvs `.venv-pymupdf` and `.venv-docling`)
- **Tested OS:** Windows 11 (`win32 x64`); scripts use cross-platform Node/Python APIs compatible with Ubuntu Linux.

## Directory Layout

- `fixtures/` — Place the 4 private educational PDFs here (`Pdf Diagram Testing.pdf`, `Pdf Math Testing.pdf`, `Pdf Table Testing.pdf`, `Pdf Scanned Exam Testing.pdf`). Contains generated `synthetic-eval.pdf` and `synthetic-eval.expected.json`.
- `src/` — Stage A (`pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1`), shared geometry & deterministic visual-region detector, synthetic fixture generator, PDF.js safety tests, and metrics aggregator.
- `python/` — Stage B (`pymupdf==2.2`) reference extractor & safety tests; Stage C (`docling==2.156.0` CPU-only, OCR=off) model prefetcher, extractor, and safety tests.
- `outputs/` — Generated reference renders, color-coded annotated overlays, region crops, full-page fallbacks, `extraction.json`, `benchmark-summary.json`, safety reports, and `metrics-summary.json`.
- `experiment-report.md` — Full EXP-05 evaluation report (Sections A–N).

## Reproduction Steps

### 1. Stage A — Node.js / TypeScript (`pdfjs-dist` + `@napi-rs/canvas`)

```powershell
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run generate:synthetic

# Verify a single document end-to-end first
pnpm run build
node dist/run-pdfjs.js --file "fixtures/Pdf Diagram Testing.pdf"

# Run sequential cold/warm benchmark across the complete corpus
node dist/run-pdfjs.js --benchmark

# Run PDF.js safety and bounded-failure suite (requires Stage B fixture prep for encrypted.pdf)
pnpm run test:safety
```

### 2. Stage B — PyMuPDF Reference (Isolated Python Venv)

```powershell
python -m venv .venv-pymupdf
.venv-pymupdf\Scripts\python.exe -m pip install -r requirements-pymupdf.txt

# Run sequential cold/warm benchmark across the complete corpus
.venv-pymupdf\Scripts\python.exe python\pymupdf_extractor.py --benchmark

# Prepare encrypted/malformed safety fixtures and run PyMuPDF safety tests
.venv-pymupdf\Scripts\python.exe python\test_safety_pymupdf.py
```

*(On Ubuntu/Linux, replace `.venv-pymupdf\Scripts\python.exe` with `.venv-pymupdf/bin/python`.)*

### 3. Stage C — Docling Conditional Evaluation (Isolated CPU-Only Python Venv)

```powershell
python -m venv .venv-docling
.venv-docling\Scripts\python.exe -m pip install --extra-index-url https://download.pytorch.org/whl/cpu -r requirements-docling.txt

# Download local layout + TableFormer weights into tmp/docling-models (network required once)
.venv-docling\Scripts\python.exe python\prefetch_docling_models.py

# Run sequential cold/warm benchmark strictly offline (HF_HUB_OFFLINE=1, OCR=off, CPU)
.venv-docling\Scripts\python.exe python\docling_extractor.py --benchmark

# Run Docling safety tests
.venv-docling\Scripts\python.exe python\test_safety_docling.py
```

### 4. Aggregate Machine-Readable Metrics

```powershell
pnpm run metrics:aggregate
```

This writes `outputs/metrics-summary.json` containing synthetic ground-truth routing accuracy, IoU/coverage per expected region, decorative suppression checks, per-document cold/warm latencies, peak RSS memory, crop dimensions, safety results, and the 3-way page routing matrix.

## Annotated Image Legend

- **Blue thin box:** Extracted native text line blocks
- **Red solid box:** Candidate visual content (`embedded-image`, `vector-graphic`, `mixed-visual`, `equation-candidate`)
- **Green solid box:** Table candidate (`table`)
- **Purple dashed box (`[DECO]`):** Repeated decorative candidate (excluded from vision crops)
- **Amber dashed box (`[UNCERTAIN]`):** Uncertain shaded box/callout candidate
- **Orange solid box (`[full-page]`):** Full-page vision or full-page fallback route
