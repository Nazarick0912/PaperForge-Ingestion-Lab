# PaperForge — EXP-05 Experimental Report: Native PDF Extraction & Visual Region Detection

**Experiment ID:** EXP-05  
**Scope:** Local native PDF extraction, deterministic visual-region detection, crop/fallback preparation, routing classification, and bounded safety testing (no external AI/Gemini API calls).  
**Related Decision:** `DEC-002` (Ingestion Architecture — remains open; this report provides empirical evidence and a recommendation for human architectural approval).

---

## A. Executive Summary

We implemented and benchmarked three local PDF extraction candidates—**Stage A: `pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1` (Node.js/TypeScript ESM)**, **Stage B: `PyMuPDF 2.2` (Python reference, AGPL-3.0/Commercial)**, and **Stage C: `Docling 2.156.0` (Python CPU-only neural layout + TableFormer, OCR disabled)**—against a controlled 11-page synthetic ground-truth fixture (`synthetic-eval.pdf`) and four real educational PDFs totaling 26 pages (37 pages overall).

### Key Findings

1. **Coverage & Accuracy (Primary Decision Criterion):**
   - **PDF.js** and **PyMuPDF** achieved **11/11 routing accuracy**, **9/9 expected visual-region recall (IoU 0.62–1.00, coverage 0.99–1.00)**, **5/5 decorative logo suppression**, **28/28 native text checks**, and **0 false-positive visual regions** on the controlled synthetic fixture, including 90°-rotated and `/CropBox`-inset pages.
   - Across the 26 real educational pages, **PDF.js and PyMuPDF reached 100% page-by-page routing parity (26/26)** and captured **100% of manually verified diagrams, equations, RStudio console outputs, RStudio table screenshots, and scanned exam pages**.
   - **Docling 2.156.0 (CPU, OCR=off)** failed on meaningful content coverage: it **missed the small unique logic-gate symbol** on synthetic Page 8 (routing it `native-only`) and **silently dropped 5 embedded RStudio console/numerical screenshots** across `Pdf Math Testing.pdf` (Pages 6–7) and `Pdf Table Testing.pdf` (Page 3), routing all three pages to `native-only` (`Regions: 0`) because its visual layout model (`docling-layout-heron`) classified rasterized monospace console text as `Text`/`Code` rather than `Picture`, yielding empty native text when OCR is disabled. It also clipped the baked-in `"FIGURE 3-23"` caption on `Pdf Math Testing.pdf` Page 1.
2. **Real-World Table & Equation Discovery:**
   - In `Pdf Table Testing.pdf`, **none of the tables are native PDF vector tables**; every tabular dataset is an embedded RStudio screenshot. Consequently, all native/structural table detectors (`pdfjs` grid heuristic, `PyMuPDF.find_tables()`, and `Docling TableFormer`) detected **0 tables** in `Pdf Table Testing.pdf`. Detecting embedded raster regions and routing them to multimodal vision (`native-plus-regions`) is essential.
   - In `Pdf Math Testing.pdf` Page 1, inline math accents (`\bar{X}_1`, `\bar{X}_2`) are exported by PowerPoint as plain text (`𝑋 1`, `𝑋 2`) plus tiny `12 × 1.2 pt` vector rectangles; all three parsers lost the overbar in the native text stream.
3. **Performance & Footprint:**
   - **PDF.js + `@napi-rs/canvas`:** `72.95 MB` runtime footprint (3 npm packages, 0 ML models, 0 postinstall build scripts, 0 vulnerabilities), **147–243 ms/page warm** (full extraction + 150 DPI rendering + annotated overlays + crops), **244–487 MB peak RSS**, **8/8 safety tests passed**.
   - **PyMuPDF 2.2:** `258.14 MB` venv (13 packages), core MuPDF extraction+rendering is **13–42 ms/page**, but invoking `page.find_tables()` in PyMuPDF 2.2 (which bundles `pymupdf-layout` + `onnxruntime`) raises latency to **231–538 ms/page** and **419–449 MB peak RSS**. **AGPL-3.0 / commercial license** is a hard adoption blocker without a commercial license.
   - **Docling 2.156.0 (CPU, OCR=off):** `1,888.13 MB` total disk footprint (`1,382.60 MB` venv across 110 packages + `505.53 MB` models), **51.8 s** first download, **7.62 s** local cold-start model init, **969–1,130 ms/page warm**, and **1,933–2,098 MB peak RSS**.
4. **Recommendation:**
   - Recommend **Stage A (`pdfjs-dist` + `@napi-rs/canvas`)** as the primary local native-first extraction and visual-region preparation engine for PaperForge's hybrid ingestion pipeline, keeping the TypeScript modular monolith intact and avoiding a Python ML sidecar—with explicit guardrails and regression tests pinning `pdfjs-dist` upgrades due to `OPS.constructPath` internal format coupling.

---

## B. Verified Environment and Dependency Versions

### Host Hardware & OS (Measured)

| Property | Verified Value |
|---|---|
| OS | Windows 11 (`win32 x64`, `10.0.26300`) |
| CPU | 13th Gen Intel(R) Core(TM) i7-13700HX (24 logical processors) |
| System RAM | `15.70 GB` |
| GPU (present, unused for CPU benchmarks) | NVIDIA GeForce RTX 4060 Laptop GPU (`8188 MiB`) |
| Free Disk Space | `209.35 GB` of `475.59 GB` |

### Runtimes (Verified vs Reference)

| Tool | PaperForge Reference | Verified Actual | Match |
|---|---|---|---|
| Node.js | `24.22.3` | `v24.22.3` | Exact |
| pnpm | `11.29.0` | `11.29.0` | Exact |
| TypeScript | `6.0.3` | `6.0.3` | Exact |
| Python (lab venvs) | N/A | `3.12.10` (`pip 25.0.1`) | Verified |

### Pinned Candidate Dependencies & Disk Footprint

