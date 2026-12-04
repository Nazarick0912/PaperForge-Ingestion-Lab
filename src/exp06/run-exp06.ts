import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { DocumentExtractionResult, PageExtractionResult } from "../schema.js";
import { RequestBudgetGuard } from "./budget.js";
import {
  computeExtractionCacheKey,
  LocalExtractionCache,
  sha256Hex,
} from "./cache.js";
import {
  checkLiveEligibility,
  getSafeConfigSnapshot,
  loadExp06Config,
  type RunMode,
} from "./config.js";
import { GeminiExtractionProvider } from "./gemini-provider.js";
import { PersistentUsageLedger } from "./ledger.js";
import { MockExtractionProvider } from "./mock-provider.js";
import {
  executeExtractionJob,
  type PreparedExtractionJob,
} from "./orchestrator.js";
import {
  buildExtractionUserPrompt,
  EXTRACTION_SYSTEM_INSTRUCTION,
} from "./prompts.js";
import type { VisualExtractionProvider } from "./provider.js";
import {
  buildResponseJsonSchema,
  PROMPT_VERSION,
  RESPONSE_SCHEMA_VERSION,
  type ExtractionApproach,
  type ExtractionAttemptResult,
} from "./schema.js";

const PDFJS_SYNTHETIC_DIR = path.resolve("outputs/pdfjs/synthetic-eval");
const PDFJS_SYNTHETIC_JSON = path.join(PDFJS_SYNTHETIC_DIR, "extraction.json");
const REFERENCE_PATH = path.resolve("fixtures/exp06-reference-expectations.json");
const EXP06_OUT_DIR = path.resolve("outputs/exp06");
const EXP06_INPUTS_DIR = path.join(EXP06_OUT_DIR, "inputs");

interface ReferenceCase {
  caseId: string;
  title: string;
  pageNumber: number;
  regionId: string;
  targetInstruction: string;
  expectedClassification: string;
  expectedLabels: string[];
  expectedComponents?: string[];
  expectedRelationships?: string[];
  expectedTable?: {
    headers: string[];
    rows: string[][];
  };
  expectedEquation?: {
    canonicalLatex: string;
    requiredSymbols: string[];
  };
  contextOnlyFacts: string[];
}

interface ReferenceSuite {
  schemaVersion: string;
  sourceDocument: string;
  sourceDocumentSha256: string;
  cases: ReferenceCase[];
}

const APPROACHES: ExtractionApproach[] = [
  "A-full-page",
  "B-crop-only",
  "C-crop-plus-context",
];

function parseCliArgs(): {
  mode: RunMode;
  modelId?: string;
  maxRequests?: number;
  bypassCache: boolean;
  verifyModelList: boolean;
} {
  const args = process.argv.slice(2);
  let mode: RunMode = "dry-run";
  let modelId: string | undefined;
  let maxRequests: number | undefined;
  let bypassCache = false;
  let verifyModelList = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--mode" && args[i + 1]) {
      const m = args[++i]!;
      if (m === "dry-run" || m === "mock" || m === "live") mode = m;
      else throw new Error(`Invalid --mode "${m}". Expected dry-run | mock | live.`);
    } else if (a === "--model" && args[i + 1]) {
      modelId = args[++i]!;
    } else if (a === "--max-requests" && args[i + 1]) {
      maxRequests = Number(args[++i]!);
    } else if (a === "--no-cache") {
      bypassCache = true;
    } else if (a === "--verify-models") {
      verifyModelList = true;
    }
  }
  return { mode, modelId, maxRequests, bypassCache, verifyModelList };
}

/**
 * Selects relevant nearby native text blocks around the target region for Approach C
 * (excluding unrelated distant sections on multi-region pages like Part B on Page 6).
 */
