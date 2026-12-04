# PaperForge — EXP-09: Final Hybrid Ingestion Acceptance & Production Handoff Report

**Date:** 2026-12-04  
**Repository:** `PaperForge-Ingestion-Lab` (final laboratory validation milestone prior to `DEC-002` approval)  
**Verified Git Baseline Prior to EXP-09:** `fac86d6` (`docs(exp-08)`), `0f666a9` (`feat(exp-08)`)  
**Verified Runtime Environment:** Windows 11 (`win32 x64`), Node.js `v24.22.3` (ESM), pnpm `11.29.0`, TypeScript `6.0.3`  
**New Live AI API Calls Executed in EXP-09:** `0` (`EXP-09-LIVE` prepared for manual operator opt-in only; historical EXP-06 ledger `outputs/exp06/usage-ledger.json` verified byte-for-byte untouched at `12/12` calls, `47,512` tokens, `RM0.621633`)

---

## A. Verified Local Acceptance Results

### 1. Final Cross-Experiment Regression & Smoke Matrix

All automated verification suites and multi-format smoke tests completed with **zero failures** and **zero external network calls** (`globalThis.fetch` asserted `0` across every test runner):

| Suite / Verification Check | Command | Result | Key Observations |
| :--- | :--- | :--- | :--- |
| **TypeScript Typecheck** | `pnpm run typecheck` | **PASS** | `0` errors across EXP-05–EXP-09 modules |
| **TypeScript Build** | `pnpm run build` | **PASS** | Clean ESM emit to `dist/` |
| **EXP-06 Reliability & Spend Guard Suite** | `node dist/exp06/test-reliability.js` | **`26/26` PASS** | Pre-dispatch spend guard, unknown-usage reserves, exclusive lock, cache isolation, secret redaction |
| **EXP-07 Combined PDF Pipeline Suite** | `node dist/exp07/test-pipeline.js` | **`14/14` PASS** | Pure native `ready`, replay SHA-256 strictness, 96-DPI scan non-upscaling, dedup, blank page, `fetchCalls=0` |
| **EXP-08 Office & Security Suite** | `node dist/exp08/test-office.js` | **`9/9` PASS** | DOCX/PPTX fidelity, magic-byte routing, all 13 OOXML archive/XML security bounds, `fetchCalls=0` |
| **EXP-09 Final Acceptance Suite** | `node dist/exp09/test-acceptance.js` | **`7/7` PASS** | Multi-MIME + derived PNG, nested PPTX affine + rotated fallback, DOCX locators, uniform provenance, cancellation, `EXP-09-LIVE` gate/projection/lock/v2-cache, `fetchCalls=0` |
| **EXP-09 Dry-Run Manifest** | `node dist/exp09/run-exp09.js --mode dry-run` | **PASS (`6/6` cases)** | Conservative projected max **`RM0.992117`** (`<= RM2.00` cap, `fits=true`, headroom `RM1.007883`) |
| **PDF CLI Smoke (`native-only` / `mock-hybrid`)** | `node dist/exp07/cli.js --file fixtures/synthetic-eval.pdf ...` | **PASS (`PARTIAL`)** | `11` pages, `81` native blocks, `9` assets (`missing=0`), `5` deco suppressed, `~2,330 ms` native |
| **DOCX CLI Smoke (`native-only` / `mock-hybrid`)** | `node dist/exp07/cli.js --file fixtures/synthetic-eval.docx ...` | **PASS (`PARTIAL`)** | `19` body elements, `14` native blocks, `3` assets (`missing=0`), `13.55 ms` native (`2` mock resolved, `3` unsupported/unresolved) |
| **PPTX CLI Smoke (`native-only` / `mock-hybrid`)** | `node dist/exp07/cli.js --file fixtures/synthetic-eval.pptx ...` | **PASS (`PARTIAL`)** | `6` slides, `14` native blocks, `1` asset (`missing=0`), `4` deco logos suppressed, `16.82 ms` native |

### 2. Focused Implementation Corrections Verified

