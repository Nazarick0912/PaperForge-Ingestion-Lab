import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { DocumentExtractionResult, NormalizedBBox, VisualRegionKind } from "../schema.js";
import { isQuotaOrBillingError, RequestBudgetGuard } from "../exp06/budget.js";
import { sha256Hex } from "../exp06/cache.js";
import { sanitizeSecrets, type RunMode } from "../exp06/config.js";
import { GeminiExtractionProvider } from "../exp06/gemini-provider.js";
import { PersistentUsageLedger } from "../exp06/ledger.js";
import { ExclusiveRunLock } from "../exp06/lock.js";
import { estimateRequestCost, projectMaxRequestCost } from "../exp06/pricing.js";
import type {
  ModelVerificationInfo,
  SupportedGeminiImageMime,
  VisualExtractionProvider,
} from "../exp06/provider.js";
import type {
  CostAccountingStatus,
  ExtractionApproach,
  ModalityTokenMetric,
} from "../exp06/schema.js";
import { Exp07MockProvider, type Exp07MockJobMeta } from "../exp07/mock-provider-v2.js";
import { buildExp07UserPrompt, EXP07_SYSTEM_INSTRUCTION_V2 } from "../exp07/prompt-v2.js";
import {
  buildResponseJsonSchemaV2,
  EXP07_PROMPT_VERSION,
  EXP07_RESPONSE_SCHEMA_VERSION,
  validateVisualResponseStrict,
  type BlockProvenance,
  type SourceLocation,
  type VisualExtractionPayloadV2,
} from "../exp07/schema.js";
import { extractDocxNative } from "../exp08/docx-adapter.js";
import { extractPptxNative } from "../exp08/pptx-adapter.js";
import {
  buildCombinedProgramSpendSummary,
  checkExp09LiveEligibility,
  EXP09_EXPERIMENT_ID,
  getSafeExp09ConfigSnapshot,
  loadExp09Config,
  LocalExtractionCacheV2,
  readHistoricalExp06LedgerReadOnly,
  validateExp09AuthorizedCases,
  type Exp09RuntimeConfig,
} from "./exp09-config.js";
import { validateAndPrepareProviderImage } from "./image-mime.js";

const PDFJS_SYNTHETIC_DIR = path.resolve("outputs/pdfjs/synthetic-eval");
const PDFJS_SYNTHETIC_JSON = path.join(PDFJS_SYNTHETIC_DIR, "extraction.json");
const REFERENCE_PATH = path.resolve("fixtures/exp09-reference-expectations.json");
const EXP09_OUT_DIR = path.resolve("outputs/exp09");
const EXP09_INPUTS_DIR = path.join(EXP09_OUT_DIR, "inputs");

export interface Exp09ReferenceCase {
  caseId: string;
  category: string;
  title: string;
  sourceFormat: "pdf" | "docx" | "pptx";
  sourceFixtureRelativePath: string;
  sourceDocumentSha256: string;
  physicalPageNumber: number | null;
  sourceLocation: SourceLocation;
  relationshipId?: string;
  sourcePartPath?: string;
  coordinateGranularity: BlockProvenance["coordinateGranularity"];
  regionId: string;
  visualKind: VisualRegionKind;
  approach: ExtractionApproach;
  targetInstruction: string;
  expectedClassification: string[];
  expectedVisibleText: string[];
  expectedComponents?: string[];
  expectedRelationships?: string[];
  forbiddenInventedFacts?: string[];
  preInferenceMultiVisualInventory?: Array<{
    objectId: string;
    kind: string;
    description: string;
    canonicalLatex: string;
    requiredTokens: string[];
  }>;
  expectedChart?: {
    chartTypeKeywords: string[];
    title: string;
    xTickLabels: string[];
    expectedRelativeOrderingDesc: string[];
    yAxisScalePresent: boolean;
    mustFlagMissingYAxisScale: boolean;
  };
  forbidRegionCoordinateFabrication?: boolean;
  arrowsVisiblyDrawn?: boolean;
  mustNotFabricateArrows?: boolean;
  evaluationNotes: string;
}

interface Exp09ReferenceSuite {
  schemaVersion: string;
  experimentId: string;
  promptVersion: string;
  responseSchemaVersion: string;
  cases: Exp09ReferenceCase[];
}

export interface PreparedExp09Job {
  ref: Exp09ReferenceCase;
  documentFilename: string;
  documentSha256: string;
  imagePath: string;
  imageRelativePath: string;
  imageMimeType: SupportedGeminiImageMime;
  imageSha256: string;
  imageWidthPx: number;
  imageHeightPx: number;
  imageEncodedBytes: number;
  normalizedBbox: NormalizedBBox | null;
  userPrompt: string;
  projectedMaxInputTokens: number;
  projectedMaxOutputTokens: number;
  projectedMaxThinkingTokens: number;
  projectedMaxCostUsd: number;
  projectedMaxCostMyr: number;
  projectionBasis: string;
}

