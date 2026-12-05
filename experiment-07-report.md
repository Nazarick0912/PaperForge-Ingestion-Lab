# PaperForge — EXP-07 Experimental Report: Combined Hybrid Document Ingestion Prototype

**Experiment ID:** EXP-07  
**Scope:** Smallest reliable end-to-end local hybrid PDF ingestion prototype combining EXP-05 native extraction (`pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1` + deterministic region detector) with EXP-06 multimodal visual extraction architecture (`@google/genai@3.7.0`, `zod@4.6.7`, strict provenance, budget/validation guards) into a single CLI entry point and unified experimental educational source schema.  
**Related Decision:** `DEC-002` (Ingestion Architecture — **remains open**; this report does not independently finalize DEC-002 or begin production integration).  
**Git Baseline Verified:** Clean branch `Naz` built atop EXP-05 (`694a900`), EXP-06 (`ace32b9`..`baf617f`), preflight hardening (`531ec6a`), and EXP-06B post-inference evaluation (`7832ac1`).  
**External API Status:** **ZERO new live Gemini API calls executed.** Existing EXP-06 live artifacts (`outputs/exp06/live-results.json`, `outputs/exp06/usage-ledger.json` at `12/12` requests / `RM0.621633`, and `outputs/exp06/cache-live/`) were preserved completely untouched.

---

## A. Executive Summary