| Stage | Primary Packages (Exact) | Package Count | Disk Footprint (Measured) | Licenses | Native Build Scripts |
|---|---|---:|---:|---|---|
| **Stage A (Node/TS)** | `pdfjs-dist@6.5.438`, `@napi-rs/canvas@1.2.1` (+ `win32-x64-msvc`), dev: `typescript@6.0.3`, `@types/node@24.19.4`, `pdf-lib@1.17.1` | 3 runtime (11 total w/ dev) | `72.95 MB` runtime (`35.87` + `0.18` + `36.90` MB); `131.30 MB` total `node_modules` | Apache-2.0 (`pdfjs-dist`), MIT (`@napi-rs/canvas`) | **0** (prebuilt N-API binaries; `pnpm audit`: 0 vulnerabilities; `tsx`/`esbuild` deliberately removed after pnpm 11 blocked its build script) |
| **Stage B (Python)** | `pymupdf==2.2` (MuPDF `1.28.0`), `pillow==13.0.0`, transitive: `pymupdf-layout==2.2`, `pymupdf4llm==2.2`, `onnxruntime==1.32.0`, `numpy==2.5.5`, `psutil==7.2.2`, etc. | 13 (`requirements-pymupdf.txt`) | `258.14 MB` (`.venv-pymupdf`) | **GNU AGPL-3.0 or Artifex Commercial** (`pymupdf`), MIT-CMU (`pillow`) | 0 (prebuilt wheels) |
| **Stage C (Python)** | `docling==2.156.0`, `docling-core==2.109.0`, `docling-ibm-models==4.0.5`, `docling-parse==7.28.0`, `torch==2.15.0+cpu`, `torchvision==0.29.2+cpu`, `transformers==5.25.1`, `pypdfium2==5.15.2`, etc. | 110 (`requirements-docling.txt`) | `1,382.60 MB` venv + `505.53 MB` models = **`1,888.13 MB`** | MIT (Docling packages); Models: **Apache-2.0** (`docling-layout-heron`), **CDLA-Permissive-2.0** (`docling-models`) | 0 (prebuilt CPU wheels) |

### Verified Input Corpus

| Fixture | Expected Pages | Verified Pages | File Size (Bytes) | SHA-256 | Native Text Availability |
|---|---:|---:|---:|---|---|
| `Pdf Diagram Testing.pdf` | 5 | 5 | `409,286` | `dc89d4d957ffb02b8ac1f8fefd3412686b90b3f55be5218861c5c1a81ec69027` | Yes (`1,865` chars, 720×540 pt slides) |
| `Pdf Math Testing.pdf` | 8 | 8 | `407,392` | `7decc4b2ab0be3f3cc7dcc1f022172f647687d608efa41610e6569a392396c98` | Yes (`4,099` chars, 720×540 pt slides) |
| `Pdf Table Testing.pdf` | 7 | 7 | `483,144` | `e1fa3331de6f31ebcb0d20736975c0f7911db9cc37f922ed071270fa48907c95` | Yes (`3,285` chars, 720×540 pt slides) |
| `Pdf Scanned Exam Testing.pdf` | 6 | 6 | `8,157,568` | `908ae5ca36f258a37523cd1fdebcf5aaccc0dfb49244e61faedff02f18ef00fb` | **None** (`0` chars, 6 full-page ~96 DPI scans) |
| `synthetic-eval.pdf` (generated) | 11 | 11 | `115,346` | `d7e9fd82652d30ab256d2b03e37058bba8ffb80f314896b88a6d9ed2b624990f` | Mixed (`2,752` chars across 9 native pages, 1 blank, 1 full-page scan) |

All four real fixtures matched expected filenames and page counts exactly and were never modified.

---

## C. Candidate Capabilities and Limitations

| Capability | Stage A: `pdfjs-dist@6.5.438` + `@napi-rs/canvas` | Stage B: `PyMuPDF 2.2` | Stage C: `Docling 2.156.0` (CPU, OCR=off) |
|---|---|---|---|
| Native text + positions | Public `page.getTextContent()`; accurate line bboxes after 4-corner viewport projection | Public `page.get_text("dict")`; requires `* page.rotation_matrix` on rotated pages | Public `docling-parse` + semantic grouping; drops slide footers as furniture |
| Physical geometry (`/Rotate`, `/CropBox`) | Public `page.getViewport({ scale: 1 })` handles rotation + CropBox uniformly | **Trap caught visually:** `get_text`, `get_image_info`, `get_drawings` return unrotated `cropbox` coords while `page.rect` and `get_pixmap(clip=...)` use rotated coords | Correctly normalizes rotated (p10) and cropped (p11) pages via `CoordOrigin` conversion |
| Embedded raster image bounds | Public `getOperatorList()` + CTM tracking on `paintImageXObject` / `paintInlineImageXObject` / `paintImageMaskXObject` | Documented `page.get_image_info(xrefs=True)` gives exact bbox + native pixel dimensions | **No PDF image-operator inspection**; relies on vision object detector (`docling-layout-heron`), which misses text-heavy raster screenshots |
| Vector drawing inspection | **Experimental/Fragile:** `getOperatorList()` exposes `OPS.constructPath`, but v6 uses undocumented args `[paintOp, [Float32Array_DrawOPS], minMax]` (breaking change from v4); must track `OPS.setGState` (`ca`/`CA` alpha) to filter invisible PowerPoint frames | **Clean documented API:** `page.get_drawings()` exposes typed rects, stroke/fill RGB, opacities, and curve flags | No vector path API; relies solely on vision layout model over rendered page |
| Built-in table structure | None (custom vector-grid heuristic detects native ruled/booktabs tables) | Built-in `page.find_tables()` recovers native vector table cells (5×4 synthetic table), but adds ~300–600 ms/page ONNX/layout overhead in v2.2 | Built-in `TableFormer` recovers native vector table cells (5×4 synthetic table), but misses raster table screenshots |
| Page rendering & cropping | High fidelity via `@napi-rs/canvas` (`NodeCanvasFactory` built into `pdfjs-dist@6`); local `cmaps`, `standard_fonts`, `iccs`, `wasm` bundled | High fidelity via MuPDF `page.get_pixmap(matrix=..., clip=...)` | Uses `pypdfium2`; **rendering defect observed** on synthetic p08 where `pdf-lib` ellipse/circle curves failed to draw |
| Semantic reading order | Raw PDF content-stream order (slide footers can precede body bullets) | Raw content-stream / block order | Semantic reading order + labels (`section_header`, `list_item`, `code`, `formula`, `picture`, `table`) |
| Stack compatibility | Native TypeScript ESM inside existing PaperForge Node.js monolith | Separate Python runtime + AGPL-3.0 licensing conflict | Separate Python ML service (~1.84 GB disk, ~2.1 GB RAM) |

---

## D. Native Text Extraction Findings

1. **Character Volume & Fidelity:**
   - PDF.js and PyMuPDF extracted virtually identical native text across all documents (`synthetic-eval`: `2,752` vs `2,752` chars; `Pdf Diagram Testing`: `1,865` vs `1,865`; `Pdf Math Testing`: `4,099` vs `4,097`; `Pdf Table Testing`: `3,285` vs `3,213`; `Pdf Scanned Exam Testing`: `0` vs `0`). Minor deltas in `Pdf Table Testing` (~2%) come purely from whitespace/newline normalization around line wraps.
   - All three parsers recovered Unicode mathematical symbols accurately where encoded in fonts (`μ`, `≠`, `≤`, `≥`, `α`, Mathematical Italic `𝑋` U+1D44B), with zero PUA/replacement (`\uFFFD`) corruption in the supplied corpus.
   - On `synthetic-eval.pdf`, PDF.js and PyMuPDF passed **28/28** expected text substring checks, while Docling passed **24/28** because text inside the vector flowchart boxes (p04) and vector table cells (p05) was absorbed into `PictureItem`/`TableItem` rather than `TextItem` (the 4x5 table cell strings remained accessible inside `TableItem.data.grid`, while flowchart box text was lost from the text stream).
