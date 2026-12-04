# PaperForge — EXP-06 Experimental Report: Targeted Gemini API Integration & Visual Extraction

**Experiment ID:** EXP-06  
**Scope:** Local proof-of-concept for targeted Gemini multimodal visual extraction built on the EXP-05 `pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1` baseline, comparing Approach A (full rendered page), Approach B (crop only), and Approach C (crop + nearby native text context).  
**Related Decision:** `DEC-002` (Ingestion Architecture — remains open; this report does not independently approve production architecture).  
**Billing Policy (Amended):** Credit-funded paid-tier inference permitted under strict local guardrails (operator Google AI Pro USD 10 monthly Cloud credits + RM35 monthly project spend cap; EXP-06 hard-capped at **max 12 live requests** AND **max RM5.00 cumulative estimated spend** enforced via a persistent local usage ledger).  
**Live Execution Status:** **NOT EXECUTED** — local environment has no `GEMINI_API_KEY` and neither `PAPERFORGE_LIVE_MODE=true` nor `PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER=true` is set. All local implementation, pricing/cost estimation, persistent usage ledger, schema/provenance validation, 19 reliability/cache/spend-cap tests, 12-request dry-run manifest, and deterministic mock verification succeeded with zero external network calls.

---

## A. Executive Summary

We completed the full local EXP-06 proof of concept inside `PaperForge-Ingestion-Lab` without touching the actual PaperForge application repository or submitting any private educational PDFs externally:

1. **SDK & Schema Verification:** Installed and pinned the official Google Gen AI TypeScript SDK (`@google/genai@3.7.0`, Apache-2.0, Node `>=22.0.0`, ESM) and `zod@4.6.7` (MIT, built-in `z.toJSONSchema()`). Inspected installed SDK type definitions (`genai.d.ts`) to confirm exact documented support for `responseMimeType: "application/json"`, `responseJsonSchema`, `ThinkingLevel` (`MINIMAL|LOW|MEDIUM|HIGH|XHIGH`), `MediaResolution` (`LOW|MEDIUM|HIGH`), `abortSignal`, `usageMetadata` (including `thoughtsTokenCount`), and `httpOptions.retryOptions`. **Critical SDK catch:** `@google/genai@3.7.0` defaults `retryOptions.attempts` to `5` (4 silent retries); we explicitly pin `retryOptions: { attempts: 1 }` so every attempted request is strictly accounted for under the 12-request budget.
2. **Scoped EXP-05 Crop-Preparation Refinements:** Resolved all four narrowly scoped EXP-05 issues in `pdfjs-extractor.ts` and `region-detector.ts`:
   - Tiny inline math vector accents (`\bar{X}_1`, `\bar{X}_2` on `Pdf Math Testing.pdf` p01) now expand to their enclosing text line/expression context while preserving `originalBbox` and `expansionNotes`, eliminating `56×21 px` micro-crops.
   - Repeated decorative image detection now requires **both** repeated position **and** matching quantized visual `contentHash`; distinct images in a repeated header slot (e.g. UNM logo on `Pdf Diagram Testing.pdf` p01) are retained conservatively as `uncertain`.
   - Embedded raster images now record native `effectiveNativeDpi` and `lowResolutionWarning`, and low-DPI single-image scans (`Pdf Scanned Exam Testing.pdf`, ~96 DPI) export full-page fallbacks at native pixel dimensions (`561×798 px`) without wasteful upscaling.
   - Unsupported visual PDF operators (`shadingFill`, repeated/group image masks, unexpected `constructPath` layouts) now record explicit warnings and safely escalate to full-page fallback.
3. **12-Request Dry-Run Manifest & Payload Comparison:** Prepared 4 controlled synthetic cases (`case-1-diagram`, `case-2-flowchart`, `case-3-table`, `case-4-equation`) × 3 approaches (`A-full-page`, `B-crop-only`, `C-crop-plus-context`) = **12 planned requests** (`outputs/exp06/dry-run-manifest.json`). Across the 4 synthetic cases, region cropping reduces input image pixels by **83.3%** (`8.42 MP` -> `1.40 MP`) and encoded PNG bytes by **60.4%** (`339.2 KB` -> `134.3 KB`), while Approach C adds only `132–430` characters of delimited passive native text context.
4. **Reliability, Spend-Cap & Caching:** Automated deterministic mock testing passed **19/19** scenarios covering missing API key, invalid model, HTTP 429 quota halt, network failure, timeout, cancellation, SAFETY rejection, malformed JSON, Zod schema violations, `MAX_TOKENS` truncation, model-invented/duplicate `regionId`, prompt injection in native context, oversized image preflight rejection, request-budget exhaustion, local validated cache reuse + explicit bypass, exact USD/MYR cost estimation + RM5 spend-cap halt, persistent usage-ledger cross-run enforcement, and refusal of unpriced models in live mode.
5. **Next Gate:** Live Gemini API measurements (Approaches A vs B vs C real extraction fidelity, real `usageMetadata` tokens, actual estimated USD/MYR cost, and real latency) await explicit operator environment setup (`GEMINI_API_KEY`, `PAPERFORGE_LIVE_MODE=true`, `PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER=true`) using the exact commands in Section C.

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

