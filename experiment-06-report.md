# PaperForge — EXP-06 / EXP-06B Experimental Report: Targeted Gemini API Integration, Live Visual Extraction & Post-Inference Evaluation

**Experiment ID:** EXP-06 & EXP-06B  
**Scope:** Proof-of-concept and bounded live evaluation of targeted Gemini multimodal visual extraction built on the EXP-05 `pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1` baseline, comparing Approach A (full rendered page), Approach B (isolated crop only), and Approach C (isolated crop + nearby native text context).  
**Related Decision:** `DEC-002` (Ingestion Architecture — **remains open**; this report provides empirical evidence and recommendations without independently finalizing DEC-002).  
**Billing Policy (Amended):** Credit-funded paid-tier inference under strict local guardrails (operator Google AI Pro USD 10 monthly Cloud credits + RM35 monthly project spend cap; EXP-06 hard-capped at **max 12 live requests** and **max RM5.00 cumulative estimated spend** enforced via `outputs/exp06/usage-ledger.json`).  
**Live Execution Status:** **COMPLETED (`2026-12-04T05:02:33Z – 05:03:51Z`)** — 12/12 sequential live `gemini-4-hydrogen` inference requests succeeded on the 4 authorized synthetic cases (`synthetic-eval.pdf`), preceded by 1 non-inference `models.list()` verification (`248.45 ms`, confirmed `models/gemini-4-hydrogen` among 28 listed models). Cumulative actual spend: **\$0.148009 USD / RM0.621633** (`12.4%` of the RM5.00 experimental cap), `0` quota/billing errors, `0` additional live API calls made during post-inference evaluation.

---

## A. Executive Summary

We completed the full EXP-06 implementation, preflight hardening (`26/26` automated reliability tests), bounded 12-request live Gemini 4 Hydrogen experiment, and EXP-06B forensic post-inference evaluation exclusively inside `PaperForge-Ingestion-Lab`:

1. **Live Operational Baseline (Reconciled 1:1 with `usage-ledger.json`):**
   - **12/12** successful inference requests, **12/12** Zod schema-valid responses, **0** quota/billing errors, **0** invented facts across all 12 outputs, and **12/12** exact source provenance matches (`documentSha256`, `pageNumber`, `regionId`, `normalizedBbox`, `imageSha256`, `returnedModelVersion="gemini-4-hydrogen"`).
   - **Token & Cost Totals:** `34,722` input tokens, `7,179` output tokens, `5,611` thinking tokens (`47,512` total tokens), total inference latency `77.55 s` (mean `6.46 s`/request), cumulative estimated cost **\$0.148009 USD / RM0.621633** at conservative `FX = 4.20 MYR/USD`.
   - **Cost Driver Finding:** Output + thinking tokens billed at `\$7.50/1M` accounted for **64.81%** of total spend (`36.38%` output + `28.43%` thinking), while all input tokens (`\$1.50/1M`) accounted for only **35.19%**.
2. **Schema Validity ≠ Extraction Fidelity:** Although `12/12` responses passed Zod validation, direct inspection against source PNG pixels revealed meaningful semantic differences invisible to schema checks:
   - **11/12** extractions achieved high-to-exact semantic fidelity; **1/12** (`case-1-diagram`, Approach C) **degraded** by omitting all 3 geometric force-vector directions (`perpendicular`, `up-incline`, `vertically downward`) despite receiving them in native context.
   - **Ground-Truth Defect Discovered via Pixel Inspection (`case-2-flowchart`):** All three approaches (`A`, `B`, `C`) marked the right-side `retry` connector as `direction: "undirected"` (against our pre-authored expectation of a directed `3 -> 2` arrow). Inspecting `case-2-flowchart-BC-crop-synthetic-eval-p04-r01-vector-graphic.png` confirmed the synthetic PDF drew the burgundy `retry` bracket **without an arrowhead**—meaning `gemini-4-hydrogen` was visually faithful and resisted hallucinating an arrowhead.
