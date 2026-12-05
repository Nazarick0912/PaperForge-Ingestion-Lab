# PaperForge — Hybrid Document Ingestion Production Handoff (`DEC-002`)

**Date:** 2026-12-04  
**Source Laboratory:** `PaperForge-Ingestion-Lab` (EXP-05 through EXP-09C)  
**Target Architecture:** PaperForge TypeScript Modular Monolith (`React`, `Vite`, `Hono`, `Node.js 24 ESM`, `Zod`, `SQLite`, `pnpm`)  
**Approval Status:** Laboratory evidence complete (`18/18` live Gemini calls, `56/56` automated lab tests across EXP-06–EXP-09, `RM0.961537` total lab spend). **Awaiting formal `DEC-002` sign-off before modifying the production PaperForge repository.**

---

## 1. Selected Production Dependency Candidates

All six dependencies are pinned, zero-Python, zero-Office/LibreOffice, cross-platform Node.js 24 ESM packages verified with `0` `pnpm audit` vulnerabilities:

| Package | Pinned Lab Version | License | Role in Production | Key Security / Operational Rationale |
| :--- | :--- | :--- | :--- | :--- |
| `pdfjs-dist` | `6.5.438` | Apache-2.0 | Native PDF text, operator-list geometry, and page rendering | Local `cmaps`, `standard_fonts`, `iccs`, `wasm`; `useWorkerFetch: false`, `enableXfa: false`. |
| `@napi-rs/canvas` | `1.2.1` | MIT | PDF page/region crop rendering & static `GIF`/`BMP` → `PNG` conversion | Prebuilt Skia binaries for Windows & Ubuntu Linux; zero native system Cairo/Pango compile step. |
| `fflate` | `0.8.3` | MIT | Bounded streaming OOXML ZIP/DEFLATE extraction | Zero transitive deps (`796 KB`); patches **CVE-2026-45820** (ZIP64 infinite-loop DoS). |
| `@xmldom/xmldom` | `0.9.12` | MIT | Strict OOXML XML DOM parsing | Zero transitive deps (`440 KB`); patches **CVE-2026-83609 / 83612 / 83618** (XML injection/DoS). |
| `@google/genai` | `3.7.0` | Apache-2.0 | Targeted multimodal extraction (`gemini-4-hydrogen`) | Official SDK exposing `usageMetadata.promptTokensDetails`, structured JSON schema, `thinkingConfig`, `mediaResolution`, and `retryOptions: { attempts: 1 }`. |
| `zod` | `4.6.7` | MIT | Strict extraction payload validation & JSON Schema emission | Already accepted in PaperForge's core architecture. |

*Rejected candidates (do not re-introduce):* `PyMuPDF` / `Docling` (Python runtime/weight overhead), `officeparser@8.9.0` (`37.9 MB`, mandatory `tesseract.js`, hard-pinned `pdfjs-dist`), `mammoth@1.13.0` (DOCX-only, discards OMML/provenance), LibreOffice headless conversion (deferred from V1).

---

## 2. Reusable Laboratory Components: Copy vs. Adapt Guidance

**Do NOT merge `PaperForge-Ingestion-Lab` wholesale into production.** Port and adapt strictly the proven core modules:

| Domain | Laboratory Source Module(s) | Production Target Module | Disposition (Copy vs. Adapt) |
| :--- | :--- | :--- | :--- |
| **PDF Geometry & Detection** | `src/geometry.ts`, `src/region-detector.ts` | `ingestion/pdf/geometry.ts`, `region-detector.ts` | **Copy core logic;** strip lab-only debug fields if unused. |
| **PDF Extractor** | `src/pdfjs-extractor.ts` | `ingestion/pdf/pdfjs-adapter.ts` | **Adapt:** remove annotated overlay PNG generation (`writeImages` debug overlays), keep crop/fullpage PNG buffers, preserve `pdfjs-dist@6.x` `OPS.constructPath` defensive guard + `finally { cleanup(); destroy(); }`. |
| **OOXML Security Core** | `src/exp08/ooxml-security.ts` | `ingestion/office/ooxml-security.ts` | **Copy & harden:** preserve 64 KB streaming actual-inflated byte counters, traversal/duplicate checks, DTD/XXE block, OLE2 rejection, magic-byte sniffing, and `entries.clear()` cleanup. |
| **DOCX Native Adapter** | `src/exp08/docx-adapter.ts` | `ingestion/office/docx-adapter.ts` | **Adapt:** add explicit `w:del` tracked-deletion filtering (skipping struck-out revisions in default mode) and keep `physicalPageNumber: null`, OMML math, merged tables (`headerCells`), and `auxiliaryBlocks`. |
| **PPTX Native Adapter** | `src/exp08/pptx-adapter.ts` | `ingestion/office/pptx-adapter.ts` | **Copy core logic:** keep `<p:sldIdLst>` slide ordering, master/layout exclusion, nested `<p:grpSp>` affine composition + rotated/flipped `slide-level` fallback, repeated corner-logo suppression, native XML charts, connector graphs, and speaker notes. |
| **Image MIME & Conversion** | `src/exp09/image-mime.ts` | `ingestion/media/image-normalizer.ts` | **Adapt:** write original & derived PNGs through PaperForge's content-addressed asset store rather than ad-hoc local output paths. |
| **Prompt, Schema & Dedup** | `src/exp07/prompt-v2.ts`, `src/exp07/schema.ts` (v2 payload), `src/exp07/dedup.ts` | `ingestion/vision/prompt-v2.ts`, `payload-v2.ts`, `dedup.ts` | **Copy core logic:** keep `exp07-prompt-v2`, `exp07-response-v2` (with `chartObservations`), `validateVisualResponseStrict`, and conservative page-scoped dedup. |
| **Gemini Provider & Pricing** | `src/exp06/gemini-provider.ts`, `src/exp06/pricing.ts`, `src/exp06/config.ts` (`sanitizeSecrets`) | `ingestion/vision/gemini-provider.ts`, `pricing.ts` | **Adapt:** keep `retryOptions: { attempts: 1 }`, `promptTokensDetails` capture, `sanitizeSecrets`, and explicit model verification; update `projectMaxRequestCost` image token ceiling only if desired (legacy tiling is safely ~2.9× conservative). |
| **Budget & Usage Tracking** | `src/exp06/budget.ts`, `src/exp06/ledger.ts`, `src/exp06/lock.ts` | `ingestion/vision/usage-guard.ts` (SQLite-backed) | **Adapt (replace storage):** replace local JSON ledger/lockfile with transactional SQLite `ai_usage_ledger` rows implementing the exact same pre-dispatch reserve → measured update state machine. |

### Laboratory Utilities That MUST Remain Outside Production

- `python/` (`pymupdf_extractor.py`, `docling_extractor.py`, `prefetch_docling_models.py`, Python safety scripts, `requirements-*.txt`)
- `src/run-pdfjs.ts`, `src/aggregate-metrics.ts`, `src/exp06/run-exp06.ts`, `src/exp07/run-corpus.ts`, `src/exp07/cli.ts`, `src/exp07/replay-provider.ts`, `src/exp09/run-exp09.ts`
- File-based JSON caches (`cache-live/`, `cache-mock/`), JSON ledgers (`usage-ledger*.json`), lockfiles (`*.lock`), and `outputs/` artifacts
- Mock providers (`mock-provider.ts`, `mock-provider-v2.ts`) — keep strictly in test suites, never bundled into runtime provider resolution

---

## 3. Unified Content, Provenance & Canonical `SourceDocument` Amendments

### Compatibility With Existing Accepted Contracts

- PaperForge's immutable `SourceDocument` snapshot model remains intact: native extraction produces deterministic, immutable content blocks, and visual AI observations append linked additive blocks without mutating native text.
- Existing PDF consumers reading `physicalPageNumber` continue working unchanged for PDF sources (`1..N`).