### Supply-Chain & Security Audit (`pnpm audit`)
- **Vulnerabilities:** `0` known vulnerabilities reported by `pnpm audit`.
- **Blocked Postinstall Scripts:** `@google/genai@3.7.0` pulls transitive `protobufjs@7.6.6`, whose postinstall script pnpm 11 safely blocked (`[ERR_PNPM_IGNORED_BUILDS]`). We did **not** bypass this restriction; SDK imports and types work cleanly without running `protobufjs`'s build script. One deprecated transitive package warning (`node-domexception@1.0.0`) was noted.

### Verified SDK Capabilities (`node_modules/@google/genai/dist/genai.d.ts`)
- **Structured JSON Output:** Supported via `config.responseMimeType = "application/json"` + `config.responseJsonSchema` (JSON Schema generated directly from Zod v4 via `z.toJSONSchema()`).
- **Thinking Configuration:** `config.thinkingConfig: { thinkingLevel?: ThinkingLevel, thinkingBudget?: number, includeThoughts?: boolean }`, with enum `ThinkingLevel` (`THINKING_LEVEL_UNSPECIFIED`, `MINIMAL`, `LOW`, `MEDIUM`, `HIGH`, `XHIGH`). Defaulted in EXP-06 to `ThinkingLevel.LOW` for deterministic, bounded extraction latency.
- **Media Resolution:** `config.mediaResolution?: MediaResolution` (`MEDIA_RESOLUTION_UNSPECIFIED`, `MEDIA_RESOLUTION_LOW`, `MEDIA_RESOLUTION_MEDIUM`, `MEDIA_RESOLUTION_HIGH`). Defaulted in EXP-06 to `MEDIA_RESOLUTION_HIGH` to preserve fine math subscripts and dense table digits.
- **Usage Metadata:** `GenerateContentResponseUsageMetadata` exposes `promptTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`, `totalTokenCount`, and `cachedContentTokenCount`; `response.modelVersion` exposes provider-reported model version; `response.candidates?.[0]?.finishReason` exposes stop/truncation/safety reasons.
- **Timeout, Cancellation & Hidden Retry Control:** Supported via `config.abortSignal` (note SDK JSDoc warning: *client-side abort cancels local waiting but does not guarantee server-side billing/quota cancellation*) and `config.httpOptions: { timeout, retryOptions: { attempts: 1 } }`.
- **Model Identifier Verification (`gemini-4-hydrogen`):** Official Gemini API documentation lists **`gemini-4-hydrogen`** as the API model identifier for Gemini 4 Hydrogen (1M context window, multimodal image input, adjustable `thinkingLevel`, free-tier eligible in AI Studio / Gemini API). Because no live API key was configured in this session, live `ai.models.list()` verification against the operator's specific project has **not** yet been executed; running `pnpm run exp06:live` runs `--verify-models` first and refuses silent model substitution if `gemini-4-hydrogen` is absent from the project's model list.

---

## C. Credit-Funded Paid-Tier Pricing, Rate Limits and Request-Budget Configuration

### Verified Model Pricing & Paid Tier 1 Rate Limits (Verified 2026-12-04)

| Parameter | Verified Value (`gemini-4-hydrogen`, Paid Standard Tier) |
|---|---|
| Input tokens (text / image / video / audio) | **\$1.50 / 1M tokens** (~RM6.24/1M at 4.16 mid-market; RM6.30/1M at conservative 4.20 FX) |
| Cached input tokens (`cachedContentTokenCount`) | **\$0.075 / 1M tokens** |
| Output tokens **including thinking/reasoning tokens** (`candidatesTokenCount + thoughtsTokenCount`) | **\$7.50 / 1M tokens** (~RM31.20/1M at 4.16 mid-market; RM31.50/1M at conservative 4.20 FX) |
| Context window | 1,000,000 tokens (flat pricing across full window) |
| Paid Tier 1 Rate Limits | Tier 1 requires an active linked billing account; interactive RPM/TPM limits scale automatically with account standing on rolling 10-minute windows (typical baseline 1,000–1,500 RPM; Batch enqueued limit 3,000,000 tokens/model). Exact active project limits must be checked in the operator's Google AI Studio dashboard. |
| Conservative FX Default | `PAPERFORGE_USD_TO_MYR_RATE=4.20` (slightly above verified Dec 2026 mid-market ~4.15–4.17 MYR/USD for spend-cap safety margin; configurable). |
| Illustrative 12-Request Estimate *(not a live measurement)* | At ~2k input + ~1.5k output/thinking tokens per request, 12 requests would cost roughly **~\$0.17 USD (~RM0.71 MYR)**—well within the RM5.00 experimental cap and RM35 monthly project cap. Actual spend will be recorded strictly from live `usageMetadata`. |

