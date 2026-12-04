# PaperForge — EXP-08: Native DOCX and PPTX Ingestion Adapters Report

**Date:** 2026-12-04  
**Repository:** `PaperForge-Ingestion-Lab` (isolated research laboratory supporting `DEC-002`)  
**Git Baseline Prior to EXP-08:** `f928694` (`EXP-07` combined hybrid PDF prototype & report)  
**Verified Environment:** Windows 11 (`win32 x64`), Node.js `v24.22.3` (ESM), pnpm `11.29.0`, TypeScript `6.0.3`  
**External AI API Calls Executed in EXP-08:** `0` (`outputs/exp06/usage-ledger.json` preserved untouched at `12/12` calls, `RM0.621633`)

---

## A. Executive Summary

Native local ingestion of **DOCX** and **PPTX** files is **viable, fast, low-footprint, and cleanly composable** with the EXP-07 hybrid PDF ingestion architecture without requiring Microsoft Office, LibreOffice, Python, or external rendering services.

Key experimental results:

1. **Minimal Zero-Dependency OOXML Core:** Using pinned `fflate@0.8.3` (streaming DEFLATE/ZIP) and `@xmldom/xmldom@0.9.12` (strict XML DOM) adds only **2 packages (`1,236,993 B` / `1.18 MiB` combined unpacked)**, `0` transitive dependencies, `0` native C++ build steps, and `0` `pnpm audit` vulnerabilities—while patching recent ZIP64 (`CVE-2026-45820`) and XML (`CVE-2026-83609`, `CVE-2026-83612`, `CVE-2026-83618`) advisories.
2. **Sub-25 ms Native Extraction:** On the synthetic evaluation fixtures, local native extraction completes in **`12.31 ms` cold / `5.96 ms` warm** for `synthetic-eval.docx` (`25,880 B`) and **`9.36 ms` cold / `7.86 ms` warm** for `synthetic-eval.pptx` (`18,483 B`), with **`100.61 MB` peak RSS** across the full test and security suite—over `100×` faster than PDF.js page rendering (`2,311.76 ms` on `synthetic-eval.pdf`).
3. **High Structural Fidelity & Honest Provenance:**
   - **DOCX** recovers headings, ordered paragraphs (preserving repeated identical instructions verbatim), numbered/bulleted lists (`word/numbering.xml`), native merged tables (`gridSpan` + `vMerge` with computed `colSpan`/`rowSpan`), native OMML math (`<m:oMath>`), and embedded raster assets with exact SHA-256, pixel dimensions, EMU dimensions, `rId`, and nearby captions—while strictly separating headers, footers, comments, footnotes, and floating text boxes into `auxiliaryBlocks` and keeping `physicalPageCount: null` / `physicalPageNumber: null` (never fabricating Word page breaks).
   - **PPTX** resolves authoritative slide ordering via `ppt/presentation.xml` `<p:sldIdLst>` + `presentation.xml.rels` (verified with intentionally reordered `slide3.xml` before `slide2.xml`), excludes slide master/layout boilerplate (`0` leaks), recovers native merged tables (preserving `headerCells` spans), recovers exact cached values from native XML charts (`ppt/charts/chart*.xml`) without AI, extracts editable shape connector graphs (`a:stCxn`/`a:endCxn`), suppresses repeated decorative corner logos (`4/4` suppressed), separates speaker notes per slide, and handles blank slides cleanly (`slideStatus: "blank-slide"`).
4. **Defense-in-Depth Archive & XML Security:** All **13 bounded OOXML security controls** passed, including streaming **actual inflated byte counting** (per-entry and total, immune to forged ZIP headers), path-traversal and duplicate-entry rejection, DTD/XXE blocking, strict malformed-XML rejection, external `.rels` blocking, encrypted/legacy OLE2 binary rejection, 16 MP image header cap, and `AbortSignal` cancellation.
5. **Unified Multi-Format Pipeline & Zero Regressions:** A single entry point (`ingestDocumentHybrid` / `src/exp07/cli.ts`) now detects PDF, DOCX, and PPTX by magic bytes and OOXML package structure (overriding misleading file extensions). Automated suites passed **`9/9` (EXP-08)**, **`26/26` (EXP-06)**, and **`14/14` (EXP-07)** with **`0` external network calls**.

**Important Caveats:**
- No private real-world `.docx` or `.pptx` files were present in `fixtures/` during this experiment; validation used deterministic synthetic fixtures (`fixtures/synthetic-eval.docx` and `fixtures/synthetic-eval.pptx`) engineered to exercise real academic edge cases. A small spot-check against 5–10 real educator files is still needed before finalizing `DEC-002`.
- Native OOXML parsing intentionally does **not** rasterize SmartArt, OLE objects, EMF/WMF metafiles, floating Word layouts, or composite editable PowerPoint vector diagrams. Those elements are emitted as explicit `unresolved-visual` blocks recommending an educator **Export to PDF** fallback.

---

## B. Selected Dependencies and Rationale

Four JavaScript/TypeScript candidate strategies were evaluated via npm registry metadata (`pnpm view`), package footprint, dependency trees, security posture, and OOXML provenance fidelity:

| Candidate | Version | License | Unpacked Size | Direct / Transitive Deps | Native Builds | Decision & Rationale |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- |
| **`fflate` + `@xmldom/xmldom`** | `0.8.3` + `0.9.12` | MIT + MIT | **`1.24 MB`** (`796,742 B` + `440,251 B`) | **0 / 0** (`+2` pkgs total) | None | **SELECTED.** Minimal zero-dependency primitives giving exact control over streaming inflated byte limits, duplicate/traversal checks, DTD/XXE blocking, `rId`/shape/EMU provenance, OMML math, native XML charts, and connector graphs. |
| `officeparser` | `8.9.0` | MIT | `37.9 MB` | Heavy (includes `tesseract.js@^7.0.0`, `pdfjs-dist@6.5.438`, `fflate`, `@xmldom/xmldom`, 14 parsers + 14 output generators) | None | **REJECTED.** Pulls `tesseract.js` as a mandatory runtime dependency even with OCR disabled, hard-pins `pdfjs-dist` (coupling PDF upgrades), adds ~30× disk overhead, and hides low-level OOXML provenance (`rId`, `a:stCxn`/`a:endCxn`, `TargetMode="External"`, streaming per-entry inflated byte bounds). |
| `mammoth` | `1.13.0` | BSD-2-Clause | `1.67 MB` | `jszip@3.7.1`, `@xmldom/xmldom@^0.8.6`, `underscore`, `argparse`, `xmlbuilder`, `lop` | None | **REJECTED.** DOCX-only (no PPTX support), HTML-conversion oriented, discards headers/footers, comments, OMML equations, floating drawings, and exact structural provenance; relies on older `jszip`/`@xmldom/xmldom` lines. |
| `fast-xml-parser` | `5.12.1` | MIT | `~1.1 MB` | Minimal | None | **NOT SELECTED.** Object-mapping XML parser loses mixed-content document order by default unless configured in verbose `preserveOrder` array mode; standard W3C DOM (`@xmldom/xmldom`) is cleaner and less error-prone for mixed `<w:p>` runs, inline drawings, OMML trees, and `<p:spTree>` traversal. |

### Dependency Security Verification

- **Pinned exact versions in [package.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/package.json):** `"fflate": "0.8.3"` and `"@xmldom/xmldom": "0.9.12"`.
- **CVE Coverage:** `fflate@0.8.3` resolves **CVE-2026-45820** (ZIP64 infinite-loop DoS in `<= 0.8.2`); `@xmldom/xmldom@0.9.12` resolves **CVE-2026-83609**, **CVE-2026-83612**, and **CVE-2026-83618** (XML injection and DoS in `< 0.9.12`).
- **Audit Result:** `pnpm audit` reported **`No known vulnerabilities found`**.
- **Build Scripts:** Neither `fflate` nor `@xmldom/xmldom` defines lifecycle build scripts. During `pnpm add`, pnpm 11 emitted the pre-existing `[ERR_PNPM_IGNORED_BUILDS]` notice solely for `protobufjs@7.6.6` (a transitive dependency of `@google/genai@3.7.0` from EXP-06), which remains safely unexecuted.

---

## C. DOCX Capabilities and Limitations

Implemented in [docx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/docx-adapter.ts) and verified against `fixtures/synthetic-eval.docx` (`25,880 B`, SHA-256 `21e9553cd92a...`) and [exp08-docx-expected.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp08-docx-expected.json).

### Verified Capabilities

| Feature | Observed Output on `synthetic-eval.docx` | Fidelity / Notes |
| :--- | :--- | :--- |
| **Title & Headings** | `Title` (`p[1]`), `Heading1` (`p[2]`), `Heading2` (`p[9]`) | Resolved via `w:pStyle` + `word/styles.xml` (`outlineLvl`). |
| **Paragraph Order & Repeated Text** | 12 body paragraphs in exact `<w:body>` order | Both occurrences of `"Show all steps clearly with SI units."` (`p[4]` and `p[15]`) preserved intact (no unsafe deduplication). |
| **Numbered & Bulleted Lists** | 2 decimal items (`1.`, `2.`) + 2 bullet items (`•`) | Resolved deterministically via `word/numbering.xml` (`w:num` → `w:abstractNum` → `w:lvl`). |
| **Native Tables & Merged Cells** | `tbl[1]` (`4` cols, `3` body rows, `hasMergedCells: true`) | Exact headers, trailing-zero decimal strings (`20.0`, `101.3`, `15.0`, `98.0`), `vMerge` computed as `rowSpan: 2` (`"Phase I"`), and `gridSpan` preserved as `colSpan: 2`. |
| **Native OMML Math (`<m:oMath>`)** | `x = \frac{-b ± \sqrt{b^{2} - 4ac}}{2a}` | Converted locally from native XML (`origin: "native-docx-omml"`, `isApproximated: false`, `0` AI calls). |
| **Embedded Raster Images** | 2 PNGs (`480×320`, `520×160`) | Exact SHA-256, pixel dimensions, EMU dimensions, `rIdImg1`/`rIdImg2`, `placement: "inline"`, and adjacent `Figure 1`/`Figure 2` captions linked automatically. Saved under safe app-controlled names (`docx-asset-001-rIdImg1.png`). |
| **Auxiliary Part Separation** | 4 auxiliary blocks (`header1.xml`, `footer1.xml`, `comments.xml`, floating textbox text) | Strictly placed in `auxiliaryBlocks` (`isAuxiliary: true`) rather than polluting `orderedBlocks`. |
| **Unsupported Features** | 3 explicit unresolved blocks (floating EMF `word/media/image3.emf`, floating textbox layout, OLE `Equation.DSMT4`) | Never silently dropped; OLE binaries are never executed; EMF preserved as `supportedForMultimodalVision: false` (`unsupported-media-format`). |