2. **Reading Order & Furniture:**
   - PowerPoint-exported slides (`Pdf Diagram Testing`, `Pdf Math Testing`, `Pdf Table Testing`) emit slide-master citation footers and slide numbers early in the PDF content stream. PDF.js and PyMuPDF therefore output the footer right after the slide title before body bullets unless post-sorted by displayed `(y0, x0)`.
   - Docling's layout model classified those citations/page numbers as `page_footer` furniture and omitted them from body `TextItem` output—dropping `~100–170` chars per slide. On slides with sparse titles and large screenshots (`Pdf Diagram Testing` p01, `Pdf Table Testing` p05 & p07), stripping furniture dropped body text below 50 chars and caused unnecessary escalation to `full-page-vision`.
3. **Out-of-Crop Isolation:**
   - On `synthetic-eval.pdf` Page 11 (`/CropBox [72, 100, 540, 692]` inside `/MediaBox [0, 0, 612, 792]`), all three parsers cleanly excluded the hidden `"HIDDEN PRINTER CROP HEADER OUTSIDE CROPBOX"` text and decoy rectangle positioned outside the CropBox.

---

## E. Image and Vector-Region Detection Findings

### 1. Synthetic Ground-Truth Detection Results (`synthetic-eval.pdf`)

| Page | Scenario | Ground Truth Region | PDF.js (IoU / Cov) | PyMuPDF (IoU / Cov) | Docling (IoU / Cov) |
|---:|---|---|---|---|---|
| 1 | Sparse title page (92 chars) | None (`native-only`) | PASS (0 vis) | PASS (0 vis) | PASS (0 vis) |
| 2 | Pure text + repeated corner logo | None (`native-only`, 1 deco) | PASS (0 vis, 1 deco) | PASS (0 vis, 1 deco) | PASS (0 vis, 1 deco) |
| 3 | Raster physics diagram + caption + adjacent prose | `syn-p3-raster-diagram` | **0.9205 / 1.0000** | **0.9159 / 1.0000** | 0.8506 / 0.8777 |
| 4 | Vector-only flowchart + retry branch + caption | `syn-p4-vector-flowchart` | **0.9429 / 0.9906** | **0.9399 / 0.9906** | 0.8867 / 0.9215 |
| 5 | 4×5 vector-ruled table + caption | `syn-p5-vector-table` | **0.9265 / 1.0000** | **0.9219 / 1.0000** | 0.8468 / 0.8899 |
| 6 | Visual equations: raster integral + vector quadratic | `syn-p6-raster-eq` / `syn-p6-vec-eq` | **0.8405 / 1.00** & **0.8342 / 1.00** | **0.8405 / 1.00** & **0.8342 / 1.00** | **0.8874 / 1.00** & **0.8535 / 1.00** |
| 7 | Completely blank page | None (`blank-page`) | PASS (`blank-page`) | PASS (`blank-page`) | PASS (`blank-page`) |
| 8 | Small unique NAND gate + repeated corner logo | `syn-p8-small-logic-gate` | **0.6180 / 1.0000** (1 deco) | **0.5920 / 1.0000** (1 deco) | **MISSED (0.00 / 0.00)** |
| 9 | Full-page scanned exam image | `syn-p9-full-page-scan` | **1.0000 / 1.0000** | **1.0000 / 1.0000** | **1.0000 / 1.0000** |
| 10 | Rotated page (`/Rotate 90`, displayed `792×612`) | `syn-p10-rotated-chart` | **0.9029 / 1.0000** | **0.9029 / 1.0000** (after fix) | **0.9509 / 1.0000** |
| 11 | Cropped page (`/CropBox`, displayed `468×592`) | `syn-p11-cropped-chart` | **0.9423 / 1.0000** | **0.9423 / 1.0000** | 0.8743 / 0.9185 |

*(Lower IoU ~0.62 on Page 8 reflects intentional conservative crop padding `±0.01/0.008` around a tiny `76×30 pt` symbol while maintaining `1.00` ground-truth coverage.)*

### 2. Critical Engineering Findings from Real Educational Documents

1. **Invisible PowerPoint Textbox Frames (`OPS.setGState` `CA=0`):**
   - On `Pdf Math Testing.pdf` Page 1, PowerPoint emitted a stroked rectangle (`[27.12, 283.56, 696, 477.48]`) spanning the slide with stroke opacity `CA = 0` via `OPS.setGState`. Before tracking `setGState` alpha (`ca`/`CA`), PDF.js merged the entire slide into one giant visual region and falsely escalated Page 1 to `native-plus-full-page`. Tracking `ca`/`CA` cleanly eliminated this artifact.
2. **Heading Underlines vs Math Fraction Bars:**
   - PowerPoint underlined headings (`"Student's t-test"`) on `Pdf Math Testing.pdf` Pages 2 and 7 initially triggered a naive fraction-bar rule because body text sat below the underline. Constraining fraction bars to compact numerator/denominator spans roughly matching the bar width (excluding full-line underlines touching a heading baseline) removed 100% of underline false positives while preserving synthetic fraction detection.
3. **Callout Text Preservation Around Vector Arrows:**
   - On `Pdf Math Testing.pdf` Page 2, two vector arrows connect the Student's t-test formula image to native callout labels (`"t-statistic follows a t-distribution"` and `"degrees of freedom (df)"`). Expanding vector-merged regions to absorb any short overlapping text block (`overlap >= 4%`, `<= 55 chars`) prevented slicing callout labels in half—visually verified in `outputs/pdfjs/pdf-math-testing/crops/pdf-math-testing-p02-r01-mixed-visual.png`.
4. **Cross-Page Repeated Decorative Logo Suppression:**
   - Quantized normalized-position repetition (`>= max(3, ceil(0.45 * N))` pages within margin or `area <= 0.08`) cleanly suppressed the `PF LAB` logo (5/5 synthetic pages), the USM/APEX slide-master headers across `Pdf Diagram Testing.pdf` (9/9 logos across 5 pages) and `Pdf Math Testing.pdf` (8/8 logos across 8 pages), while retaining the similarly sized unique NAND gate on synthetic Page 8.
   - *Nuance observed on `Pdf Diagram Testing.pdf` Page 1:* Page 1 carries a University of New Mexico logo occupying the exact same top-left header slot as the USM logo on Pages 2–5, so position-based repetition also marked the UNM emblem decorative—desirable here, though adding an image-hash or object-xref check would distinguish distinct emblems in the same slot if ever needed.