### Mandatory Live Execution Gates & Persistent Usage Ledger

Live requests are blocked by default behind **six mandatory gates** enforced in [src/exp06/config.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/config.ts), [src/exp06/pricing.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/pricing.ts), [src/exp06/ledger.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/ledger.ts), and [src/exp06/budget.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/budget.ts):

1. Explicit CLI opt-in: `--mode live`
2. Explicit env opt-in: `PAPERFORGE_LIVE_MODE=true`
3. Explicit credit-funded paid-tier authorization: `PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER=true`
4. Non-empty `GEMINI_API_KEY` env var (read in-memory only; never printed, persisted, or logged)
5. Verified pricing entry for the configured `modelId` (refuses unpriced models so the RM5 spend cap cannot silently fall back to RM0)
6. Cumulative caps enforced **across process restarts** via `outputs/exp06/usage-ledger.json` (atomic `.tmp` + rename write):
   - `PAPERFORGE_MAX_LIVE_REQUESTS`: `12` (hard-capped to `1..12`; every attempted call including failures/timeouts counts)
   - `PAPERFORGE_MAX_ESTIMATED_SPEND_MYR`: `5.00` (hard-capped to `0.01..5.00 MYR`)

### Additional Operational Guardrails
- **Sequential execution:** `RequestBudgetGuard` rejects concurrent in-flight requests.
- **Zero hidden SDK retries:** `httpOptions.retryOptions.attempts = 1`.
- **No automatic model switching or billing changes:** Refuses to substitute models or modify billing/spend-cap settings.
- **Immediate halt:** Stops immediately when cumulative requests reach `12`, cumulative estimated spend reaches `RM5.00`, or any HTTP `429` / `RESOURCE_EXHAUSTED` / quota / billing / spend-cap error occurs.
- **Preflight caps:** `PAPERFORGE_MAX_IMAGE_BYTES=4194304` (4 MB), `PAPERFORGE_MAX_IMAGE_PIXELS=16000000` (16 MP), `PAPERFORGE_REQUEST_TIMEOUT_MS=45000` (45 s).
- **Network operation logging:** All network operations—including non-inference `models.list(verifyModel)` calls—are logged in `budgetSummary.networkOperations`.

### Operator Commands to Enable & Run the Bounded 12-Request Live Experiment

```powershell
# Confirm your project's RM35 monthly spend cap & active Google AI Pro credits in AI Studio / Cloud Console,
# then set these in your local shell session only (never commit API keys):
$env:GEMINI_API_KEY = "<YOUR_PROJECT_API_KEY>"
$env:PAPERFORGE_GEMINI_MODEL = "gemini-4-hydrogen"
$env:PAPERFORGE_LIVE_MODE = "true"
$env:PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER = "true"
$env:PAPERFORGE_MAX_LIVE_REQUESTS = "12"
$env:PAPERFORGE_MAX_ESTIMATED_SPEND_MYR = "5.00"
$env:PAPERFORGE_USD_TO_MYR_RATE = "4.20"

# Execute the bounded 12-request live run (verifies model availability first; synthetic fixtures only;
# updates outputs/exp06/usage-ledger.json cumulatively after every call):
pnpm run exp06:live
```

---

## D. Selected Cases and Reference Expectations

All 4 cases come exclusively from the controlled synthetic fixture (`synthetic-eval.pdf`, SHA-256 `d7e9fd82652d30ab256d2b03e37058bba8ffb80f314896b88a6d9ed2b624990f`)—zero private university PDFs were queued for external API submission. Manual ground-truth expectations were authored prior to any inference in [fixtures/exp06-reference-expectations.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp06-reference-expectations.json):