1. **Multi-MIME Provider Compatibility & Safe Derived Conversion ([provider.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/provider.ts), [image-mime.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp09/image-mime.ts), [ooxml-security.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/ooxml-security.ts), [office-pipeline.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/office-pipeline.ts)):**
   - Widened `ProviderExtractionRequest.imageMimeType` from `"image/png"` to `SupportedGeminiImageMime` (`"image/png" | "image/jpeg" | "image/webp" | "image/heic" | "image/heif"`), aligned with documented Gemini API inline image capabilities.
   - Upgraded `inspectEmbeddedImageBytes` to extract WebP `VP8 ` / `VP8L` dimensions (in addition to `VP8X`) and detect `HEIC`/`HEIF` `ftyp` signatures.
   - Added `validateAndPrepareProviderImage`: validates magic bytes against actual image bytes (never blindly trusting file extensions or declared MIME), enforces `maxImagePixels` (`16 MP`) and `maxImageBytes` (`10 MiB`) **before** any decode, passes `PNG`/`JPEG`/`WebP`/`HEIC`/`HEIF` verbatim, and converts static `GIF`/`BMP` to a **separately stored `.derived.png`** while leaving original asset bytes and SHA-256 untouched and persisting a `DerivedImageRecord` on `VisualAssetRecord`.
   - Verified end-to-end DOCX tests: an embedded JPEG renamed `.png` transmits verified `"image/jpeg"` to the provider; an embedded GIF produces a linked `.derived.png` while preserving original GIF bytes; `EMF`, `SVG`, spoofed text-as-PNG, and 25 MP oversized PNGs are strictly rejected without silent reinterpretation.
2. **Nested PPTX Group Affine Coordinates & Safe Non-Axis-Aligned Fallback ([pptx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/pptx-adapter.ts)):**
   - Implemented exact ECMA-376 axis-aligned affine composition (`composeGroupTransform`) across arbitrary `<p:grpSp>` nesting depths (`off`/`ext` + `chOff`/`chExt`). Verified mathematically on a 2-level nested scaled/translated group (`expected {0.25, 0.25, 0.35, 0.35}`, observed exact `{"x0":0.25,"y0":0.25,"x1":0.35,"y1":0.35}`).
   - Rotated (`rot != 0`), flipped (`flipH="1"` / `flipV="1"`), partial `chOff`/`chExt`, or degenerate (`chExt <= 0`) groups/shapes refuse to emit inaccurate axis-aligned bounding boxes: they emit `normalizedBbox: null`, `coordinateGranularity: "slide-level"`, preserve all recovered text, and append an explicit coordinate limitation warning.
3. **DOCX Structural Locators & Non-Fabricated Prompt Provenance ([docx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/docx-adapter.ts), [prompt-v2.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/prompt-v2.ts), [pipeline.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/pipeline.ts)):**
   - Added a dedicated `textboxInPara` counter (`docx:body/p[P]/textbox[1..K]`) independent of other unsupported elements in the same paragraph.
   - Aligned header/footer paragraph locators to actual 1-based XML `<w:p>` indices (`docx:header[header1.xml]/p[2]` when `<w:p>[1]` is empty) and excluded Word built-in footnote/endnote separator nodes (`id="-1"`, `id="0"`, `type="separator"`).
   - Wired DOCX merged table `headerCells` (`colSpan`/`rowSpan`) into `office-pipeline.ts` to match PPTX parity.
   - Populated uniform `sourceLocation: { format: "pdf", physicalPageNumber }` on every PDF asset and content block in `src/exp07/pipeline.ts`, and updated `buildExp07UserPrompt` so DOCX/PPTX multimodal prompts emit genuine structural/slide locations (`physicalPageNumber: null`) instead of placeholder page numbers.
4. **Cooperative Cancellation & Resource Cleanup ([pdfjs-extractor.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/pdfjs-extractor.ts), [ooxml-security.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/ooxml-security.ts)):**
   - Propagated `AbortSignal` into `extractWithPdfJs` (destroying `loadingTask` on abort and checking abort between stages) and cleared partial entry maps immediately on error/abort in `openBoundedOoxmlPackage`.

---

## B. Pending Live Validation (`EXP-09-LIVE`)

**Zero live inference calls were executed.** `EXP-09-LIVE` is prepared, dry-run verified, and strictly gated behind explicit operator opt-in (`--mode live`, `PAPERFORGE_LIVE_MODE=true`, `PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER=true`, `PAPERFORGE_EXP09_LIVE_AUTHORIZED=true`, and `GEMINI_API_KEY`).

### 1. Six-Case Authorized Synthetic Plan (`outputs/exp09/dry-run-manifest.json`)

All six cases use **`exp07-prompt-v2`** and **`exp07-response-v2`**, `gemini-4-hydrogen`, `ThinkingLevel.LOW`, `MEDIA_RESOLUTION_HIGH`, `temperature=0`, `maxOutputTokens=2048`, `retryOptions: { attempts: 1 }`, and strictly authorized synthetic fixtures (`fixtures/exp09-reference-expectations.json`):