export interface Exp09AttemptResult {
  caseId: string;
  category: string;
  regionId: string;
  sourceFormat: "pdf" | "docx" | "pptx";
  approach: ExtractionApproach;
  outcome:
    | "success"
    | "preflight-rejected"
    | "budget-exhausted"
    | "spend-cap-stopped"
    | "quota-stopped"
    | "timeout"
    | "cancelled"
    | "provider-error"
    | "validation-failed";
  validationPassed: boolean;
  validationErrors: string[];
  warnings: string[];
  errorMessage: string | null;
  provenance: {
    experimentId: typeof EXP09_EXPERIMENT_ID;
    documentFilename: string;
    documentSha256: string;
    sourceFormat: "pdf" | "docx" | "pptx";
    physicalPageNumber: number | null;
    sourceLocation: SourceLocation;
    coordinateGranularity: BlockProvenance["coordinateGranularity"];
    normalizedBbox: NormalizedBBox | null;
    regionId: string;
    relationshipId: string | null;
    sourcePartPath: string | null;
    imageRelativePath: string;
    imageMimeType: SupportedGeminiImageMime;
    imageSha256: string;
    approach: ExtractionApproach;
    provider: string;
    requestedModel: string;
    returnedModelVersion: string | null;
    promptVersion: typeof EXP07_PROMPT_VERSION;
    responseSchemaVersion: typeof EXP07_RESPONSE_SCHEMA_VERSION;
    extractedAt: string;
    cacheHit: boolean;
    isMockDerived: boolean;
    nativeContentPreservedSeparately: true;
  };
  usage: {
    durationMs: number;
    imageWidthPx: number;
    imageHeightPx: number;
    imageEncodedBytes: number;
    inputTokenCount: number | null;
    cachedInputTokenCount: number | null;
    outputTokenCount: number | null;
    thinkingTokenCount: number | null;
    totalTokenCount: number | null;
    promptTokensDetails: ModalityTokenMetric[] | null;
    candidatesTokensDetails: ModalityTokenMetric[] | null;
    projectedMaxCostUsd: number | null;
    projectedMaxCostMyr: number | null;
    estimatedCostUsd: number | null;
    estimatedCostMyr: number | null;
    potentialChargeableCostMyr: number | null;
    costStatus: CostAccountingStatus;
    usdToMyrRate: number;
    finishReason: string | null;
    usageSource:
      | "live-gemini-api"
      | "deterministic-mock-not-live"
      | "cache-hit-no-inference"
      | "preflight-or-error-no-usage";
    countedTowardRequestBudget: boolean;
  };
  extractedPayload: VisualExtractionPayloadV2 | null;
  evaluation: Record<string, unknown>;
}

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

export function evaluateExp09Payload(
  payload: VisualExtractionPayloadV2 | null,
  ref: Exp09ReferenceCase
): Record<string, unknown> {
  if (!payload) {
    return {
      caseId: ref.caseId,
      valid: false,
      visibleTextRecall: `0/${ref.expectedVisibleText.length}`,
      missingVisibleText: ref.expectedVisibleText,
    };
  }

  const corpus = JSON.stringify(payload).toLowerCase();
  const missingText: string[] = [];
  let textHit = 0;
  for (const item of ref.expectedVisibleText) {
    if (corpus.includes(item.toLowerCase())) textHit += 1;
    else missingText.push(item);
  }

  const forbiddenDetected = (ref.forbiddenInventedFacts ?? []).filter((f) =>
    corpus.includes(f.toLowerCase())
  );

  let multiVisualCoverage: Record<string, unknown> | null = null;
  if (ref.preInferenceMultiVisualInventory) {
    const objectChecks = ref.preInferenceMultiVisualInventory.map((obj) => {
      const eqCorpus = payload.mathematicalExpressions
        .map((e) => `${e.latex} ${e.displayText}`)
        .join(" ")
        .toLowerCase();
      const hitTokens = obj.requiredTokens.filter(
        (tok) => eqCorpus.includes(tok.toLowerCase()) || corpus.includes(tok.toLowerCase())
      );
      return {
        objectId: obj.objectId,
        requiredTokenRecall: `${hitTokens.length}/${obj.requiredTokens.length}`,
        missingTokens: obj.requiredTokens.filter((t) => !hitTokens.includes(t)),
        covered: hitTokens.length === obj.requiredTokens.length,
      };
    });
    const coveredCount = objectChecks.filter((o) => o.covered).length;
    multiVisualCoverage = {
      expectedObjectCount: ref.preInferenceMultiVisualInventory.length,
      coveredObjectCount: coveredCount,
      allObjectsRecovered: coveredCount === ref.preInferenceMultiVisualInventory.length,
      details: objectChecks,
    };
  }

  let chartCheck: Record<string, unknown> | null = null;
  if (ref.expectedChart) {
    const ch = payload.chartObservations[0] ?? null;
    const xTicksGot = (ch?.axes ?? []).flatMap((a) => a.tickLabels).map((t) => t.toLowerCase());
    const xTickHits = ref.expectedChart.xTickLabels.filter(
      (lbl) => xTicksGot.includes(lbl.toLowerCase()) || corpus.includes(lbl.toLowerCase())
    );
    const uncertaintyFlagged = Boolean(
      ch?.uncertain ||
        payload.unreadableOrUncertain.length > 0 ||
        payload.extractionLimitations.length > 0
    );
    chartCheck = {
      chartObservationCount: payload.chartObservations.length,
      titlePresent: Boolean(
        ch?.title && ch.title.toLowerCase().includes(ref.expectedChart.title.toLowerCase())
      ),
      xTickRecall: `${xTickHits.length}/${ref.expectedChart.xTickLabels.length}`,
      missingYAxisUncertaintyFlagged: uncertaintyFlagged,
    };
  }

  let arrowFabricationCheck: Record<string, unknown> | null = null;
  if (ref.mustNotFabricateArrows) {
    const directedCount = payload.observableRelationships.filter(
      (r) => r.direction === "directed" || r.direction === "bidirectional"
    ).length;
    arrowFabricationCheck = {
      arrowsVisiblyDrawn: false,
      directedRelationshipsReported: directedCount,
      possibleArrowFabrication: directedCount > 0,
      limitationNoted:
        payload.extractionLimitations.length > 0 || payload.unreadableOrUncertain.length > 0,
    };
  }

  return {
    caseId: ref.caseId,
    valid: true,
    classification: payload.contentClassification,
    classificationMatch: ref.expectedClassification.includes(payload.contentClassification),
    visibleTextRecall: `${textHit}/${ref.expectedVisibleText.length}`,
    missingVisibleText: missingText,
    forbiddenInventedFactsFound: forbiddenDetected,
    componentCount: payload.observableComponents.length,
    relationshipCount: payload.observableRelationships.length,
    equationCount: payload.mathematicalExpressions.length,
    tableCount: payload.tables.length,
    chartObservationCount: payload.chartObservations.length,
    uncertaintyNoteCount: payload.unreadableOrUncertain.length,
    limitationNoteCount: payload.extractionLimitations.length,
    multiVisualCoverage,
    chartCheck,
    arrowFabricationCheck,
  };
}