| Case ID | Page & Region ID | Target Visual | Expected Ground Truth Summary | Approach C Context Added |
|---|---|---|---|---|
| `case-1-diagram` | p03 · `synthetic-eval-p03-r01-embedded-image` | Embedded raster physics free-body diagram + Figure 1 caption | Block `m = 5kg` on `theta = 25 deg` incline; 3 directed force vectors (`mg` down, `N` perpendicular up-left, `F_app` parallel up-right); caption `"Figure 1: Free-body diagram on a 25-degree incline."` | `430` chars (heading, problem sentence, adjacent right-column explanation including `F_app = 30 N`, caption) |
| `case-2-flowchart` | p04 · `synthetic-eval-p04-r01-vector-graphic` | Vector-only 4-step pipeline flowchart + `retry` branch + Figure 2 caption | 4 nodes (`1. Load PDF Snapshot` -> `2. Extract Text & Ops` -> `3. Group Visual Regions` -> `4. Emit Routing Plan`) + directed feedback arrow `3 -> 2` labeled `retry` | `251` chars (heading, intro line, node labels, Figure 2 caption) |
| `case-3-table` | p05 · `synthetic-eval-p05-r01-table` | 4×5 vector-ruled yield table + Table 1 caption | Exact 4 headers + 16 cell display strings (`Baseline A / 20.0 / 101.3 / 84.2`, `Elevated B / 45.5 / 118.6 / 91.7`, `Catalyst C / 45.5 / 101.3 / 96.4`, `Control D / 15.0 / 98.0 / 72.8`) | `336` chars (heading, intro sentence, table text, Table 1 caption) |
| `case-4-equation` | p06 · `synthetic-eval-p06-r01-embedded-image` | **Explicitly targeted upper Part A box only** (rasterized Gaussian integral; Page 6 also has Part B quadratic formula below) | `\int_0^\infty e^{-\alpha x^2}\,dx = \frac{\sqrt{\pi}}{2\sqrt{\alpha}},\ \operatorname{Re}(\alpha) > 0` | `132` chars (Section 5 title + Part A intro only; Part B excluded) |

---

## E. Full-Page vs Crop-Only vs Crop-Plus-Context Results

### 1. Prepared Input Payload Comparison (Measured from `outputs/exp06/dry-run-manifest.json`)

| Case ID | Approach A: Full Page (`150 DPI`) | Approach B: Crop Only (`150 DPI`) | Approach C: Crop + Context | Pixel Reduction (A -> B/C) | Encoded Byte Reduction (A -> B/C) |
|---|---|---|---|---:|---:|
| `case-1-diagram` | `1275×1651` (`117.9 KB`, `671` prompt ch) | `610×463` (`35.4 KB`, `671` prompt ch) | `610×463` (`35.4 KB`, `1,347` prompt ch, `430` ctx ch) | **-86.6%** | **-70.0%** |
| `case-2-flowchart` | `1275×1651` (`70.4 KB`, `603` prompt ch) | `643×778` (`35.9 KB`, `603` prompt ch) | `643×778` (`35.9 KB`, `1,100` prompt ch, `251` ctx ch) | **-76.2%** | **-49.0%** |
| `case-3-table` | `1275×1651` (`76.5 KB`, `600` prompt ch) | `1001×457` (`43.5 KB`, `600` prompt ch) | `1001×457` (`43.5 KB`, `1,182` prompt ch, `336` ctx ch) | **-78.3%** | **-43.1%** |
| `case-4-equation` | `1275×1651` (`74.4 KB`, `685` prompt ch) | `819×200` (`19.5 KB`, `685` prompt ch) | `819×200` (`19.5 KB`, `1,063` prompt ch, `132` ctx ch) | **-92.2%** | **-73.8%** |
| **Total (4 cases)** | **`8.42 MP` · `339.2 KB`** | **`1.40 MP` · `134.3 KB`** | **`1.40 MP` · `134.3 KB` + `1,149` ctx ch** | **-83.3%** | **-60.4%** |

### 2. End-to-End Execution Status (Mock vs Live)
- **Live Gemini API comparison (`A` vs `B` vs `C`):** **Pending operator live authorization.** No live model responses were observed; therefore we do **not** claim empirical live accuracy superiority between Approaches A, B, and C yet.
- **Deterministic Mock Pipeline Verification (`outputs/exp06/mock-results.json`):** Executed all 12 planned sequential requests end-to-end (`12/12` validated via Zod, `12/12` authoritative `regionId` preserved, `12/12` native text references kept strictly separate from AI observations, `12/12` provenance records complete).

---

## F. Extraction Fidelity and Critical Errors

- **Live Fidelity Measurements:** **Not yet measured** (live API execution skipped cleanly due to missing `GEMINI_API_KEY` and live opt-in).
- **Automated Reference Evaluator Verification (Mock Run):** Confirmed that `evaluateAgainstReference()` accurately scores classification match, expected label recall, missing label diagnostics (intentionally caught `"Figure 1: ..."` absent from mock `newlyRecoveredText` in `case-1-diagram`, reporting `5/6`!), component & relationship counts, exact 16/16 table-cell display string matching (`status === "present"`), and 13/13 LaTeX equation symbol recall.
- **Table Missing/Blank/Unreadable Distinction:** `TableCellSchema` explicitly enforces `{ displayText: string, status: "present" | "blank" | "missing" | "unreadable" }` rather than collapsing all empty/illegible cells to `""` or `null`.
- **Structured Output Limitation Noted:** Gemini `responseJsonSchema` guarantees syntactic JSON & schema shape, **not** semantic accuracy (e.g., it cannot prevent a model from swapping arrow direction or hallucinating a table digit). Independent runtime validation + authoritative `regionId` checking + human/golden-set verification remain mandatory.

---