| # | Case ID | Format & Location | Approach & Granularity | Input Asset (`W×H`, bytes) | Proj. Max Tokens (In / Out / Think) | Proj. Max Cost (MYR) | Evaluation Focus |
| :-: | :--- | :--- | :--- | :--- | :---: | ---: | :--- |
| 1 | `exp09-case-1-pdf-diagram` | PDF p.3 (`synthetic-eval-p03-r01-embedded-image`) | `B-crop-only` (`region-crop`) | PNG `610×463` (`36,230 B`) | `4,200 / 2,048 / 2,048` | `RM0.155484` | Direct v2 vs EXP-06B v1 diagram fidelity & arrow directions |
| 2 | `exp09-case-2-pdf-multi-visual` | PDF p.6 (`synthetic-eval-p06-fullpage`) | `A-full-page` (`full-page`, no region coords) | PNG `1275×1651` (`76,158 B`) | `8,865 / 2,048 / 2,048` | `RM0.184874` | Multi-visual 2-equation inventory (Gaussian integral + quadratic); Rule-11 regression fix & dense-page viability decision |
| 3 | `exp09-case-3-pdf-scanned-page` | PDF p.9 (`synthetic-eval-p09-fullpage`) | `A-full-page` (`full-page`, 0 native chars) | PNG `1275×1651` (`184,282 B`) | `8,858 / 2,048 / 2,048` | `RM0.184829` | Image-only scanned exam OCR + triangle ABC geometry without inventing answers |
| 4 | `exp09-case-4-pdf-chart` | PDF p.10 rotated (`synthetic-eval-p10-r01-embedded-image`) | `B-crop-only` (`region-crop`) | PNG `638×428` (`24,094 B`) | `4,224 / 2,048 / 2,048` | `RM0.155635` | Structured v2 `chartObservations` (`Q1..Q4` ordering) + missing y-axis scale uncertainty |
| 5 | `exp09-case-5-docx-image` | DOCX `docx:body/p[12]/img[1]` (`rIdImg2`, `page=null`) | `B-crop-only` (`docx-structural`) | PNG `520×160` (`15,130 B`) | `4,214 / 2,048 / 2,048` | `RM0.155572` | Embedded rubric screenshot text fidelity + non-fabricated DOCX provenance |
| 6 | `exp09-case-6-pptx-image` | PPTX Slide 2 `slide3.xml` `shapeId=4` (`rIdDiagram`, `page=null`) | `B-crop-only` (`slide-shape`) | PNG `480×320` (`7,903 B`) | `4,238 / 2,048 / 2,048` | `RM0.155723` | Reordered slide provenance + anti-hallucination trap (labels without drawn arrows) |

### 2. Cost Projection, Ledger Isolation & Pre-Dispatch Guard Verification