5. **PyMuPDF Rotated-Page Coordinate Bug Caught by Visual Inspection:**
   - On initial Stage B execution, `synthetic-eval.pdf` Page 10 (`/Rotate 90`) misaligned both text and image boxes by 90° because PyMuPDF returns `get_text("dict")`, `get_image_info()`, and `get_drawings()` in unrotated `cropbox` space while `page.rect` and `page.get_pixmap(clip=...)` use rotated display space. Multiplying extracted rects by `page.rotation_matrix` fixed alignment completely (`IoU = 0.9029`, verified visually).
6. **Why Docling Missed Real Content Without OCR:**
   - Docling's vision-only layout model does not query the PDF's image XObject stream. When an embedded raster image contains mostly monospace console text (RStudio outputs on `Pdf Math Testing` p06–p07 and `Pdf Table Testing` p03), `docling-layout-heron` classifies it as `Text`/`Code`, sees zero native PDF text inside the box, and outputs **neither text nor a picture crop**—causing silent data loss.

---

## F. Table and Equation Handling Findings

### Tables
- **Synthetic Vector Table (`synthetic-eval.pdf` Page 5):**
  - PDF.js grid heuristic: detected exact 4×5 table bbox (`IoU = 0.9265`, `coverage = 1.00`) + attached `"Table 1"` caption -> cropped for vision or downstream parsing.
  - PyMuPDF `find_tables()`: detected exact 4×5 table bbox (`IoU = 0.9219`) AND extracted structured 5×4 cell strings (`Condition`, `Temp (C)`, `Pressure (kPa)`, `Yield (%)`, etc.), at the cost of ~300–600 ms/page ONNX overhead in PyMuPDF 2.2.
  - Docling `TableFormer`: detected exact 4×5 table (`IoU = 0.8468`) AND extracted structured 5×4 cell strings.
- **Real Educational Tables (`Pdf Table Testing.pdf` & `Pdf Scanned Exam Testing.pdf`):**
  - **Every table in `Pdf Table Testing.pdf` (Pages 3, 4, 5, 7) is an embedded raster screenshot** of RStudio Console or RStudio Data Viewer (including hand-drawn red annotation arrows on Page 5).
  - **Every table in `Pdf Scanned Exam Testing.pdf` (Pages 1, 2, 4) is inside a full-page ~96 DPI scan.**
  - Therefore, **no local native PDF table extractor recovered a single structured cell** from the real table fixtures (`PyMuPDF.find_tables() = 0`, `Docling TableFormer = 0` on `Pdf Table Testing.pdf`; Docling found 2 empty-cell table boxes on scanned Pages 2 & 4 with OCR disabled).
  - **Implication for PaperForge:** Reliable isolation of embedded raster table images (`native-plus-regions`) and scanned pages (`full-page-vision`) for multimodal Gemini extraction is strictly more valuable than heavy local `TableFormer`/ONNX table parsers.