## G. Actual Token Consumption and Latency

- **Live Gemini API Token & Latency Measurements:** **Not executed (0 live requests attempted).**
- In strict compliance with Section 11, **zero fake token numbers were invented** in `outputs/exp06/mock-results.json`: all mock records explicitly set `inputTokenCount: null`, `outputTokenCount: null`, `thinkingTokenCount: null`, `totalTokenCount: null`, and `usageSource: "deterministic-mock-not-live"`.
- **Local Orchestration Overhead (Measured in Mock Run):** `1.55–3.09 ms` per request (file read + SHA-256 hashing + cache lookup + prompt build + Zod validation + cache write).
- **Important Caveat on Pixel Area vs Billed Tokens:** While cropping reduced image area by `83.3%`, Gemini's visual tokenizer may tile/resize images according to `mediaResolution` (`MEDIA_RESOLUTION_HIGH` uses fixed/tiled visual token budgets per image). Actual token savings **must be measured from live `usageMetadata`** when `pnpm run exp06:live` is executed—never extrapolated solely from pixel area.

---

## H. Reliability and Validation Test Results

All **19/19** automated tests in [src/exp06/test-reliability.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/test-reliability.ts) (using mock providers exclusively) passed (`outputs/exp06/reliability-test-results.json`):

| # | Test Scenario | Outcome | Verified Behavior |
|---:|---|---|---|
| 1 | Missing API key | **PASS** | `checkLiveEligibility` blocks live execution before any SDK instantiation (`GEMINI_API_KEY` blocker). |
| 2 | Invalid model configuration | **PASS** | Returns `provider-error` (`404 NOT_FOUND`), refuses silent model switch, preserves native text, counts 1 attempt toward budget. |
| 3 | Quota exhaustion / HTTP 429 | **PASS** | First call returns `quota-stopped` (1 attempt consumed); second call halted pre-flight (`provider.callCount === 1`). |
| 4 | Network failure | **PASS** | Returns `provider-error` (`ECONNRESET`) without retrying; native text preserved intact. |
| 5 | Request timeout (`40 ms`) | **PASS** | `AbortController` deadline aborts in-flight call cleanly (`51.82 ms`, `outcome=timeout`), counts 1 attempt. |
| 6 | Request cancellation (`AbortSignal`) | **PASS** | External `AbortController` cancels in-flight call (`30.05 ms`, `outcome=cancelled`). |
| 7 | Provider rejection (`SAFETY`) | **PASS** | Empty SAFETY-blocked candidate rejected (`outcome=validation-failed`, `finishReason=SAFETY` preserved). |
| 8 | Malformed JSON | **PASS** | Rejected cleanly with `Malformed JSON` error; never accepted or cached. |
| 9 | Schema-invalid response | **PASS** | Rejected cleanly via Zod (`9` field/type issues reported). |
| 10 | Truncated response (`MAX_TOKENS`) | **PASS** | Rejected cleanly even if partial JSON happens to parse; refuses incomplete extraction. |
| 11 | Unexpected `regionId` | **PASS** | Model-invented `"invented-by-model-r99"` rejected by authoritative `regionId` equality guard. |
| 12 | Duplicate `regionId` | **PASS** | Second response carrying an already-seen `regionId` in the same run rejected (`Duplicate regionId`). |
| 13 | Prompt injection in native context | **PASS** | Context wrapped in `<UNTRUSTED_NATIVE_CONTEXT_EVIDENCE>` passive delimiters; simulated compromised output containing canary rejected at runtime. |
| 14 | Oversized input preflight | **PASS** | `36,230 B` image rejected against `1,024 B` preflight cap with `provider.callCount === 0`. |
| 15 | Request-budget exhaustion | **PASS** | With `maxRequests=2`, requests 1–2 succeed and request 3 returns `budget-exhausted` with `provider.callCount === 2`. |
| 16 | Local cache validation, reuse & bypass | **PASS** | Malformed results never cached (`0` files); validated result cached; replay served from cache (`cacheHit=true`, `countedTowardRequestBudget=false`); `--no-cache` bypass forced fresh inference. |
| 17 | Cost estimation & RM5 spend-cap halt | **PASS** | Verified exact USD/MYR cost (`$0.90` / `RM3.78` per call including thinking tokens billed at `$7.50/1M`) and immediate pre-flight `spend-cap-reached` halt once RM5.00 cap crossed. |
| 18 | Persistent usage ledger cross-run enforcement | **PASS** | Persisted `2` attempts, `10,000` thinking tokens, and `RM1.1970` across reload and blocked 3rd attempt cleanly (`budget-exhausted`). |
| 19 | Unpriced model refused in live mode | **PASS** | Refused `"gemini-unknown-unpriced-model"` so RM5.00 spend cap cannot be silently bypassed. |

Additionally verified live CLI gate directly: `node dist/exp06/run-exp06.js --mode live` exited cleanly with code `2` and made `0` network calls when env gates were unset.