function selectRelevantNativeContext(
  page: PageExtractionResult,
  targetRegionBBox: { x0: number; y0: number; x1: number; y1: number },
  caseId: string
): string {
  const selected = page.nativeTextBlocks
    .filter((tb) => {
      if (caseId === "case-4-equation") {
        // Keep only Part A introductory text above the upper equation box, excluding Part B below
        return tb.bbox.y1 <= targetRegionBBox.y1 + 0.04;
      }
      // Keep blocks within reasonable vertical neighborhood of the target region
      const verticalDist =
        tb.bbox.y1 < targetRegionBBox.y0
          ? targetRegionBBox.y0 - tb.bbox.y1
          : tb.bbox.y0 > targetRegionBBox.y1
            ? tb.bbox.y0 - targetRegionBBox.y1
            : 0;
      return verticalDist <= 0.22;
    })
    .map((tb) => tb.text);

  return selected.join("\n").trim();
}

function evaluateAgainstReference(
  res: ExtractionAttemptResult,
  ref: ReferenceCase
): Record<string, unknown> {
  if (!res.validationPassed || !res.extractedPayload) {
    return {
      caseId: ref.caseId,
      approach: res.approach,
      valid: false,
      labelRecall: "0/" + ref.expectedLabels.length,
      tableCellExactMatch: ref.expectedTable ? "0/0" : null,
      equationSymbolRecall: ref.expectedEquation ? "0/" + ref.expectedEquation.requiredSymbols.length : null,
    };
  }

  const p = res.extractedPayload;
  const corpus = JSON.stringify(p).toLowerCase();

  let labelsHit = 0;
  const missingLabels: string[] = [];
  for (const lbl of ref.expectedLabels) {
    if (corpus.includes(lbl.toLowerCase())) labelsHit++;
    else missingLabels.push(lbl);
  }

  let tableExactCells: number | null = null;
  let tableTotalCells: number | null = null;
  if (ref.expectedTable) {
    tableTotalCells = ref.expectedTable.rows.reduce((acc, r) => acc + r.length, 0);
    tableExactCells = 0;
    const t0 = p.tables[0];
    if (t0) {
      for (let r = 0; r < ref.expectedTable.rows.length; r++) {
        const expRow = ref.expectedTable.rows[r]!;
        const gotRow = t0.rows[r];
        if (!gotRow) continue;
        for (let c = 0; c < expRow.length; c++) {
          const gotCell = gotRow[c];
          if (gotCell && gotCell.status === "present" && gotCell.displayText.trim() === expRow[c]!) {
            tableExactCells++;
          }
        }
      }
    }
  }

  let eqHit: number | null = null;
  let eqTotal: number | null = null;
  if (ref.expectedEquation) {
    eqTotal = ref.expectedEquation.requiredSymbols.length;
    eqHit = 0;
    const combinedEq = p.mathematicalExpressions
      .map((e) => `${e.latex} ${e.displayText}`)
      .join(" ")
      .toLowerCase();
    for (const sym of ref.expectedEquation.requiredSymbols) {
      if (combinedEq.includes(sym.toLowerCase())) eqHit++;
    }
  }

  return {
    caseId: ref.caseId,
    approach: res.approach,
    valid: true,
    classificationMatch: p.contentClassification === ref.expectedClassification,
    labelRecall: `${labelsHit}/${ref.expectedLabels.length}`,
    missingLabels,
    componentCount: p.observableComponents.length,
    relationshipCount: p.observableRelationships.length,
    tableCellExactMatch: tableTotalCells !== null ? `${tableExactCells}/${tableTotalCells}` : null,
    equationSymbolRecall: eqTotal !== null ? `${eqHit}/${eqTotal}` : null,
    duplicatedNativeTextLines: p.newlyRecoveredText.length,
    unreadableOrUncertainCount: p.unreadableOrUncertain.length,
  };
}

