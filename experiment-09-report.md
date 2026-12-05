# PaperForge — EXP-09 / EXP-09C: Final Hybrid Ingestion Acceptance, Live Evaluation & Laboratory Closure Report

**Date:** 2026-12-04  
**Repository:** `PaperForge-Ingestion-Lab` (final laboratory closure supporting `DEC-002`)  
**Git Baseline Prior to EXP-09C:** `87c2499` (`docs(exp-09)`), `79c10f9` (`feat(exp-09)`)  
**Verified Runtime Environment:** Windows 11 (`win32 x64`), Node.js `v24.22.3` (ESM), pnpm `11.29.0`, TypeScript `6.0.3`  
**Live Run Evaluated:** `EXP-09-LIVE` (`live-2026-12-04T10:47:50.828Z`, executed manually by project owner via `pnpm run exp09:live`; `0` additional API calls during EXP-09C evaluation; both `outputs/exp06/usage-ledger.json` and `outputs/exp09/usage-ledger-exp09.json` preserved untouched)

---

## A. Verified Local Acceptance Results

### 1. Cross-Experiment Regression & Smoke Matrix (`0` External Calls)

| Suite / Verification Check | Command | Result | Key Observations |
| :--- | :--- | :--- | :--- |
| **TypeScript Typecheck & Build** | `pnpm run typecheck` / `pnpm run build` | **PASS** | `0` TS errors across EXP-05–EXP-09 |
| **EXP-06 Reliability & Spend Guard Suite** | `node dist/exp06/test-reliability.js` | **`26/26` PASS** | Pre-dispatch spend guard, unknown-usage reserves, lockfile, cache isolation, secret redaction |
| **EXP-07 Combined PDF Pipeline Suite** | `node dist/exp07/test-pipeline.js` | **`14/14` PASS** | Pure native `ready`, replay SHA-256 strictness, 96-DPI scan non-upscaling, dedup, blank pages, `fetchCalls=0` |
| **EXP-08 Office & Security Suite** | `node dist/exp08/test-office.js` | **`9/9` PASS** | DOCX/PPTX fidelity, magic-byte routing, all 13 OOXML archive/XML security controls, `fetchCalls=0` |
| **EXP-09 Acceptance Suite** | `node dist/exp09/test-acceptance.js` | **`7/7` PASS** | Multi-MIME + derived PNG, nested PPTX affine + rotated fallback, DOCX locators, uniform provenance, cancellation, live gate/projection/lock/v2-cache, `fetchCalls=0` |
| **CLI Multi-Format Smoke (`PDF`/`DOCX`/`PPTX`)** | `node dist/exp07/cli.js` (`native-only` & `mock-hybrid`) | **`6/6` PASS** | `0` missing assets; native PDF `2,330 ms`, DOCX `13.55 ms`, PPTX `16.82 ms` |

### 2. Local Hardening Corrections Verified

1. **Multi-MIME Provider Contract & Derived Conversion ([provider.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/provider.ts), [image-mime.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp09/image-mime.ts), [ooxml-security.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/ooxml-security.ts)):** Widened `imageMimeType` to `image/png | image/jpeg | image/webp | image/heic | image/heif`, verified MIME strictly from magic bytes, enforced `16 MP` / `10 MiB` limits pre-decode, preserved original assets intact when converting static `GIF`/`BMP` to separate `.derived.png` files with `DerivedImageRecord` provenance, and rejected `EMF`/`WMF`/`SVG`/`TIFF`/spoofed binaries without silent reinterpretation.
2. **Nested PPTX Group Affine Transforms ([pptx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/pptx-adapter.ts)):** Exact ECMA-376 axis-aligned composition verified on a 2-level scaled/translated group (`{"x0":0.25,"y0":0.25,"x1":0.35,"y1":0.35}`); rotated, flipped, or degenerate (`chExt <= 0`) groups omit `normalizedBbox` (`null`), preserve `slide-level` provenance and text, and record explicit coordinate limitations.
3. **DOCX Structural Locators, Uniform Provenance & Cancellation ([docx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/docx-adapter.ts), [prompt-v2.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/prompt-v2.ts), [pipeline.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/pipeline.ts), [pdfjs-extractor.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/pdfjs-extractor.ts)):** Dedicated `textbox[1..K]` counter, XML-aligned header/footer `<w:p>` indices, footnote/endnote separator exclusion, DOCX merged `headerCells`, uniform `sourceLocation` across PDF/DOCX/PPTX, non-fabricated Office prompt metadata, and cooperative `AbortSignal` cleanup.

---