- **EXP-09-LIVE Projected Conservative Ceiling:** `USD 0.236219` / **`RM 0.992117`** across all 6 requests (`FX = 4.20 MYR/USD`, `gemini-4-hydrogen` at `\$1.50/1M` input and `\$7.50/1M` output+thinking). Fits strictly within the **`RM 2.00`** authorization cap with **`RM 1.007883` headroom** without weakening `projectMaxRequestCost`.
- **Guard Sensitivity Verified:** Under `ThinkingLevel.HIGH`, `projectMaxRequestCost` projects **`RM 3.7016`** (`> RM 2.00`) and refuses execution pre-dispatch rather than weakening the guard.
- **Separate Ledger & Program Spend Aggregation:**
  - Historical EXP-06 ledger (`outputs/exp06/usage-ledger.json`): read-only, untouched (`12/12` calls, `47,512` tokens, **`RM 0.621633`**).
  - EXP-09 dedicated ledger (`outputs/exp09/usage-ledger-exp09.json`): records pre-dispatch `potentially-chargeable-unknown-usage` reserves before network I/O, overwrites with measured usage (`promptTokensDetails` & `candidatesTokensDetails` captured when returned by SDK, `null` otherwise), and emits `combinedProgramSpend`.
  - **Combined Worst-Case Program Expenditure (EXP-06 actual + EXP-09 ceiling):** **`RM 1.613750`** (expected actual combined spend `~RM 0.95–1.10`, well inside the project's `RM 35.00` monthly cap).
- **Operational Safeguards Preserved:** Dedicated lockfile (`outputs/exp09/live-run-exp09.lock`), isolated v2 live cache (`outputs/exp09/cache-live/` rejecting v1 and mock entries), secret redaction (`sanitizeSecrets`), and non-inference `models.list()` logged separately from the 6-request budget.
- **Multi-Visual Escalation Gate (Case 2):** If Case 2 (`exp09-case-2-pdf-multi-visual`) misses required symbols/structure from either the Gaussian integral or the quadratic formula in a single full-page response, targeted crops (`B-crop-only`) MUST remain the mandatory production default with automatic dense-page escalation disabled.

### 3. Manual Operator Execution Commands (PowerShell)

Run only when ready to authorize up to 6 live Gemini API requests (`<= RM 2.00` ceiling):

```powershell
# 1. Inspect the pre-generated dry-run manifest & projections first (0 API calls)
pnpm run exp09:dry-run

# 2. Authorize and execute EXP-09-LIVE sequentially (separate ledger: outputs/exp09/usage-ledger-exp09.json)
$env:GEMINI_API_KEY = "<YOUR_PROJECT_API_KEY>"
$env:PAPERFORGE_GEMINI_MODEL = "gemini-4-hydrogen"
$env:PAPERFORGE_LIVE_MODE = "true"
$env:PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER = "true"
$env:PAPERFORGE_EXP09_LIVE_AUTHORIZED = "true"
$env:PAPERFORGE_EXP09_MAX_LIVE_REQUESTS = "6"
$env:PAPERFORGE_EXP09_MAX_ESTIMATED_SPEND_MYR = "2.00"
$env:PAPERFORGE_USD_TO_MYR_RATE = "4.20"

pnpm run exp09:live

# 3. Clear temporary shell credentials after execution
Remove-Item Env:GEMINI_API_KEY, Env:PAPERFORGE_EXP09_LIVE_AUTHORIZED, Env:PAPERFORGE_LIVE_MODE -ErrorAction SilentlyContinue
```

---

## C. Remaining Production Limitations

1. **Ubuntu Linux Compatibility Not Yet Executed (Section 13):**
   - Checked host availability via `wsl -l -q` → returned `Wsl/E_ACCESSDENIED`. Per workspace rules, WSL was not installed or reconfigured. Linux compatibility is therefore **NOT claimed as tested**.
   - **Required Ubuntu 24.04 CI Smoke Verification (before production rollout):**
     ```bash
     node -v && pnpm -v
     pnpm install --frozen-lockfile
     pnpm run typecheck && pnpm run build
     pnpm run generate:synthetic
     pnpm run exp08:generate-fixtures
     node dist/run-pdfjs.js --file fixtures/synthetic-eval.pdf
     pnpm run exp06:test-reliability
     pnpm run exp07:test
     pnpm run exp08:test
     pnpm run exp09:test
     ```
     Specifically verify `@napi-rs/canvas@1.2.1` prebuilt `linux-x64-gnu` native binary loading, `pdfjs-dist@6.5.438` `cmaps`/`standard_fonts` path resolution, and headless PNG/JPEG/WebP/GIF rendering on Ubuntu 24.04 without system X11/font regressions.
2. **Real-World Academic DOCX/PPTX Fixtures Not Yet Evaluated (Section 14):**
   - `fixtures/` currently contains only private PDFs and synthetic `.docx`/`.pptx` fixtures; no real academic `.docx`/`.pptx` files were provided.
   - **Recommended Real-Office Validation Checklist (for project owner local testing, never upload externally):**
     1. *Word exam paper (5–15 pages):* multi-level numbering (`1(a)(i)`), OMML equations, merged rubric table, headers/footers, and embedded figures.
     2. *Word document with legacy artifacts:* floating text boxes, tracked changes (`w:del`/`w:ins`), footnotes, and EMF/MathType OLE equations.
     3. *PowerPoint STEM lecture deck (20–40 slides):* reordered slides, custom theme master/layout boilerplate, repeated university logo, speaker notes, and embedded JPEG/PNG diagrams.
     4. *PowerPoint diagram-heavy deck:* native XML charts (both cached and Excel-linked), nested/rotated grouped shapes, SmartArt diagrams, and editable connector flowcharts.
     5. *Edge-case Office files:* password-protected `.docx`/`.pptx`, legacy `.doc`/`.ppt`, and an oversized image slide (`> 10 MiB` or `> 16 MP`).
3. **Hard Deadline Enforcement Requires External Worker Termination (Section 7):**
   - Cooperative `AbortSignal` checks cleanly interrupt **between** PDF pages, **between** 64 KB ZIP stream chunks, and **during** async network calls (`fetch` / SDK `abortSignal`).
   - However, synchronous single-threaded CPU work in Node.js—specifically `@xmldom/xmldom` `parseFromString` on deeply nested XML, a single synchronous `fflate` DEFLATE inflate chunk, or an individual synchronous `@napi-rs/canvas` / PDF.js page paint loop—**cannot** be preempted by an in-process `AbortSignal`. Production MUST execute native document extraction inside a dedicated `worker_threads` worker (or isolated child process) with a supervisor timer calling `worker.terminate()` to enforce hard wall-clock deadlines and guarantee memory reclamation.
4. **Intentional Non-Rendered Office Visuals:** SmartArt, OLE objects, EMF/WMF/SVG/TIFF graphics, floating Word layout anchors, rotated/flipped PPTX group geometry, uncached externally linked charts, and pixel rendering of editable PowerPoint vector diagrams remain unsupported natively and rely on explicit `unresolved-visual` notices guiding educators to **Export to PDF**.

---

## D. Recommended Architecture, Unified Safety Policy & Production Handoff Inventory

### 1. Recommended Unified Production Safety & Processing Limits (Provisional — Pending DEC-002 Approval)

> **Status:** Recommended engineering defaults aligned to PaperForge's Node.js 24 TypeScript modular monolith + SQLite architecture. These are **NOT** yet approved production settings.

| Limit Category | Recommended Policy | Enforcement Layer | Cancellation / Termination Requirement |
| :--- | :--- | :--- | :--- |
| **Max uploaded file size** | `25 MiB` (configurable up to `50 MiB` for large decks) | Hono streaming upload + pre-open `stat` | Abort HTTP upload stream before disk commit |
| **Max document pages / slides** | `100` PDF pages / `150` PPTX slides | Adapter post-header guard | Fail fast before per-page rendering |
| **Max ZIP entries (OOXML)** | `2,000` entries | Streaming `fflate.Unzip` `onfile` | Cooperative throw + `entries.clear()` |
| **Max total actual inflated bytes** | `100 MiB` | Streaming `fflate.Unzip` `ondata` (actual inflated bytes) | Cooperative throw + `entries.clear()` |
| **Max per-entry inflated bytes** | `25 MiB` (XML parts capped at `15 MiB`) | Streaming `fflate.Unzip` `ondata` + `parseSafeXml` | Cooperative throw; XML DOM requires **worker termination** for pathological nesting |
| **Max image pixels & encoded bytes** | `16,000,000` px (`4000×4000`) & `10 MiB` | Magic-byte header inspect before decode/canvas alloc | Reject pre-decode; canvas render needs **worker termination** if stalled |
| **Max extracted characters & segments** | `500,000` chars / `10,000` content blocks per source | Post-adapter normalization accumulator | Cap deterministically with `partial` truncation warning |
| **Max visual AI requests / document** | `20` default (`30` hard ceiling; `0` in native-only) | `RequestBudgetGuard` sequential pre-dispatch | Cooperative abort + partial result preservation |
| **Extraction deadlines** | Native worker: `60 s` hard wall-clock; Vision call: `45 s` / request, `5 min` doc total | Supervisor timer + per-call `AbortController` | **External `worker.terminate()`** for native worker; `AbortSignal` for Gemini HTTP |
| **Concurrent extraction limits** | `2` concurrent native workers / host (`1` per educator); `1` sequential vision stream / document (`<= 4` global) | Bounded in-process queue + SQLite job lease | Prevents RSS spikes (`~300 MB/PDF worker`) and API burst 429s |

### 2. Concise Production Handoff Inventory (Section 15)

1. **Selected Production Dependencies:**
   - `pdfjs-dist@6.5.438` (Apache-2.0) — Native PDF text, operator-list, and page geometry extraction.
   - `@napi-rs/canvas@1.2.1` (MIT) — Cross-platform Skia canvas for PDF rendering/crops and safe static GIF/BMP → PNG transcoding (zero system Cairo/Pango build dependencies).
   - `fflate@0.8.3` (MIT) — Zero-dependency streaming ZIP/DEFLATE with CVE-2026-45820 patched.
   - `@xmldom/xmldom@0.9.12` (MIT) — Zero-dependency strict W3C XML DOM with CVE-2026-83609/83612/83618 patched.
   - `@google/genai@3.7.0` (Apache-2.0) — Official Gemini SDK (`gemini-4-hydrogen`, `ThinkingLevel.LOW`, `MEDIA_RESOLUTION_HIGH`, `retryOptions: { attempts: 1 }`).
   - `zod@4.6.7` (MIT) — Strict response schema validation and JSON Schema generation.
2. **Experimental Modules Suitable for Clean Adaptation (Not Wholesale Merge):**
   - `src/geometry.ts` + `src/region-detector.ts` + `src/pdfjs-extractor.ts` → `PdfIngestionAdapter` (remove laboratory overlay image writing).
   - `src/exp08/ooxml-security.ts` + `src/exp08/docx-adapter.ts` + `src/exp08/pptx-adapter.ts` → `OoxmlSecurityCore`, `DocxIngestionAdapter`, `PptxIngestionAdapter`.
   - `src/exp09/image-mime.ts` → `ProviderImageNormalizer`.
   - `src/exp07/dedup.ts` + `src/exp07/prompt-v2.ts` + `src/exp07/schema.ts` (v2 payload validation) → `VisualExtractionNormalizer`.
   - `src/exp06/gemini-provider.ts` + `src/exp06/pricing.ts` + `src/exp06/budget.ts` (adapted from JSON ledger to SQLite usage accounting).
3. **Essential Regression Fixtures to Carry Forward:**
   - Tracked ground-truth JSON specifications (`fixtures/synthetic-eval.expected.json`, `fixtures/exp08-docx-expected.json`, `fixtures/exp08-pptx-expected.json`, `fixtures/exp09-reference-expectations.json`) and deterministic fixture generators (`src/generate-synthetic.ts`, `src/exp08/generate-office-fixtures.ts`) invoked in test setup—never committing binary PDFs/Office files or private educator exams.
4. **Reusable Test Scenarios:**
   - All 13 OOXML security controls (`src/exp08/test-office.ts`), MIME/derived-PNG + nested/rotated PPTX + DOCX locator checks (`src/exp09/test-acceptance.ts`), conservative dedup + replay/provider failure isolation + blank-page/scan routing (`src/exp07/test-pipeline.ts`), and pre-dispatch budget/spend/injection/schema-rejection tests (`src/exp06/test-reliability.ts`).
5. **Security Safeguards Required in Production:**
   - Magic-byte container & image verification; streaming actual inflated-byte bounds; Zip-Slip & duplicate-entry rejection; DTD/XXE & external `.rels` blocking; OLE2 encrypted/legacy binary rejection; app-controlled asset filenames; untrusted native-context XML delimiting + prompt-injection canary validation; `sanitizeSecrets` across logs/errors; zero hidden SDK retries.
6. **Laboratory Utilities That MUST Remain Outside Production:**
   - `python/` (PyMuPDF & Docling benchmarks), `src/aggregate-metrics.ts`, `src/run-pdfjs.ts`, `src/exp06/run-exp06.ts`, `src/exp07/run-corpus.ts`, `src/exp07/replay-provider.ts`, `src/exp09/run-exp09.ts`, file-based JSON caches/lockfiles/ledgers (`outputs/`), and mock providers (test-only dev harness).
7. **Required `SourceDocument` Contract Amendments:**
   - Add discriminated `SourceLocation` union (`pdf` | `docx` | `pptx`), make `physicalPageNumber` / `physicalPageCount` nullable for DOCX/PPTX, add `auxiliaryBlocks` (headers/footers/comments/footnotes/speaker notes), add `headerCells` on merged tables, add `chartObservations` (`v2`), and add explicit `unresolved-visual` + `derivedImage` asset metadata.
8. **Required Asset & Provenance Persistence Design (SQLite + Local Blob Store):**
   - Immutable `source_snapshots` table (document SHA-256, detected MIME, `extractionStatus`, status reasons, JSON snapshot), `source_visual_assets` table (content-addressed `asset_sha256`, `original_mime`, optional `derived_png_sha256` + transformation metadata, `source_location_json`), and `ai_usage_ledger` table (transactional pre-dispatch reserve + actual `usageMetadata` + modality counts) replacing local JSON files.
9. **Required HTTP Upload Integration (Hono):**
   - Stream multipart uploads with hard byte cap (`25 MiB`), compute SHA-256 while writing to temp quarantine, sniff magic bytes before enqueueing an async ingestion job (`202 Accepted` + job polling/SSE), never blocking HTTP request threads on PDF/Office extraction or Gemini latency.
10. **Required Extraction Worker & Cancellation Design:**
    - Run native PDF/DOCX/PPTX adapters inside a bounded `worker_threads` pool (`maxWorkers = 2`) with a hard `60 s` supervisor kill (`worker.terminate()`) + temp-file cleanup on exit, returning structured blocks and asset paths to the main process, which then runs sequential bounded Gemini extraction via `AbortController`.
11. **Outstanding Platform Verification:**
    - Ubuntu 24.04 CI smoke run (Section C.1) and real-world academic DOCX/PPTX spot-check (Section C.2).

---

## E. Required Canonical Contract Decisions (Open for DEC-002 Approval)

This laboratory milestone does **not** approve `DEC-002`. Before production coding starts, the project owner should explicitly decide:

1. **Canonical `SourceLocation` & Nullable Page Numbers:** Confirm discriminated `SourceLocation` (`pdf` / `docx` / `pptx`) and `physicalPageNumber: number | null` inside PaperForge's shared Zod contracts.
2. **Auxiliary Content Policy:** Confirm whether `auxiliaryBlocks` (DOCX headers/footers/comments/footnotes, PPTX speaker notes) are excluded from default Module 1/2/4 generation prompts with an opt-in educator toggle for speaker notes.
3. **Dense-Page Routing Default (Pending `EXP-09-LIVE` Case 2):** Confirm `B-crop-only` remains the sole default localized visual strategy unless `EXP-09-LIVE` Case 2 demonstrates lossless multi-object full-page recovery.
4. **Educator Fallback UX for Unrendered Office Visuals:** Confirm V1 relies strictly on actionable **"Export to PDF"** educator warnings for SmartArt, OLE, EMF/WMF, and editable vector slides, deferring headless LibreOffice conversion to a future milestone.
5. **Production Spend & Rate-Limit Ceilings:** Ratify or adjust the provisional limits in Section D.1 (`25 MiB` file cap, `100` pages / `150` slides, `20` visual calls/doc, monthly/per-user AI cost ceilings).
6. **Real-Office & Ubuntu Gate:** Decide whether to execute `EXP-09-LIVE`, Ubuntu 24.04 CI smoke check, and 5-file real Office spot-check strictly before merging the first production ingestion PR.

---

## F. Proposed Production Implementation Sequence

1. **Phase 1 — Canonical Contracts & Persistence Schema:** Amend PaperForge shared Zod `SourceDocument` contracts (`SourceLocation`, `auxiliaryBlocks`, `chartObservations`, `DerivedImageRecord`, `unresolved-visual`) and add SQLite migrations for immutable snapshots, visual assets, and transactional AI usage ledger.
2. **Phase 2 — Extraction Worker Pool & Security Core:** Port `OoxmlSecurityCore`, `ProviderImageNormalizer`, and magic-byte container dispatch into a `worker_threads` runner with hard wall-clock `worker.terminate()` supervision and Ubuntu 24.04 CI checks.
3. **Phase 3 — Native Adapters (PDF, DOCX, PPTX):** Port `PdfIngestionAdapter` (PDF.js + `@napi-rs/canvas` + region detector), `DocxIngestionAdapter`, and `PptxIngestionAdapter`, verifying `native-only` end-to-end with zero AI calls.
4. **Phase 4 — Multimodal Extraction Service:** Port `GeminiExtractionProvider` (`exp07-prompt-v2`, `exp07-response-v2`, widened raster MIME support, conservative dedup, SQLite transactional pre-dispatch spend guard, zero hidden retries).
5. **Phase 5 — Hono Upload & Async Job Pipeline:** Wire streaming multipart upload (`25 MiB` cap), magic-byte validation, async job queue, cancellation endpoint, and content-addressed asset serving.
6. **Phase 6 — Educator Review UI & Telemetry:** Surface `ready | partial | unusable` badges, inline unresolved-visual cards with **"Export to PDF"** guidance, auxiliary-content opt-in toggle, and real-world latency/token telemetry.

---

## G. Commands Executed and Files Modified

### Key Commands Executed

```powershell
# Baseline, fixture, and Linux availability checks
git status -s; git log --oneline -n 6; Get-ChildItem -Name fixtures
wsl -l -q   # Returned Wsl/E_ACCESSDENIED (Linux unavailable; not installed)

# Build and full local verification (0 external API calls)
pnpm run typecheck
pnpm run build
node dist/exp09/test-acceptance.js
node dist/exp08/test-office.js
node dist/exp06/test-reliability.js
node dist/exp07/test-pipeline.js
node dist/exp09/run-exp09.js --mode dry-run

# Native-only and mock-hybrid CLI smoke tests across all 3 formats
node dist/exp07/cli.js --file fixtures/synthetic-eval.pdf --mode native-only --out outputs/exp09/smoke
node dist/exp07/cli.js --file fixtures/synthetic-eval.pdf --mode mock-hybrid --out outputs/exp09/smoke
node dist/exp07/cli.js --file fixtures/synthetic-eval.docx --mode native-only --out outputs/exp09/smoke
node dist/exp07/cli.js --file fixtures/synthetic-eval.docx --mode mock-hybrid --out outputs/exp09/smoke
node dist/exp07/cli.js --file fixtures/synthetic-eval.pptx --mode native-only --out outputs/exp09/smoke
node dist/exp07/cli.js --file fixtures/synthetic-eval.pptx --mode mock-hybrid --out outputs/exp09/smoke
```

### Files Added and Modified

- **Added (Tracked):**
  - [src/exp09/image-mime.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp09/image-mime.ts) — Magic-byte MIME verification, Gemini compatibility check, and provenance-preserving static GIF/BMP → derived PNG conversion.
  - [src/exp09/exp09-config.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp09/exp09-config.ts) — `EXP-09-LIVE` authorization gate (`<= 6` reqs, `<= RM2.00`), read-only historical EXP-06 ledger aggregation, and isolated v2 cache.
  - [src/exp09/run-exp09.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp09/run-exp09.ts) — Six-case `EXP-09-LIVE` dry-run, mock, and gated live runner with v2 prompt/schema evaluation and modality usage capture.
  - [src/exp09/test-acceptance.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp09/test-acceptance.ts) — EXP-09 acceptance test suite (`7/7` passed, `fetchCalls=0`).
  - [fixtures/exp09-reference-expectations.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp09-reference-expectations.json) — Independently specified 6-case synthetic expectations (incl. Case 2 multi-visual inventory).
  - [experiment-09-report.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/experiment-09-report.md) — This acceptance & production handoff report.
- **Modified (Tracked):**
  - [src/exp06/provider.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/provider.ts) — Widened `imageMimeType` to `SupportedGeminiImageMime` (`png | jpeg | webp | heic | heif`).
  - [src/exp07/schema.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/schema.ts) — Added optional `DerivedImageRecord` on `VisualAssetRecord`.
  - [src/exp07/prompt-v2.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/prompt-v2.ts) — Format-honest `sourceLocation` metadata in v2 user prompts (zero fabricated page numbers for DOCX/PPTX).
  - [src/exp07/pipeline.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/pipeline.ts) — Uniform `sourceLocation` on PDF blocks/assets + `AbortSignal` propagation to `extractWithPdfJs`.
  - [src/pdfjs-extractor.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/pdfjs-extractor.ts) — Added cooperative `abortSignal` support & `loadingTask.destroy()` cleanup.
  - [src/exp08/ooxml-security.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/ooxml-security.ts) — Added WebP `VP8`/`VP8L` dimension parsing, `HEIC`/`HEIF` magic detection, and `entries.clear()` cleanup on abort/error.
  - [src/exp08/pptx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/pptx-adapter.ts) — Exact nested `<p:grpSp>` affine transform composition + safe `slide-level` fallback for rotated/flipped/degenerate transforms.
  - [src/exp08/docx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/docx-adapter.ts) — Dedicated `textbox[1..K]` counter, XML-aligned header/footer `<w:p>` indices, footnote/endnote separator exclusion.
  - [src/exp08/office-pipeline.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/office-pipeline.ts) — Wired `validateAndPrepareProviderImage`, derived PNG recording, DOCX merged `headerCells`, and format-honest prompts.
  - [package.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/package.json) & [README.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/README.md) — Added `exp09:*` scripts and EXP-09 handoff documentation.
- **Generated Locally (Gitignored):** `outputs/exp09/dry-run-manifest.json`, `outputs/exp09/mock-results.json`, `outputs/exp09/acceptance-test-results.json`, `outputs/exp09/inputs/**`, `outputs/exp09/smoke/**`, `tmp/exp09-tests/**`.