/**
 * Prepares the six authorized synthetic jobs (4 PDF + 1 DOCX + 1 PPTX), verifies image magic bytes,
 * builds v2 user prompts with honest non-fabricated provenance, and computes exact pre-dispatch costs.
 */
export async function prepareExp09Jobs(
  config: Exp09RuntimeConfig
): Promise<{ suite: Exp09ReferenceSuite; jobs: PreparedExp09Job[]; totalProjectedMaxCostMyr: number }> {
  if (!fs.existsSync(REFERENCE_PATH)) {
    throw new Error(`Missing EXP-09 reference expectations at ${REFERENCE_PATH}`);
  }
  if (!fs.existsSync(PDFJS_SYNTHETIC_JSON)) {
    throw new Error(
      `Missing EXP-05 PDF.js synthetic extraction at ${PDFJS_SYNTHETIC_JSON}. Run "node dist/run-pdfjs.js --file fixtures/synthetic-eval.pdf" first.`
    );
  }
  if (!config.modelPricing) {
    throw new Error(`Missing verified model pricing for "${config.modelId}".`);
  }

  fs.mkdirSync(EXP09_OUT_DIR, { recursive: true });
  fs.mkdirSync(EXP09_INPUTS_DIR, { recursive: true });

  const suite = JSON.parse(fs.readFileSync(REFERENCE_PATH, "utf8")) as Exp09ReferenceSuite;
  const syntheticPdf = JSON.parse(
    fs.readFileSync(PDFJS_SYNTHETIC_JSON, "utf8")
  ) as DocumentExtractionResult;

  // Materialize Office assets into outputs/exp09/inputs/office-assets for the DOCX & PPTX cases
  const docxAssetDir = path.join(EXP09_INPUTS_DIR, "docx-assets");
  const pptxAssetDir = path.join(EXP09_INPUTS_DIR, "pptx-assets");
  const docxExtract = extractDocxNative(path.resolve("fixtures/synthetic-eval.docx"), {
    assetOutputDir: docxAssetDir,
  });
  const pptxExtract = extractPptxNative(path.resolve("fixtures/synthetic-eval.pptx"), {
    assetOutputDir: pptxAssetDir,
  });

  const responseSchemaChars = JSON.stringify(buildResponseJsonSchemaV2()).length;
  const jobs: PreparedExp09Job[] = [];

  for (const ref of suite.cases) {
    let sourceImgPath = "";
    let normalizedBbox: NormalizedBBox | null = null;
    let docSha = ref.sourceDocumentSha256;
    const docFilename = path.basename(ref.sourceFixtureRelativePath);

    if (ref.sourceFormat === "pdf") {
      docSha = syntheticPdf.fileHashSha256;
      const page = syntheticPdf.pages.find((p) => p.pageNumber === ref.physicalPageNumber);
      if (!page) throw new Error(`Missing synthetic PDF page ${ref.physicalPageNumber} for ${ref.caseId}`);

      if (ref.approach === "A-full-page") {
        const rel = page.artifacts.fullPageFallbackPath ?? page.artifacts.referenceImagePath;
        if (!rel) throw new Error(`Missing full-page PNG for page ${ref.physicalPageNumber}`);
        sourceImgPath = path.resolve("outputs/pdfjs", rel);
        normalizedBbox = { x0: 0, y0: 0, x1: 1, y1: 1 };
      } else {
        const reg = page.proposedVisualRegions.find((r) => r.id === ref.regionId);
        if (!reg || !reg.crop?.relativePath) {
          throw new Error(`Missing crop PNG for PDF region ${ref.regionId}`);
        }
        sourceImgPath = path.resolve("outputs/pdfjs", reg.crop.relativePath);
        normalizedBbox = reg.bbox;
      }
    } else if (ref.sourceFormat === "docx") {
      docSha = docxExtract.fileHashSha256;
      const imgItem = docxExtract.bodyItems.find(
        (b) => b.kind === "image" && b.relationshipId === ref.relationshipId
      );
      if (!imgItem || imgItem.kind !== "image" || !imgItem.savedRelativePath) {
        throw new Error(`Missing DOCX embedded image ${ref.relationshipId} for ${ref.caseId}`);
      }
      sourceImgPath = path.join(docxAssetDir, imgItem.savedRelativePath);
      normalizedBbox = null;
    } else {
      docSha = pptxExtract.fileHashSha256;
      const slideNum = ref.sourceLocation.format === "pptx" ? ref.sourceLocation.slideNumber : 2;
      const slide = pptxExtract.slides.find((s) => s.slideNumber === slideNum);
      const imgItem = slide?.images.find((im) => im.relationshipId === ref.relationshipId);
      if (!imgItem || !imgItem.savedRelativePath) {
        throw new Error(`Missing PPTX slide ${slideNum} image ${ref.relationshipId} for ${ref.caseId}`);
      }
      sourceImgPath = path.join(pptxAssetDir, imgItem.savedRelativePath);
      normalizedBbox = imgItem.normalizedBbox;
    }

    // Copy original input asset verbatim into outputs/exp09/inputs for self-contained auditability
    const ext = path.extname(sourceImgPath) || ".png";
    const stagedAbsPath = path.join(EXP09_INPUTS_DIR, `${ref.caseId}${ext}`);
    fs.copyFileSync(sourceImgPath, stagedAbsPath);

    const preparedImg = await validateAndPrepareProviderImage({
      imagePath: stagedAbsPath,
      assetRootDir: EXP09_OUT_DIR,
      maxImageBytes: config.maxImageBytes,
      maxImagePixels: config.maxImagePixels,
      allowSafeRasterConversion: true,
    });
    if (!preparedImg.ok || !preparedImg.providerMimeType || !preparedImg.providerImageSha256) {
      throw new Error(
        `EXP-09 input image validation failed for ${ref.caseId}: ${preparedImg.rejectionReason}`
      );
    }

    const userPrompt = buildExp07UserPrompt({
      promptVersion: EXP07_PROMPT_VERSION,
      regionId: ref.regionId,
      visualKind: ref.visualKind,
      documentFilename: docFilename,
      pageNumber: ref.physicalPageNumber,
      sourceLocation: ref.sourceLocation,
      normalizedBbox,
      approach: ref.approach,
      targetInstruction: ref.targetInstruction,
      relevantNativeContext: null,
    });

    const projected = projectMaxRequestCost({
      systemInstructionCharCount: EXP07_SYSTEM_INSTRUCTION_V2.length,
      userPromptCharCount: userPrompt.length,
      responseSchemaCharCount: responseSchemaChars,
      imageWidthPx: preparedImg.providerWidthPx ?? 1,
      imageHeightPx: preparedImg.providerHeightPx ?? 1,
      mediaResolution: config.mediaResolution,
      maxOutputTokens: config.maxOutputTokens,
      thinkingLevel: config.thinkingLevel,
      pricing: config.modelPricing,
      usdToMyrRate: config.usdToMyrRate,
    });

    jobs.push({
      ref,
      documentFilename: docFilename,
      documentSha256: docSha,
      imagePath: stagedAbsPath,
      imageRelativePath: path.relative(EXP09_OUT_DIR, stagedAbsPath).replace(/\\/g, "/"),
      imageMimeType: preparedImg.providerMimeType,
      imageSha256: preparedImg.providerImageSha256,
      imageWidthPx: preparedImg.providerWidthPx ?? 0,
      imageHeightPx: preparedImg.providerHeightPx ?? 0,
      imageEncodedBytes: preparedImg.providerEncodedBytes,
      normalizedBbox,
      userPrompt,
      projectedMaxInputTokens: projected.projectedMaxInputTokens,
      projectedMaxOutputTokens: projected.projectedMaxOutputTokens,
      projectedMaxThinkingTokens: projected.projectedMaxThinkingTokens,
      projectedMaxCostUsd: projected.projectedMaxCostUsd,
      projectedMaxCostMyr: projected.projectedMaxCostMyr,
      projectionBasis: projected.basis,
    });
  }

  const totalProjectedMaxCostMyr = Number(
    jobs.reduce((acc, j) => acc + j.projectedMaxCostMyr, 0).toFixed(6)
  );
  return { suite, jobs, totalProjectedMaxCostMyr };
}