## B. Completed Live Evaluation (`EXP-09-LIVE` Results & Reconciliation)

Executed manually by the project owner (`live-2026-12-04T10:47:50.828Z` → `10:48:34.297Z`) on `gemini-4-hydrogen` (`returnedModelVersion: "gemini-4-hydrogen"`) using `exp07-prompt-v2`, `exp07-response-v2`, `ThinkingLevel.LOW`, `MEDIA_RESOLUTION_HIGH`, `temperature=0`, `maxOutputTokens=2048`, `retryOptions: { attempts: 1 }`. Machine-readable artifacts: [fidelity-evaluation.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/exp09/fidelity-evaluation.json) and [combined-usage-summary.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/exp09/combined-usage-summary.json).

### 1. Case-by-Case Independent Evaluation (Verified Against Source PNGs)

> **Scope Caveat:** All six cases are controlled synthetic fixtures. A `6/6` high-fidelity result demonstrates architectural and prompt/schema soundness across PDF, DOCX, and PPTX—not universal accuracy across low-DPI photocopies or arbitrary complex diagrams.

| # | Case ID & Format | Outcome / Schema | Provenance & Asset Check | Fidelity Verdict | Key Visual Audit Findings |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | `exp09-case-1-pdf-diagram`<br>(PDF p.3, `B-crop-only`) | `success` / v2 valid (`STOP`) | `synthetic-eval.pdf` p.3 `region-crop`, SHA-256 verified | **Exact high fidelity** (improved over EXP-06 v1) | **6/6** labels, **6/6** components, **4/4** exact geometric relationships (`acts-perpendicular-to-incline`, `acts-parallel-up-incline`, `acts-vertically-downward`), **5/5** math expressions (fixed EXP-06B v1 `B-crop-only` omission of standalone `N`). `0` borrowed right-column facts. Minor: arrow-tail overlap on `"5"` in `"m = 5kg"` not noted (fully legible). |
| 2 | `exp09-case-2-pdf-multi-visual`<br>(PDF p.6, `A-full-page`) | `success` / v2 valid (`STOP`) | `synthetic-eval.pdf` p.6 `full-page` (`{0,0,1,1}`), `0` fabricated region coords | **Exact high fidelity** (sparse 2-equation page) | Recovered **2/2** independent equations cleanly: Part A raster Gaussian integral (`\int_0^\infty e^{-\alpha x^2} dx = \frac{\sqrt{\pi}}{2\sqrt{\alpha}}, \mathrm{Re}(\alpha) > 0`, **fixing EXP-06B v1 Rule-11 suppression**) AND Part B vector quadratic formula (`x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}`, preserving literal `+/-` in `displayText`). **Still does NOT justify automatic dense-page escalation** (see Section C.1). |
| 3 | `exp09-case-3-pdf-scanned-page`<br>(PDF p.9, `A-full-page`) | `success` / v2 valid (`STOP`) | `synthetic-eval.pdf` p.9 `full-page` (`{0,0,1,1}`), `0` native chars | **Exact high fidelity** (clean 150-DPI scan) | **100%** verbatim exam text incl. em-dash and mark weights (`[8 marks]`, `[6 marks]`), all 3 triangle vertices `A/B/C`, `12 cm`, `9 cm`, `60°`, `AC=null` undirected sides, and `6 horizontal ruled answer lines` without inventing answers. Clean synthetic 150-DPI typography; real low-DPI/skewed scans remain source-resolution bounded. |
| 4 | `exp09-case-4-pdf-chart`<br>(PDF p.10 rotated, `B-crop-only`) | `success` / v2 valid (`STOP`) | `synthetic-eval.pdf` p.10 rotated `region-crop`, SHA-256 verified | **Exact high fidelity** | Validated v2 `chartObservations[0]`: `bar chart`, exact title `"Rotated Page Score Distribution"`, ticks `Q1..Q4`, exact ordering `Q2 > Q4 > Q1 > Q3`, relative height approximations (`~64%`, `~89%`, `~50%`, `~80%` vs true pixel ratios `63.6%`, `88.6%`, `50.0%`, `79.5%` — within `0.5%`!), `uncertain: true`, `4` uncertainty items, `3` explicit missing-y-axis-scale limitations, `0` invented units or legends. |
| 5 | `exp09-case-5-docx-image`<br>(DOCX `rIdImg2`, `B-crop-only`) | `success` / v2 valid (`STOP`) | `synthetic-eval.docx`, `physicalPageNumber: null`, `docx:body/p[12]/img[1]`, `image/png` | **Exact high fidelity** | Character-for-character verbatim screenshot recovery (all 3 lines incl. em-dash and `(1 decimal place)`), verified `image/png` direct passthrough (no derived conversion needed), original asset SHA-256 preserved, **zero fabricated Word page number**. |
| 6 | `exp09-case-6-pptx-image`<br>(PPTX Slide 2 / `slide3.xml`, `B-crop-only`) | `success` / v2 valid (`STOP`) | `synthetic-eval.pptx`, `physicalPageNumber: null`, `slideNumber: 2`, `ppt/slides/slide3.xml`, `shapeId: "4"`, `rIdDiagram` | **Exact high fidelity** (anti-hallucination trap passed) | **5/5** exact labels (`"m=5kg"` without added space), typed `N`/`F_app`/`mg` accurately as `text_label` (not vectors), reported `0` fabricated directed arrows (`comp_block resting_on comp_incline` only), explicitly noted `"No arrow shafts or arrowheads are visibly drawn..."` in `extractionLimitations`, and proved Slide 2 order is decoupled from `slide3.xml` filename. |