3. **Why 83.33% Smaller Image Area Saved Only 0.66% Input Tokens:** Under `MEDIA_RESOLUTION_HIGH`, cropping reduced pixels by **-83.33%** (`8.42 MP -> 1.40 MP`) and PNG bytes by **-60.42%**, yet reduced input tokens by only **-0.66%** (`11,433 -> 11,357`, including `0` token savings on `case-1-diagram`). Verified Gemini API documentation explains why: `MEDIA_RESOLUTION_HIGH` normalizes each image into an upper budget of ~`1,120` tokens per image rather than scaling linearly with pixel area, while fixed prompt + JSON schema overhead (`~5,000` chars) dominates the remainder. Exact `IMAGE` vs `TEXT` split remains a hypothesis because `gemini-provider.ts` did not persist `usageMetadata.promptTokensDetails`.
4. **Native Context (Approach C) Overturned as Default:** Contrary to our pre-live hypothesis, adding nearby native text (Approach C) **did not improve extraction accuracy on any of the 4 cases**, degraded geometric vector specificity on Case 1, over-suppressed genuinely new raster text (`newlyRecoveredText: []`) on Case 4, cost the most (`RM0.212826`, `+5.79%` vs A, `+2.50%` vs B), and was the slowest (`27.85 s` total, `11.48 s` peak on Case 2).
5. **Recommended Simplest Routing Strategy for PaperForge:** **Native-first + Approach B (`crop-only`) default** for pages with 1–2 localized visual regions (physical isolation, minimal external data transmission, exact region provenance, fastest mean latency `6.12 s`), **conditional Approach C escape hatch** only for uncaptioned/ambiguous visuals requiring external legends/units, and **Approach A (`full-page`)** for scanned/image-only pages and provisionally dense pages (`>= 3` visual regions per page).

---

## B. Verified SDK, API Model and Environment Information

### Runtime & Baseline Versions (Verified Locally)

| Component | Verified Version | Compatibility |
|---|---|---|
| Node.js | `v24.22.3` | ESM native, satisfies `@google/genai` `engines: >=22.0.0` |
| pnpm | `11.29.0` | Strict lockfile & build-script policy active |
| TypeScript | `6.0.3` | Strict ESM compilation (`tsc --noEmit` exits 0) |
| `pdfjs-dist` | `6.5.438` | Apache-2.0 (EXP-05 baseline) |
| `@napi-rs/canvas` | `1.2.1` | MIT (EXP-05 baseline) |
| `@google/genai` | **`3.7.0`** | Apache-2.0; direct deps: `google-auth-library@^10.3.0`, `p-retry@^4.6.2`, `protobufjs@^7.6.5`, `ws@^8.21.0` |
| `zod` | **`4.6.7`** | MIT; 0 runtime dependencies; native `z.toJSONSchema()` |