### Paragraph Numbering & Provenance Convention

Word `.docx` files are **reflowable**—pagination depends on installed fonts, OS text shaping, and printer metrics. Accordingly:
- `physicalPageCount` and `physicalPageNumber` are **always `null`** (never guessed or fabricated from `<w:lastRenderedPageBreak/>`).
- Top-level `<w:body>` paragraphs use `docx:body/p[1..N]` (`bodyParagraphIndex`); tables use `docx:body/tbl[1..T]` with cell-scoped coordinates (`docx:body/tbl[t]/r[r]/c[c]`) rather than flattening cells into top-level paragraph indices.
- Auxiliary parts use explicit part-scoped IDs (`docx:header[header1.xml]/p[1]`, `docx:footer[footer1.xml]/p[1]`, `docx:comment[id=0]`, `docx:body/p[16]/textbox[1]`).

### DOCX Limitations

- **Complex OMML:** Fractions, radicals, superscripts/subscripts, delimiters, and simple n-ary operators convert cleanly; matrices, equation arrays, and deeply nested accent/limit constructs are linearized with `isApproximated: true` and `uncertain: true`.
- **Track Changes & Fields:** Complex Word revision histories (`w:del`/`w:ins` interleaving), dynamic field codes (`SEQ`, `REF`, `TOC`), and SmartArt (`dgm:relIds`) are not evaluated; deleted text should be explicitly filtered in production.
- **Non-Raster Media & Floating Geometry:** Embedded EMF/WMF metafiles, OLE equation/spreadsheet objects, Word vector drawing canvases, and exact floating-textbox spatial anchors cannot be visually rasterized locally and recommend PDF-export fallback.

---

## D. PPTX Capabilities and Limitations

Implemented in [pptx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/pptx-adapter.ts) and verified against `fixtures/synthetic-eval.pptx` (`18,483 B`, SHA-256 `ba25e7c8ffce...`) and [exp08-pptx-expected.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp08-pptx-expected.json).

### Verified Capabilities

| Feature | Observed Output on `synthetic-eval.pptx` | Fidelity / Notes |
| :--- | :--- | :--- |
| **Authoritative Slide Ordering** | `slide1.xml → slide3.xml → slide2.xml → slide4.xml → slide5.xml → slide6.xml` | Strictly follows `ppt/presentation.xml` `<p:sldIdLst>` + `ppt/_rels/presentation.xml.rels` (never alphabetical/numeric filename sorting). |
| **Master / Layout Exclusion** | `0` boilerplate leaks (`MASTER_BOILERPLATE_DO_NOT_LEAK`, `LAYOUT_PLACEHOLDER_DO_NOT_LEAK` absent) | Only slide-level `<p:cSld><p:spTree>` content is extracted. |
| **Shape Coordinate Normalization** | `normalizedBbox` in `[0,1]` against `<p:sldSz>` (`12192000×6858000` EMU) | Populated **only** when explicit `<a:xfrm>` (`off` + `ext`) exists (`coordinateGranularity: "slide-shape"`); otherwise `null` (`"slide-level"`), never fabricated. |
| **Decorative Image Suppression** | `4` corner logo instances suppressed (`decorativeSuppressedCount: 4`) | Deterministic rule: identical `imageSha256` appearing on `>= 3` slides in an edge-margin slot (`<= 8%` slide area) is suppressed; unique diagram on Slide 2 (`480×320`) is retained (`1` visual asset). |
| **Native Tables & Merged Headers** | Slide 2 `Yield Table` (`hasMergedCells: true`) | Exact cell strings (`20.0`, `101.3`, `84.2`, `15.0`, `98.0`, `72.8`) preserved; merged header `"Conditions (C / kPa)"` preserves `headerCells[1].colSpan = 2` losslessly alongside backward-compatible `headers: string[]`. |
| **Native XML Charts** | Slide 3 `barChart` (`ppt/charts/chart1.xml`) | Exact title (`"Experimental Yield by Condition"`), categories (`Baseline A`..`Control D`), and cached numeric values (`84.2`, `91.7`, `96.4`, `72.8`) recovered locally (`origin: "native-pptx-chart"`, `0` AI calls). |
| **Editable Flowchart Connectors** | Slide 4 (`3` node boxes + `2` `p:cxnSp` connectors `10→11`, `11→12`) | Node labels and directed connector topology (`a:stCxn`/`a:endCxn`) recovered natively as a `figure-description` block, paired with an explicit `unresolved-visual` notice (`editable-vector-flowchart`) for pixel rendering. |
| **Grouped Shapes** | Slide 3 `Telemetry Group` (`Sensor Unit`, `Data Logger`) | Child shape text extracted cleanly (`structuralRole: "grouped-shape-text"`) plus explicit `grouped-shape-layout` warning for composite visual geometry. |
| **Speaker Notes Separation** | Slides 1 and 2 notes recovered via slide `.rels` → `notesSlide*.xml` | Attached to `slide.speakerNotesBlock` and `auxiliaryBlocks` (`section: "speaker-notes"`, `isAuxiliary: true`); excluded from slide body text. |
| **Blank Slide Handling** | Slide 5 (`slideStatus: "blank-slide"`) | Handled cleanly without failing ingestion; a clean 2-slide deck with 1 blank slide achieves `extractionStatus: "ready"`. |
| **SmartArt & OLE Detection** | Slide 6 (`SmartArt Cycle`, `Excel.Sheet.12` OLE) | Emitted as explicit `unresolved-visual` blocks (`smartart`, `ole-object`) recommending PDF-export fallback; OLE never executed. |