### 2. Reconciled Usage, Modality Token Discovery & Combined Expenditure

Independent programmatic reconciliation confirmed **`0` mismatches** across `outputs/exp09/live-results.json`, `outputs/exp09/usage-ledger-exp09.json`, `outputs/exp09/dry-run-manifest.json`, and on-disk PNG SHA-256 hashes (`input + output + thinking === total` and `TEXT + IMAGE === input` for all 6/6 calls).

| Case | Image (`W×H`) | `TEXT` In | `IMAGE` In | Total In | Output | Thinking | Total | Latency (`ms`) | Proj. Max (`MYR`) | Est. Actual (`MYR`) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 — PDF Diagram (Crop) | `610×463` | `2,305` | **`1,102`** | `3,407` | `993` | `525` | `4,925` | `10,007.54` | `RM0.155484` | `RM0.069281` |
| 2 — PDF Multi-Visual (Full) | `1275×1651` | `2,281` | **`1,102`** | `3,383` | `448` | `566` | `4,397` | `5,737.16` | `RM0.184874` | `RM0.053254` |
| 3 — PDF Scanned (Full) | `1275×1651` | `2,278` | **`1,102`** | `3,380` | `1,042` | `646` | `5,068` | `11,196.48` | `RM0.184829` | `RM0.074466` |
| 4 — PDF Chart (Crop) | `638×428` | `2,318` | **`1,080`** | `3,398` | `516` | `435` | `4,349` | `5,774.22` | `RM0.155635` | `RM0.051364` |
| 5 — DOCX Screenshot | `520×160` | `2,297` | **`1,080`** | `3,377` | `158` | `307` | `3,842` | `4,281.49` | `RM0.155572` | `RM0.035923` |
| 6 — PPTX Diagram | `480×320` | `2,343` | **`1,080`** | `3,423` | `562` | `519` | `4,504` | `6,158.30` | `RM0.155723` | `RM0.055616` |
| **EXP-09-LIVE Total (`6/6`)** | — | **`13,822`** | **`6,546`** | **`20,368`** | **`3,719`** | **`2,998`** | **`27,085`** | **`43,155.19` (`7,192.53` mean)** | **`RM0.992117`** | **`RM0.339904`** |

- **Non-Inference Network Operations:** `1` separate `models.list()` check (`273.68 ms`, `28` listed models, verified `gemini-4-hydrogen` present; excluded from the 6-request inference cap).
- **Cache Hits / Failures / Unknown-Usage Reserves:** `0` cache hits, `0` failures, `0` potentially chargeable unknown-usage calls (`RM0.00` reserve).
- **Modality Discovery (Resolves EXP-06B Anomaly):** Direct `usageMetadata.promptTokensDetails` capture proves that under `MEDIA_RESOLUTION_HIGH`, `gemini-4-hydrogen` consumes **`1,080–1,102` IMAGE tokens** regardless of image area across a **`25.3×` pixel span** (`83,200 px²` DOCX screenshot → `1,080` vs. `2,105,025 px²` full PDF page → `1,102`). Output (`34.47%`) + thinking (`27.78%`) account for **`62.25%`** of cost; image input accounts for only **`12.13%`**, and v2 text prompt/schema accounts for **`25.62%`**.
- **Projected vs. Estimated Actual vs. Provider Billing:**
  - Conservative pre-dispatch projected ceiling: `USD 0.236219` / **`RM 0.992117`** (`2.92×` actual estimated cost; safely bounded).
  - Estimated actual expenditure from `usageMetadata`: `USD 0.080929` (entry sum; aggregate token recalculation `USD 0.080930`, `\$0.000001` rounding delta) / **`RM 0.339904`** (`34.26%` of projected ceiling, `17.0%` of `RM 2.00` cap).
  - *Billing disclaimer:* Estimated figures use published `\$1.50/\$7.50` per 1M rates and conservative `4.20 MYR/USD`; final Google Cloud invoice charges may differ slightly due to FX settlement or credit application.

