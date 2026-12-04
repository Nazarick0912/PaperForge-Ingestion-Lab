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

- `fixtures/` — Place the 4 private educational PDFs here (`Pdf Diagram Testing.pdf`, `Pdf Math Testing.pdf`, `Pdf Table Testing.pdf`, `Pdf Scanned Exam Testing.pdf`). Contains generated `synthetic-eval.pdf`, `synthetic-eval.expected.json`, and `exp06-reference-expectations.json`.
- `src/` — Stage A (`pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1`), shared geometry & deterministic visual-region detector, synthetic fixture generator, PDF.js safety tests, metrics aggregator, and `src/exp06/` (EXP-06 Gemini API proof of concept, mock harness, cache, and reliability tests).
- `python/` — Stage B (`pymupdf==2.2`) reference extractor & safety tests; Stage C (`docling==2.156.0` CPU-only, OCR=off) model prefetcher, extractor, and safety tests.
- `outputs/` — Generated reference renders, color-coded annotated overlays, region crops, full-page fallbacks, `extraction.json`, `benchmark-summary.json`, safety reports, `metrics-summary.json`, and `outputs/exp06/` (dry-run manifest, mock/live results, reliability report, local cache).
- `experiment-report.md` — Full EXP-05 evaluation report (Sections A–N).
- `experiment-06-report.md` — Full EXP-06 / EXP-06B targeted Gemini API, live results & post-inference evaluation report.
- `experiment-07-report.md` — Full EXP-07 combined hybrid PDF ingestion prototype report (Sections A–L).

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

## EXP-06: Targeted Gemini API Visual Extraction Proof of Concept

EXP-06 evaluates targeted multimodal extraction on 4 controlled cases from `synthetic-eval.pdf` across 3 approaches (`A-full-page`, `B-crop-only`, `C-crop-plus-context`) for a maximum of 12 sequential requests. Real university PDFs are excluded by default.

### 1. Local Verification (Zero External Network Calls)

```powershell
# Run all 26 automated reliability, validation, injection, budget, spend-cap, ledger, lock, and cache tests
pnpm run exp06:test-reliability

# Generate the 12-request dry-run manifest (outputs/exp06/dry-run-manifest.json)
pnpm run exp06:dry-run

# Run full 12-request deterministic mock pipeline + cache reuse/bypass verification
pnpm run exp06:mock
```

### 2. Optional Authorized Credit-Funded Paid-Tier Live Execution

Live Gemini API calls are **disabled by default** and require explicit authorization for your spend-capped credit-funded project (RM35 monthly cap / USD 10 monthly Google Cloud credits) plus a local environment variable (see `.env.example`; never commit real keys). Both **max 12 requests** and **max RM5.00 estimated spend** are enforced cumulatively across restarts via `outputs/exp06/usage-ledger.json`:

```powershell
$env:GEMINI_API_KEY = "<YOUR_PROJECT_API_KEY>"
$env:PAPERFORGE_GEMINI_MODEL = "gemini-4-hydrogen"
$env:PAPERFORGE_LIVE_MODE = "true"
$env:PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER = "true"
$env:PAPERFORGE_MAX_LIVE_REQUESTS = "12"
$env:PAPERFORGE_MAX_ESTIMATED_SPEND_MYR = "5.00"
$env:PAPERFORGE_USD_TO_MYR_RATE = "4.20"

# Verifies model presence via models.list() (no silent substitution) and runs <= 12 sequential requests (<= RM5.00)
pnpm run exp06:live

# To bypass local validated cache for repeatability measurements:
node dist/exp06/run-exp06.js --mode live --verify-models --no-cache
```

## EXP-07: Combined Hybrid Document Ingestion Prototype

EXP-07 integrates EXP-05 native PDF.js extraction + deterministic region detection with EXP-06 multimodal architecture, conservative per-page deduplication, strict asset/provenance manifests, and verified recorded-response replay behind one CLI entry point (`src/exp07/cli.ts`). Zero external network calls are made in `native-only`, `mock-hybrid`, or `recorded-replay` modes (`live` remains gated).

### 1. Single CLI Entry Point

```powershell
pnpm run build

# Native-only (retains unresolved visual assets & limitations; 0 AI calls)
node dist/exp07/cli.js --file "fixtures/synthetic-eval.pdf" --mode native-only

# Recorded-response replay (strict identity-verified replay of EXP-06 live results; 0 new API calls)
node dist/exp07/cli.js --file "fixtures/synthetic-eval.pdf" --mode recorded-replay

# Deterministic mock-hybrid (v2 prompt/schema; mock blocks explicitly tagged isMockDerived=true)
node dist/exp07/cli.js --file "fixtures/Pdf Diagram Testing.pdf" --mode mock-hybrid

# Optional provisional dense-page escalation probe (records unvalidated multi-region warning)
node dist/exp07/cli.js --file "fixtures/synthetic-eval.pdf" --mode native-only --dense-threshold 3
```

Outputs are written to `outputs/exp07/<slug>-<mode>/unified-source.json` and `asset-manifest.json`.

### 2. Automated Verification & Full Local Corpus Evaluation

```powershell
# Preserve & re-verify EXP-06 reliability suite (26/26)
pnpm run exp06:test-reliability

# Run EXP-07 combined pipeline tests (14/14, asserts 0 external fetch calls)
pnpm run exp07:test

# Run full local corpus evaluation (pure native + synthetic + 4 real PDFs, 0 external calls)
pnpm run exp07:corpus
```