1. **Single Combined Prototype & CLI Delivered:** Implemented [src/exp07/pipeline.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/pipeline.ts) and [src/exp07/cli.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/cli.ts) supporting three zero-network execution modes (`native-only`, `mock-hybrid`, `recorded-replay`) while keeping live Gemini execution strictly gated.
2. **Exact Verified Replay of EXP-06 Live Responses:** In `recorded-replay` mode against `synthetic-eval.pdf`, the fresh EXP-07 PDF.js extraction produced **bit-for-bit identical `imageSha256` crop hashes** for all 4 EXP-06 synthetic cases (`case-1-diagram`, `case-2-flowchart`, `case-3-table`, `case-4-equation`), replaying `4/4` recorded `B-crop-only` live results with exact identity verification (`documentSha256`, `pageNumber`, `regionId`, `imageSha256`, `approach`, `modelId`, `promptVersion`, `responseSchemaVersion`, and model config). The remaining `5` non-recorded visual regions stayed explicitly marked `unresolved` (never silently mixed with mock output).
3. **Conservative Application-Side Deduplication & Revised Prompt v2:** Introduced `exp07-prompt-v2` / `exp07-response-v2` (removing EXP-06's aggressive model-side text-suppression rule and adding `chartObservations`), enforced strict cross-version replay refusal (`exp07-prompt-v2` refused to reuse recorded `exp06-prompt-v1` responses), implemented per-page conservative deduplication ([src/exp07/dedup.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/dedup.ts)), and fixed EXP-06's `duplicatedNativeTextLines` overlap metric in [src/exp06/run-exp06.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/run-exp06.ts).
4. **Full Local Corpus & Automated Verification:**
   - **EXP-06 reliability suite preserved:** **26/26 PASS** (`node dist/exp06/test-reliability.js`).
   - **EXP-07 combined pipeline test suite:** **14/14 PASS** covering all 15 behavioral requirements including zero `globalThis.fetch` calls (`fetchCalls = 0`).
   - **Local corpus evaluated (`37` PDF pages + pure-native demo across `12` runs):** Pure native PDF -> `ready`; `synthetic-eval.pdf` (native-only / replay / mock) -> `partial`; all 4 real educational PDFs (`Pdf Diagram/Math/Table/Scanned Exam Testing.pdf`) processed locally in `0.78–2.02 s` per document with zero external transmission.
5. **Cross-Platform Ubuntu Check:** Tested and verified on Windows 11 x64 (`Node v24.22.3`, `pnpm 11.29.0`, `TypeScript 6.0.3`). WSL/Ubuntu was unavailable in this environment (`Wsl/E_ACCESSDENIED`); therefore Ubuntu verification remains an explicit pre-DEC-002 requirement with exact reproduction commands documented in Section H.

---

## B. Final Pipeline Architecture

```mermaid
flowchart LR
  A["1. Input Validation\n(%PDF-, size, SHA-256)"] --> B["2. Native PDF.js Extraction\n(text, CTM ops, 150 DPI renders,\nnative-DPI scan fallbacks, crops)"]
  B --> C["3. Configurable Routing\n(native-only | targeted crop B |\noptional C | full-page A | blank)"]
  C --> D["4. Asset Registration\n(asset-manifest.json,\nSHA-256, filePresent check)"]
  D --> E["5. Mode-Gated Provider\n(native-only | mock-hybrid v2 |\nrecorded-replay v1 | live gated)"]
  E --> F["6. Strict Validation\n(Zod v1/v2, regionId,\nno dupes, no MAX_TOKENS)"]
  F --> G["7. Conservative Per-Page\nNormalization & Dedup\n(audit log preserved)"]
  G --> H["8. Unified Source Assembly\n(ordered blocks, provenance,\nready/partial/unusable status)"]
```

### Module Inventory (Reusing EXP-05 & EXP-06 Directly)
- **Reused EXP-05 modules:** [src/pdfjs-extractor.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/pdfjs-extractor.ts), [src/region-detector.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/region-detector.ts), [src/geometry.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/geometry.ts), [src/schema.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/schema.ts).
- **Reused & minimally enhanced EXP-06 modules:** [src/exp06/budget.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/budget.ts), [src/exp06/cache.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/cache.ts), [src/exp06/config.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/config.ts), [src/exp06/schema.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/schema.ts), [src/exp06/provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/provider.ts), [src/exp06/gemini-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/gemini-provider.ts) (added `promptTokensDetails` / `candidatesTokensDetails` capture; returns `null` when absent).
- **New EXP-07 modules (`src/exp07/`):**
  - [src/exp07/schema.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/schema.ts) — `exp07-unified-source-v1`, `exp07-asset-manifest-v1`, `exp07-response-v2` (adds `chartObservations`), strict validator.
  - [src/exp07/prompt-v2.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/prompt-v2.ts) — `exp07-prompt-v2` (removes model-side deduplication rule; adds chart & missing-arrowhead reporting guidance).
  - [src/exp07/dedup.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/dedup.ts) — conservative per-page normalization/deduplication & accurate `countTrueNativeTextOverlap()`.
  - [src/exp07/replay-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/replay-provider.ts) — strict read-only identity-verified EXP-06 recorded-live replay.
  - [src/exp07/mock-provider-v2.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/mock-provider-v2.ts) — deterministic v2 mock provider with fault modes for automated pipeline testing.
  - [src/exp07/pipeline.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/pipeline.ts) — single combined hybrid ingestion orchestrator (`ingestPdfHybrid`).
  - [src/exp07/cli.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/cli.ts) — single CLI entry point (`pnpm run exp07:ingest`).
  - [src/exp07/test-pipeline.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/test-pipeline.ts) & [src/exp07/run-corpus.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/run-corpus.ts) — automated verification & corpus evaluation runners.

---

## C. Routing Implementation and Remaining Assumptions

Every page emits a recorded `PageRoutingDecision` containing `routing`, `basePdfJsRouting`, `strategyApplied`, `reasons[]`, and `provisionalAssumptions[]`:

| Routing State | Trigger Conditions | Visual Jobs Created | Coordinates Stored |
|---|---|---|---|
| `native-only` | Clean native text, `0` non-decorative visual regions | `0` | Per native text block |
| `native-plus-regions` | Native text + localized visual region(s) (incl. conservative retention of `uncertain` regions by default) | `1` per region (`B-crop-only` default; `C` optional / `--context-uncaptioned` escape hatch) | Exact region `normalizedBbox` (`region-crop`) |
| `native-plus-full-page` | Unsupported visual PDF ops, corrupted PUA glyphs, dense math without isolated boxes, full-page raster + text, OR optional `--dense-threshold N` | `1` full-page render (`A-full-page`) | `{0,0,1,1}` (`full-page` only) |
| `full-page-vision` | Image-only / scanned page (negligible native text + visual coverage) | `1` full-page fallback at native scan DPI (`96 DPI` for scanned exam, no upscaling) | `{0,0,1,1}` (`full-page` only) |
| `blank-page` | Zero text and negligible non-white pixels | `0` | None |
| `failed` / `unresolved` | Page extraction failure or unresolved visual region(s) | Emits explicit `unresolved-visual` block(s) | Original region/page bbox preserved |

### Provisional Dense-Page Threshold (`>= 3` Regions) Diagnostic & Assumptions
- **Default Setting:** `densePageRegionThreshold: null` (disabled by default).
- **Empirical Corpus Probe (`outputs/exp07/corpus-summary.json`):** Running all `37` pages of `synthetic-eval.pdf` and the 4 real educational PDFs with `--dense-threshold 3` triggered **`0` escalations** (`escalatedPages: []`), because EXP-05's spatial merger and EXP-06's inline-math accent expansion already consolidated fragmented primitives into `1–2` clean regions per page.
- **When Triggered (verified via Test 4 with threshold `2` on `synthetic-eval.pdf` p06):** Escalates to `native-plus-full-page` and records an explicit `provisionalAssumptions` warning: *"Multi-region full-page extraction fidelity is NOT YET VALIDATED."* Full-page multi-visual extraction accuracy must be empirically tested before enabling this threshold in production.
- **Conservative Uncertain Crops:** `includeUncertainRegions` defaults to `true` (retaining Page 1's distinct UNM logo on `Pdf Diagram Testing.pdf` and shaded callouts for safe review rather than silent loss).

---

## D. Unified Document and Asset Representation

Each ingestion run emits two linked JSON files in `outputs/exp07/<slug>-<mode>/`:
1. **`unified-source.json` (`exp07-unified-source-v1`):**
   - Document identity: application-generated `documentId` (`doc-<sha256[:12]>`), `originalFilename`, `fileHashSha256`, `fileSizeBytes`, `documentFormat`, `physicalPageCount`.
   - Honest status & provenance flags: `executionMode`, `containsMockDerivedContent`, `containsRecordedReplayContent`, `extractionStatus` (`ready | partial | unusable`), `statusReasons[]`.
   - Ordered `pages[]` (`1..N` physical pages) and document-level `orderedBlocks[]` supporting 7 discriminated block types: `native-text`, `visually-recovered-text`, `table`, `mathematical-expression`, `figure-description`, `chart-observation`, and `unresolved-visual`.
   - Strict observation vs interpretation separation: `observableComponents`, `observableRelationships`, `tables`, `mathematicalExpressions`, and `chartObservations` are stored separately from `optionalInterpretation`, while `rawValidatedObservation` preserves the complete schema-validated payload.
   - Full per-block `provenance`: `documentId`, `documentSha256`, `physicalPageNumber`, `normalizedBbox`, `coordinateGranularity` (`text-block | region-crop | full-page`), `regionId`, `assetId`, `imageSha256`, `origin`, `provider`, `extractionMode`, `modelId`, `returnedModelVersion`, `promptVersion`, `responseSchemaVersion`, `replayedFromRecordedAt`, `isMockDerived`, `isNewLiveInference: false`.
   - Never fabricates finer-grained coordinates: full-page visual observations strictly carry `normalizedBbox: {0,0,1,1}` and `coordinateGranularity: "full-page"`.
2. **`asset-manifest.json` (`exp07-asset-manifest-v1`):**
   - Lists every prepared crop / full-page image separately from AI descriptions, recording `assetId`, `relativePath`, `imageSha256`, `pixelWidth`, `pixelHeight`, `encodedBytes`, `dpi`, `nativeSourceDpi`, `upscaledFromNative`, `normalizedBbox`, `originalBbox` + `expansionNotes` (e.g., `Pdf Math Testing.pdf` p01 inline overbar expansion), and `filePresent`.

---

## E. Normalization and Deduplication Findings

### Explicit Conservative Rules ([src/exp07/dedup.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/dedup.ts))
- Comparison normalization collapses whitespace and normalizes typographic quotes/dashes **only for equality keys**, never altering stored text, numeric trailing zeros (`20.0`), mathematical symbols, or source typos.
- **Strictly per-page scoped** — identical educational content on different pages is never deduplicated globally (verified in Test 1).
- **Always retained:** Mathematical expressions (`retained-mathematical-expression`), short visual labels participating in diagram/flowchart relationships (`retained-visual-label-or-short-token`), distinct visual text, and uncertain/partial substring overlaps (`retained-uncertain-overlap`).
- **Deduplicated from flat `visually-recovered-text` only:** Exact standalone same-page native line matches (`exact-native-line-duplicate`) and captions already present in both native text and `tables[].caption` (`redundant-caption-duplicate`), while structured `table`, `mathematical-expression`, and `figure-description` blocks always remain intact.

### Observed Normalization Decisions on `synthetic-eval.pdf` (EXP-06 Recorded Replay — 4 Regions, 14 Candidate Lines)

| Page / Region | Candidate Visual Line(s) | Action | Reason |
|---|---|---|---|
| p03 (`case-1-diagram`) | `"N"`, `"mg"`, `"F_app"`, `"m = 5kg"`, `"theta = 25 deg"` (5 raster-only labels) | **Retained (5)** | `retained-visual-label-or-short-token` / `retained-mathematical-expression` |
| p03 (`case-1-diagram`) | `"Figure 1: Free-body diagram on a 25-degree incline."` | **Deduplicated (1)** | `exact-native-line-duplicate` (matched `p3-txt-3`) |
| p04 (`case-2-flowchart`) | `"1. Load PDF Snapshot"`..`"4. Emit Routing Plan"`, `"Figure 2..."` | **Deduplicated (5)** | `exact-native-line-duplicate` (`p4-txt-3..6, 8`); **all 4 nodes preserved in `figure-description.observableComponents` & relationships** |
| p04 (`case-2-flowchart`) | `"retry"` | **Retained (1)** | `retained-visual-label-or-short-token` (`p4-txt-7`; short relationship edge label) |
| p05 (`case-3-table`) | `"Table 1: Experimental yield measurements under controlled conditions."` | **Deduplicated (1)** | `redundant-caption-duplicate` (`p5-txt-23`; preserved in `table.caption` + `16/16` cells) |
| p06 (`case-4-equation`) | `"∫_0^∞ e^(-αx²) dx = √π / (2√α) , Re(α) > 0"` | **Retained (1)** | `retained-mathematical-expression` (raster-only; `0` native overlap) |

**Result:** `7` exact redundancies cleanly removed from flat visual text, `7` raster/math/relationship labels preserved, `0` false removals, and `duplicatedNativeTextLines` in [src/exp06/run-exp06.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/run-exp06.ts) fixed to use `countTrueNativeTextOverlap()`.

---

## F. Native-Only, Mock and Recorded-Replay Corpus Results

All 12 local runs executed via `node dist/exp07/run-corpus.js` (`outputs/exp07/corpus-summary.json`, `externalFetchCallsObserved = 0`):

| Document & Mode | Status | Pages | Routing Mix | Native Blocks | Visuals (Rep / Mock / Unres) | Deco Supp. | Assets | Dedup / Retained | Total Time |
|---|---|---:|---|---:|---|---:|---:|---|---:|
| `exp07-pure-native-demo.pdf` (`native-only`) | **`ready`** | 1 | 1 native-only | 3 | `0` (0 / 0 / 0) | 0 | 0 | `0 / 0` | `688.3 ms` |
| `synthetic-eval.pdf` (`native-only`) | `partial` | 11 | 2 nat, 7 reg, 1 blank, 1 scan | 81 | `9` (0 / 0 / 9) | 5 | 9 | `0 / 0` | `2,006.1 ms` |
| `synthetic-eval.pdf` (`recorded-replay`) | `partial` | 11 | 2 nat, 7 reg, 1 blank, 1 scan | 81 | `9` (**4** / 0 / 5) | 5 | 9 | `7 / 7` | `2,023.0 ms` |
| `synthetic-eval.pdf` (`mock-hybrid`) | `partial`* | 11 | 2 nat, 7 reg, 1 blank, 1 scan | 81 | `9` (0 / **9** / 0) | 5 | 9 | `7 / 12` | `1,945.7 ms` |
| `Pdf Diagram Testing.pdf` (`native-only`) | `partial` | 5 | 2 nat, 2 reg, 1 nat+fp | 47 | `3` (0 / 0 / 3) | 8 | 3 | `0 / 0` | `1,420.8 ms` |
| `Pdf Diagram Testing.pdf` (`mock-hybrid`) | `partial`* | 5 | 2 nat, 2 reg, 1 nat+fp | 47 | `3` (0 / **3** / 0) | 8 | 3 | `0 / 3` | `1,512.8 ms` |
| `Pdf Math Testing.pdf` (`native-only`) | `partial` | 8 | 2 nat, 6 reg | 93 | `9` (0 / 0 / 9) | 8 | 9 | `0 / 0` | `1,607.7 ms` |
| `Pdf Math Testing.pdf` (`mock-hybrid`) | `partial`* | 8 | 2 nat, 6 reg | 93 | `9` (0 / **9** / 0) | 8 | 9 | `0 / 9` | `1,633.2 ms` |
| `Pdf Table Testing.pdf` (`native-only`) | `partial` | 7 | 3 nat, 4 reg | 77 | `5` (0 / 0 / 5) | 0 | 5 | `0 / 0` | `1,343.7 ms` |
| `Pdf Table Testing.pdf` (`mock-hybrid`) | `partial`* | 7 | 3 nat, 4 reg | 77 | `5` (0 / **5** / 0) | 0 | 5 | `0 / 5` | `1,168.6 ms` |
| `Pdf Scanned Exam Testing.pdf` (`native-only`) | **`unusable`** | 6 | 6 full-page-vision (96 DPI) | 0 | `6` (0 / 0 / 6) | 0 | 6 | `0 / 0` | `776.7 ms` |
| `Pdf Scanned Exam Testing.pdf` (`mock-hybrid`) | `partial`* | 6 | 6 full-page-vision (96 DPI) | 0 | `6` (0 / **6** / 0) | 0 | 6 | `0 / 6` | `799.5 ms` |

*\*All `mock-hybrid` runs with mock-derived visual blocks set `containsMockDerivedContent: true` and `extractionStatus: "partial"` so mock placeholders are never mistaken for real production-ready educational extraction.*

### Historical vs Current Usage Separation (`synthetic-eval.pdf` Recorded Replay)
- **Current EXP-07 run:** `newExternalApiCallsMade = 0`, `currentRunApiCostMyr = RM0.00`, `providerExecutionDurationMs = 0.54 ms`.
- **Replayed historical EXP-06 baseline (4 `B-crop-only` calls):** `11,357` input tokens, `2,333` output tokens, `1,987` thinking tokens (`15,677` total), historical cost `\$0.049436 USD / RM0.207629`, `modalityBreakdownsAvailable = 0` (honestly reported as `null` because EXP-06 live runs predated `promptTokensDetails` capture).

---

## G. Failure Handling and Extraction-Status Behaviour

| Scenario | Document `extractionStatus` | Page Status / Block Behavior |
|---|---|---|
| Pure native text PDF (`0` visuals) | `ready` | `native-complete`; `0` provider calls even in `mock-hybrid` mode |
| Mixed PDF + blank page (`0` visuals) | `ready` | Blank page marked `blank-page`; physical page numbers `1, 2, 3` preserved |
| Mixed PDF where all visuals resolved via real/replayed extraction | `ready` | `native-complete` + `hybrid-complete` / `vision-complete` |
| Mixed PDF in `native-only` or partial `recorded-replay` | `partial` | Native blocks & replayed blocks preserved; remaining visuals explicitly emit `unresolved-visual` |
| Any PDF with mock-derived visual blocks (`mock-hybrid`) | `partial` | `containsMockDerivedContent: true`, `isMockDerived: true` on every mock block, explicit warning |
| Partial provider failure / invalid response / missing asset / budget cap | `partial` | Failed region isolated as `unresolved-visual` (`provider-failed` / `validation-failed` / `missing-visual-asset` / `cancelled-or-budget-stopped`); all native text & other regions preserved |
| 100% scanned PDF in `native-only` mode | `unusable` | `0` native blocks, `6/6` `full-page-vision` unresolved; explicit reason stating visual AI is required |
| Corrupted / non-PDF / encrypted / 100%-blank / pre-cancelled input | `unusable` | Structured `UnifiedDocumentResult` returned with explicit failure/cancellation reason |

---

## H. Performance, Reliability and Cross-Platform Verification

### Automated Verification Results
- **EXP-06 Reliability & Preflight Suite:** **26/26 PASS** (`outputs/exp06/reliability-test-results.json`).
- **EXP-07 Combined Pipeline Suite:** **14/14 PASS** (`outputs/exp07/pipeline-test-results.json`) exercising pure native text, mixed recorded-replay, 6-page 96-DPI scan routing, multi-region & dense-page threshold, blank pages, `Pdf Math Testing.pdf` p01 inline math accent expansion (`1369×736 px` contextual crop preserving `originalBbox`), partial provider failure, malformed JSON & wrong `regionId` rejection, conservative deduplication & repeated relationship label retention, replay cross-version/hash identity mismatch refusal, missing visual asset detection, `AbortSignal` cancellation & `maxVisualRequests` capping, stable physical page attribution (incl. blank p07, scan p09, 90° rotated p10, CropBox p11), and `0` `globalThis.fetch` calls.
- **Local Latency (Windows 11 x64, Node `v24.22.3`):** `0.69–2.02 s` total across `1–11` page PDFs (native PDF.js + canvas rendering dominates; replay/mock orchestration adds `< 12 ms`).

### Cross-Platform Verification (Windows vs Ubuntu)
- **Windows 11 (`win32 x64`):** Verified end-to-end (`Node v24.22.3`, `pnpm 11.29.0`, `TypeScript 6.0.3`, `pdfjs-dist@6.5.438`, `@napi-rs/canvas@1.2.1`).
- **Ubuntu Linux Status:** **NOT EXECUTED** — no accessible Ubuntu/WSL environment was available in this sandbox (`wsl --list -v` returned `Wsl/E_ACCESSDENIED`). Per Section 15, Ubuntu compatibility is **not** claimed as verified yet and remains an open pre-DEC-002 smoke-test requirement.
- **Ubuntu Compatibility Smoke-Test Procedure (to run on an authorized Ubuntu 22.04/24.04 x64/arm64 host with Node 24 + pnpm 11):**
  ```bash
  pnpm install --frozen-lockfile
  pnpm run typecheck
  pnpm run build
  node dist/exp06/test-reliability.js
  node dist/exp07/test-pipeline.js
  node dist/exp07/cli.js --file fixtures/synthetic-eval.pdf --mode recorded-replay
  ```
  Verify `@napi-rs/canvas` Linux prebuilt N-API binary loads cleanly (no system Cairo build needed), `pdfjs-dist` `standard_fonts`/`cmaps` resolve via `pathToFileURL`, and check whether Linux canvas PNG bytes match Windows `imageSha256` hashes (if minor anti-aliasing byte differences occur across OS Skia backends, recorded replay should document platform-specific `imageSha256` expectations).

---

## I. Compatibility with Existing PaperForge Contracts

The laboratory schema (`exp07-unified-source-v1`) aligns cleanly with PaperForge's accepted conceptual contracts without altering any production code:
- **Immutable Source Snapshot Alignment:** `documentId` + `fileHashSha256` + `physicalPageCount` + separate `visualAssets[]` map directly to immutable source snapshots with original binary/image assets preserved alongside derived extractions.
- **Status Compatibility (`ready | partial | unusable`):** Matches PaperForge's three-state ingestion readiness model while adding `statusReasons[]`, `containsMockDerivedContent`, and per-page `pageStatus` so downstream Modules 1–4 can distinguish native completeness, unresolved visuals, and blank pages without silent data loss.
- **Provenance Compatibility:** Every content block carries `physicalPageNumber`, `normalizedBbox`, `coordinateGranularity`, `origin`, and `assetId`, enabling Module 3 (Unified Assessment Editor & Export Engine) and Module 4 (Slide Deck Generator) to display original cropped figures alongside structured text/tables/LaTeX.
- **Explicit Gaps for Future Production Contract Mapping:** Production `SourceDocument` persistence will need a concrete SQLite table/blob mapping for `visualAssets` (content-addressed object store or local asset folder), schema migration for `chart-observation` and `unresolved-visual` block types, and a dedicated field separating `extractionStatus` from operator-review approval.

---

## J. Remaining Issues Before DEC-002 (and Narrowly Scoped Future Live Experiment Proposal)

1. **Ubuntu Linux Smoke Test:** Run the smoke-test checklist in Section H on Ubuntu to verify `@napi-rs/canvas` binary loading, font rendering parity, and memory/latency profile.
2. **Real Educational Document Live Accuracy:** Real university fixtures (`Pdf Diagram/Math/Table/Scanned Exam Testing.pdf`, especially 96-DPI scans and dense math/tables with blank/missing cells) remain untested on the live Gemini API pending explicit non-confidentiality / external-AI authorization.
3. **Unvalidated Multi-Region Full-Page Extraction & Cost Knobs:** `exp07-prompt-v2` (with `chartObservations` and removed model-side text suppression), `usageMetadata.promptTokensDetails` modality verification, `MEDIA_RESOLUTION_MEDIUM` vs `HIGH`, `ThinkingLevel.MINIMAL` vs `LOW`, and multi-region full-page extraction on dense pages remain untested live.
4. **PDF.js Internal Operator Coupling:** `inspectOperatorList` still depends on `pdfjs-dist@6.5.438` `OPS.constructPath` internal encoding (mitigated by strict version pinning and fallback warnings on unexpected layouts).

### Proposed Narrowly Scoped Follow-Up Live Experiment (NOT Executed — Requires Separate Authorization)
- **Authorized Fixtures Only:** `synthetic-eval.pdf` (4 existing cases + p10/p11 charts = 6 isolated crops, plus 1 full-page p06 multi-equation test = 7 requests) under a new separately authorized budget.
- **Objectives:** (1) Capture live `usageMetadata.promptTokensDetails` to empirically confirm exact `IMAGE` vs `TEXT` token split under `MEDIA_RESOLUTION_HIGH` vs `MEDIA_RESOLUTION_MEDIUM`; (2) validate `exp07-prompt-v2` (`chartObservations` on p10/p11, geometric force orientation retention on Case 1, and missing-arrowhead note on Case 2); (3) test single-call multi-region full-page accuracy on p06 (Part A + Part B together).
- **Estimated Cost:** `7–10` sequential requests on `gemini-4-hydrogen` ≈ **RM0.30–0.50** (well inside a RM2.00 cap).

---

## K. Proposed Minimal Production Integration Plan (For Future Post-DEC-002 Work)

1. **Package Extraction Core as Internal Monolith Module (`packages/ingestion` or `src/modules/ingestion`):** Keep `pdfjs-dist` + `@napi-rs/canvas` + deterministic region detector + conservative per-page dedup as a pure TypeScript service with strict pinned versions and per-job timeout/memory caps.
2. **Background Sequential Job Queue + SQLite Persistence:** Run PDF extraction & visual calls asynchronously outside Hono HTTP request handlers; persist immutable source PDF, extracted assets (keyed by `imageSha256`), native blocks, AI visual observations (keyed by `(documentSha256, regionId, imageSha256, promptVersion, responseSchemaVersion)`), and per-job usage ledger rows.
3. **Provider Boundary & Guardrails:** Wrap `@google/genai` behind the `VisualExtractionProvider` interface with `retryOptions.attempts = 1`, pre-dispatch cost caps, circuit-breaker halt on HTTP 429/billing errors, `promptTokensDetails` telemetry, and automatic fallback to `partial` status (preserving native text + unresolved visual assets) whenever AI is disabled or fails.
4. **UI/Editor Handoff:** Surface `unresolved-visual` blocks and original crop assets directly in PaperForge Module 3 so educators can inspect, re-run a single region, or manually annotate without losing native text.

---

## L. Commands Executed, Files Modified and Experimental Limitations

### Corrections Applied in EXP-07
- **Modality Usage Metadata Support:** Added `promptTokensDetails` and `candidatesTokensDetails` capture to [src/exp06/provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/provider.ts), [src/exp06/schema.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/schema.ts), [src/exp06/gemini-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/gemini-provider.ts), and [src/exp06/orchestrator.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/orchestrator.ts) (never invents missing counts).
- **Synthetic Flowchart Reference Correction (`v1 -> v1.1`):** Updated [fixtures/exp06-reference-expectations.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp06-reference-expectations.json) `case-2-flowchart` to reflect the visually undirected `retry` bracket (no drawn arrowhead) while preserving historical `revisionHistory` and leaving `outputs/exp06/live-results.json` and `outputs/exp06/fidelity-evaluation.json` intact.
- **Fixed `duplicatedNativeTextLines` Metric:** Updated [src/exp06/run-exp06.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/run-exp06.ts) to compute true overlap via `countTrueNativeTextOverlap()`.

### Validation Commands Executed
1. `pnpm run typecheck` & `pnpm run build` — passed (`0` errors).
2. `node dist/exp06/test-reliability.js` — **26/26 PASS**.
3. `node dist/exp07/test-pipeline.js` — **14/14 PASS** (`fetchCallsObserved = 0`).
4. `node dist/exp07/run-corpus.js` — **12/12 corpus runs completed** (`fetchCallsObserved = 0`), writing `outputs/exp07/corpus-summary.json` and per-document `unified-source.json` + `asset-manifest.json`.
5. `node dist/exp07/cli.js --file fixtures/synthetic-eval.pdf --mode recorded-replay` — verified single CLI entry point (`4` replayed, `5` unresolved, `RM0.00` current cost).
6. `node dist/exp07/cli.js --file fixtures/synthetic-eval.pdf --mode live` — verified gated live refusal (exit code `1`, `0` network calls).
7. `node dist/exp06/run-exp06.js --mode mock` — verified updated overlap metric works cleanly while leaving `outputs/exp06/usage-ledger.json` untouched (`2026-12-04T05:03:51.371Z`, `12/12`, `RM0.621633`).

### Experimental Limitations & Isolation Confirmation
- Mock visual outputs on the 4 real PDFs exercise orchestration, routing, asset registration, provenance, and status transitions only—they are **not** visual extraction accuracy evidence.
- Ubuntu Linux execution was not verified in this environment due to unavailable WSL/Ubuntu access.
- Zero files outside `PaperForge-Ingestion-Lab` were modified; no actual PaperForge repository files, production contracts, SQLite schemas, or HTTP routes were touched; zero new live Gemini requests were made; `DEC-002` remains open.