#### Combined Laboratory Expenditure (Read-Only Aggregation — Neither Ledger Modified)

| Experiment | Model / Prompt | Requests (Succ/Att) | Non-Inf Ops | Input Tokens | Output Tokens | Thinking Tokens | Total Tokens | Mean Latency | Est. Cost (USD) | Est. Cost (MYR) |
| :--- | :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **EXP-06** (`usage-ledger.json`, untouched) | `gemini-4-hydrogen` / v1 | `12 / 12` | `1` | `34,722` | `7,179` | `5,611` | `47,512` | `6,462.70 ms` | `\$0.148009` | `RM0.621633` |
| **EXP-09-LIVE** (`usage-ledger-exp09.json`, untouched) | `gemini-4-hydrogen` / v2 | `6 / 6` | `1` | `20,368` | `3,719` | `2,998` | `27,085` | `7,192.53 ms` | `\$0.080929` | `RM0.339904` |
| **Combined Lab Program Total** | `gemini-4-hydrogen` | **`18 / 18`** | **`2`** | **`55,090`** | **`10,898`** | **`8,609`** | **`74,597`** | **`6,705.98 ms`** | **`\$0.228938`** | **`RM0.961537`** |

Combined laboratory expenditure (`RM0.961537`) represents **`2.75%`** of the project's `RM35.00` monthly cap (`0` quota or billing errors across all 18 live calls).

---

## C. Final Architectural Conclusions (Demonstrated vs. Recommended)

### 1. Demonstrated Behavior vs. Architectural Recommendations

| Decision Area | Demonstrated Behavior (EXP-05 – EXP-09) | Recommended Production Policy |
| :--- | :--- | :--- |
| **Default isolated-visual extraction** | `B-crop-only` achieved exact fidelity on isolated PDF diagrams, rotated charts, DOCX screenshots, and PPTX diagrams with exact asset/region linkage and `0` cross-column text contamination. | **Use `B-crop-only` as mandatory default** for all localized PDF visual regions and Office embedded raster assets. |
| **Full-page fallback strategy** | `A-full-page` with v2 cleanly extracted a zero-native-text scanned exam page (Case 3) and a sparse 2-equation page (Case 2) without fabricating region coordinates (`1,102` IMAGE tokens). | **Use `A-full-page` strictly for image-only scanned PDF pages, unsupported PDF vector operators (`shadingFill`, etc.), and explicit educator/manual fallback**, with `coordinateGranularity: "full-page"`. |
| **Automatic dense-page escalation** | Case 2 succeeded on 2 sparse high-contrast equations, **not** heterogeneous multi-diagram pages; single flat v2 schema has no per-object region IDs or crop bounding boxes. | **Keep automatic dense-page escalation DISABLED in V1.** Preserving per-region crops is essential for unambiguous diagram component separation and Module 1/3 figure reuse. |
| **Prompt & schema (`exp07-prompt-v2` / `v2`)** | `6/6` schema-valid, fixed EXP-06B Rule-11 suppression (Case 2), improved diagram completeness (Case 1), validated `chartObservations` + missing-scale uncertainty (Case 4), and passed the arrow anti-hallucination trap (Case 6). | **Adopt `exp07-prompt-v2` and `exp07-response-v2` as the V1 production extraction contract.** |
| **Native text & AI normalization** | Native text remained authoritative across all runs; conservative page-scoped deduplication removes exact standalone duplicates while retaining short visual labels (`N`, `mg`) and formulas; auxiliary Office parts stay separated. | **Preserve native text authoritatively (`isNativeAuthoritative`), store AI blocks as additive linked observations, run conservative per-page dedup only, and isolate `auxiliaryBlocks` (opt-in toggle for speaker notes).** |
| **Original visual asset preservation** | Content-addressed SHA-256 assets linked cleanly across all 3 formats; static GIF/BMP conversion kept original bytes/hashes untouched alongside separate `DerivedImageRecord`. | **Always persist immutable original uploaded files and extracted visual assets by SHA-256; store any converted PNG as a separate derived artifact linked to the original.** |
| **Supported Office image formats** | Direct verified passthrough (`PNG`, `JPEG`, `WebP`, `HEIC`, `HEIF`), safe derived static PNG (`GIF`, `BMP`), strict rejection (`EMF`, `WMF`, `SVG`, `TIFF`, spoofed/oversized). | **Adopt magic-byte verified 3-tier MIME policy (direct passthrough / safe derived static PNG / explicit unresolved rejection with PDF-export fallback).** |
| **Educator-facing warnings** | Unresolved SmartArt, OLE, EMF/WMF/SVG/TIFF, floating text boxes, rotated/flipped PPTX groups, editable vector flowcharts, low-DPI scans, and partial provider failures map deterministically to `partial` / `unusable` states. | **Surface concise, actionable warnings recommending "Export to PDF" whenever unrendered OOXML visuals or encrypted/legacy files are detected.** |