---

## I. Inline-Math, Decoration and Crop-Preparation Findings

All four narrowly scoped EXP-05 PDF.js refinements were implemented and verified locally (no real PDFs sent externally):

1. **Inline Mathematics (`Pdf Math Testing.pdf` p01):**
   - Previously produced 2 isolated `56×21 px` micro-crops (`p01-r03`, `p01-r04`) for the `12×1.2 pt` vector overbars on `\bar{X}_1` and `\bar{X}_2`.
   - Now detects tiny accent primitives (`primitiveCount <= 2`, `w <= 0.032`, `h <= 0.012`) adjacent to text lines and expands them to the enclosing expression/line context while preserving raw accent coordinates in `originalBbox` (`{x0:0.083, y0:0.3728, x1:0.8915, y1:0.4194}`) and recording explicit `expansionNotes`. On Page 1, the expanded line merged cleanly with the adjacent visual blocks (`vis=1`, `0` meaningless micro-crops).
2. **Content-Hashed Decorative Detection (`Pdf Diagram Testing.pdf` p01–p05 & `synthetic-eval.pdf`):**
   - Previously relied solely on quantized normalized position, conflating Page 1's UNM logo with Pages 2–5's USM logo.
   - Now computes a quantized 16×16 RGB thumbnail SHA-256 `contentHash` per embedded image and requires **both** repeated position **and** matching `contentHash` before marking an image decorative.
   - Verified on `Pdf Diagram Testing.pdf`: USM + APEX logos on p02–p05 (`contentHits=4`) remained cleanly suppressed (`[DECO]`), while Page 1's visually distinct UNM logo (`posHits=5, contentHits=1, hash=4d905204`) was **conservatively retained** as `kind: "uncertain"` (`[UNCERTAIN]`) rather than silently discarded.
   - *Remaining limitation:* A watermark or logo drawn slightly shifted across pages (outside the 2% position grid) or rendered over varying colored slide backgrounds will produce differing thumbnail hashes and remain conservatively retained (preferring recall over silent loss).
3. **Source Resolution Preservation (`Pdf Scanned Exam Testing.pdf` p01–p06):**
   - Now computes exact `nativeDpiX`, `nativeDpiY`, and `effectiveNativeDpi` for every embedded raster image, emitting `lowResolutionWarning` whenever native DPI `< 130` (verified on `Pdf Scanned Exam Testing.pdf` p01: `561×798 px`, `effectiveNativeDpi = 96`).
   - Full-page fallbacks for single-image low-DPI scans now export at native pixel dimensions (`561×798 px`, `fullPageFallbackDpi = 96`) instead of wastefully upscaling 1.56× to `877×1248 px`, and crops record `nativeSourceDpi` and `upscaledFromNative`.
4. **Unsupported PDF Visual Operators:**
   - Added explicit tracking in `inspectOperatorList` for `shadingFill`, `paintXObject`, `paintImageXObjectRepeat`, `paintImageMaskXObjectRepeat`, `paintImageMaskXObjectGroup`, `paintInlineImageXObjectGroup`, `paintSolidColorImageMask`, and malformed/changed `constructPath` argument layouts.
   - Any page containing unsupported visual operators logs `unsupportedVisualOperators` and escalates safely to `native-plus-full-page` (or `full-page-vision` when text is absent).

---

## J. Caching and Duplicate-Request Observations

Verified in both `exp06:test-reliability` (Test 16) and `exp06:mock` (`cacheReuseDemo` in `outputs/exp06/mock-results.json`):
- **Cache Key Inputs:** SHA-256 over canonical JSON of `(imageSha256, contextSha256, modelId, promptVersion, responseSchemaVersion, thinkingLevel, mediaResolution, temperature, maxOutputTokens)`.
- **Observed Reuse:** After the 12-request mock pass (`callsAfterFirstPass = 12`), replaying `case-1-diagram:B-crop-only` returned `cacheHitServed = true`, `cacheHitCountedTowardBudget = false`, and `callsAfterCacheHit = 12` (zero additional model calls).
- **Observed Explicit Bypass (`--no-cache`):** Re-running the same job with `bypassCache = true` returned `cacheBypassServedFromCache = false`, `cacheBypassCountedTowardBudget = true`, and incremented `callsAfterBypass` to `13`.
- **Safety Invariant:** Malformed or schema-invalid responses are strictly rejected before `cache.set()` is called, preventing cache poisoning.
- **Cross-Approach Isolation:** Notice `case-1-diagram:B-crop-only` (`key=40a56a92fa`) and `case-1-diagram:C-crop-plus-context` (`key=62957d974a`) hash to distinct cache keys even though they share the exact same crop image, because `contextSha256` is part of the key.

---

## K. Recommended Hybrid Extraction Strategy