async function main(): Promise<void> {
  const cli = parseCliArgs();
  const config = loadExp06Config({
    mode: cli.mode,
    modelId: cli.modelId,
    maxLiveRequests: cli.maxRequests,
    bypassCache: cli.bypassCache,
    verifyModelList: cli.verifyModelList,
  });

  if (!fs.existsSync(PDFJS_SYNTHETIC_JSON)) {
    throw new Error(
      `Missing EXP-05 PDF.js synthetic extraction at ${PDFJS_SYNTHETIC_JSON}. Run "node dist/run-pdfjs.js --file fixtures/synthetic-eval.pdf" first.`
    );
  }
  if (!fs.existsSync(REFERENCE_PATH)) {
    throw new Error(`Missing EXP-06 reference expectations at ${REFERENCE_PATH}`);
  }

  fs.mkdirSync(EXP06_OUT_DIR, { recursive: true });
  fs.mkdirSync(EXP06_INPUTS_DIR, { recursive: true });

  const syntheticDoc = JSON.parse(
    fs.readFileSync(PDFJS_SYNTHETIC_JSON, "utf8")
  ) as DocumentExtractionResult;
  const refSuite = JSON.parse(fs.readFileSync(REFERENCE_PATH, "utf8")) as ReferenceSuite;

  const jobs: PreparedExtractionJob[] = [];
  const manifestItems: Array<Record<string, unknown>> = [];

  for (const rc of refSuite.cases) {
    const page = syntheticDoc.pages.find((p) => p.pageNumber === rc.pageNumber);
    if (!page) throw new Error(`Page ${rc.pageNumber} missing from synthetic extraction.`);
    const region = page.proposedVisualRegions.find((r) => r.id === rc.regionId);
    if (!region || !region.crop) {
      throw new Error(`Region ${rc.regionId} or its crop missing on page ${rc.pageNumber}.`);
    }

    const fullPageSrc = path.resolve("outputs/pdfjs", page.artifacts.referenceImagePath!);
    const cropSrc = path.resolve("outputs/pdfjs", region.crop.relativePath);
    if (!fs.existsSync(fullPageSrc) || !fs.existsSync(cropSrc)) {
      throw new Error(`Missing image artifact(s) for ${rc.caseId}: ${fullPageSrc} / ${cropSrc}`);
    }

    // Stage clean representative input copies inside outputs/exp06/inputs/
    const fullPageDestName = `${rc.caseId}-A-fullpage-p${String(rc.pageNumber).padStart(2, "0")}.png`;
    const cropDestName = `${rc.caseId}-BC-crop-${rc.regionId}.png`;
    const fullPageDest = path.join(EXP06_INPUTS_DIR, fullPageDestName);
    const cropDest = path.join(EXP06_INPUTS_DIR, cropDestName);
    fs.copyFileSync(fullPageSrc, fullPageDest);
    fs.copyFileSync(cropSrc, cropDest);

    const relevantContext = selectRelevantNativeContext(page, region.bbox, rc.caseId);

    for (const approach of APPROACHES) {
      const isFullPage = approach === "A-full-page";
      const imagePath = isFullPage ? fullPageDest : cropDest;
      const imageRelativePath = path
        .relative(EXP06_OUT_DIR, imagePath)
        .replace(/\\/g, "/");
      const imgBuf = fs.readFileSync(imagePath);
      const imageSha256 = sha256Hex(imgBuf);
      const imageWidthPx = isFullPage
        ? (page.artifacts.referenceImageWidth ?? 0)
        : region.crop.pixelWidth;
      const imageHeightPx = isFullPage
        ? (page.artifacts.referenceImageHeight ?? 0)
        : region.crop.pixelHeight;
      const contextForPrompt = approach === "C-crop-plus-context" ? relevantContext : null;
      const contextSha256 = sha256Hex(contextForPrompt ?? "");

      const job: PreparedExtractionJob = {
        caseId: rc.caseId,
        regionId: rc.regionId,
        approach,
        documentFilename: syntheticDoc.filename,
        documentSha256: syntheticDoc.fileHashSha256,
        pageNumber: rc.pageNumber,
        normalizedBbox: region.bbox,
        imagePath,
        imageRelativePath,
        imageWidthPx,
        imageHeightPx,
        targetInstruction: rc.targetInstruction,
        relevantNativeContext: contextForPrompt,
        pageNativeCharCount: page.nativeTextCharCount,
      };
      jobs.push(job);

      const userPrompt = buildExtractionUserPrompt({
        regionId: job.regionId,
        documentFilename: job.documentFilename,
        pageNumber: job.pageNumber,
        normalizedBbox: job.normalizedBbox,
        approach: job.approach,
        targetInstruction: job.targetInstruction,
        relevantNativeContext: job.relevantNativeContext,
      });

      const cacheKey = computeExtractionCacheKey({
        imageSha256,
        contextSha256,
        modelId: config.modelId,
        promptVersion: PROMPT_VERSION,
        responseSchemaVersion: RESPONSE_SCHEMA_VERSION,
        modelConfig: {
          thinkingLevel: config.thinkingLevel,
          mediaResolution: config.mediaResolution,
          temperature: config.temperature,
          maxOutputTokens: config.maxOutputTokens,
        },
      });

      manifestItems.push({
        sequenceIndex: manifestItems.length + 1,
        caseId: job.caseId,
        regionId: job.regionId,
        approach: job.approach,
        pageNumber: job.pageNumber,
        normalizedBbox: job.normalizedBbox,
        imageRelativePath: job.imageRelativePath,
        imageWidthPx,
        imageHeightPx,
        imageEncodedBytes: imgBuf.length,
        imageSha256,
        contextCharCount: contextForPrompt?.length ?? 0,
        contextSha256,
        cacheKey,
        promptCharCount: userPrompt.length,
        userPromptPreview: userPrompt,
      });
    }
  }

  // Always emit the dry-run request manifest (zero external network calls)
  const dryRunManifest = {
    schemaVersion: "exp06-dry-run-manifest-v1",
    generatedAt: new Date().toISOString(),
    promptVersion: PROMPT_VERSION,
    responseSchemaVersion: RESPONSE_SCHEMA_VERSION,
    sourceDocument: syntheticDoc.filename,
    sourceDocumentSha256: syntheticDoc.fileHashSha256,
    totalPlannedRequests: manifestItems.length,
    maxLiveRequestBudget: config.maxLiveRequests,
    maxEstimatedSpendMyr: config.maxEstimatedSpendMyr,
    config: getSafeConfigSnapshot(config),
    systemInstruction: EXTRACTION_SYSTEM_INSTRUCTION,
    responseJsonSchema: buildResponseJsonSchema(),
    requests: manifestItems,
  };
  const manifestPath = path.join(EXP06_OUT_DIR, "dry-run-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(dryRunManifest, null, 2));
  console.log(`Wrote 12-request dry-run manifest to ${manifestPath}`);

  if (config.mode === "dry-run") {
    const elig = checkLiveEligibility({ ...config, mode: "live" });
    const liveLedger = new PersistentUsageLedger(config.usageLedgerPath);
    const priorTotals = liveLedger.getTotals();
    console.log("\n=== EXP-06 Dry-Run Summary ===");
    console.log(`Planned requests: ${manifestItems.length} (4 synthetic cases x 3 approaches)`);
    console.log(`Configured model: ${config.modelId}`);
    if (config.modelPricing) {
      console.log(
        `Verified pricing (${config.modelPricing.verifiedDate}): $${config.modelPricing.inputUsdPer1M}/1M input, ` +
          `$${config.modelPricing.outputAndThinkingUsdPer1M}/1M output+thinking (FX=${config.usdToMyrRate} MYR/USD)`
      );
    }
    console.log(
      `Persistent live ledger (${config.usageLedgerPath}): ` +
        `${priorTotals.budgetedRequestsAttempted}/${config.maxLiveRequests} requests used, ` +
        `RM${priorTotals.totalEstimatedCostMyr.toFixed(4)} / RM${config.maxEstimatedSpendMyr.toFixed(2)} estimated spend`
    );
    console.log(`Live mode currently eligible if --mode live passed: ${elig.eligible}`);
    if (!elig.eligible) {
      console.log("Live blockers:");
      for (const b of elig.blockers) console.log(`  - ${b}`);
    }
    return;
  }

  // Initialize persistent usage ledger (live uses persistent usage-ledger.json; mock uses isolated ledger!)
  const ledgerPath =
    config.mode === "live"
      ? config.usageLedgerPath
      : path.join(EXP06_OUT_DIR, "usage-ledger-mock.json");
  const ledger = new PersistentUsageLedger(ledgerPath);
  if (config.mode === "mock") {
    ledger.reset();
  }
  const priorTotals = ledger.getTotals();
  const runId = `${config.mode}-${new Date().toISOString()}`;

  // Prepare provider (mock or strictly gated live)
  let provider: VisualExtractionProvider;
  const budget = new RequestBudgetGuard(
    config.maxLiveRequests,
    config.maxImageBytes,
    config.maxImagePixels,
    {
      priorAttemptedRequests: priorTotals.budgetedRequestsAttempted,
      priorEstimatedSpendMyr: priorTotals.totalEstimatedCostMyr,
      maxEstimatedSpendMyr: config.maxEstimatedSpendMyr,
    }
  );
  let modelVerification: unknown = null;

  if (config.mode === "live") {
    const elig = checkLiveEligibility(config);
    if (!elig.eligible) {
      console.error("\n[BLOCKED] Live Gemini execution refused due to missing authorization/config:");
      for (const b of elig.blockers) console.error(`  - ${b}`);
      process.exit(2);
    }
    if (priorTotals.budgetedRequestsAttempted >= config.maxLiveRequests) {
      console.error(
        `\n[BLOCKED] Persistent live ledger already reached request cap (${priorTotals.budgetedRequestsAttempted}/${config.maxLiveRequests}).`
      );
      process.exit(2);
    }
    if (priorTotals.totalEstimatedCostMyr >= config.maxEstimatedSpendMyr) {
      console.error(
        `\n[BLOCKED] Persistent live ledger already reached RM${config.maxEstimatedSpendMyr.toFixed(2)} experimental spend cap (RM${priorTotals.totalEstimatedCostMyr.toFixed(4)}).`
      );
      process.exit(2);
    }
    const gemini = new GeminiExtractionProvider(config.apiKey!);
    if (config.verifyModelList && gemini.verifyModel) {
      const t0 = performance.now();
      const info = await gemini.verifyModel(config.modelId);
      modelVerification = info;
      budget.logNetworkOperation({
        timestamp: new Date().toISOString(),
        operation: "models.list(verifyModel)",
        modelId: config.modelId,
        outcome: info.found ? "found" : "not-found",
        durationMs: Number((performance.now() - t0).toFixed(2)),
        countedTowardInferenceBudget: false,
      });
      if (!info.found) {
        console.error(
          `\n[BLOCKED] Configured model "${config.modelId}" was not found in models.list(). Refusing silent model substitution.`
        );
        process.exit(2);
      }
    }
    provider = gemini;
  } else {
    provider = new MockExtractionProvider("none");
  }

  const cacheDir = path.join(EXP06_OUT_DIR, config.mode === "live" ? "cache-live" : "cache-mock");
  const cache = new LocalExtractionCache(cacheDir);
  if (config.mode === "mock") {
    cache.clear();
  }

  const seenPerApproach = new Map<ExtractionApproach, Set<string>>();
  for (const app of APPROACHES) seenPerApproach.set(app, new Set<string>());

  const results: ExtractionAttemptResult[] = [];
  const evaluations: Array<Record<string, unknown>> = [];

  for (const job of jobs) {
    const res = await executeExtractionJob(
      job,
      provider,
      config,
      budget,
      cache,
      seenPerApproach.get(job.approach)!,
      { ledger, runId }
    );
    results.push(res);
    const refCase = refSuite.cases.find((c) => c.caseId === job.caseId)!;
    evaluations.push(evaluateAgainstReference(res, refCase));

    const costLabel =
      res.usage.estimatedCostMyr !== null ? `RM${res.usage.estimatedCostMyr.toFixed(5)}` : "n/a";
    console.log(
      `  [${config.mode}] ${job.caseId} | ${job.approach.padEnd(19)} | outcome=${res.outcome.padEnd(17)} | ` +
        `valid=${res.validationPassed} | cache=${res.provenance.cacheHit} | ${res.usage.durationMs}ms | ` +
        `tokens=${res.usage.inputTokenCount ?? "-"}/${res.usage.outputTokenCount ?? "-"}/th=${res.usage.thinkingTokenCount ?? "-"} | ` +
        `estCost=${costLabel}`
    );

    if (budget.isHalted() || budget.getSummary().remainingRequests === 0) {
      if (budget.isHalted()) {
        console.error(`\n[HALTED] Stopping sequential execution immediately: ${budget.getStopReason()}`);
      }
      break;
    }
  }

  // In mock mode, also demonstrate local cache reuse & explicit cache bypass cleanly!
  let cacheReuseDemo: Record<string, unknown> | null = null;
  if (config.mode === "mock" && provider instanceof MockExtractionProvider) {
    const callsAfterFirstPass = provider.callCount;
    const replaySeen = new Set<string>();
    const replayRes = await executeExtractionJob(
      jobs[1]!,
      provider,
      { ...config, bypassCache: false },
      budget,
      cache,
      replaySeen,
      { ledger, runId }
    );
    const callsAfterCacheHit = provider.callCount;

    const bypassBudget = new RequestBudgetGuard(2, config.maxImageBytes, config.maxImagePixels);
    const bypassSeen = new Set<string>();
    const bypassRes = await executeExtractionJob(
      jobs[1]!,
      provider,
      { ...config, bypassCache: true },
      bypassBudget,
      cache,
      bypassSeen
    );
    const callsAfterBypass = provider.callCount;

    cacheReuseDemo = {
      testedJob: `${jobs[1]!.caseId}:${jobs[1]!.approach}`,
      callsAfterFirstPass,
      cacheHitServed: replayRes.provenance.cacheHit,
      cacheHitCountedTowardBudget: replayRes.usage.countedTowardRequestBudget,
      callsAfterCacheHit,
      cacheBypassServedFromCache: bypassRes.provenance.cacheHit,
      cacheBypassCountedTowardBudget: bypassRes.usage.countedTowardRequestBudget,
      callsAfterBypass,
    };
  }

  const outFile = path.join(
    EXP06_OUT_DIR,
    config.mode === "live" ? "live-results.json" : "mock-results.json"
  );
  const reportPayload = {
    schemaVersion: "exp06-run-results-v1",
    mode: config.mode,
    isLiveApiExecution: config.mode === "live",
    recordedAt: new Date().toISOString(),
    config: getSafeConfigSnapshot(config),
    modelVerification,
    budgetSummary: budget.getSummary(),
    usageLedgerTotals: ledger.getTotals(),
    cacheReuseDemo,
    evaluations,
    results,
  };
  fs.writeFileSync(outFile, JSON.stringify(reportPayload, null, 2));
  console.log(`\nWrote ${config.mode} results to ${outFile}`);
  console.log(`Budget summary:`, JSON.stringify(budget.getSummary()));
  console.log(`Ledger totals (${ledgerPath}):`, JSON.stringify(ledger.getTotals()));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