### Required Shared-Contract Amendments (For `DEC-002` Review)

1. **Discriminated `SourceLocation` Union:**
   - `pdf`: `{ format: "pdf", physicalPageNumber: number }`
   - `docx`: `{ format: "docx", structuralId: string, section: "body" | "header" | "footer" | "comment" | "footnote" | "endnote" | "floating-textbox", bodyOrderIndex?: number, bodyParagraphIndex?: number }`
   - `pptx`: `{ format: "pptx", slideNumber: number, slidePartPath: string, shapeId?: string, shapeName?: string, section: "slide-body" | "speaker-notes" }`
2. **Nullable Page Metadata:** Change `physicalPageNumber` and `physicalPageCount` to `number | null` (populated for PDF only; strictly `null` for DOCX/PPTX so page breaks are never fabricated). Add optional `slideCount` and `docxBodyElementCount`.
3. **Structured Content Block Extensions:**
   - `auxiliaryBlocks`: strictly isolated DOCX headers/footers/comments/footnotes/floating text boxes and PPTX speaker notes (`isAuxiliary: true`).
   - `table.headerCells?: UnifiedTableCell[]`: preserves merged header `colSpan`/`rowSpan` alongside `headers: string[]`.
   - `chart-observation` (`ChartObservationSchema`): structured v2 chart observations with explicit `approximatedValues[]` and `uncertain: boolean`.
   - `unresolved-visual`: explicit reason codes (`ai-disabled-native-only`, `unsupported-ooxml-visual`, `unsupported-media-format`, `external-media-blocked`, `oversized-image`, `provider-failed`, `validation-failed`, `cancelled-or-budget-stopped`).
4. **Visual Asset & Provenance Metadata:** Add `DerivedImageRecord` (`derivedRelativePath`, `derivedMimeType`, `derivedImageSha256`, `transformation`, `sourceMimeType`, `sourceImageSha256`, `reason`) plus `origin` enum distinguishing native XML/PDF, OMML, native PPTX chart, and live AI vision.

---

## 4. Persistence, Worker Isolation, HTTP Upload & Budget Controls

### 1. Original File & Visual Asset Persistence (SQLite + Blob Store)

- **Blob Store (local filesystem / volume):** Content-addressed by SHA-256 (`storage/blobs/<sha256[0..2]>/<sha256>`). Never use uploaded filenames or raw ZIP entry paths on disk.
- **SQLite Tables:**
  - `source_documents`: `id`, `original_filename`, `detected_mime`, `file_sha256`, `file_size_bytes`, `extraction_status` (`ready | partial | unusable`), `status_reasons_json`, `snapshot_json` (immutable once finalized), `created_at`.
  - `source_visual_assets`: `id`, `source_document_id`, `region_id`, `asset_kind`, `source_location_json`, `original_blob_sha256`, `original_mime`, `width_px`, `height_px`, `encoded_bytes`, `derived_blob_sha256` (nullable), `derived_transformation_json` (nullable), `supported_for_vision`.
  - `ai_usage_ledger`: `attempt_id` (PK), `source_document_id`, `region_id`, `model_id`, `returned_model_version`, `prompt_version`, `schema_version`, `status` (`reserved | measured | unknown-usage-reserve | failed`), `projected_max_cost_myr`, `input_tokens`, `input_text_tokens`, `input_image_tokens`, `output_tokens`, `thinking_tokens`, `estimated_cost_usd`, `estimated_cost_myr`, `duration_ms`, `created_at`.

### 2. Worker Isolation, Enforceable Deadlines & Concurrency Limits

> **Provisional Policy (Pending `DEC-002` Approval — NOT yet approved production settings):**