Pending live Gemini 4 Hydrogen validation of Approaches A vs B vs C, the recommended experimental architecture for DEC-002 remains:

1. **Native-First Local Extraction (`pdfjs-dist@6.5.438` + `@napi-rs/canvas@1.2.1`):** Authoritative source for clean encoded text, page geometry, and visual-region bounding boxes.
2. **Targeted Crop-Plus-Context (`Approach C`) as Default for `native-plus-regions` Pages:**
   - Delivers **83.3% fewer pixels** and **60.4% smaller encoded PNGs** than full-page submission while supplying concise (`132–430` chars) delimited native context (`<UNTRUSTED_NATIVE_CONTEXT_EVIDENCE>`) that preserves cross-referenced values (like `F_app = 30 N` on Page 3) and disambiguates multi-region pages (like Part A vs Part B on Page 6).
   - Must be empirically confirmed against Approach B (`crop-only`) and Approach A (`full-page`) once live free-tier execution is authorized.
3. **Full-Page Fallback (`Approach A`) Reserved For:** `full-page-vision` scanned pages (capped at native scan resolution to avoid upscaling), `native-plus-full-page` pages with unsupported visual operators / severe text corruption / high region fragmentation, or failed crop validations.
4. **Strict Separation of Provenance:** Never merge AI-extracted text/interpretations into the authoritative native text field; store AI extractions as provenance-tagged attachments keyed by `(documentSha256, pageNumber, regionId, imageSha256, promptVersion, responseSchemaVersion)`.

---

## L. Outstanding Architectural Decisions and Limitations

1. **Live Gemini 4 Hydrogen Verification (Blocking DEC-002 Closure):** Execute `pnpm run exp06:live` on an authorized free-tier project to capture real `gemini-4-hydrogen` `models.list()` availability, actual `usageMetadata` token counts (`promptTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`), real latency, and actual Approach A vs B vs C extraction fidelity.
2. **Authorization for Real Educational Documents:** Real university slides and scanned exams (`Pdf Diagram Testing.pdf`, `Pdf Math Testing.pdf`, `Pdf Table Testing.pdf`, `Pdf Scanned Exam Testing.pdf`) were **not** included in the EXP-06 external API manifest; they require explicit non-confidentiality / external-AI authorization before any live evaluation.
3. **Prompt-Injection Defense Depth:** Delimiting passive context + runtime canary/schema checks prevents schema corruption and simple injections, but adversarial visual text inside real exams could still degrade extraction accuracy; production ingestion should never grant tools/actions to visual extraction calls.
4. **Adaptive Media Resolution Policy:** Once live token counts are measured, evaluate whether `MEDIA_RESOLUTION_MEDIUM` suffices for simple flowcharts/diagrams while reserving `MEDIA_RESOLUTION_HIGH` for dense equations and small-font tables.
5. **Client Abort vs Server Quota Accounting:** As documented by `@google/genai@3.7.0`, client-side `AbortSignal` timeouts stop waiting locally but may still count against server-side API quota; production retry/timeout budgets must account for this.

---

## M. Commands Executed and Files Modified

### Key Commands Executed
1. Environment & env-var presence check (boolean-only, no key values): `node -v`, `pnpm -v`, `[bool]$env:GEMINI_API_KEY`, etc.
2. SDK verification & pinned install:
   - `pnpm view @google/genai version license engines dependencies; pnpm view zod version license engines dependencies`
   - `pnpm add --save-exact @google/genai@3.7.0 zod@4.6.7; pnpm audit`
3. Local PDF.js crop-preparation verification (no 3-parser rerun):
   - `pnpm run build; node dist/run-pdfjs.js --file "fixtures/synthetic-eval.pdf" --file "fixtures/Pdf Diagram Testing.pdf" --file "fixtures/Pdf Math Testing.pdf" --file "fixtures/Pdf Scanned Exam Testing.pdf"`
4. EXP-06 verification suite:
   - `pnpm run typecheck`
   - `pnpm run exp06:test-reliability` (26/26 passed, including all 8 preflight live-execution controls)
   - `pnpm run exp06:dry-run` (12-request manifest with per-request projected max cost generated)
   - `pnpm run exp06:mock` (12-request sequential mock + cache reuse & bypass verified)
   - `node dist/exp06/run-exp06.js --mode live` (verified clean refusal with `0` network calls when unauthorized)