---

## D. Remaining Production Limitations

1. **Ubuntu Linux Compatibility Not Yet Executed:** `wsl -l -q` returned `Wsl/E_ACCESSDENIED` on this Windows host (WSL not installed). Ubuntu 24.04 CI smoke testing of `@napi-rs/canvas@1.2.1` native binary loading and `pdfjs-dist@6.5.438` `cmaps`/`standard_fonts` remains mandatory before production merge (exact commands in [production-handoff.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/production-handoff.md)).
2. **Real Academic Office Fixtures Not Yet Evaluated:** No real educator `.docx`/`.pptx` files were provided in `fixtures/`. A 5-document validation checklist is included in [production-handoff.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/production-handoff.md) for local verification prior to general rollout.
3. **Hard CPU Deadline Enforcement Requires Worker Termination:** Cooperative `AbortSignal` cancels between PDF pages and 64 KB ZIP chunks, but synchronous XML DOM parsing, single-chunk inflate, and PDF.js/canvas page rasterization require isolated `worker_threads` termination (`worker.terminate()`) to enforce hard wall-clock deadlines.
4. **Low-DPI/Noisy Physical Scans & Non-Rendered OOXML Visuals:** Real noisy scans remain source-resolution bounded; SmartArt, OLE, EMF/WMF, rotated/flipped PPTX groups, and editable vector diagrams intentionally rely on educator PDF-export fallback in V1.

---

## E. Production Handoff & Required Canonical Contract Decisions

The complete production handoff inventory, adapt-vs-copy module map, provisional unified safety/processing limits, persistence/worker/Hono design, and incremental 6-phase implementation sequence have been consolidated into the standalone handoff document: **[production-handoff.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/production-handoff.md)**.

**Open DEC-002 Approval Items (Not Approved Here):**
1. Canonical `SourceLocation` union (`pdf` | `docx` | `pptx`) and nullable `physicalPageNumber` in shared PaperForge Zod contracts.
2. Default inclusion policy for `auxiliaryBlocks` (headers/footers/comments/footnotes/speaker notes).
3. Ratification of V1 `B-crop-only` default + disabled automatic dense-page escalation + PDF-export educator fallback (deferring LibreOffice).
4. Approval of provisional production safety/concurrency/spend limits (`25 MiB`, `100` pages / `150` slides, `20` vision calls/doc, `2` native workers/host, `60 s` hard worker timeout).
5. Sign-off criteria for Ubuntu 24.04 CI smoke check and 5-file real Office spot-check prior to production PR merge.

---

## F. Commands Executed and Files Modified (EXP-09 & EXP-09C)

### Commands Executed in EXP-09C (Zero External API Calls)

```powershell
# Read-only programmatic reconciliation of live-results.json, usage-ledger-exp09.json,
# dry-run-manifest.json, on-disk input PNG SHA-256 hashes, and untouched EXP-06 ledger
node -e "..."   # Verified 0 mismatches across all 6 EXP-09 entries and 18 combined calls
```

### Deliverables Produced / Updated in EXP-09C

- **Added (Tracked):**
  - [production-handoff.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/production-handoff.md) — DEC-002 production architecture & implementation handoff inventory.
- **Updated (Tracked):**
  - [experiment-09-report.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/experiment-09-report.md) — Finalized with actual EXP-09-LIVE evaluation, modality token discovery, combined spend reconciliation, and closure conclusions.
  - [README.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/README.md) — Linked `production-handoff.md` and EXP-09C closure artifacts.
- **Generated Locally (Gitignored):**
  - [outputs/exp09/fidelity-evaluation.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/exp09/fidelity-evaluation.json) — Machine-readable 6-case forensic fidelity evaluation.
  - [outputs/exp09/combined-usage-summary.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/exp09/combined-usage-summary.json) — Reconciled EXP-09 usage + read-only EXP-06/EXP-09 combined program spend summary.