- **Mandatory `worker_threads` Isolation:** Execute PDF.js, `@napi-rs/canvas`, `fflate`, and `@xmldom/xmldom` inside a bounded `worker_threads` pool (`maxWorkers = 2` per host; `1` active ingestion per educator).
- **Hard Wall-Clock Termination:** Cooperative `AbortSignal` handles async steps and chunk/page boundaries, while a supervisor timer (`60 s` native deadline) calls `worker.terminate()` to preempt synchronous XML DOM parsing, single-chunk inflate, or pathological PDF rendering and reclaim native Skia/V8 buffers cleanly.
- **Recommended Common Limits:** `25 MiB` upload cap (`50 MiB` max configurable), `100` PDF pages / `150` PPTX slides, `2,000` ZIP entries, `100 MiB` total actual inflated bytes, `25 MiB` per-entry inflated bytes (`15 MiB` XML), `16 MP` / `10 MiB` per image, `500,000` chars / `10,000` blocks per document, `20` default (`30` hard max) visual AI calls per document, `45 s` per Gemini request (`5 min` document total), sequential vision dispatch per document (`<= 4` global in-flight vision requests).

### 3. Upload Validation & Hono HTTP Integration

1. `POST /api/sources/upload`: Stream multipart upload to a temporary quarantine file with hard byte cutoff (`25 MiB`) while computing SHA-256 incrementally.
2. Sniff container magic bytes (`%PDF-`, `PK\x03\x04` + `[Content_Types].xml`, reject `D0 CF 11 E0` OLE2 encrypted/legacy `.doc`/`.ppt` with HTTP `422` and educator guidance).
3. Persist original blob + `source_documents` row in `queued` state and immediately return `202 Accepted` with `{ jobId, sourceId }` (never block HTTP workers on extraction or Gemini I/O).
4. Expose `GET /api/sources/:id/status` (polling or SSE), `POST /api/sources/:id/cancel` (triggers `AbortSignal` / `worker.terminate()`), and authenticated `GET /api/sources/:id/assets/:assetId` serving original assets with `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`.

### 4. API Configuration, Authorization & Budget Controls

- Load `GEMINI_API_KEY` solely from server environment/secret manager; never expose to Vite/React client bundles or logs (`sanitizeSecrets`).
- Pin `modelId: "gemini-4-hydrogen"`, `ThinkingLevel.LOW`, `MEDIA_RESOLUTION_HIGH`, `temperature: 0`, `maxOutputTokens: 2048`, `retryOptions: { attempts: 1 }`; refuse unpriced models and refuse silent model substitution.
- Enforce **pre-dispatch transactional spend reservation** in SQLite (`committed + projectedMaxNext <= cap`) BEFORE every `generateContent` call; if a call times out or fails without `usageMetadata`, retain its `projectedMaxCostMyr` as a potentially chargeable reserve rather than zeroing it.
- Keep `B-crop-only` default, `A-full-page` strictly for scans/unsupported-ops/manual fallback, and automatic dense-page escalation **disabled**.

---

## 5. Essential Tests, Ubuntu CI & Real-Document Validation

### 1. Essential Regression Tests to Port

- **Deterministic Fixture Generators:** Port `src/generate-synthetic.ts` and `src/exp08/generate-office-fixtures.ts` as test-setup helpers alongside tracked expected JSON files (never commit binary PDFs/Office docs).
- **Must-Keep Suites:**
  1. OOXML 13-control security suite (forged-header ZIP bomb, total inflated cap, Zip-Slip, duplicate paths, DTD/XXE, malformed XML, `TargetMode="External"`, OLE2 encrypted/legacy rejection, 16 MP pixel cap, `AbortSignal`).
  2. Multi-MIME & derived-PNG suite (`PNG`/`JPEG`/`WebP` direct, `GIF`/`BMP` derived PNG with intact original hash, `EMF`/`SVG`/`TIFF`/spoof rejection).
  3. Geometry & provenance suite (PDF rotation/CropBox/physical pages, PPTX reordered `<p:sldIdLst>`, 2-level nested `<p:grpSp>` affine math, rotated/flipped group `slide-level` fallback, DOCX XML-aligned locators & `physicalPageNumber: null`).
  4. Vision reliability & normalization suite (v2 schema rejection, fabricated `regionId` rejection, prompt-injection canary block, partial failure isolation, conservative page-scoped dedup, pre-dispatch spend reservation & unknown-usage accounting, `0` external network calls in CI).