### PPTX Limitations

- **Composite Visuals & Vector Diagrams:** SmartArt (`dgm:relIds`), OLE objects, freeform `<a:custGeom>` drawings, slide animations/transitions, and custom grouped-shape visuals cannot be rasterized to pixels natively; educators should export to PDF when pixel-faithful diagram extraction is required.
- **Nested Group Coordinate Transforms:** Child shapes inside `<p:grpSp>` currently map `<a:xfrm>` directly against `<p:sldSz>`; deeply nested groups with custom `<a:chOff>`/`<a:chExt>` scaling spaces require affine group-matrix remapping in production for exact child bounding boxes.
- **Externally Linked Charts:** Native chart recovery reads cached `<c:strCache>` and `<c:numCache>` inside `ppt/charts/chart*.xml`; charts with stripped caches or live external spreadsheet links produce an incomplete-chart warning.

---

## E. Source Provenance and Asset Handling

The EXP-07 unified schema ([src/exp07/schema.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/schema.ts)) was extended backward-compatibly without breaking existing PDF consumers:

1. **Format-Honest Location Union (`SourceLocation`):**
   - **PDF:** `{ format: "pdf", physicalPageNumber }` (`physicalPageCount: number`).
   - **DOCX:** `{ format: "docx", structuralId, section, bodyOrderIndex?, bodyParagraphIndex? }` (`physicalPageCount: null`, `physicalPageNumber: null`).
   - **PPTX:** `{ format: "pptx", slideNumber, slidePartPath, shapeId?, shapeName?, section }` (`physicalPageCount: null`, `physicalPageNumber: null`, top-level `slides: UnifiedSlideResult[]`).
2. **Explicit Origin Attribution (`ExtractionOrigin`):** Distinguishes `native-docx-xml`, `native-docx-omml`, `native-pptx-xml`, `native-pptx-chart`, `unresolved-visual-asset`, and `mock-vision-synthetic` on every block.
3. **Safe Embedded Asset Materialization:**
   - Embedded media bytes are verified by **magic-byte signature** (PNG, JPEG, GIF, WebP, BMP, EMF, WMF, SVG, TIFF) and header dimensions before writing.
   - Files are saved strictly under app-controlled filenames (`docx-asset-001-rIdImg1.png`, `pptx-s02-asset-01-rIdDiagram.png`) inside `<out>/<slug>-<format>-<mode>/office-assets/`—raw ZIP paths are never used as filesystem paths.
   - `VisualAssetRecord` records `assetKind: "embedded-media"`, `relationshipId`, `sourcePartPath`, `placement`, `associatedCaption`, `emuDimensions`, `supportedForMultimodalVision`, `imageSha256`, `pixelWidth`, `pixelHeight`, `encodedBytes`, and `filePresent`.
4. **Auxiliary Content Separation:** DOCX headers, footers, comments, footnotes, floating text boxes, and PPTX speaker notes are isolated in `auxiliaryBlocks` (`isAuxiliary: true`) so downstream assessment generators do not accidentally turn running headers or private presenter remarks into exam questions.

---

## F. Unified Pipeline Integration

Implemented in [office-pipeline.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/office-pipeline.ts) and wired into the single CLI entry point [cli.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/cli.ts).

```mermaid
flowchart LR
    File["Input File (.pdf / .docx / .pptx)"] --> Detect["Magic-Byte & OOXML Container Detector"]
    Detect -->|"%PDF-"| PDF["EXP-07 PDF.js + Region Detector"]
    Detect -->|"ZIP + word/document.xml"| DOCX["EXP-08 Native DOCX Adapter"]
    Detect -->|"ZIP + ppt/presentation.xml"| PPTX["EXP-08 Native PPTX Adapter"]
    Detect -->|"OLE2 / Invalid / Zip Bomb / XXE"| Unusable["Structured Status: unusable"]
    PDF --> Shared["Shared Budget Guard, Provider/Replay Interface, Conservative Dedup & UnifiedDocumentResult"]
    DOCX --> Shared
    PPTX --> Shared
    Shared --> Out["unified-source.json + asset-manifest.json"]
```