### Supply-Chain & SDK Findings
- **`pnpm audit`:** `0` vulnerabilities. Transitive `protobufjs@7.6.6` postinstall script remained safely blocked by pnpm 11 (`[ERR_PNPM_IGNORED_BUILDS]`) without bypassing restrictions.
- **Hidden Retry Default Fixed:** `@google/genai@3.7.0` defaults `httpOptions.retryOptions.attempts` to `5`; explicitly pinned to `1` in [src/exp06/gemini-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/gemini-provider.ts#L82-L86) so every attempted network call is strictly budgeted.
- **Live Model Verification (`models.list()`):** Confirmed `models/gemini-4-hydrogen` present among `28` returned models in `248.45 ms` (recorded as a non-inference network operation, `countedTowardInferenceBudget: false`), and all 12 responses returned `returnedModelVersion: "gemini-4-hydrogen"`.
- **SDK Instrumentation Gap Identified in EXP-06B:** `GenerateContentResponseUsageMetadata` in `node_modules/@google/genai/dist/genai.d.ts` exposes `promptTokensDetails?: ModalityTokenCount[]` (splitting `IMAGE` vs `TEXT` input tokens), but [src/exp06/gemini-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/gemini-provider.ts#L90-L114) only extracted aggregate `promptTokenCount`. Capturing `promptTokensDetails` is a low-cost fix for future runs.

---

## C. Credit-Funded Paid-Tier Pricing, Ledger Reconciliation and Cost Breakdown

### Verified Model Pricing (`gemini-4-hydrogen`, Paid Standard Tier, Verified 2026-12-04)

| Parameter | Verified Value |
|---|---|
| Input tokens (text / image / video / audio) | **\$1.50 / 1M tokens** (RM6.30/1M at conservative `FX = 4.20`) |
| Cached input tokens (`cachedContentTokenCount`) | **\$0.075 / 1M tokens** (`0` cached tokens in this cold run) |
| Output + thinking tokens (`candidatesTokenCount + thoughtsTokenCount`) | **\$7.50 / 1M tokens** (RM31.50/1M at conservative `FX = 4.20`) |
| Context window | `1,000,000` tokens (flat pricing) |
| Experimental Caps | Max **12** requests AND max **RM5.00** cumulative committed spend (`outputs/exp06/usage-ledger.json`) |

### Ledger & Arithmetic Reconciliation (`live-results.json` vs `usage-ledger.json`)

Every entry (`12/12`) in `outputs/exp06/live-results.json` reconciles **1:1 with zero mismatches** against `outputs/exp06/usage-ledger.json` (run `live-2026-12-04T05:02:33.502Z`):

| Metric | `live-results.json` Sum | `usage-ledger.json` Totals | Recomputed from Aggregate Tokens | Status |
|---|---:|---:|---:|---|
| Budgeted requests attempted / succeeded | `12 / 12` | `12 / 12` | — | Exact match |
| Non-inference ops (`models.list`) | `1` (`248.45 ms`) | Excluded from inference cap | — | Properly separated |
| Input tokens (`promptTokenCount`) | `34,722` | `34,722` | — | Exact match |
| Cached input tokens | `0` | `0` | — | Exact match |
| Output tokens (`candidatesTokenCount`) | `7,179` | `7,179` | — | Exact match |
| Thinking tokens (`thoughtsTokenCount`) | `5,611` | `5,611` | — | Exact match |
| Total tokens (`in + out + thinking`) | `47,512` | `47,512` | `34,722 + 7,179 + 5,611 = 47,512` | Exact match (all 12/12 entries) |
| Estimated cost (USD) | `\$0.148009` | `\$0.148009` | `\$0.148008` | Match (`\$0.000001` 6-dec rounding delta) |
| Estimated cost (MYR @ 4.20) | `RM0.621633` | `RM0.621633` | `RM0.621634` | Match (`RM0.000001` 6-dec rounding delta) |
| Total / mean inference latency | `77,552.39 ms` / `6,462.70 ms` | Matches all 12 entries | — | Exact match |

**Cost Share by Token Category:**
- Input tokens (`34,722 @ \$1.50/1M`): **\$0.052083** (**35.19%** of total spend)
- Output tokens (`7,179 @ \$7.50/1M`): **\$0.053843** (**36.38%** of total spend)
- Thinking tokens (`5,611 @ \$7.50/1M`): **\$0.042083** (**28.43%** of total spend)
- **Combined output + thinking share: 64.81%** (output/thinking variance—not image area—drove cost differences across approaches).

---

## D. Selected Cases, Source Ground Truth and Reference Caveats

All 4 cases came strictly from the authorized synthetic fixture (`synthetic-eval.pdf`, SHA-256 `d7e9fd82652d30ab256d2b03e37058bba8ffb80f314896b88a6d9ed2b624990f`) defined in [fixtures/exp06-reference-expectations.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp06-reference-expectations.json).

### Two Automated-Evaluator Caveats Identified During Forensic Audit
1. **Misleading `duplicatedNativeTextLines` Counter in `run-exp06.ts`:** `live-results.json`'s `evaluations[]` block logged `newlyRecoveredText.length` directly without intersecting against page native text. That falsely counted genuinely new raster-only text (`5` diagram labels on Page 3 and `1` raster equation on Page 6) as "duplicated native text." True native-text overlap was recomputed manually in `outputs/exp06/fidelity-evaluation.json`.
2. **Ground-Truth Drawing Defect in Synthetic Flowchart (`case-2-flowchart`):** Pre-authored `exp06-reference-expectations.json` expected a directed `3 -> 2` `retry` arrow, but visual inspection of `outputs/exp06/inputs/case-2-flowchart-BC-crop-synthetic-eval-p04-r01-vector-graphic.png` confirmed the synthetic PDF rendered the burgundy `retry` line **with zero arrowheads**. All 3 Gemini approaches faithfully encoded `direction: "undirected"`.

---

## E. Full-Page (A) vs Crop-Only (B) vs Crop-Plus-Context (C) Live Results

### 1. Approach-Level Aggregates (4 Synthetic Cases per Approach)

| Approach | Total Image Area | Total PNG Bytes | Input Tokens | Output Tokens | Thinking Tokens | Total Tokens | Total / Mean Latency | Est. Cost (USD / MYR) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **A — Full Page** | `8,420,100 px` | `347,364 B` | `11,433` (`2,858.3`) | `2,491` (`622.8`) | `1,609` (`402.3`) | `15,533` | `25.24 s` / `6.31 s` | `\$0.047899` / **`RM0.201178`** |
| **B — Crop Only** | `1,403,941 px` (**-83.33%**) | `137,490 B` (**-60.42%**) | `11,357` (**-0.66%**) | `2,333` (`583.3`) | `1,987` (`496.8`) | `15,677` | **`24.47 s` / `6.12 s`** | `\$0.049436` / `RM0.207629` (`+3.21%`) |
| **C — Crop + Context** | `1,403,941 px` | `137,490 B` + `1,149` ctx ch | `11,932` (`+5.06%` vs B) | `2,355` (`588.8`) | `2,015` (`503.8`) | `16,302` | `27.85 s` / `6.96 s` | `\$0.050674` / `RM0.212826` (`+5.79%`) |
| **Total (12 calls)** | — | — | **`34,722`** | **`7,179`** | **`5,611`** | **`47,512`** | **`77.55 s` / `6.46 s`** | **`\$0.148009` / `RM0.621633`** |

### 2. Per-Request Live Measurements

| # | Case ID | Approach | Image (px / B) | Input | Output | Thinking | Total | Latency (ms) | Est. Cost (MYR) |
|---:|---|---|---|---:|---:|---:|---:|---:|---:|
| 1 | `case-1-diagram` | `A-full-page` | `1275×1651` / `120,708 B` | `2,871` | `943` | `658` | `4,472` | `8,589.0` | `RM0.068519` |
| 2 | `case-1-diagram` | `B-crop-only` | `610×463` / `36,230 B` | `2,871` | `880` | `615` | `4,366` | `7,491.6` | `RM0.065180` |
| 3 | `case-1-diagram` | `C-crop-plus-context` | `610×463` / `36,230 B` | `3,039` | `911` | `778` | `4,728` | `7,361.4` | `RM0.072349` |
| 4 | `case-2-flowchart` | `A-full-page` | `1275×1651` / `72,118 B` | `2,852` | `648` | `343` | `3,843` | `6,452.4` | `RM0.049184` |
| 5 | `case-2-flowchart` | `B-crop-only` | `643×778` / `36,782 B` | `2,830` | `606` | `488` | `3,924` | `5,789.3` | `RM0.052290` |
| 6 | `case-2-flowchart` | `C-crop-plus-context` | `643×778` / `36,782 B` | `2,957` | `600` | `404` | `3,961` | `11,483.2` | `RM0.050255` |
| 7 | `case-3-table` | `A-full-page` | `1275×1651` / `78,380 B` | `2,849` | `629` | `216` | `3,694` | `4,926.0` | `RM0.044566` |
| 8 | `case-3-table` | `B-crop-only` | `1001×457` / `44,560 B` | `2,825` | `629` | `528` | `3,982` | `7,264.4` | `RM0.054243` |
| 9 | `case-3-table` | `C-crop-plus-context` | `1001×457` / `44,560 B` | `3,016` | `612` | `473` | `4,101` | `5,208.0` | `RM0.053178` |
| 10 | `case-4-equation` | `A-full-page` | `1275×1651` / `76,158 B` | `2,861` | `271` | `392` | `3,524` | `5,268.5` | `RM0.038909` |
| 11 | `case-4-equation` | `B-crop-only` | `819×200` / `19,918 B` | `2,831` | `218` | `356` | `3,405` | `3,925.0` | `RM0.035916` |
| 12 | `case-4-equation` | `C-crop-plus-context` | `819×200` / `19,918 B` | `2,920` | `232` | `360` | `3,512` | `3,793.5` | `RM0.037044` |

---

## F. Independent Forensic Fidelity Evaluation (Schema Validity vs Actual Accuracy)

Full machine-readable evidence is persisted in `outputs/exp06/fidelity-evaluation.json`. Every extraction passed Zod (`12/12`), preserved exact provenance (`12/12`), and exhibited **0 invented facts**, yet forensic pixel-vs-JSON comparison exposed clear quality differences:

### Case 1 — `case-1-diagram` (Page 3 Embedded Raster Free-Body Diagram)
- **Approach A (`exact-highest-fidelity`, RM0.068519, 8.59 s):** Recovered `6/6` exact labels, `5/5` components, `5/5` math expressions, and `4/4` relationships with **explicit geometric orientations** (`force_applied_perpendicular_upward`, `force_applied_up_incline`, `force_applied_vertically_downward`). Even documented the real pixel overlap (`"Partially overlapped by the red mg arrow"` on `m = 5kg`). Cleanly ignored the decorative `PF LAB` badge and adjacent right-column prose (`F_app = 30 N`). True native overlap: `1/6` lines (caption only; `5` labels are raster-only).
- **Approach B (`high-fidelity-minor-omission`, RM0.065180, 7.49 s):** Cheapest of the three; recovered `6/6` labels and `5/5` components with rich color+direction descriptors (`force vector (green, perpendicular to incline)`, etc.) and clean LaTeX (`\theta = 25^\circ`). Minor omission: standalone `N` omitted from `mathematicalExpressions[]` (still present in text, components, and relationships); overlap note not mentioned.
- **Approach C (`degraded-missing-vector-directions`, RM0.072349, 7.36 s):** **Passed Zod yet lost critical geometric accuracy.** Downgraded all 3 force vectors to generic `"force-vector"` and omitted geometric orientations (`perpendicular`, `up-incline`, `vertically downward`) from `observableComponents`, `observableRelationships`, AND `optionalInterpretation`—even though the supplied native context explicitly stated them. Also degraded `\theta` to `\text{theta}` and consumed the highest thinking tokens (`778`).

### Case 2 — `case-2-flowchart` (Page 4 Vector Flowchart + Retry Loop)
- **Approaches A, B, C (Identical Structural Accuracy):** All three recovered `6/6` exact labels, `4/4` process boxes (+ `1` caption component), `3/3` downward directed flow arrows (`1->2->3->4`), and the right-side `retry` feedback loop (`from: 3 -> to: 2`, `relationType: "feedback-loop"`, `direction: "undirected"`).
- **Visual Restraint vs Uncertainty Note:** Setting `direction: "undirected"` matched the actual pixels (missing arrowhead in the synthetic PDF). Minor uncertainty-handling gap across all three: none added an `extractionLimitations` / `unreadableOrUncertain` note stating that the `retry` connector lacked a drawn arrowhead.
- **Native Text Duplication & Performance:** All 6 strings in `newlyRecoveredText` duplicated Page 4 native text across A, B, **and C** (native context did not suppress duplication). A was cheapest (`RM0.049184`); B was fastest (`5.79 s`); C spiked to `11.48 s` (nearly 2× slower than B) for zero accuracy gain.

### Case 3 — `case-3-table` (Page 5 Vector-Ruled 4×5 Yield Table)
- **Approaches A, B, C (`16/16` Exact Cell Fidelity):** All three recovered `4/4` exact headers, `16/16` exact data cell strings with `status: "present"` and trailing decimals preserved verbatim (`20.0`, `15.0`, `98.0`), exact caption, `0` missing cells, and `0` invented values.
- **Subtle Trade-off:** Approach C cleanly set `newlyRecoveredText: []` (`0` duplicated native text lines while keeping `tables[0].caption`), whereas A and B repeated the caption (`1` line) in `newlyRecoveredText`. However, Approach A was both fastest (`4.93 s`) and cheapest (`RM0.044566`, only `216` thinking tokens vs `528` for B and `473` for C).

### Case 4 — `case-4-equation` (Page 6 Raster Gaussian Integral; Part B Quadratic Distractor on Same Page)
- **Approaches A, B, C (`13/13` Canonical LaTeX Match):** All three produced the **exact same canonical LaTeX**:
  `\\int_{0}^{\\infty} e^{-\\alpha x^{2}} \\, dx = \\frac{\\sqrt{\\pi}}{2\\sqrt{\\alpha}}, \\quad \\operatorname{Re}(\\alpha) > 0`
  with `0` leakage from the lower Part B quadratic formula.
- **Approach B (`exact-100-percent-physically-isolated`, RM0.035916, 3.92 s):** Cheapest, cleanly formatted Unicode `²` in `displayText`, populated both `newlyRecoveredText` (`0` native overlap—equation is raster-only) and `mathematicalExpressions`, and physically excluded Part B without relying on hand-authored disambiguation prompts.
- **Approach A Caveat:** Resisted Part B only because the benchmark prompt explicitly instructed *"Extract ONLY the FIRST (upper) mathematical expression box in Part A... Do not extract the lower Part B quadratic formula."* Production pipelines cannot pre-author per-region semantic disambiguation strings for arbitrary unseen PDFs.
- **Approach C Minor Defect:** Set `newlyRecoveredText: []` despite the Gaussian integral being raster-only (zero native text on Page 6)—an over-application of prompt Rule 11 that suppressed genuinely new visual text (still intact inside `mathematicalExpressions[0]`).

---

## G. Investigation: Why 83.33% Smaller Image Area Saved Only 0.66% Input Tokens

### Observed Per-Case Input Token Deltas (Approach A Full Page vs Approach B Crop Only)

| Case ID | Full Page (`A`) | Crop (`B`) | Pixel Area Delta | Input Tokens `A` | Input Tokens `B` | Token Delta (`A -> B`) | Extra `C` Chars -> Extra Tokens |
|---|---|---|---:|---:|---:|---:|---|
| `case-1-diagram` | `1275×1651` (`AR=0.77`) | `610×463` (`AR=1.32`) | **-86.58%** | `2,871` | `2,871` | **`0`** | `+676 ch -> +168 tok` (`4.02 ch/tok`) |
| `case-2-flowchart` | `1275×1651` (`AR=0.77`) | `643×778` (`AR=0.83`) | **-76.24%** | `2,852` | `2,830` | **`-22`** | `+497 ch -> +127 tok` (`3.91 ch/tok`) |
| `case-3-table` | `1275×1651` (`AR=0.77`) | `1001×457` (`AR=2.19`) | **-78.27%** | `2,849` | `2,825` | **`-24`** | `+582 ch -> +191 tok` (`3.05 ch/tok`) |
| `case-4-equation` | `1275×1651` (`AR=0.77`) | `819×200` (`AR=4.10`) | **-92.22%** | `2,861` | `2,831` | **`-30`** | `+378 ch -> +89 tok` (`4.25 ch/tok`) |
| **Total** | **`8.42 MP`** | **`1.40 MP`** | **-83.33%** | **`11,433`** | **`11,357`** | **`-76` (-0.66%)** | **`+2,133 ch -> +575 tok`** |

### Verified Explanations (Directly Supported by Artifacts & Official Docs)
1. **`MEDIA_RESOLUTION_HIGH` Fixed Visual Budget:** All 12 requests configured `mediaResolution = MEDIA_RESOLUTION_HIGH`. Official Gemini API documentation specifies that on Gemini 3+ models, `MEDIA_RESOLUTION_HIGH` allocates an upper visual budget of **~1,120 tokens per image** (vs ~560 for `MEDIUM`, ~280 for `LOW`), scaling/normalizing input images into that budget rather than billing proportionally to raw pixel count.
2. **Identical Prompt Overhead Across A and B:** Each request carried `2,143` chars of `systemInstruction`, `2,228` chars of serialized `responseJsonSchema`, and `600–685` chars of `userPrompt` (`~5,000` chars fixed overhead). `"A-full-page"` and `"B-crop-only"` are both 11 characters, and Case 1 produced **literally 0 token difference** (`2,871` vs `2,871`), proving string tokenization between `"A-full-page"` and `"B-crop-only"` did **not** cause the `-22 / -24 / -30` deltas on Cases 2–4.
3. **Linear Text Scaling Verified:** Adding Approach C context (`+378..+676` chars) increased `promptTokenCount` proportionally (`+89..+191` tokens, `3.05–4.25 chars/token`), confirming text tokens behave predictably.
4. **Missing Modality Telemetry:** `src/exp06/gemini-provider.ts` did not save `usageMetadata.promptTokensDetails`, so exact `IMAGE` vs `TEXT` token counts were not logged during the live run.

### Hypotheses (Plausible but Unverified Without `promptTokensDetails`)
1. **Fixed Per-Image Visual Token Ceiling:** `gemini-4-hydrogen` under `MEDIA_RESOLUTION_HIGH` likely encodes both full pages (`1275×1651`) and moderate crops (`610×463`..`1001×457`) near the same ~`1,120`-token visual cap, leaving ~`1,710–1,750` tokens as fixed system instruction + JSON schema grammar + user prompt overhead.
2. **Aspect-Ratio Patch Quantization:** The small `-22`, `-24`, `-30` token reductions on Cases 2, 3, and 4 (monotonic with extreme aspect ratios up to `4.10:1` on the wide equation strip, vs `0` on `1.32:1` Case 1) likely stem from aspect-preserving patch-grid rounding inside the vision encoder.
3. **Implication for Local Cost Projector:** `projectMaxRequestCost()` in [src/exp06/pricing.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/pricing.ts#L114-L156) used conservative legacy `768×768` tiling (`8,401` projected vs `2,871` actual input tokens on full pages—safely overestimating by ~2.9× for spend-cap safety, never underestimating).

---

## H. Reliability, Validation and Final Live Execution Preflight Results (`26/26` PASS)

All **26/26** automated tests in [src/exp06/test-reliability.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/test-reliability.ts) (mock providers only; zero live API calls) passed (`outputs/exp06/reliability-test-results.json`):

| # | Test Scenario | Outcome | Verified Behavior |
|---:|---|---|---|
| 1–19 | Core EXP-06 fault, schema, injection, budget, cache, cost & cross-run ledger suite | **19/19 PASS** | Missing key, invalid model (404), HTTP 429 halt, network failure, timeout, AbortSignal cancellation, SAFETY rejection, malformed JSON, Zod schema violations, `MAX_TOKENS` truncation, model-invented/duplicate `regionId`, prompt-injection canary rejection, oversized image preflight, request-budget cap, validated cache reuse/bypass, thinking-token cost + RM5 halt, persistent cross-run ledger, refusal of unpriced live models. |
| 20 | **Pre-dispatch projected RM5 spend guard + thinking reserve** | **PASS** | `projectMaxRequestCost()` includes `maxOutputTokens` (`2048`) + `thinkingLevel` reserve (`HIGH` RM0.6011 > `LOW` RM0.1495); prior `RM4.95` + projected `RM0.1495 > RM5.00` blocked **before** network dispatch (`provider.callCount === 0`, `costStatus: "zero-no-network-call"`). |
| 21 | **Potentially chargeable unknown-usage accounting** | **PASS** | Timeout + network failure without `usageMetadata` recorded as `costStatus: "potentially-chargeable-unknown-usage"`, `estimatedCostMyr: null`, `potentialChargeableCostMyr = RM0.3053` across 2 calls (counted into `totalConservativeCommittedSpendMyr`, never silently `0`). Crash-safe pre-dispatch `"interrupted-in-flight"` ledger entry atomically upserted on completion. |
| 22 | **Exclusive live-run process lock** | **PASS** | [src/exp06/lock.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/lock.ts) (`O_CREAT \| O_EXCL` on `outputs/exp06/live-run.lock`) blocked simultaneous acquisition before ledger read and cleaned up on release. |
| 23 | **Mock/live cache isolation** | **PASS** | Distinct provider keys (`providerName` hashed into key) + strict `provider === "@google/genai"` and `isLiveVerified === true` checks rejected mock entries even when manually copied onto a live cache-key filename. |
| 24 | **API credential redaction** | **PASS** | `getSafeConfigSnapshot()` omitted `apiKey`; `sanitizeSecrets()` scrubbed exact key, `AIza...`, `?key=...`, and `x-goog-api-key` from thrown provider errors and crash logs. |
| 25 | **Authorized 4-case synthetic live allowlist** | **PASS** | `validateAuthorizedSyntheticLiveJobs()` passed the exact 4 synthetic-eval.pdf cases (12 jobs) and rejected unauthorized real PDFs (`Pdf Scanned Exam Testing.pdf`). |
| 26 | **Separate non-inference network operation reporting** | **PASS** | `models.list(verifyModel)` logged under `nonInferenceNetworkOperations` (`nonInferenceNetworkCallCount: 1`, `countedTowardInferenceBudget: false`) separately from `generateContent` (`inferenceNetworkCallCount: 1`, `attemptedRequests: 1`). |

---

## I. Inline-Math, Decoration and Crop-Preparation Findings (EXP-05 Scoped Refinements)

All four narrowly scoped EXP-05 PDF.js refinements remained verified locally (no real PDFs submitted externally):
1. **Inline Math (`Pdf Math Testing.pdf` p01):** Expanded tiny vector accents (`\bar{X}_1`, `\bar{X}_2`) to enclosing expression/line context while preserving `originalBbox` and `expansionNotes`, eliminating `56×21 px` micro-crops.
2. **Content-Hashed Decorative Detection (`Pdf Diagram Testing.pdf` p01–p05):** Requiring both repeated position AND matching quantized thumbnail `contentHash` kept repeated USM/APEX logos suppressed while conservatively retaining Page 1's distinct UNM logo as `uncertain`.
3. **Native Resolution Preservation (`Pdf Scanned Exam Testing.pdf`):** Computed `effectiveNativeDpi` (`96 DPI`), emitted `lowResolutionWarning`, and exported single-image scan fallbacks at native `561×798 px` without wasteful upscaling.
4. **Unsupported Visual Operators:** Flagged shading/mask/unexpected-path operators and escalated safely to full-page fallback.

---

## J. Evaluation of Native Context (Approach C vs Approach B)

**Did native text context improve semantic extraction quality compared to isolated crops?**  
**No — overall net negative to neutral on this 4-case suite:**
- **Case 1 (Diagram):** **Regressed** — Approach C dropped all 3 geometric force-vector orientations while costing the most (`RM0.072349`, `778` thinking tokens).
- **Case 2 (Flowchart):** **No improvement** — identical topology to A/B, still duplicated all 6 native text lines, and nearly doubled latency (`11.48 s` vs `5.79 s` for B).
- **Case 3 (Table):** **Tied on accuracy (`16/16`)**, minor hygiene win (`newlyRecoveredText: []` avoided 1 redundant caption line), slightly cheaper than B (`RM0.0532` vs `RM0.0542`) but more expensive than A (`RM0.0446`).
- **Case 4 (Equation):** **Tied on LaTeX (`13/13`)**, minor defect (over-suppressed raster-only equation from `newlyRecoveredText: []`), slightly more expensive than B (`RM0.0370` vs `RM0.0359`).
- **Security & Maintenance Cost:** Embedding untrusted PDF prose into multimodal prompts widens the prompt-injection surface and requires heuristic context-window selection without yielding measurable fidelity improvements on self-contained visuals.

---

## K. Recommended Simplest Routing Strategy for PaperForge (Input to DEC-002)

Based on the live accuracy, cost, latency, privacy, and maintainability evidence, we recommend a **3-tier native-first hybrid strategy**—simpler and safer than unconditional Approach C:

1. **Tier 1 — `native-only` (`0` AI calls, `RM0.00`):**
   - Pages with clean native text and zero non-decorative visual regions (after content-hashed decorative suppression). Authoritative native text preserved directly with zero AI latency or spend.
2. **Tier 2 — `targeted-crop` (`Approach B`, crop only — DEFAULT for `1–2` localized regions per page):**
   - Submit the isolated PDF.js region crop **without** native text context by default.
   - **Why B over A:** Physically excludes adjacent distractors (such as Page 6 Part B) without requiring unobtainable per-region disambiguation instructions, minimizes external data transmission (never sends surrounding exam text), preserves strict `regionId` + `normalizedBbox` provenance, and delivered the fastest mean latency (`6.12 s`) at essentially identical cost to A (`RM0.0519` vs `RM0.0503` per call).
   - **Why B over C:** Avoids Approach C's higher cost, slower latency, geometric/text regressions, and prompt-injection surface.
   - **Conditional C Escape Hatch (opt-in only):** Attach only a tight caption or symbol-definition snippet when a crop is visually uncaptioned/ambiguous (e.g., an unlabeled graph whose axis units appear solely in adjacent native prose).
3. **Tier 3 — `full-page` (`Approach A`):**
   - **Scanned / image-only pages** (`full-page-vision`, exported at native scan resolution to avoid upscaling) and pages flagged for unsupported PDF visual operators.
   - **Provisionally for dense multi-visual pages (`>= 3` visual regions on one page):** Because `MEDIA_RESOLUTION_HIGH` charges roughly ~`1,120` image tokens per request regardless of crop area (plus fixed prompt/schema + thinking overhead), sending 4 separate crops on one page multiplies fixed per-request cost ~4× compared to 1 full-page call. Multi-region full-page extraction accuracy should be empirically tested before enabling this threshold in production.

---

## L. Unresolved Issues, Limitations and Next Experimental Steps (DEC-002 Remains Open)

1. **Small Synthetic Corpus (`n = 4` cases, 1 document):** All live results come from clean, high-contrast synthetic pages. Real educational PDFs (dense multi-column exams, low-DPI 96-DPI scans, degraded handwriting/diagrams, multi-panel figures, blank/missing table cells) remain untested on the live API pending explicit non-confidentiality/external-AI authorization.
2. **Missing Modality Token Breakdown (`promptTokensDetails`):** `gemini-provider.ts` should be updated to persist `usageMetadata.promptTokensDetails` so future runs verify exact `IMAGE` vs `TEXT` token splits directly.
3. **Untested Lower-Cost Knobs (`MEDIA_RESOLUTION_MEDIUM` & `ThinkingLevel.MINIMAL`):** Because output + thinking = `64.81%` of spend and `MEDIA_RESOLUTION_HIGH` fixed-budgeted every crop at ~`1,120` image tokens, testing `MEDIA_RESOLUTION_MEDIUM` (~560 image tokens) and `ThinkingLevel.MINIMAL` on clean tables/diagrams/equations could reduce per-region spend by `30–50%`—must be validated against real fidelity before adoption.
4. **Multi-Region Full-Page Extraction Accuracy:** EXP-06 tested single-target extraction per call; extracting *multiple* regions from one full-page call on dense pages (to avoid multiplying fixed per-request cost) has not yet been benchmarked.
5. **Prompt & Evaluator Refinements Identified:**
   - Update `evaluateAgainstReference()` to intersect `newlyRecoveredText` against actual page native text blocks rather than counting raw `newlyRecoveredText.length`.
   - Prompt explicitly for `extractionLimitations` notes when flowchart/diagram connectors lack visible arrowheads or suffer stroke overlap.
   - Tighten `newlyRecoveredText` rule when context is supplied so raster-only equations/labels are never omitted.
6. **Cache Invalidation After Preflight Key Change:** The 12 live entries written during the `05:02Z` run predate adding `providerName` and `isLiveVerified` to `cache.ts`; they will cleanly miss rather than cross-contaminate under the hardened cache reader.

---

## M. Artifacts & Confirmation of Workspace Isolation

- **Tracked repository files (`PaperForge-Ingestion-Lab`):**
  - Implementation: [src/exp06/schema.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/schema.ts), [src/exp06/config.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/config.ts), [src/exp06/pricing.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/pricing.ts), [src/exp06/ledger.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/ledger.ts), [src/exp06/lock.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/lock.ts), [src/exp06/prompts.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/prompts.ts), [src/exp06/budget.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/budget.ts), [src/exp06/cache.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/cache.ts), [src/exp06/provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/provider.ts), [src/exp06/gemini-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/gemini-provider.ts), [src/exp06/mock-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/mock-provider.ts), [src/exp06/orchestrator.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/orchestrator.ts), [src/exp06/run-exp06.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/run-exp06.ts), [src/exp06/test-reliability.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/test-reliability.ts)
  - Reference expectations & report: [fixtures/exp06-reference-expectations.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp06-reference-expectations.json), [experiment-06-report.md](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/experiment-06-report.md)
- **Local gitignored evaluation outputs (`outputs/exp06/`):** `live-results.json`, `usage-ledger.json` (unmodified), `fidelity-evaluation.json` (new EXP-06B artifact), `dry-run-manifest.json`, `mock-results.json`, `reliability-test-results.json`, `inputs/*.png`.
- **Workspace Isolation Confirmed:** Zero files in the actual PaperForge application repository were modified; zero additional live Gemini API requests were executed; `usage-ledger.json` was not reset or altered; zero API credentials were exposed; `DEC-002` remains open.