### 2. Mandatory Ubuntu 24.04 CI Smoke Verification (Not Yet Executed)

Linux execution was unavailable on this Windows host (`Wsl/E_ACCESSDENIED`). Run in Ubuntu 24.04 GitHub Actions / container before merging Phase 2:

```bash
node -v && pnpm -v
pnpm install --frozen-lockfile
pnpm run typecheck && pnpm run build
pnpm run generate:synthetic && pnpm run exp08:generate-fixtures
node dist/run-pdfjs.js --file fixtures/synthetic-eval.pdf
pnpm run exp06:test-reliability && pnpm run exp07:test && pnpm run exp08:test && pnpm run exp09:test
```

Confirm `@napi-rs/canvas@1.2.1` loads its `linux-x64-gnu` binary cleanly and produces legible crops/derived PNGs identically to Windows.

### 3. Real Educational Document Validation Checklist (Local Pre-Rollout)

Before production launch, locally test (without external upload unless explicitly authorized) at least 5 real educator Office files plus existing real PDFs:
1. Real university Word exam (multi-level numbering, OMML formulas, merged rubric table, headers/footers, embedded figures).
2. Real Word handout with floating text boxes, tracked revisions (`w:del`/`w:ins`), footnotes, and MathType OLE / EMF graphics.
3. Real STEM PowerPoint lecture deck (`20–40` slides, custom theme master/layout, repeated institution logo, speaker notes, JPEG/PNG diagrams).
4. Real PowerPoint deck with native XML charts (cached & Excel-linked), nested/rotated groups, SmartArt, and connector flowcharts.
5. Negative real-world edge cases: password-protected `.docx`/`.pptx`, legacy `.doc`/`.ppt`, and `>10 MiB` high-res photo slide.

---

## 6. Minimal Incremental Production Implementation Sequence

1. **Step 1 — Shared Contracts & DB Schema (`DEC-002` Approval Prerequisite):** Amend shared Zod `SourceDocument` contracts (`SourceLocation`, nullable page fields, `auxiliaryBlocks`, `headerCells`, `chartObservations`, `DerivedImageRecord`, `unresolved-visual`) and add SQLite migrations for `source_documents`, `source_visual_assets`, and `ai_usage_ledger`.
2. **Step 2 — Worker Pool, Blob Store & Security Core:** Implement content-addressed blob storage, `worker_threads` pool (`maxWorkers = 2`, `60 s` hard `worker.terminate()`), magic-byte dispatcher, `OoxmlSecurityCore`, and `ProviderImageNormalizer` with Ubuntu 24.04 CI verification.
3. **Step 3 — Native Adapters (`native-only` End-to-End):** Port `PdfIngestionAdapter`, `DocxIngestionAdapter` (with `w:del` skip), and `PptxIngestionAdapter`; verify all 3 formats persist immutable native snapshots and assets cleanly with `0` AI dependencies.
4. **Step 4 — Multimodal Vision Service:** Port `GeminiExtractionProvider` (`exp07-prompt-v2` / `v2`, multi-MIME, `promptTokensDetails` capture, conservative dedup, SQLite transactional pre-dispatch spend guard, `B-crop-only` default, `A-full-page` scan/fallback only, dense-page escalation disabled).
5. **Step 5 — Hono Upload & Job API:** Wire streaming `25 MiB` multipart upload, `202 Accepted` async job enqueue, status/SSE endpoint, cancellation endpoint, and sandboxed asset retrieval.
6. **Step 6 — Educator Review UI & Operational Guardrails:** Render `ready | partial | unusable` status banners, actionable **"Export to PDF"** prompts for unresolved SmartArt/OLE/EMF/vector slides, opt-in auxiliary/speaker-notes toggle, and cost/latency telemetry dashboards.