### Verified Multi-Format Integration Results

| Document | Mode | Status | Native Time | Total Time | Native Blocks | Aux Blocks | Visual Assets | Deco Suppressed | Resolved / Unresolved |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `synthetic-eval.docx` | `native-only` | `partial` | `12.31 ms` | `18.15 ms` | `14` | `4` | `3` (2 PNG, 1 EMF) | `0` | `0` / `5` |
| `synthetic-eval.docx` | `mock-hybrid` | `partial` | `5.96 ms` | `14.53 ms` | `14` | `4` | `3` | `0` | `2` mock / `3` unresolved |
| `synthetic-eval.pptx` | `native-only` | `partial` | `9.36 ms` | `11.38 ms` | `14` | `2` | `1` (PNG) | `4` | `0` / `5` |
| `synthetic-eval.pptx` | `mock-hybrid` | `partial` | `7.86 ms` | `10.26 ms` | `14` | `2` | `1` | `4` | `1` mock / `4` unresolved |
| `synthetic-eval.pdf` (CLI) | `recorded-replay` | `partial` | `2,311.76 ms` | `2,339.87 ms` | `81` | `0` | `9` | `5` | `4` replay / `5` unresolved |

### Key Integration Behaviors Verified

- **Content-Based Routing (Extension Mismatch Safe):** Renaming a valid `.docx` to `.bin` or a valid `.pptx` to `.docx` routes correctly to the true format and persists an extension-mismatch warning into `unified-source.json`. A plain-text file disguised as `.docx` fails safely with `extractionStatus: "unusable"` and an explicit `INVALID_ZIP_ARCHIVE` reason.
- **Strict Replay Non-Fabrication:** Running `recorded-replay` on Office files never fabricates a match from EXP-06 PDF records and never falls back to mock (`replayResultCount: 0`, `mockResultCount: 0`, explicit `replay-not-found` unresolved blocks).
- **Partial Provider Failure Isolation:** Injecting a provider failure on the first DOCX image preserves all `14` native blocks and still resolves the second image cleanly.
- **Status Honesty:** Clean text-only DOCX (`ready`), clean PPTX with a blank slide (`ready`), empty DOCX (`unusable`), mixed Office files with unresolved visuals (`partial`), and `mock-hybrid` runs (`partial`, `containsMockDerivedContent: true`—never mislabeled `ready`).
- **Observed Production Interface Gap (Flagged Proactively):** `ProviderExtractionRequest.imageMimeType` in [src/exp06/provider.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/provider.ts) is currently narrowed to `"image/png"`. Before live Office multimodal inference in production, widen this contract to `"image/png" | "image/jpeg" | "image/webp" | "image/gif"` (matching Gemini's native raster MIME support) so embedded JPEG/WebP Office images are transmitted with their true MIME type rather than defaulting to `image/png`.

---

## G. Security and Reliability Results

Implemented in [ooxml-security.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/ooxml-security.ts) and verified in [test-office.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/test-office.ts) (all **13 security controls** + full regression suites).

### OOXML Archive & XML Security Matrix (13/13 Passed)

| # | Threat / Failure Mode | Enforced Control | Default Limit | Verified Outcome |
| :-: | :--- | :--- | :--- | :--- |
| 1 | Oversized upload DoS | Pre-open `statSync` file size cap | `25 MiB` | Rejected with `ZIP_FILE_TOO_LARGE` |
| 2 | Entry-count exhaustion | Streaming ZIP file counter | `1,000` entries | Rejected with `ZIP_TOO_MANY_ENTRIES` |
| 3 | Single-entry ZIP bomb (forged header) | Streaming `fflate.Unzip` counting **actual inflated bytes** in 64 KB chunks | `15 MiB` / entry | Rejected mid-stream with `ZIP_ENTRY_DECOMPRESSED_TOO_LARGE` |
| 4 | Multi-entry total expansion bomb | Cumulative actual inflated byte counter across archive | `60 MiB` total | Rejected mid-stream with `ZIP_TOTAL_DECOMPRESSED_TOO_LARGE` |
| 5 | Zip-Slip path traversal | Rejects `..`, leading `/`, `\`, drive prefixes, NUL/control chars | Strict allow-pattern | Rejected with `ZIP_INVALID_OR_TRAVERSAL_PATH` |
| 6 | Duplicate ZIP entry spoofing | Normalized lowercase path uniqueness check | Zero duplicates | Rejected with `ZIP_DUPLICATE_ENTRY_PATH` |
| 7 | XXE / Billion Laughs DTD attack | Pre-parse byte/string rejection of `<!DOCTYPE` and `<!ENTITY` | Forbidden | Rejected with `XML_DTD_OR_ENTITY_FORBIDDEN` |
| 8 | Malformed XML / unclosed tags | Strict `@xmldom/xmldom` `onError` throw (`fatalError`/`error`) | Zero tolerance | Rejected with `XML_MALFORMED` |
| 9 | SSRF via external `.rels` targets | Detects `TargetMode="External"` / `http(s):` / `file:` / `smb:` targets; never fetches | Always blocked | Flagged `external-media-blocked` (`0` network calls) |
| 10 | Encrypted OOXML or legacy `.doc`/`.ppt` | Detects OLE2 compound-binary header (`D0 CF 11 E0 A1 B1 1A E1`) | Rejected cleanly | Rejected with `UNSUPPORTED_ENCRYPTED_OR_LEGACY_OLE2` |
| 11 | Broken / missing internal media part | Verifies target entry exists in package before read | Safe degradation | Emits `missing-visual-asset` unresolved block; native text intact |
| 12 | Decompression-bomb image pixel dimensions | Header-only width/height inspection (`PNG IHDR`, `JPEG SOF`, `GIF`, `WebP`, `BMP`) before allocation | `16 MP` / `10 MiB` | `6000×6000` (`36 MP`) PNG header flagged `oversized-image` (`supportedForMultimodalVision: false`) |
| 13 | Hung/cancelled ingestion job | `AbortSignal` checked across ZIP chunk streaming and visual jobs | Caller-bounded | Aborted cleanly with `ABORTED` |

### Cross-Experiment Regression & Network Isolation Verification

| Test Suite | Command | Result | External `fetch` Calls |
| :--- | :--- | :--- | :---: |
| **EXP-08 Office & Security Suite** | `node dist/exp08/test-office.js` | **`9/9` PASSED** | `0` |
| **EXP-06 Reliability & Spend Guard Suite** | `node dist/exp06/test-reliability.js` | **`26/26` PASSED** | `0` |
| **EXP-07 Combined PDF Pipeline Suite** | `node dist/exp07/test-pipeline.js` | **`14/14` PASSED** | `0` |
| **EXP-06 Historical Usage Ledger Check** | `outputs/exp06/usage-ledger.json` | Untouched (`12/12`, `47,512` tokens, `RM0.621633`, `2026-12-04T05:03:51.371Z`) | `0` |

---

## H. Performance and Platform Compatibility

### Measured Local Performance (Windows 11 x64, Node.js `v24.22.3`)

- **DOCX (`synthetic-eval.docx`, `25.88 KB`, 19 body elements, 3 embedded assets):** `12.31 ms` cold native / `5.96 ms` warm native (`18.15 ms` / `14.53 ms` total including asset writes & JSON serialization); standalone CLI cold run: `12.43 ms` native / `18.04 ms` total.
- **PPTX (`synthetic-eval.pptx`, `18.48 KB`, 6 slides, 5 embedded pictures incl. 4 suppressed logos, 1 native chart, 1 merged table, connectors, 2 speaker notes):** `9.36 ms` cold native / `7.86 ms` warm native (`11.38 ms` / `10.26 ms` total); standalone CLI cold run: `17.77 ms` native / `24.58 ms` total.
- **Memory Footprint:** `100.61 MB` peak RSS across the full EXP-08 test run (including synthetic zip-bomb expansion tests), well below PDF.js + `@napi-rs/canvas` page-rendering runs (`~270–310 MB` peak RSS).
- **Bundle Footprint:** `+1.18 MiB` (`1,236,993 B`) across `fflate@0.8.3` and `@xmldom/xmldom@0.9.12` with zero native binaries.

### Windows vs. Ubuntu Linux Compatibility

- Both `fflate` and `@xmldom/xmldom` are pure JavaScript/TypeScript ESM/CJS modules with zero OS-specific native bindings; all path joining inside OOXML packages uses POSIX `/` normalization independently of host `path.sep`.
- **Honest Platform Status:** Windows 11 (`win32 x64`) execution is verified directly. Ubuntu Linux execution could **not** be run in this environment because WSL returned `Wsl/E_ACCESSDENIED` in the host sandbox (and WSL setup is explicitly out of scope).
- **Required Ubuntu 24.04 Smoke-Test Protocol (before DEC-002 finalization):**
  ```bash
  node -v && pnpm -v
  pnpm install --frozen-lockfile
  pnpm run build
  pnpm run exp08:generate-fixtures
  pnpm run exp08:test
  pnpm run exp07:test
  pnpm run exp06:test-reliability
  ```

---

## I. Unsupported Content and Proposed Educator-Facing Warnings

| Feature / Condition | Detection & Resolution State | Preserved Natively | Proposed Educator-Facing Warning Copy |
| :--- | :--- | :--- | :--- |
| **SmartArt Diagrams** (DOCX / PPTX) | `unresolved-visual` (`unsupported-ooxml-visual` / `smartart`) | Surrounding text & slide title | *"Slide {N} contains a SmartArt diagram that cannot be visually read directly from a PowerPoint file. Export this presentation to PDF and re-upload if questions should reference this diagram."* |
| **Embedded OLE Objects** (MathType, Excel sheets, Visio) | `unresolved-visual` (`unsupported-ooxml-visual` / `ole-object`) | Surrounding body/slide text; OLE binary never executed | *"An embedded object ({ProgID}) at {location} was skipped for security and compatibility. Export the document to PDF to capture its visual appearance."* |
| **Non-Raster Images** (EMF, WMF, SVG, TIFF) | `unresolved-visual` (`unsupported-media-format`) | Asset metadata, SHA-256, caption | *"An embedded vector/metafile graphic ({mimeType}) at {location} cannot be analyzed directly. Export to PDF for visual extraction."* |
| **Editable PowerPoint Vector Diagrams / Flowcharts** | Native `figure-description` (nodes + connectors) + `unresolved-visual` (`editable-vector-flowchart`) | Shape text + `a:stCxn`/`a:endCxn` topology | *"Slide {N} contains a diagram built from editable PowerPoint shapes. Box labels and arrows were extracted, but for full visual accuracy, export to PDF."* |
| **Grouped Composite Shapes / Floating Word Text Boxes** | Native text preserved + `unresolved-visual` (`grouped-shape-layout` / `floating-textbox`) | Child text (`auxiliaryBlocks` for DOCX textboxes) | *"Some floating or grouped visual elements at {location} had their text extracted without full page layout geometry. Review before generating questions or export to PDF."* |
| **Password-Protected / Encrypted or Legacy `.doc`/`.ppt`** | Document status `unusable` (`UNSUPPORTED_ENCRYPTED_OR_LEGACY_OLE2`) | None | *"This file is password-protected or uses the legacy Office binary format (.doc/.ppt). Save it as an unencrypted .docx/.pptx or export as PDF and upload again."* |
| **External Linked Media (`TargetMode="External"`)** | `unresolved-visual` (`external-media-blocked`) | Surrounding content | *"An externally linked image at {location} was blocked for security. Embed the image directly in the document or export to PDF."* |
| **Oversized Embedded Image (`> 16 MP` or `> 10 MiB`)** | `unresolved-visual` (`oversized-image`) | Surrounding content | *"An embedded image at {location} exceeds size limits ({W}×{H} px). Compress the image or export to PDF to include it."* |
| **Complex OMML Equation** | `mathematical-expression` (`isApproximated: true`, `uncertain: true`) | Linearized expression | *"An equation at {location} used complex Word formatting and was approximated. Verify symbols before publishing."* |
| **Blank Slide / Pure-Native Document** | `slideStatus: "blank-slide"` / `extractionStatus: "ready"` | All native blocks | *No error warning shown for normal blank divider slides.* |

---

## J. Minimal Production Integration Recommendation

For the PaperForge TypeScript modular monolith (React + Vite + Hono + Node.js 24 + Zod + SQLite + pnpm):

1. **Format Dispatcher Behind One Ingestion Service:** Place `detectDocumentFormatFromBytes` (magic bytes + bounded OOXML probe) at upload/ingestion boundary to dispatch cleanly to three independent, testable adapters:
   - `PdfAdapter` (`pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1` + EXP-05 deterministic region detector)
   - `DocxAdapter` (`fflate@0.8.3` + `@xmldom/xmldom@0.9.12`)
   - `PptxAdapter` (`fflate@0.8.3` + `@xmldom/xmldom@0.9.12`)
2. **Shared Normalization, Asset Storage & Multimodal Pipeline:**
   - Normalize all three adapters into one format-aware `SourceDocument` snapshot (using discriminated `SourceLocation` so PDF retains `physicalPageNumber` while DOCX/PPTX use structural/slide locations without fake page numbers).
   - Store verified embedded raster images (`PNG`, `JPEG`, `WebP`, `GIF`) in the same content-addressed visual asset store as PDF crops.
   - Route supported embedded raster images (excluding PPTX suppressed decorative logos) through the existing EXP-06/EXP-07 Gemini 4 Hydrogen extraction provider using `B-crop-only` (with widened raster MIME support and strict per-document spend/request budgets).
3. **Defer Server-Side LibreOffice / Headless Office Conversion:** Do **not** bundle LibreOffice or headless Office in V1. Native OOXML handles ordinary text, headings, lists, native tables, OMML equations, cached XML charts, and embedded raster diagrams in `< 25 ms` with `1.18 MiB` of JS dependencies, while honest educator-facing **"Export to PDF"** prompts cover SmartArt, OLE, EMF/WMF, and complex vector slides cleanly without container bloat or Office security surface.

---

## K. Outstanding DEC-002 Decisions

EXP-08 completes the isolated format-investigation prototypes, but **does not finalize `DEC-002`**. The following decisions remain open for architectural sign-off:

1. **Production `SourceDocument` Contract Shape:** Approve adding discriminated `SourceLocation` (nullable `physicalPageNumber` + DOCX structural / PPTX slide coordinates) and `auxiliaryBlocks` to the accepted PaperForge source contracts.
2. **Auxiliary Content Inclusion Policy:** Decide whether DOCX headers/footers/comments and PPTX speaker notes are excluded from Module 1/2/4 generation prompts by default, with an explicit per-source educator opt-in toggle (recommended for speaker notes).
3. **Embedded Raster MIME Handling for Gemini:** Decide between widening `ProviderExtractionRequest.imageMimeType` to `image/png | image/jpeg | image/webp | image/gif` (preferred, zero re-encoding overhead) vs. normalizing all Office images to PNG locally.
4. **Real-World Educator Corpus & Ubuntu CI Verification:** Spot-check 5–10 real university `.docx`/`.pptx` files (including Word-exported exams, PowerPoint decks with complex SmartArt/theme layouts, and Malaysian STEM formulas) and execute the Ubuntu 24.04 smoke test before production sign-off.
5. **Optional Live Gemini Verification on Office Embedded Images:** Decide whether to authorize a tiny bounded live run (`2–4` requests) verifying `exp07-prompt-v2` on embedded Office diagrams/screenshots, or rely on EXP-06B's validated `B-crop-only` multimodal metrics.
6. **Long-Term Vector/SmartArt Policy:** Confirm whether V1 relies strictly on the educator "Export to PDF" fallback for SmartArt/OLE/editable-vector slides, deferring any isolated headless LibreOffice conversion worker to a later milestone if telemetry shows high friction.

---

## L. Commands Executed and Files Modified

### Key Commands Executed

```powershell
# Dependency evaluation, pinned install, and security audit
pnpm view officeparser version license dist.unpackedSize dependencies engines --json
pnpm view mammoth version license dist.unpackedSize dependencies --json
pnpm view fflate version license dist.unpackedSize dependencies --json
pnpm view @xmldom/xmldom version license dist.unpackedSize dependencies --json
pnpm add --save-exact fflate@0.8.3 @xmldom/xmldom@0.9.12
pnpm audit

# Compile, generate synthetic DOCX/PPTX fixtures, and run EXP-08 tests
pnpm run typecheck
pnpm run build
node dist/exp08/generate-office-fixtures.js
node dist/exp08/test-office.js

# Cross-experiment regression verification (0 external network calls)
node dist/exp06/test-reliability.js
node dist/exp07/test-pipeline.js

# Unified multi-format CLI smoke tests (.docx, .pptx, .pdf)
node dist/exp07/cli.js --file fixtures/synthetic-eval.docx --mode native-only --out outputs/exp08/cli-smoke
node dist/exp07/cli.js --file fixtures/synthetic-eval.pptx --mode native-only --out outputs/exp08/cli-smoke
node dist/exp07/cli.js --file fixtures/synthetic-eval.pdf --mode recorded-replay --out outputs/exp08/cli-smoke
```

### Files Added and Modified

- **Added (Tracked):**
  - [src/exp08/ooxml-security.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/ooxml-security.ts) — Bounded streaming OOXML ZIP extractor, magic-byte container/image inspection, DTD/XXE/external-rel/OLE2 security core.
  - [src/exp08/docx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/docx-adapter.ts) — Native DOCX XML adapter (headings, paragraphs, lists, merged tables, OMML math, embedded images, auxiliary separation, unsupported feature reporting).
  - [src/exp08/pptx-adapter.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/pptx-adapter.ts) — Native PPTX XML adapter (authoritative slide ordering, master exclusion, `<p:sldSz>` shape normalization, decorative logo suppression, merged tables, native XML charts, flowchart connectors, grouped shapes, speaker notes, blank slides, SmartArt/OLE warnings).
  - [src/exp08/office-pipeline.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/office-pipeline.ts) — Unified `ingestDocxHybrid`, `ingestPptxHybrid`, and magic-byte `ingestDocumentHybrid` dispatcher.
  - [src/exp08/generate-office-fixtures.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/generate-office-fixtures.ts) — Deterministic synthetic DOCX/PPTX and expected-output generator.
  - [src/exp08/test-office.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp08/test-office.ts) — Automated Office adapter, unified integration, replay non-fabrication, and 13-control OOXML security test suite.
  - [fixtures/exp08-docx-expected.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp08-docx-expected.json) — Independently specified DOCX reference expectations.
  - [fixtures/exp08-pptx-expected.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp08-pptx-expected.json) — Independently specified PPTX reference expectations.
  - [experiment-08-report.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/experiment-08-report.md) — This report.
- **Modified (Tracked):**
  - [.gitignore](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/.gitignore) — Excluded `fixtures/*.docx` and `fixtures/*.pptx`.
  - [package.json](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/package.json) & [pnpm-lock.yaml](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/pnpm-lock.yaml) — Pinned `fflate@0.8.3` and `@xmldom/xmldom@0.9.12`; added `exp08:generate-fixtures` and `exp08:test` scripts.
  - [src/exp07/schema.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/schema.ts) — Backward-compatible multi-format `DocumentFormatMime`, `SourceLocation`, `UnifiedSlideResult`, `headerCells`, `auxiliaryBlocks`, and Office origin/unresolved codes.
  - [src/exp07/pipeline.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/pipeline.ts) — Null-safe `normalizedBbox` ordering guard.
  - [src/exp07/cli.ts](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp07/cli.ts) — Wired single CLI entry point to `ingestDocumentHybrid` for `.pdf`, `.docx`, and `.pptx`.
  - [README.md](file:///c:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/README.md) — Documented EXP-08 setup, fixture generation, unified multi-format CLI usage, and security/regression verification.
- **Generated Locally (Gitignored):** `fixtures/synthetic-eval.docx`, `fixtures/synthetic-eval.pptx`, `outputs/exp08/**`, `tmp/exp08-tests/**`.