export async function runExp09Experiment(
  config: Exp09RuntimeConfig,
  injectedProvider?: VisualExtractionProvider
): Promise<{
  outputPath: string;
  resultsCount: number;
  totalProjectedMaxCostMyr: number;
  fitsWithinSpendCap: boolean;
}> {
  const { jobs, totalProjectedMaxCostMyr } = await prepareExp09Jobs(config);
  const authCheck = validateExp09AuthorizedCases(
    jobs.map((j) => ({ caseId: j.ref.caseId, documentFilename: j.documentFilename }))
  );
  if (!authCheck.ok) {
    throw new Error(`EXP-09 allowlist violation: ${authCheck.violations.join("; ")}`);
  }

  const historicalExp06 = readHistoricalExp06LedgerReadOnly(config.historicalExp06LedgerPath);
  const fitsWithinSpendCap = totalProjectedMaxCostMyr <= config.maxEstimatedSpendMyr;

  // 1. DRY-RUN MODE (zero network calls, writes dry-run manifest with exact pre-dispatch projections)
  if (config.mode === "dry-run") {
    const manifest = {
      schemaVersion: "exp09-dry-run-manifest-v1",
      experimentId: EXP09_EXPERIMENT_ID,
      generatedAt: new Date().toISOString(),
      config: getSafeExp09ConfigSnapshot(config),
      requestCount: jobs.length,
      fitsWithinSpendCap,
      spendProjectionSummary: {
        totalProjectedMaxCostUsd: Number(
          jobs.reduce((acc, j) => acc + j.projectedMaxCostUsd, 0).toFixed(6)
        ),
        totalProjectedMaxCostMyr,
        authorizedCapMyr: config.maxEstimatedSpendMyr,
        headroomMyr: Number((config.maxEstimatedSpendMyr - totalProjectedMaxCostMyr).toFixed(6)),
        historicalExp06SpendMyr: historicalExp06.totalEstimatedCostMyr,
        combinedWorstCaseProgramSpendMyr: Number(
          (historicalExp06.totalConservativeCommittedSpendMyr + totalProjectedMaxCostMyr).toFixed(6)
        ),
      },
      historicalExp06Ledger: historicalExp06,
      jobs: jobs.map((j, idx) => ({
        sequenceIndex: idx + 1,
        caseId: j.ref.caseId,
        category: j.ref.category,
        title: j.ref.title,
        sourceFormat: j.ref.sourceFormat,
        documentFilename: j.documentFilename,
        documentSha256: j.documentSha256,
        physicalPageNumber: j.ref.physicalPageNumber,
        sourceLocation: j.ref.sourceLocation,
        coordinateGranularity: j.ref.coordinateGranularity,
        normalizedBbox: j.normalizedBbox,
        regionId: j.ref.regionId,
        approach: j.ref.approach,
        imageRelativePath: j.imageRelativePath,
        imageMimeType: j.imageMimeType,
        imageSha256: j.imageSha256,
        imageWidthPx: j.imageWidthPx,
        imageHeightPx: j.imageHeightPx,
        imageEncodedBytes: j.imageEncodedBytes,
        promptVersion: EXP07_PROMPT_VERSION,
        responseSchemaVersion: EXP07_RESPONSE_SCHEMA_VERSION,
        projectedMaxInputTokens: j.projectedMaxInputTokens,
        projectedMaxOutputTokens: j.projectedMaxOutputTokens,
        projectedMaxThinkingTokens: j.projectedMaxThinkingTokens,
        projectedMaxCostUsd: j.projectedMaxCostUsd,
        projectedMaxCostMyr: j.projectedMaxCostMyr,
        projectionBasis: j.projectionBasis,
      })),
    };
    const manifestPath = path.join(EXP09_OUT_DIR, "dry-run-manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    return {
      outputPath: manifestPath,
      resultsCount: jobs.length,
      totalProjectedMaxCostMyr,
      fitsWithinSpendCap,
    };
  }

  // 2. LIVE AUTHORIZATION GATE & STRICT PRE-RUN COST CAP CHECK
  if (config.mode === "live") {
    const elig = checkExp09LiveEligibility(config);
    if (!elig.eligible) {
      throw new Error(
        `EXP-09-LIVE execution blocked:\n - ${elig.blockers.join("\n - ")}`
      );
    }
    if (!fitsWithinSpendCap) {
      throw new Error(
        `EXP-09-LIVE blocked by pre-dispatch cost projector: total conservative projected max cost ` +
          `RM${totalProjectedMaxCostMyr.toFixed(4)} exceeds authorized RM${config.maxEstimatedSpendMyr.toFixed(2)} cap. ` +
          `Reduce request count or do not run; cost guard will NOT be weakened.`
      );
    }
  }

  const runLock = config.mode === "live" ? new ExclusiveRunLock(config.liveLockPath) : null;
  if (runLock) {
    runLock.acquire("exp09-live");
  }

  const runId = `${config.mode}-${new Date().toISOString()}`;
  const exp09Ledger =
    config.mode === "live" ? new PersistentUsageLedger(config.exp09UsageLedgerPath) : null;
  const priorExp09Totals = exp09Ledger?.getTotals() ?? null;

  const budget = new RequestBudgetGuard(
    config.maxLiveRequests,
    config.maxImageBytes,
    config.maxImagePixels,
    {
      priorAttemptedRequests: priorExp09Totals?.budgetedRequestsAttempted ?? 0,
      priorEstimatedSpendMyr: priorExp09Totals?.totalEstimatedCostMyr ?? 0,
      priorPotentialChargeableReserveMyr: priorExp09Totals?.totalPotentialChargeableReserveMyr ?? 0,
      maxEstimatedSpendMyr: config.maxEstimatedSpendMyr,
    }
  );

  const cacheDir = path.join(
    EXP09_OUT_DIR,
    config.mode === "live" ? "cache-live" : "cache-mock"
  );
  const cache = new LocalExtractionCacheV2(cacheDir);
  const responseJsonSchema = buildResponseJsonSchemaV2();

  const regionMetaMap = new Map<string, Exp07MockJobMeta>();
  for (const j of jobs) {
    regionMetaMap.set(j.ref.regionId, {
      visualKind: j.ref.visualKind,
      nearbyCaption: j.ref.title,
    });
  }

  const provider: VisualExtractionProvider =
    injectedProvider ??
    (config.mode === "live"
      ? new GeminiExtractionProvider(config.apiKey!)
      : new Exp07MockProvider("none", regionMetaMap));

  let modelVerification: ModelVerificationInfo | null = null;
  const results: Exp09AttemptResult[] = [];
  const seenRegionIds = new Set<string>();

  try {
    if (config.mode === "live" && config.verifyModelList && provider.verifyModel) {
      const v0 = performance.now();
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(new Error("models.list timeout")), 15_000);
      try {
        modelVerification = await provider.verifyModel(config.modelId, ctrl.signal);
        budget.logNetworkOperation({
          timestamp: new Date().toISOString(),
          operation: "models.list",
          modelId: config.modelId,
          outcome: modelVerification.found ? "model-verified" : "model-not-found",
          durationMs: modelVerification.durationMs,
          countedTowardInferenceBudget: false,
        });
        if (!modelVerification.found) {
          throw new Error(
            `Requested model "${config.modelId}" not found in models.list() (listed ${modelVerification.totalListedModels}). Refusing silent substitution.`
          );
        }
      } catch (err) {
        budget.logNetworkOperation({
          timestamp: new Date().toISOString(),
          operation: "models.list",
          modelId: config.modelId,
          outcome: "error",
          durationMs: Number((performance.now() - v0).toFixed(2)),
          countedTowardInferenceBudget: false,
        });
        throw new Error(sanitizeSecrets(err instanceof Error ? err.message : String(err), config.apiKey));
      } finally {
        clearTimeout(t);
      }
    }

    // Strict sequential execution across the 6 authorized cases
    for (const job of jobs) {
      const startMs = performance.now();
      const imgBuf = fs.readFileSync(job.imagePath);
      const cacheKey = cache.computeKey({
        providerName: provider.providerName,
        imageSha256: job.imageSha256,
        contextSha256: sha256Hex(""),
        modelId: config.modelId,
        promptVersion: EXP07_PROMPT_VERSION,
        responseSchemaVersion: EXP07_RESPONSE_SCHEMA_VERSION,
        modelConfig: {
          thinkingLevel: config.thinkingLevel,
          mediaResolution: config.mediaResolution,
          temperature: config.temperature,
          maxOutputTokens: config.maxOutputTokens,
        },
      });

      const baseProv: Exp09AttemptResult["provenance"] = {
        experimentId: EXP09_EXPERIMENT_ID,
        documentFilename: job.documentFilename,
        documentSha256: job.documentSha256,
        sourceFormat: job.ref.sourceFormat,
        physicalPageNumber: job.ref.physicalPageNumber,
        sourceLocation: job.ref.sourceLocation,
        coordinateGranularity: job.ref.coordinateGranularity,
        normalizedBbox: job.normalizedBbox,
        regionId: job.ref.regionId,
        relationshipId: job.ref.relationshipId ?? null,
        sourcePartPath: job.ref.sourcePartPath ?? null,
        imageRelativePath: job.imageRelativePath,
        imageMimeType: job.imageMimeType,
        imageSha256: job.imageSha256,
        approach: job.ref.approach,
        provider: provider.providerName,
        requestedModel: config.modelId,
        returnedModelVersion: null as string | null,
        promptVersion: EXP07_PROMPT_VERSION,
        responseSchemaVersion: EXP07_RESPONSE_SCHEMA_VERSION,
        extractedAt: new Date().toISOString(),
        cacheHit: false,
        isMockDerived: config.mode !== "live",
        nativeContentPreservedSeparately: true as const,
      };

      const recordExp09Ledger = (res: Exp09AttemptResult, attemptId?: string) => {
        if (!exp09Ledger) return;
        exp09Ledger.append({
          attemptId,
          timestamp: new Date().toISOString(),
          runId,
          mode: config.mode === "live" ? "live" : "mock",
          caseId: res.caseId,
          regionId: res.regionId,
          approach: res.approach,
          modelId: config.modelId,
          returnedModelVersion: res.provenance.returnedModelVersion,
          outcome: res.outcome,
          validationPassed: res.validationPassed,
          cacheHit: res.provenance.cacheHit,
          countedTowardBudget: res.usage.countedTowardRequestBudget,
          durationMs: res.usage.durationMs,
          inputTokenCount: res.usage.inputTokenCount,
          cachedInputTokenCount: res.usage.cachedInputTokenCount,
          outputTokenCount: res.usage.outputTokenCount,
          thinkingTokenCount: res.usage.thinkingTokenCount,
          totalTokenCount: res.usage.totalTokenCount,
          projectedMaxCostMyr: res.usage.projectedMaxCostMyr,
          estimatedCostUsd: res.usage.estimatedCostUsd,
          estimatedCostMyr: res.usage.estimatedCostMyr,
          potentialChargeableCostMyr: res.usage.potentialChargeableCostMyr,
          costStatus: res.usage.costStatus,
          usdToMyrRate: res.usage.usdToMyrRate,
        });
      };

      // Check isolated v2 cache
      const cached = cache.get(cacheKey, config.bypassCache, provider.providerName);
      if (cached) {
        const val = validateVisualResponseStrict(
          JSON.stringify(cached.payload),
          job.ref.regionId,
          seenRegionIds,
          "STOP",
          EXP07_RESPONSE_SCHEMA_VERSION
        );
        if (val.ok && val.payload) {
          seenRegionIds.add(val.payload.regionId);
          const cacheRes: Exp09AttemptResult = {
            caseId: job.ref.caseId,
            category: job.ref.category,
            regionId: job.ref.regionId,
            sourceFormat: job.ref.sourceFormat,
            approach: job.ref.approach,
            outcome: "success",
            validationPassed: true,
            validationErrors: [],
            warnings: ["Served from isolated EXP-09 v2 cache; zero new inference executed."],
            errorMessage: null,
            provenance: {
              ...baseProv,
              returnedModelVersion: cached.returnedModelVersion,
              cacheHit: true,
            },
            usage: {
              durationMs: Number((performance.now() - startMs).toFixed(2)),
              imageWidthPx: job.imageWidthPx,
              imageHeightPx: job.imageHeightPx,
              imageEncodedBytes: job.imageEncodedBytes,
              inputTokenCount: null,
              cachedInputTokenCount: null,
              outputTokenCount: null,
              thinkingTokenCount: null,
              totalTokenCount: null,
              promptTokensDetails: null,
              candidatesTokensDetails: null,
              projectedMaxCostUsd: job.projectedMaxCostUsd,
              projectedMaxCostMyr: job.projectedMaxCostMyr,
              estimatedCostUsd: 0,
              estimatedCostMyr: 0,
              potentialChargeableCostMyr: 0,
              costStatus: "zero-no-network-call",
              usdToMyrRate: config.usdToMyrRate,
              finishReason: "CACHE_HIT",
              usageSource: "cache-hit-no-inference",
              countedTowardRequestBudget: false,
            },
            extractedPayload: val.payload,
            evaluation: evaluateExp09Payload(val.payload, job.ref),
          };
          recordExp09Ledger(cacheRes);
          results.push(cacheRes);
          continue;
        }
      }

      // Pre-dispatch conservative cost & budget check
      const preflight = budget.checkPreflight({
        byteLength: job.imageEncodedBytes,
        widthPx: job.imageWidthPx,
        heightPx: job.imageHeightPx,
        projectedMaxRequestCostMyr: config.mode === "live" ? job.projectedMaxCostMyr : 0,
      });
      if (!preflight.ok) {
        const outcome: Exp09AttemptResult["outcome"] =
          preflight.code === "spend-cap"
            ? "spend-cap-stopped"
            : preflight.code === "budget-exhausted"
              ? "budget-exhausted"
              : preflight.code === "quota-stopped"
                ? "quota-stopped"
                : "preflight-rejected";
        results.push({
          caseId: job.ref.caseId,
          category: job.ref.category,
          regionId: job.ref.regionId,
          sourceFormat: job.ref.sourceFormat,
          approach: job.ref.approach,
          outcome,
          validationPassed: false,
          validationErrors: [],
          warnings: [],
          errorMessage: preflight.reason ?? "Preflight blocked.",
          provenance: baseProv,
          usage: {
            durationMs: Number((performance.now() - startMs).toFixed(2)),
            imageWidthPx: job.imageWidthPx,
            imageHeightPx: job.imageHeightPx,
            imageEncodedBytes: job.imageEncodedBytes,
            inputTokenCount: null,
            cachedInputTokenCount: null,
            outputTokenCount: null,
            thinkingTokenCount: null,
            totalTokenCount: null,
            promptTokensDetails: null,
            candidatesTokensDetails: null,
            projectedMaxCostUsd: job.projectedMaxCostUsd,
            projectedMaxCostMyr: job.projectedMaxCostMyr,
            estimatedCostUsd: 0,
            estimatedCostMyr: 0,
            potentialChargeableCostMyr: 0,
            costStatus: "zero-no-network-call",
            usdToMyrRate: config.usdToMyrRate,
            finishReason: null,
            usageSource: "preflight-or-error-no-usage",
            countedTowardRequestBudget: false,
          },
          extractedPayload: null,
          evaluation: evaluateExp09Payload(null, job.ref),
        });
        continue;
      }

      const attemptId = `exp09-${crypto.randomUUID()}`;
      const projectedMyr = config.mode === "live" ? job.projectedMaxCostMyr : 0;
      budget.beginAttempt(projectedMyr);

      // Persist pre-dispatch conservative chargeable reserve BEFORE network I/O
      if (config.mode === "live" && exp09Ledger) {
        exp09Ledger.append({
          attemptId,
          timestamp: new Date().toISOString(),
          runId,
          mode: "live",
          caseId: job.ref.caseId,
          regionId: job.ref.regionId,
          approach: job.ref.approach,
          modelId: config.modelId,
          returnedModelVersion: null,
          outcome: "dispatched-interrupted-unknown-usage",
          validationPassed: false,
          cacheHit: false,
          countedTowardBudget: true,
          durationMs: 0,
          inputTokenCount: null,
          cachedInputTokenCount: null,
          outputTokenCount: null,
          thinkingTokenCount: null,
          totalTokenCount: null,
          projectedMaxCostMyr: projectedMyr,
          estimatedCostUsd: null,
          estimatedCostMyr: null,
          potentialChargeableCostMyr: projectedMyr,
          costStatus: "potentially-chargeable-unknown-usage",
          usdToMyrRate: config.usdToMyrRate,
        });
      }

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`Request timed out after ${config.requestTimeoutMs}ms`));
      }, config.requestTimeoutMs);

      try {
        const rawResp = await provider.extract({
          caseId: job.ref.caseId,
          regionId: job.ref.regionId,
          approach: job.ref.approach,
          modelId: config.modelId,
          systemInstruction: EXP07_SYSTEM_INSTRUCTION_V2,
          userPrompt: job.userPrompt,
          imageBase64: imgBuf.toString("base64"),
          imageMimeType: job.imageMimeType,
          responseJsonSchema,
          thinkingLevel: config.thinkingLevel,
          mediaResolution: config.mediaResolution,
          temperature: config.temperature,
          maxOutputTokens: config.maxOutputTokens,
          deadlineMs: config.requestTimeoutMs,
          abortSignal: controller.signal,
        });

        const durationMs = Number((performance.now() - startMs).toFixed(2));
        const val = validateVisualResponseStrict(
          rawResp.rawText,
          job.ref.regionId,
          seenRegionIds,
          rawResp.finishReason,
          EXP07_RESPONSE_SCHEMA_VERSION
        );

        const costEst =
          config.mode === "live" && config.modelPricing
            ? estimateRequestCost({
                inputTokenCount: rawResp.inputTokenCount,
                cachedInputTokenCount: rawResp.cachedInputTokenCount ?? null,
                outputTokenCount: rawResp.outputTokenCount,
                thinkingTokenCount: rawResp.thinkingTokenCount,
                pricing: config.modelPricing,
                usdToMyrRate: config.usdToMyrRate,
              })
            : { estimatedCostUsd: null, estimatedCostMyr: null, usdToMyrRate: config.usdToMyrRate, basis: "mock" };

        const isMeasured = config.mode === "live" && costEst.estimatedCostMyr !== null;
        const costStatus: CostAccountingStatus =
          config.mode !== "live"
            ? "zero-no-network-call"
            : isMeasured
              ? "measured-from-usage"
              : "potentially-chargeable-unknown-usage";
        const reserveMyr =
          costStatus === "potentially-chargeable-unknown-usage" ? projectedMyr : 0;

        budget.finishAttempt(val.ok, null, costEst.estimatedCostMyr, reserveMyr || null);
        budget.logNetworkOperation({
          timestamp: new Date().toISOString(),
          operation: "models.generateContent",
          modelId: config.modelId,
          outcome: val.ok ? "success" : "validation-failed",
          durationMs,
          countedTowardInferenceBudget: true,
          projectedMaxCostMyr: projectedMyr,
          estimatedCostMyr: costEst.estimatedCostMyr,
          potentialChargeableCostMyr: reserveMyr || null,
        });

        if (val.ok && val.payload) {
          seenRegionIds.add(val.payload.regionId);
          cache.set({
            cacheKey,
            cachedAt: new Date().toISOString(),
            keyInputs: {
              providerName: provider.providerName,
              imageSha256: job.imageSha256,
              contextSha256: sha256Hex(""),
              modelId: config.modelId,
              promptVersion: EXP07_PROMPT_VERSION,
              responseSchemaVersion: EXP07_RESPONSE_SCHEMA_VERSION,
              modelConfig: {
                thinkingLevel: config.thinkingLevel,
                mediaResolution: config.mediaResolution,
                temperature: config.temperature,
                maxOutputTokens: config.maxOutputTokens,
              },
            },
            provider: provider.providerName,
            isLiveVerified: config.mode === "live" && provider.providerName === "@google/genai",
            returnedModelVersion: rawResp.returnedModelVersion,
            payload: val.payload,
          });
        }

        const attemptRes: Exp09AttemptResult = {
          caseId: job.ref.caseId,
          category: job.ref.category,
          regionId: job.ref.regionId,
          sourceFormat: job.ref.sourceFormat,
          approach: job.ref.approach,
          outcome: val.ok ? "success" : "validation-failed",
          validationPassed: val.ok,
          validationErrors: val.errors,
          warnings: [...rawResp.warnings, ...val.warnings],
          errorMessage: val.ok ? null : val.errors.join("; "),
          provenance: {
            ...baseProv,
            returnedModelVersion: rawResp.returnedModelVersion,
          },
          usage: {
            durationMs,
            imageWidthPx: job.imageWidthPx,
            imageHeightPx: job.imageHeightPx,
            imageEncodedBytes: job.imageEncodedBytes,
            inputTokenCount: rawResp.inputTokenCount,
            cachedInputTokenCount: rawResp.cachedInputTokenCount ?? null,
            outputTokenCount: rawResp.outputTokenCount,
            thinkingTokenCount: rawResp.thinkingTokenCount,
            totalTokenCount: rawResp.totalTokenCount,
            promptTokensDetails: rawResp.promptTokensDetails ?? null,
            candidatesTokensDetails: rawResp.candidatesTokensDetails ?? null,
            projectedMaxCostUsd: job.projectedMaxCostUsd,
            projectedMaxCostMyr: job.projectedMaxCostMyr,
            estimatedCostUsd: costEst.estimatedCostUsd,
            estimatedCostMyr: costEst.estimatedCostMyr,
            potentialChargeableCostMyr: reserveMyr || null,
            costStatus,
            usdToMyrRate: config.usdToMyrRate,
            finishReason: rawResp.finishReason,
            usageSource:
              rawResp.usageSource === "live-gemini-api"
                ? "live-gemini-api"
                : "deterministic-mock-not-live",
            countedTowardRequestBudget: true,
          },
          extractedPayload: val.payload,
          evaluation: evaluateExp09Payload(val.payload, job.ref),
        };
        recordExp09Ledger(attemptRes, attemptId);
        results.push(attemptRes);
      } catch (err) {
        const durationMs = Number((performance.now() - startMs).toFixed(2));
        const quotaMsg = isQuotaOrBillingError(err);
        const safeMsg = sanitizeSecrets(err instanceof Error ? err.message : String(err), config.apiKey);
        const isTimeout = controller.signal.aborted;
        const reserveMyr = config.mode === "live" ? projectedMyr : 0;

        budget.finishAttempt(false, quotaMsg, null, reserveMyr || null);
        budget.logNetworkOperation({
          timestamp: new Date().toISOString(),
          operation: "models.generateContent",
          modelId: config.modelId,
          outcome: quotaMsg ? "quota-stopped" : isTimeout ? "timeout" : "provider-error",
          durationMs,
          countedTowardInferenceBudget: true,
          projectedMaxCostMyr: projectedMyr,
          estimatedCostMyr: null,
          potentialChargeableCostMyr: reserveMyr || null,
        });

        const failRes: Exp09AttemptResult = {
          caseId: job.ref.caseId,
          category: job.ref.category,
          regionId: job.ref.regionId,
          sourceFormat: job.ref.sourceFormat,
          approach: job.ref.approach,
          outcome: quotaMsg ? "quota-stopped" : isTimeout ? "timeout" : "provider-error",
          validationPassed: false,
          validationErrors: [],
          warnings:
            config.mode === "live"
              ? ["Call failed without usageMetadata; conservative chargeable reserve recorded (never zero)."]
              : [],
          errorMessage: safeMsg,
          provenance: baseProv,
          usage: {
            durationMs,
            imageWidthPx: job.imageWidthPx,
            imageHeightPx: job.imageHeightPx,
            imageEncodedBytes: job.imageEncodedBytes,
            inputTokenCount: null,
            cachedInputTokenCount: null,
            outputTokenCount: null,
            thinkingTokenCount: null,
            totalTokenCount: null,
            promptTokensDetails: null,
            candidatesTokensDetails: null,
            projectedMaxCostUsd: job.projectedMaxCostUsd,
            projectedMaxCostMyr: job.projectedMaxCostMyr,
            estimatedCostUsd: null,
            estimatedCostMyr: null,
            potentialChargeableCostMyr: reserveMyr || null,
            costStatus:
              config.mode === "live"
                ? "potentially-chargeable-unknown-usage"
                : "zero-no-network-call",
            usdToMyrRate: config.usdToMyrRate,
            finishReason: null,
            usageSource: "preflight-or-error-no-usage",
            countedTowardRequestBudget: true,
          },
          extractedPayload: null,
          evaluation: evaluateExp09Payload(null, job.ref),
        };
        recordExp09Ledger(failRes, attemptId);
        results.push(failRes);
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    runLock?.release();
  }

  const exp09Totals = exp09Ledger?.getTotals() ?? {
    budgetedRequestsAttempted: results.filter((r) => r.usage.countedTowardRequestBudget).length,
    budgetedRequestsSucceeded: results.filter((r) => r.validationPassed).length,
    budgetedRequestsFailed: results.filter((r) => !r.validationPassed).length,
    potentiallyChargeableUnknownUsageCount: 0,
    cacheHits: results.filter((r) => r.provenance.cacheHit).length,
    totalInputTokens: 0,
    totalCachedInputTokens: 0,
    totalOutputTokens: 0,
    totalThinkingTokens: 0,
    totalTokens: 0,
    totalEstimatedCostUsd: 0,
    totalEstimatedCostMyr: 0,
    totalPotentialChargeableReserveMyr: 0,
    totalConservativeCommittedSpendMyr: 0,
  };

  const outFile = path.join(
    EXP09_OUT_DIR,
    config.mode === "live" ? "live-results.json" : "mock-results.json"
  );
  const report = {
    schemaVersion: "exp09-results-v1",
    experimentId: EXP09_EXPERIMENT_ID,
    runId,
    recordedAt: new Date().toISOString(),
    config: getSafeExp09ConfigSnapshot(config),
    modelVerification,
    budgetSummary: budget.getSummary(),
    combinedProgramSpend: buildCombinedProgramSpendSummary(historicalExp06, exp09Totals),
    results,
  };
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

  return {
    outputPath: outFile,
    resultsCount: results.length,
    totalProjectedMaxCostMyr,
    fitsWithinSpendCap,
  };
}

async function main(): Promise<void> {
  const cli = parseCliArgs();
  const config = loadExp09Config({
    mode: cli.mode,
    modelId: cli.modelId,
    maxLiveRequests: cli.maxRequests,
    bypassCache: cli.bypassCache,
    verifyModelList: cli.verifyModelList,
  });
  const res = await runExp09Experiment(config);
  console.log(
    `[EXP-09 ${config.mode}] Completed ${res.resultsCount} cases | projectedMax=RM${res.totalProjectedMaxCostMyr.toFixed(6)} (cap=RM${config.maxEstimatedSpendMyr.toFixed(2)}, fits=${res.fitsWithinSpendCap}) -> ${res.outputPath}`
  );
}

// Only execute CLI when invoked directly (allows importing runExp09Experiment cleanly in tests)
const invokedUrl = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedUrl.endsWith("run-exp09.js") || invokedUrl.endsWith("run-exp09.ts")) {
  main().catch((err) => {
    console.error(`[EXP-09 ERROR] ${sanitizeSecrets(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  });
}