### Equations
- **Display Equations in Real Slides (`Pdf Math Testing.pdf`):**
  - Display formulas (`H_0 / H_A` on Page 1; Student's t-test `T` and `S_p^2` on Page 2) were embedded as **raster images** (with vector boxes/arrows overlaid on Page 2). Both PDF.js and PyMuPDF captured 100% of them along with attached vector arrows and callouts.
- **Inline Math Accent Loss (`\bar{X}_1`, `\bar{X}_2` on Page 1):**
  - PowerPoint renders sample-mean bars (`\bar{X}_1`, `\bar{X}_2`) as ordinary italic `𝑋` + subscript `1` in text PLUS two standalone `12 × 1.2 pt` filled black vector bars above them.
  - All three parsers lost the overbar in the native text stream (`𝑋 1`, `𝑋 2`).
  - PDF.js and PyMuPDF flagged those two `12 × 1.2 pt` bars as tiny vector regions (`56×21 px` crops `p01-r03` and `p01-r04`), which are **noisy micro-crops** if sent standalone to Gemini without sentence context—yet they are also a **detectable signal** that inline math accents exist in native text! In production, tiny vector accent bars (`w < 0.025, h < 0.006`) directly above a single character should NOT emit standalone micro-crops; instead they should either attach an inline-math warning or expand to the enclosing line/equation only when needed.

---

## G. Page-Routing Comparison

Complete page-by-page routing comparison across all 37 pages (`native-only` = `NO`, `native-plus-regions` = `NPR`, `native-plus-full-page` = `NPFP`, `full-page-vision` = `FPV`, `blank-page` = `BLK`):

| Document | Page | Manual Reference | PDF.js 6.5.438 | PyMuPDF 2.2 | Docling 2.156.0 | Discrepancy Notes |
|---|---:|---|---|---|---|---|
| `synthetic-eval.pdf` | 1 | `NO` (sparse title) | `NO` | `NO` | `NO` | All match |
| `synthetic-eval.pdf` | 2 | `NO` (text + deco logo) | `NO` | `NO` | `NO` | All match |
| `synthetic-eval.pdf` | 3 | `NPR` (raster diagram) | `NPR` (1) | `NPR` (1) | `NPR` (1) | All match |
| `synthetic-eval.pdf` | 4 | `NPR` (vector flowchart) | `NPR` (1) | `NPR` (1) | `NPR` (1) | All match |
| `synthetic-eval.pdf` | 5 | `NPR` (vector table) | `NPR` (1) | `NPR` (1) | `NPR` (1) | All match |
| `synthetic-eval.pdf` | 6 | `NPR` (2 visual equations) | `NPR` (2) | `NPR` (2) | `NPR` (2) | All match |
| `synthetic-eval.pdf` | 7 | `BLK` | `BLK` | `BLK` | `BLK` | All match |
| `synthetic-eval.pdf` | 8 | `NPR` (small NAND gate) | `NPR` (1) | `NPR` (1) | **`NO` (0)** | **Docling missed small NAND gate** |
| `synthetic-eval.pdf` | 9 | `FPV` (full scan) | `FPV` | `FPV` | `FPV` | All match |
| `synthetic-eval.pdf` | 10 | `NPR` (rotated 90°) | `NPR` (1) | `NPR` (1) | `NPR` (1) | All match |
| `synthetic-eval.pdf` | 11 | `NPR` (CropBox inset) | `NPR` (1) | `NPR` (1) | `NPR` (1) | All match |
| `Pdf Diagram Testing.pdf` | 1 | `NPR` (HSR/pipeline diagram) | `NPR` (1) | `NPR` (1) | `FPV` (1) | Docling dropped footer, leaving 19 chars -> escalated to `FPV` |
| `Pdf Diagram Testing.pdf` | 2 | `NPR` (GPU pipeline) | `NPR` (1) | `NPR` (1) | `NPR` (2) | Docling leaked USM+APEX header as extra crop |
| `Pdf Diagram Testing.pdf` | 3 | `NO` (text + deco logos) | `NO` | `NO` | `NO` | All match |
| `Pdf Diagram Testing.pdf` | 4 | `NO` (text + deco logos) | `NO` | `NO` | `NO` | All match |
| `Pdf Diagram Testing.pdf` | 5 | `NPR` (2D clipping diagram) | `NPR` (1) | `NPR` (1) | `NPR` (2) | Docling split left/right clipping panels cleanly |
| `Pdf Math Testing.pdf` | 1 | `NPR` (`H_0/H_A` + Fig 3-23) | `NPR` (4*) | `NPR` (4*) | `NPR` (2) | *PDF.js/PyMuPDF added 2 micro-crops on `\bar{X}` bars; Docling clipped Fig 3-23 caption |
| `Pdf Math Testing.pdf` | 2 | `NPR` (t-test formula + arrows) | `NPR` (1) | `NPR` (1) | `NPR` (1) | All match |
| `Pdf Math Testing.pdf` | 3 | `NPR` (t-distribution curves) | `NPR` (1) | `NPR` (1) | `NPR` (1) | All match |
| `Pdf Math Testing.pdf` | 4 | `NO` (text + deco logo) | `NO` | `NO` | `NO` | All match |
| `Pdf Math Testing.pdf` | 5 | `NO` (R code + deco logo) | `NO` | `NO` | `NO` | All match |
| `Pdf Math Testing.pdf` | 6 | `NPR` (2 RStudio outputs) | `NPR` (2) | `NPR` (2) | **`NO` (0)** | **Docling missed both RStudio screenshots** |
| `Pdf Math Testing.pdf` | 7 | `NPR` (2 RStudio outputs) | `NPR` (2) | `NPR` (2) | **`NO` (0)** | **Docling missed both RStudio screenshots** |
| `Pdf Math Testing.pdf` | 8 | `NPR` (t-test + Fig 3-24) | `NPR` (2) | `NPR` (2) | `NPR` (2) | All match |
| `Pdf Table Testing.pdf` | 1 | `NO` (text slide) | `NO` | `NO` | `NO` | All match |
| `Pdf Table Testing.pdf` | 2 | `NO` (text + R code) | `NO` | `NO` | `NO` | All match |
| `Pdf Table Testing.pdf` | 3 | `NPR` (RStudio console + arrow) | `NPR` (1) | `NPR` (1) | **`NO` (0)** | **Docling missed RStudio summary screenshot** |
| `Pdf Table Testing.pdf` | 4 | `NPR` (RStudio console) | `NPR` (1) | `NPR` (1) | `NPR` (1) | All match |
| `Pdf Table Testing.pdf` | 5 | `NPR` (summary + 13-row table) | `NPR` (2) | `NPR` (2) | `FPV` (1) | Docling missed left summary picture; low text caused `FPV` |
| `Pdf Table Testing.pdf` | 6 | `NO` (R code slide) | `NO` | `NO` | `NO` | All match |
| `Pdf Table Testing.pdf` | 7 | `NPR` (20-row RStudio table) | `NPR` (1) | `NPR` (1) | `FPV` (1) | Docling dropped footer, leaving 53 chars (<50 non-ws) -> `FPV` |
| `Pdf Scanned Exam Testing.pdf` | 1–6 | `FPV` (6 scanned exam pages) | `FPV` (6/6) | `FPV` (6/6) | `FPV` (6/6) | All match (0 native chars on all 6 pages) |

**Summary Agreement:**
- **PDF.js vs Manual Reference:** **37 / 37 (100%)** routing match; **0** missed meaningful visual regions.
- **PyMuPDF vs Manual Reference:** **37 / 37 (100%)** routing match; **0** missed meaningful visual regions.
- **Docling vs Manual Reference:** **30 / 37 (81.1%)** exact routing match; **4 critical false `native-only` downgrades** (silent loss of 6 meaningful visual regions) + 3 unnecessary `FPV` escalations.

---

## H. Visual Examples and Missed-Region Inventory

### Manual Reference Methodology & Evaluation Limitations
For the four real educational PDFs, ground truth was established by **manually inspecting every single rendered reference page (26/26 pages), annotated overlay, and representative crops** (`outputs/{pdfjs,pymupdf,docling}/<doc>/annotated/` and `crops/`). Limitations of this evaluation:
- Real educational PDFs come from a single university Computer Science / Data Analytics slide & exam style (PowerPoint-to-PDF slides and low-DPI scanned tests); multi-column textbooks, LaTeX-compiled journal articles with vector plots/TikZ, and multi-page split tables were not represented in the real corpus (only partially covered in `synthetic-eval.pdf`).
- Real-document region bounding boxes were evaluated qualitatively by visual inspection rather than pixel-labeled polygon ground truth (quantitative IoU was computed strictly on `synthetic-eval.pdf`).

### Representative Inspected Visual Artifacts

- **Synthetic edge cases (PDF.js):**
  - Raster diagram + caption + separated adjacent prose: [page-03-annotated.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/synthetic-eval/annotated/page-03-annotated.png)
  - Vector flowchart + retry branch: [page-04-annotated.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/synthetic-eval/annotated/page-04-annotated.png)
  - Vector table + caption crop: [synthetic-eval-p05-r01-table.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/synthetic-eval/crops/synthetic-eval-p05-r01-table.png)
  - Small unique NAND gate kept while corner logo suppressed: [page-08-annotated.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/synthetic-eval/annotated/page-08-annotated.png) & [synthetic-eval-p08-r01-vector-graphic.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/synthetic-eval/crops/synthetic-eval-p08-r01-vector-graphic.png)
  - Rotated 90° page alignment: [page-10-annotated.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/synthetic-eval/annotated/page-10-annotated.png) (PDF.js) & [page-10-annotated.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pymupdf/synthetic-eval/annotated/page-10-annotated.png) (PyMuPDF post-fix)
  - `/CropBox` inset page alignment: [page-11-annotated.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/synthetic-eval/annotated/page-11-annotated.png)
- **Real educational crops (PDF.js):**
  - Diagram crop (`Pdf Diagram Testing` p01): [pdf-diagram-testing-p01-r01-embedded-image.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/pdf-diagram-testing/crops/pdf-diagram-testing-p01-r01-embedded-image.png)
  - Equation + vector arrows + full callout labels (`Pdf Math Testing` p02): [pdf-math-testing-p02-r01-mixed-visual.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/pdf-math-testing/crops/pdf-math-testing-p02-r01-mixed-visual.png)
  - RStudio table screenshot with red arrows (`Pdf Table Testing` p05): [pdf-table-testing-p05-r02-embedded-image.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/pdf-table-testing/crops/pdf-table-testing-p05-r02-embedded-image.png)
  - Low-DPI scanned exam with dense numerical tables (`Pdf Scanned Exam Testing` p04): [page-04-annotated.png](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/pdfjs/pdf-scanned-exam-testing/annotated/page-04-annotated.png)

### Missed Regions, Unnecessary Candidates & Visual Defects Inventory

| Parser | Defect Class | Document & Page | Description | Severity |
|---|---|---|---|---|
| **PDF.js & PyMuPDF** | Unnecessary micro-crops (2) | `Pdf Math Testing.pdf` p01 | Tiny `56×21 px` crops (`p01-r03`, `p01-r04`) triggered by `12×1.2 pt` vector overbar accents on `\bar{X}_1`, `\bar{X}_2`. | Low (easy heuristic filter; does not lose content) |
| **PDF.js & PyMuPDF** | Wide embedded whitespace overlap | `Pdf Math Testing.pdf` p08 | `p08-r02` includes the left prose paragraph because the source PowerPoint PNG (`Figure 3-24`) has an oversized transparent/white left margin extending behind that text box. | Low (over-inclusive, zero content loss) |
| **PDF.js & PyMuPDF** | Low native scan resolution | `Pdf Scanned Exam Testing.pdf` p01–p06 | Source embedded scan images are only `545×774` to `587×831 px` (~96 DPI). Rendering at 150 DPI upscaled 1.56× without recovering optical sharpness (most noticeable on small t-test digits on p04). | Medium (provenance warning + avoid upscaling beyond native scan pixels) |
| **Docling 2.156.0** | **Missed meaningful visual + render defect** | `synthetic-eval.pdf` p08 | Missed small unique NAND logic gate symbol -> false `native-only`. Additionally `pypdfium2` failed to render the `pdf-lib` ellipse/circle curves of the gate. | **High (content loss)** |
| **Docling 2.156.0** | **Missed meaningful visuals (2)** | `Pdf Math Testing.pdf` p06 | Missed BOTH RStudio console output screenshots (`> x`, `> y` vectors and `Two Sample t-test` results) -> false `native-only`. | **High (content loss)** |
| **Docling 2.156.0** | **Missed meaningful visuals (2)** | `Pdf Math Testing.pdf` p07 | Missed BOTH RStudio screenshots (`qt(...)` and `Two Sample t-test` with arrows) -> false `native-only`. | **High (content loss)** |
| **Docling 2.156.0** | **Missed meaningful visual (1)** | `Pdf Table Testing.pdf` p03 | Missed entire RStudio console `summary(x)` screenshot -> false `native-only`. | **High (content loss)** |
| **Docling 2.156.0** | **Clipped figure caption** | `Pdf Math Testing.pdf` p01 | Cropped out `"FIGURE 3-23 Overlap of the two distributions..."` from `p01-r01` while returning empty text for it (OCR off). | **Medium (context loss)** |
| **Docling 2.156.0** | Unnecessary logo crop | `Pdf Diagram Testing.pdf` p02 | Merged USM + APEX logos into a wider box differing from p03–p05, leaking `p02-r01` into vision crops. | Low |

---

## I. Performance and Resource Measurements

All timings below are **measured sequentially** at `150 DPI` (`maxRenderPixels = 16,000,000`) including full-page PNG export, annotated overlay generation, individual region crops, and JSON persistence (machine-readable source: [metrics-summary.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/metrics-summary.json)).

### 1. Per-Document Timing & Memory Comparison

| Document (Pages) | Metric | PDF.js 6.5.438 | PyMuPDF 2.2 (with `find_tables`) | PyMuPDF 2.2 (core only, no `find_tables`/PNG write) | Docling 2.156.0 (CPU, OCR=off) |
|---|---|---:|---:|---:|---:|
| **`synthetic-eval.pdf` (11p)** | Cold / Warm (ms) | `2,016` / `1,835` | `6,085` / `4,056` | `143` (warm core) | `17,179` / `10,857` *(+ `7,618` ms init)* |
| | Warm ms/page | **`166.8`** | `368.7` | `13.0` | `987.0` |
| | Peak RSS (MB) | `332.8` | `418.7` | — | `1,933.0` |
| **`Pdf Diagram Testing.pdf` (5p)** | Cold / Warm (ms) | `1,272` / `1,216` | `2,726` / `2,689` | `209` (warm core) | `5,697` / `5,650` |
| | Warm ms/page | **`243.2`** | `537.8` | `41.9` | `1,130.1` |
| | Peak RSS (MB) | `244.1` | `418.7` | — | `2,062.6` |
| **`Pdf Math Testing.pdf` (8p)** | Cold / Warm (ms) | `1,508` / `1,456` | `4,074` / `3,569` | `223` (warm core) | `7,894` / `7,750` |
| | Warm ms/page | **`182.0`** | `446.1` | `27.9` | `968.8` |
| | Peak RSS (MB) | `304.6` | `426.9` | — | `2,062.6` |
| **`Pdf Table Testing.pdf` (7p)** | Cold / Warm (ms) | `1,127` / `1,125` | `2,822` / `2,826` | `118` (warm core) | `6,754` / `6,793` |
| | Warm ms/page | **`160.8`** | `403.7` | `16.9` | `970.5` |
| | Peak RSS (MB) | `287.4` | `430.1` | — | `2,070.8` |
| **`Pdf Scanned Exam Testing.pdf` (6p)** | Cold / Warm (ms) | `852` / `882` | `1,487` / `1,389` | `230` (warm core) | `5,826` / `5,867` |
| | Warm ms/page | **`146.9`** | `231.5` | `38.3` | `977.8` |
| | Peak RSS (MB) | `486.7` | `449.3` | — | `2,098.3` |

### 2. Cold-Start & Model Download Breakdown (Measured)

- **PDF.js:** No model downloads. First-document cold penalty over warm run is `~60–180 ms`.
- **PyMuPDF 2.2:** No external model download, but `page.find_tables()` incurs `~1,857 ms` cold init on first call (`pymupdf-layout` / `onnxruntime` initialization inside PyMuPDF 2.2) and `~300–600 ms/page` warm overhead (vs `2.4 ms` text + `0.3 ms` drawings + `4.0 ms` 150 DPI pixmap for MuPDF core!).
- **Docling 2.156.0:** Initial HuggingFace Hub download + load took **`51,839 ms`** (`505.53 MB` on disk; Windows without Developer Mode emits `huggingface_hub` symlink degradation warnings). Subsequent offline local cold start (`initialize_pipeline`) took **`7,618 ms`** and `1,055.8 MB` RSS before processing Page 1.

### 3. Output Volume & Crop Dimensions (PDF.js / PyMuPDF / Docling)

| Document | Crops Generated (PDF.js / PyMuPDF / Docling) | Full-Page Fallbacks | PDF.js Crop Dimensions Range (W × H px @ 150 DPI) |
|---|---:|---:|---|
| `synthetic-eval.pdf` | `8` / `8` / `7` | `1` / `1` / `1` | `232–1001` × `81–778` |
| `Pdf Diagram Testing.pdf` | `3` / `3` / `4` | `0` / `0` / `1` | `1094–1500` × `342–760` |
| `Pdf Math Testing.pdf` | `12` / `12` / `6` | `0` / `0` / `0` | `56–1488` × `21–641` *(min `56×21` are `\bar{X}` micro-crops)* |
| `Pdf Table Testing.pdf` | `5` / `5` / `1` | `0` / `0` / `2` | `538–1477` × `265–870` |
| `Pdf Scanned Exam Testing.pdf` | `0` / `0` / `0` | `6` / `6` / `6` | Full-page fallbacks `852–918` × `1210–1299` *(native scan `545–587` × `774–831`)* |

---

## J. Security, Licensing and Compatibility Concerns

### 1. Safety & Bounded Failure Test Results

| Test Case | PDF.js 6.5.438 | PyMuPDF 2.2 | Docling 2.156.0 |
|---|---|---|---|
| Malformed / truncated PDF | **PASS** (`70.7 ms`, `Invalid PDF structure.`) | **PASS** *(after adding `len(doc)==0` guard; MuPDF opened truncated PDF with 0 pages by default!)* | **PASS** (`324.3 ms`, `ConversionError`) |
| Encrypted PDF (AES-256, no password) | **PASS** (`45.5 ms`, `No password given`) | **PASS** (`53.1 ms`, `PermissionError`) | **PASS** (`223.8 ms`, `ConversionError`) |
| Empty input (0 bytes) | **PASS** (`0.6 ms`) | **PASS** (`0.4 ms`) | **PASS** (`175.7 ms`) |
| Missing file | **PASS** (`0.2 ms`) | **PASS** (`0.1 ms`) | **PASS** (`1.3 ms`) |
| Oversized input rejection (`50 KB` cap vs `115 KB` file) | **PASS** (`0.4 ms`, rejected pre-load) | **PASS** (`0.3 ms`, rejected pre-load) | N/A (app-layer wrapper guard) |
| Excessive render dims (`14400×14400 pt` @ 150 DPI = 900 MP -> `2 MP` cap) | **PASS** (`155.3 ms`, clamped to `1440×1440 px`) | **PASS** *(after switching from integer DPI floor `10` to fractional `Matrix(scale, scale)` -> `1415×1415 px`)* | N/A |
| Extraction deadline (`1 ms` timeout) | **PASS** (`1.5 ms`, aborted cleanly) | **PASS** (`1.5 ms`, `TimeoutError`) | N/A |
| Resource cleanup after failure (5 cycles + immediate Windows `unlink`) | **PASS** (`14.0 ms`, zero leaked handles) | **PASS** (`40.6 ms`, zero leaked handles) | **PASS** (`184.2 ms`, zero leaked handles) |

### 2. Licensing & Supply Chain
- **PDF.js (`pdfjs-dist@6.5.438`, Apache-2.0) + `@napi-rs/canvas@1.2.1` (MIT):** Permissive, commercial-friendly licenses; **zero postinstall scripts**, prebuilt N-API binaries for Windows (`win32-x64-msvc`, `win32-arm64-msvc`) and Ubuntu/Linux (`linux-x64-gnu`, `linux-arm64-gnu`, `musl`); `pnpm audit` reported **0 known vulnerabilities**; `pdfjs-dist@6` removed `eval()`-based PostScript/font execution entirely and we explicitly disabled XFA (`enableXfa: false`) and worker network fetches (`useWorkerFetch: false`). Note that `tsx` pulled `esbuild` which triggered pnpm 11's `[ERR_PNPM_IGNORED_BUILDS]`; compiling via `tsc` + running ESM directly on Node.js 24 eliminated all build scripts.
- **PyMuPDF (`pymupdf==2.2`):** **Dual Licensed under GNU AGPL-3.0 or Artifex Commercial License.** Under AGPL-3.0, network SaaS deployment of PaperForge using PyMuPDF would require disclosing PaperForge's full source code unless a paid Artifex commercial license is purchased. **Do not adopt PyMuPDF in production without explicit commercial licensing approval.**
- **Docling (`docling==2.156.0`):** Permissive code (MIT) and model licenses (`Apache-2.0` for `docling-layout-heron`, `CDLA-Permissive-2.0` for `docling-models`), **but** introduces a 110-package Python/PyTorch runtime (~1.84 GB disk, ~2.1 GB RAM), Windows symlink cache degradation warnings, and offline model-artifact lifecycle management.

### 3. Maintenance Risk Specific to PDF.js
- `pdfjs-dist@6.5.438`'s `page.getOperatorList()` is public, **but** the argument encoding of `OPS.constructPath` (`[paintOp, [Float32Array_DrawOPS], minMax]`) is **undocumented and broke between v4 and v5/v6**. Production use MUST pin exact `pdfjs-dist` versions and run the synthetic regression suite (`synthetic-eval.pdf` + `synthetic-eval.expected.json`) in CI on every upgrade.

---

## K. Recommended Candidate and Rationale

**Recommended Candidate (for DEC-002 review—not independently approved for production):** **Stage A — `pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1` (TypeScript/Node.js)**, paired with the lightweight deterministic visual-region detector (~400 LOC).

### Rationale (Mapped to Section 12 Decision Criteria)
1. **Meaningful content coverage (#1 priority):** Tied with PyMuPDF at **100% (37/37 pages)** routing accuracy and **0 missed meaningful diagrams, tables, equations, or console outputs**, whereas Docling (CPU, OCR=off) silently dropped 6 meaningful visual regions across 4 pages.
2. **Source location & coordinate correctness (#2):** `page.getViewport({ scale: 1 })` handled 0°/90° rotation and `/CropBox` offsets cleanly (`IoU 0.83–1.00` on standard visuals, `0.62` with padding on the tiny NAND gate), avoiding PyMuPDF's rotation-matrix asymmetry.
3. **Visual-region completeness & reliable local rendering (#3–#4):** Crisp `@napi-rs/canvas` renders and crops on Windows/Linux (outperforming Docling's `pypdfium2` curve rendering defect on synthetic Page 8).
4. **Maintainability & PaperForge stack alignment (#5–#6):** Preserves the accepted TypeScript/Node.js/pnpm modular monolith with **zero Python sidecar**, **zero ML weight downloads**, and ~400 lines of straightforward deterministic geometry code.
5. **Resource consumption (#7):** `147–243 ms/page` warm, `244–487 MB` peak RSS, `73 MB` runtime footprint—vs Docling's `~1,000 ms/page`, `2.1 GB` peak RSS, and `1.84 GB` footprint.
6. **Licensing & security (#8):** Apache-2.0 + MIT, zero postinstall scripts, zero CVEs, 8/8 safety tests passed.

*When would Docling or a secondary layout model ever become justified?* Only if future PaperForge corpora introduce dense multi-column academic PDFs with borderless native text tables and pure-LaTeX vector equations where reading-order reconstruction or local OCR-free semantic segmentation becomes a measured bottleneck—and even then, Docling must be paired with PDF XObject image checks so raster screenshots are never silently dropped.

---

## L. Outstanding DEC-002 Decisions

1. **Production Approval of PDF.js + `@napi-rs/canvas`:** Formal sign-off on retaining the TypeScript-only ingestion stack and accepting the `OPS.constructPath` version-pinning + synthetic CI regression contract.
2. **Inline Math Overbar / Micro-Vector Policy:** Decide whether tiny accent primitives (`w < 0.025, h < 0.006`, e.g. `\bar{X}_1`) should be suppressed as standalone crops while attaching an `inline-math-accent-detected` provenance warning (or escalating the enclosing line/page to vision when high math fidelity is requested).
3. **Adaptive Render DPI & Native-Scan Cap:** `Pdf Scanned Exam Testing.pdf` revealed ~96 DPI native scans where rendering at 150 DPI inflated pixel size 1.56× without adding detail. Decide the production policy: e.g. `150–200 DPI` for native vector diagrams/equations, capped at native embedded image resolution for full-page raster scans (emitting a `low-resolution-source` limitation flag when `< 130 DPI`).
4. **Native Text Reading-Order Normalization:** Add deterministic displayed `(y0, x0)` block sorting and optional header/footer provenance tagging (without discarding citation text silently) before mapping into PaperForge's accepted `SourceDocument` contracts.
5. **Worker Isolation & Memory/Concurrency Limits:** Decide whether `pdfjs-dist` ingestion runs inside a bounded Node.js `worker_threads` pool (with per-job `maxFileSizeBytes`, `maxRenderPixels`, `deadlineMs`, and max concurrent renders) to isolate Hono API latency from CPU/canvas spikes.
6. **Gemini Multimodal Handoff Budget & Fallback Thresholds:** Confirm exact thresholds for escalating `native-plus-regions` -> `native-plus-full-page` (currently `>= 68%` active area or `>= 10` regions) based on Gemini token/cost measurements in the next experimental phase.

---

## M. Commands Executed, Files Created and Experimental Limitations

### Key Commands Executed
1. Environment & fixture verification: `node -v`, `pnpm -v`, `python --version`, SHA-256 hashing of all 4 real fixtures.
2. Node setup & audit:
   - `pnpm add --save-exact pdfjs-dist@6.5.438 @napi-rs/canvas@1.2.1`
   - `pnpm add --save-exact -D typescript@6.0.3 @types/node@24.19.4 pdf-lib@1.17.1`
   - `pnpm remove tsx` & `pnpm audit` (0 vulnerabilities, 0 ignored build scripts).
3. Synthetic generation: `pnpm run generate:synthetic`
4. Stage A (PDF.js): `pnpm run build; node dist/run-pdfjs.js --file "fixtures/Pdf Diagram Testing.pdf"`, then `node dist/run-pdfjs.js --benchmark`, and `pnpm run test:safety`.
5. Stage B (PyMuPDF): `python -m venv .venv-pymupdf`, `.venv-pymupdf\Scripts\python.exe -m pip install pymupdf pillow`, `pip freeze > requirements-pymupdf.txt`, `.venv-pymupdf\Scripts\python.exe python\pymupdf_extractor.py --benchmark`, and `python\test_safety_pymupdf.py`.
6. Stage C (Docling): `python -m venv .venv-docling`, `.venv-docling\Scripts\python.exe -m pip install --extra-index-url https://download.pytorch.org/whl/cpu docling==2.156.0 psutil`, `pip freeze > requirements-docling.txt`, `python\prefetch_docling_models.py`, `.venv-docling\Scripts\python.exe python\docling_extractor.py --benchmark` (offline `HF_HUB_OFFLINE=1`), and `python\test_safety_docling.py`.
7. Metrics aggregation: `pnpm run metrics:aggregate`.

### Files Created in `PaperForge-Ingestion-Lab`
- Configuration & manifests: [.gitignore](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/.gitignore), [package.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/package.json), [pnpm-lock.yaml](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/pnpm-lock.yaml), [tsconfig.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/tsconfig.json), [requirements-pymupdf.txt](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/requirements-pymupdf.txt), [requirements-docling.txt](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/requirements-docling.txt)
- TypeScript Stage A & tooling: [src/schema.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/schema.ts), [src/geometry.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/geometry.ts), [src/region-detector.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/region-detector.ts), [src/pdfjs-extractor.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/pdfjs-extractor.ts), [src/generate-synthetic.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/generate-synthetic.ts), [src/run-pdfjs.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/run-pdfjs.ts), [src/test-safety-pdfjs.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/test-safety-pdfjs.ts), [src/aggregate-metrics.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/aggregate-metrics.ts)
- Python Stage B & Stage C: [python/pymupdf_extractor.py](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/python/pymupdf_extractor.py), [python/test_safety_pymupdf.py](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/python/test_safety_pymupdf.py), [python/prefetch_docling_models.py](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/python/prefetch_docling_models.py), [python/docling_extractor.py](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/python/docling_extractor.py), [python/test_safety_docling.py](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/python/test_safety_docling.py)
- Synthetic fixture & expected ground truth: `fixtures/synthetic-eval.pdf` (gitignored), [fixtures/synthetic-eval.expected.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/synthetic-eval.expected.json)
- Local private outputs (gitignored): `outputs/pdfjs/`, `outputs/pymupdf/`, `outputs/docling/`, `outputs/safety/`, and [outputs/metrics-summary.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/outputs/metrics-summary.json)
- Documentation: [experiment-report.md](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/experiment-report.md), [README.md](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/README.md)

### Experimental Limitations
- Benchmarks ran on Windows 11 (`x64`) only; Ubuntu Linux runtime performance and font fallback parity should be spot-checked during DEC-002 validation (all chosen Stage A packages ship prebuilt `linux-x64-gnu` / `linux-arm64-gnu` N-API binaries).
- No external multimodal API (Gemini) was invoked; downstream extraction accuracy on generated crops is inferred from visual inspection rather than end-to-end VLM accuracy benchmarks.
- Real-document corpus (26 pages) consisted primarily of landscape lecture slides and low-DPI scanned tests; multi-column LaTeX textbooks, handwritten exams, and CJK/RTL scripts remain untested.
- Docling was evaluated strictly with `do_ocr=False` and `AcceleratorDevice.CPU` per Stage C instructions; enabling local OCR (`RapidOCR`) would recover raster screenshot text at additional CPU cost, though still duplicating work planned for Gemini.

---

## N. Confirmation That the Actual PaperForge Repository Remains Unchanged

- All file creation, dependency installations, virtual environments, synthetic fixtures, generated crops, and benchmark executions occurred **exclusively inside** `C:\Users\gooyo\Documents\GitHub\PaperForge-Ingestion-Lab`.
- No files, manifests, lockfiles, runtime data, or Git state in any actual PaperForge application repository were accessed or modified.
- No global Node or Python packages were installed.
- No experimental files, private fixtures, crops, or outputs were committed or pushed to Git (`fixtures/*.pdf`, `outputs/`, `tmp/`, `node_modules/`, `.venv-pymupdf/`, and `.venv-docling/` are excluded via `.gitignore`).