### Final Live Execution Preflight Verification (8 Controls Confirmed)
1. **Pre-dispatch RM5 projected expenditure guard**: `RequestBudgetGuard.checkPreflight()` and `beginAttempt()` check `cumulativeCommittedSpendMyr + projectedMaxRequestCostMyr <= maxEstimatedSpendMyr` *before* dispatching each request (`Test 20`).
2. **Output limit + thinking-token reserve included**: `projectMaxRequestCost()` prices prompt + schema + image tile upper bounds (`inputUsdPer1M`) plus `maxOutputTokens` (`2048`) and conservative `thinkingLevel` reserve (`MINIMAL: 512`, `LOW: 2048`, `MEDIUM: 8192`, `HIGH: 16384`, `XHIGH: 32768`) at `outputAndThinkingUsdPer1M` (`\$7.50/1M`). Total conservative ceiling for the 12 default requests is `\$0.4664 USD / RM1.9589` (`<= RM5.00`).
3. **Potentially chargeable unknown-usage accounting**: Failed, timed-out, cancelled, or in-flight-interrupted calls without `usageMetadata` are persisted as `costStatus: "potentially-chargeable-unknown-usage"` with `estimatedCostMyr: null` and `potentialChargeableCostMyr = projectedMaxCostMyr` (added to `totalConservativeCommittedSpendMyr`, never silently `0`) (`Test 21`). Crash-safe pre-dispatch `"interrupted-in-flight"` ledger records are atomically upserted on completion.
4. **Exclusive live-run lock**: `ExclusiveRunLock` (`src/exp06/lock.ts`) acquires `outputs/exp06/live-run.lock` atomically via `fs.openSync(lockPath, "wx")` (`O_CREAT | O_EXCL`) before reading the live ledger, blocking simultaneous runner processes (`Test 22`).
5. **Strict mock/live cache isolation**: Separate directories (`cache-live` vs `cache-mock`), `providerName` hashed into cache key, and `LocalExtractionCache.get(..., expectedProvider)` rejecting any non-`@google/genai` or `isLiveVerified !== true` entry even if copied across directories (`Test 23`).
6. **Secret redaction**: `getSafeConfigSnapshot()` omits `apiKey`; `sanitizeSecrets()` scrubs exact `apiKey`, `AIza...`, `?key=...`, and `x-goog-api-key` patterns across errors, warnings, previews, and top-level crash handlers (`Test 24`).
7. **Authorized 4-case synthetic allowlist**: `validateAuthorizedSyntheticLiveJobs()` enforces `synthetic-eval.pdf`, matching SHA-256, exact 4 synthetic case IDs, and 12 jobs before live dispatch (`Test 25`).
8. **Separate non-inference network operation reporting**: `models.list(verifyModel)` is logged under `nonInferenceNetworkOperations` (`countedTowardInferenceBudget: false`) separately from `inferenceNetworkOperations` (`generateContent`) in console output and `live-results.json` (`Test 26`). No `countTokens` network calls are performed.

### Files Created & Modified in `PaperForge-Ingestion-Lab`
- Updated manifests & config: [.gitignore](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/.gitignore), [.env.example](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/.env.example), [package.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/package.json), [pnpm-lock.yaml](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/pnpm-lock.yaml)
- Scoped EXP-05 PDF.js refinements: [src/schema.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/schema.ts), [src/region-detector.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/region-detector.ts), [src/pdfjs-extractor.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/pdfjs-extractor.ts)
- EXP-06 synthetic reference expectations: [fixtures/exp06-reference-expectations.json](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/fixtures/exp06-reference-expectations.json)
- EXP-06 TypeScript modules: [src/exp06/schema.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/schema.ts), [src/exp06/config.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/config.ts), [src/exp06/pricing.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/pricing.ts), [src/exp06/ledger.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/ledger.ts), [src/exp06/lock.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/lock.ts), [src/exp06/prompts.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/prompts.ts), [src/exp06/budget.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/budget.ts), [src/exp06/cache.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/cache.ts), [src/exp06/provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/provider.ts), [src/exp06/gemini-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/gemini-provider.ts), [src/exp06/mock-provider.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/mock-provider.ts), [src/exp06/orchestrator.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/orchestrator.ts), [src/exp06/run-exp06.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/run-exp06.ts), [src/exp06/test-reliability.ts](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/src/exp06/test-reliability.ts)
- Local gitignored EXP-06 artifacts (`outputs/exp06/`): `dry-run-manifest.json`, `mock-results.json`, `reliability-test-results.json`, `usage-ledger.json` (live persistent ledger), `usage-ledger-mock.json`, `inputs/*.png`, `cache-mock/*.json`
- Documentation: [experiment-06-report.md](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/experiment-06-report.md), [README.md](file:///C:/Users/gooyo/Documents/GitHub/PaperForge-Ingestion-Lab/README.md)

---

## N. Confirmation That No Actual PaperForge Repository Files Were Modified

- All file edits, package installations, local tests, dry-run manifests, and reports occurred **exclusively inside** `C:\Users\gooyo\Documents\GitHub\PaperForge-Ingestion-Lab`.
- No actual PaperForge application repository files, canonical educational contracts, persistence schemas, HTTP routes, or Git state were accessed or modified.
- No global dependencies were installed, no paid billing was enabled, no API keys were printed or persisted, and no private educational PDFs or crops were transmitted to external services.
