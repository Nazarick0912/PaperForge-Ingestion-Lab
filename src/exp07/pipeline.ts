import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { MediaResolution, ThinkingLevel } from "@google/genai";
import { extractWithPdfJs } from "../pdfjs-extractor.js";
import type {
  DocumentExtractionResult,
  NormalizedBBox,
  PageExtractionResult,
  ProposedVisualRegion,
  VisualRegionKind,
} from "../schema.js";
import { RequestBudgetGuard } from "../exp06/budget.js";
import { sha256Hex } from "../exp06/cache.js";
import { sanitizeSecrets } from "../exp06/config.js";
import type { VisualExtractionProvider } from "../exp06/provider.js";
import {
  buildResponseJsonSchema,
  PROMPT_VERSION as EXP06_PROMPT_VERSION,
  RESPONSE_SCHEMA_VERSION as EXP06_RESPONSE_SCHEMA_VERSION,
  type ExtractionApproach,
  type ModalityTokenMetric,
} from "../exp06/schema.js";
import { deduplicatePageVisualTextConservatively } from "./dedup.js";
import { Exp07MockProvider, type Exp07MockJobMeta } from "./mock-provider-v2.js";
import {
  buildDefaultTargetInstruction,
  buildExp07UserPrompt,
  getSystemInstructionForVersion,
} from "./prompt-v2.js";
import { RecordedResponseReplayProvider } from "./replay-provider.js";
import {
  buildResponseJsonSchemaV2,
  EXP07_ASSET_MANIFEST_VERSION,
  EXP07_DOCUMENT_SCHEMA_VERSION,
  EXP07_PROMPT_VERSION,
  EXP07_RESPONSE_SCHEMA_VERSION,
  validateVisualResponseStrict,
  type BlockProvenance,
  type HistoricalUsageSummary,
  type IngestionMode,
  type NormalizationDecision,
  type PageRoutingDecision,
  type RoutingStrategyConfig,
  type UnifiedContentBlock,
  type UnifiedDocumentResult,
  type UnifiedExtractionStatus,
  type UnifiedPageResult,
  type UnifiedPageStatus,
  type UnresolvedVisualReasonCode,
  type VisualAssetManifest,
  type VisualAssetRecord,
  type VisualExtractionPayloadV2,
} from "./schema.js";

export interface HybridIngestionOptions {
  mode: IngestionMode;
  outputDir: string;
  routingConfig?: Partial<RoutingStrategyConfig>;
  /** Prompt/schema version. Defaults to v2 for mock-hybrid and v1 for EXP-06 recorded-replay. */
  promptVersion?: "exp07-prompt-v2" | "exp06-prompt-v1";
  responseSchemaVersion?: "exp07-response-v2" | "exp06-response-v1";
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  mediaResolution?: MediaResolution;
  temperature?: number;
  maxOutputTokens?: number;
  maxVisualRequests?: number;
  maxImageBytes?: number;
  maxImagePixels?: number;
  requestTimeoutMs?: number;
  nativeDeadlineMs?: number;
  renderDpi?: number;
  replaySourcePath?: string;
  /** Optional injected provider for automated mock/fault tests (never live network). */
  customMockProvider?: VisualExtractionProvider;
  /** Optional external cancellation signal. */
  abortSignal?: AbortSignal;
  /** Optional pre-extracted PDF.js document + asset root dir (for controlled tests e.g. missing asset). */
  preExtracted?: {
    doc: DocumentExtractionResult;
    assetRootDir: string;
  };
  /** Whether to write unified-source.json & asset-manifest.json to outputDir/<slug>/. */
  writeOutputs?: boolean;
}

export interface HybridIngestionOutput {
  document: UnifiedDocumentResult;
  assetManifest: VisualAssetManifest;
  documentOutputPath: string | null;
  assetManifestOutputPath: string | null;
}

const FULL_PAGE_BBOX: NormalizedBBox = { x0: 0, y0: 0, x1: 1, y1: 1 };

function slugify(filename: string): string {
  return path
    .basename(filename, path.extname(filename))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function validatePdfHeader(filePath: string, maxFileSizeBytes: number): { size: number; sha256: string } {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Input PDF not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Input path is not a regular file: ${filePath}`);
  }
  if (stat.size === 0) {
    throw new Error(`Input PDF is empty (0 bytes): ${filePath}`);
  }
  if (stat.size > maxFileSizeBytes) {
    throw new Error(`Input PDF exceeds size limit (${stat.size} > ${maxFileSizeBytes} bytes): ${filePath}`);
  }
  const buf = fs.readFileSync(filePath);
  const headerSlice = buf.subarray(0, Math.min(buf.length, 1024)).toString("latin1");
  if (!headerSlice.includes("%PDF-")) {
    throw new Error(`Input file does not appear to be a valid PDF (missing %PDF- header): ${filePath}`);
  }
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { size: stat.size, sha256 };
}

function selectNearbyNativeContext(
  page: PageExtractionResult,
  targetBBox: NormalizedBBox
): string | null {
  const nearby = page.nativeTextBlocks
    .filter((tb) => {
      const vDist =
        tb.bbox.y1 < targetBBox.y0
          ? targetBBox.y0 - tb.bbox.y1
          : tb.bbox.y0 > targetBBox.y1
            ? tb.bbox.y0 - targetBBox.y1
            : 0;
      return vDist <= 0.18;
    })
    .map((tb) => tb.text);
  const joined = nearby.join("\n").trim();
  return joined.length > 0 ? joined : null;
}

interface PlannedVisualJob {
  physicalPageNumber: number;
  regionId: string;
  visualKind: VisualRegionKind;
  approach: ExtractionApproach;
  coordinateGranularity: "region-crop" | "full-page";
  normalizedBbox: NormalizedBBox;
  asset: VisualAssetRecord;
  assetAbsolutePath: string;
  nearbyCaption?: string;
  relevantNativeContext: string | null;
}

function buildUnusableDocument(params: {
  filename: string;
  fileSizeBytes: number;
  fileHashSha256: string;
  mode: IngestionMode;
  routingConfig: RoutingStrategyConfig;
  reason: string;
  durationMs: number;
}): HybridIngestionOutput {
  const documentId = `doc-${params.fileHashSha256.slice(0, 12) || "invalid"}`;
  const generatedAt = new Date().toISOString();
  const doc: UnifiedDocumentResult = {
    schemaVersion: EXP07_DOCUMENT_SCHEMA_VERSION,
    documentId,
    originalFilename: params.filename,
    fileHashSha256: params.fileHashSha256,
    fileSizeBytes: params.fileSizeBytes,
    documentFormat: "application/pdf",
    physicalPageCount: 0,
    executionMode: params.mode,
    containsMockDerivedContent: false,
    containsRecordedReplayContent: false,
    extractionStatus: "unusable",
    statusReasons: [params.reason],
    routingConfig: params.routingConfig,
    providerConfigSummary: {
      providerName: params.mode,
      modelId: null,
      promptVersion: null,
      responseSchemaVersion: null,
      replaySourcePath: null,
    },
    generatedAt,
    pages: [],
    orderedBlocks: [],
    visualAssets: [],
    normalizationDecisions: [],
    warnings: [params.reason],
    metrics: {
      totalDurationMs: Number(params.durationMs.toFixed(2)),
      nativeExtractionDurationMs: Number(params.durationMs.toFixed(2)),
      providerExecutionDurationMs: 0,
      physicalPageCount: 0,
      nativeBlockCount: 0,
      visualCandidateCount: 0,
      decorativeSuppressedCount: 0,
      visualJobsAttempted: 0,
      resolvedVisualCount: 0,
      unresolvedVisualCount: 0,
      mockResultCount: 0,
      replayResultCount: 0,
      providerFailureCount: 0,
      validationFailureCount: 0,
      missingAssetCount: 0,
      associatedAssetCount: 0,
      deduplicatedTextLineCount: 0,
      retainedVisualTextLineCount: 0,
      newExternalApiCallsMade: 0,
      currentRunApiCostMyr: 0,
      historicalReplayedUsage: null,
      capturedModalityBreakdowns: [],
    },
  };
  const assetManifest: VisualAssetManifest = {
    schemaVersion: EXP07_ASSET_MANIFEST_VERSION,
    documentId,
    originalFilename: params.filename,
    fileHashSha256: params.fileHashSha256,
    generatedAt,
    assetRootDir: "",
    assetCount: 0,
    missingAssetCount: 0,
    assets: [],
  };
  return {
    document: doc,
    assetManifest,
    documentOutputPath: null,
    assetManifestOutputPath: null,
  };
}

/**
 * Single EXP-07 hybrid PDF ingestion entry point.
 * Combines EXP-05 local native extraction/region preparation with bounded visual extraction
 * (native-only, deterministic mock-hybrid, or verified EXP-06 recorded-response replay).
 * Strictly makes ZERO external network calls.
 */
export async function ingestPdfHybrid(
  filePath: string,
  options: HybridIngestionOptions
): Promise<HybridIngestionOutput> {
  const startTotal = performance.now();
  const mode = options.mode;
  const maxFileSizeBytes = 50 * 1024 * 1024;
  const routingConfig: RoutingStrategyConfig = {
    defaultLocalizedApproach: options.routingConfig?.defaultLocalizedApproach ?? "B-crop-only",
    densePageRegionThreshold: options.routingConfig?.densePageRegionThreshold ?? null,
    includeUncertainRegions: options.routingConfig?.includeUncertainRegions ?? true,
    enableContextForUncaptionedOnly: options.routingConfig?.enableContextForUncaptionedOnly ?? false,
  };

  const modelId = options.modelId ?? "gemini-4-hydrogen";
  const thinkingLevel = options.thinkingLevel ?? ThinkingLevel.LOW;
  const mediaResolution = options.mediaResolution ?? MediaResolution.MEDIA_RESOLUTION_HIGH;
  const temperature = options.temperature ?? 0;
  const maxOutputTokens = options.maxOutputTokens ?? 2048;

  // Version selection: v2 by default for new mock-hybrid runs; v1 by default when explicitly replaying EXP-06 live results.
  const promptVersion: "exp07-prompt-v2" | "exp06-prompt-v1" =
    options.promptVersion ??
    (mode === "recorded-replay" ? EXP06_PROMPT_VERSION : EXP07_PROMPT_VERSION);
  const responseSchemaVersion: "exp07-response-v2" | "exp06-response-v1" =
    options.responseSchemaVersion ??
    (promptVersion === EXP06_PROMPT_VERSION
      ? EXP06_RESPONSE_SCHEMA_VERSION
      : EXP07_RESPONSE_SCHEMA_VERSION);

  const absPdfPath = path.resolve(filePath);
  const filename = path.basename(absPdfPath);
  const docSlug = slugify(filename);
  const writeOutputs = options.writeOutputs ?? true;
  const modeOutDir = path.join(path.resolve(options.outputDir), `${docSlug}-${mode}`);
  const pdfjsAssetRoot = options.preExtracted
    ? path.resolve(options.preExtracted.assetRootDir)
    : path.join(modeOutDir, "pdfjs-assets");

  // 1. Validate input file before extraction (unless preExtracted supplied for controlled unit test)
  let fileSizeBytes = 0;
  let fileHashSha256 = "";
  if (!options.preExtracted) {
    try {
      const checked = validatePdfHeader(absPdfPath, maxFileSizeBytes);
      fileSizeBytes = checked.size;
      fileHashSha256 = checked.sha256;
    } catch (err) {
      return buildUnusableDocument({
        filename,
        fileSizeBytes: fs.existsSync(absPdfPath) ? fs.statSync(absPdfPath).size : 0,
        fileHashSha256: "",
        mode,
        routingConfig,
        reason: `Input validation failed: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: performance.now() - startTotal,
      });
    }
  }

  // Check pre-extraction cancellation
  if (options.abortSignal?.aborted) {
    return buildUnusableDocument({
      filename,
      fileSizeBytes,
      fileHashSha256,
      mode,
      routingConfig,
      reason: "Ingestion cancelled via AbortSignal before native PDF extraction began.",
      durationMs: performance.now() - startTotal,
    });
  }

  // 2. Native PDF extraction via EXP-05 pdfjs-dist + @napi-rs/canvas
  let nativeDoc: DocumentExtractionResult;
  const nativeStart = performance.now();
  if (options.preExtracted) {
    nativeDoc = options.preExtracted.doc;
    fileSizeBytes = nativeDoc.fileSizeBytes;
    fileHashSha256 = nativeDoc.fileHashSha256;
  } else {
    try {
      fs.mkdirSync(pdfjsAssetRoot, { recursive: true });
      nativeDoc = await extractWithPdfJs(absPdfPath, {
        outputDir: pdfjsAssetRoot,
        renderDpi: options.renderDpi ?? 150,
        maxRenderPixels: options.maxImagePixels ?? 16_000_000,
        maxFileSizeBytes,
        deadlineMs: options.nativeDeadlineMs ?? 120_000,
        writeImages: true,
        abortSignal: options.abortSignal,
      });
    } catch (err) {
      return buildUnusableDocument({
        filename,
        fileSizeBytes,
        fileHashSha256,
        mode,
        routingConfig,
        reason: `Native PDF extraction failed (unreadable/corrupted/encrypted PDF): ${err instanceof Error ? err.message : String(err)}`,
        durationMs: performance.now() - startTotal,
      });
    }
  }
  const nativeDurationMs = Number(
    (options.preExtracted ? nativeDoc.processingDurationMs : performance.now() - nativeStart).toFixed(2)
  );

  const documentId = `doc-${nativeDoc.fileHashSha256.slice(0, 12)}`;
  const docWarnings: string[] = [...nativeDoc.extractionWarnings];
  const allAssets: VisualAssetRecord[] = [];
  const allNormalizationDecisions: NormalizationDecision[] = [];

  // Initialize provider for selected mode (strictly zero network calls)
  let replayProvider: RecordedResponseReplayProvider | null = null;
  const replaySourcePath =
    mode === "recorded-replay"
      ? path.resolve(options.replaySourcePath ?? "outputs/exp06/live-results.json")
      : null;

  if (mode === "recorded-replay") {
    replayProvider = new RecordedResponseReplayProvider(replaySourcePath!);
  }

  const regionMetaMap = new Map<string, Exp07MockJobMeta>();
  const mockProvider: VisualExtractionProvider | null =
    mode === "mock-hybrid"
      ? (options.customMockProvider ?? new Exp07MockProvider("none", regionMetaMap))
      : null;

  const budget = new RequestBudgetGuard(
    options.maxVisualRequests ?? 30,
    options.maxImageBytes ?? 4 * 1024 * 1024,
    options.maxImagePixels ?? 16_000_000,
    { maxEstimatedSpendMyr: 5.0 }
  );

  const seenRegionIds = new Set<string>();
  const systemInstruction = getSystemInstructionForVersion(promptVersion);
  const responseJsonSchema =
    responseSchemaVersion === EXP07_RESPONSE_SCHEMA_VERSION
      ? buildResponseJsonSchemaV2()
      : buildResponseJsonSchema();

  const pageResults: UnifiedPageResult[] = [];
  let providerDurationMs = 0;
  let totalVisualCandidates = 0;
  let totalDecorativeSuppressed = 0;
  let visualJobsAttempted = 0;
  let totalResolvedVisuals = 0;
  let totalUnresolvedVisuals = 0;
  let totalMockResults = 0;
  let totalReplayResults = 0;
  let providerFailureCount = 0;
  let validationFailureCount = 0;
  let missingAssetCount = 0;
  let deduplicatedTextLineCount = 0;
  let retainedVisualTextLineCount = 0;

  const historicalUsage: HistoricalUsageSummary = {
    replayedEntryCount: 0,
    historicalInputTokens: 0,
    historicalOutputTokens: 0,
    historicalThinkingTokens: 0,
    historicalTotalTokens: 0,
    historicalEstimatedCostUsd: 0,
    historicalEstimatedCostMyr: 0,
    modalityBreakdownsAvailable: 0,
    modalityDetailsNote:
      "Recorded EXP-06 live runs predated promptTokensDetails capture; modality counts are reported as null rather than invented.",
  };
  const capturedModalityBreakdowns: Array<{
    regionId: string;
    promptTokensDetails: ModalityTokenMetric[] | null;
    candidatesTokensDetails: ModalityTokenMetric[] | null;
  }> = [];

  // 3. Process every page in strict physical page order (1..N)
  for (const page of nativeDoc.pages) {
    const pageNum = page.pageNumber;
    const pageTag = `p${String(pageNum).padStart(2, "0")}`;
    const pageWarnings: string[] = [];
    const pageLimitations: string[] = [...page.limitations];
    const pageNormDecisions: NormalizationDecision[] = [];
    const pageAssetIds: string[] = [];

    const decorativeRegions = page.proposedVisualRegions.filter((r) => r.isDecorative || !r.includedForVision);
    totalDecorativeSuppressed += decorativeRegions.length;

    const includedRegions = page.proposedVisualRegions.filter((r) => {
      if (!r.includedForVision || r.isDecorative || r.kind === "full-page") return false;
      if (r.kind === "uncertain" && !routingConfig.includeUncertainRegions) return false;
      return true;
    });

    // Determine configurable routing decision
    const routingReasons = [...page.routingReasons];
    const provisionalAssumptions: string[] = [];
    let effectiveRouting: PageRoutingDecision["routing"] = page.pageRouting;
    let strategyApplied = "exp05-native-routing";

    if (
      page.pageRouting === "native-plus-regions" &&
      routingConfig.densePageRegionThreshold !== null &&
      includedRegions.length >= routingConfig.densePageRegionThreshold
    ) {
      effectiveRouting = "native-plus-full-page";
      strategyApplied = `provisional-dense-page-threshold(>=${routingConfig.densePageRegionThreshold})`;
      routingReasons.push(
        `Escalated page ${pageNum} from ${includedRegions.length} regions to native-plus-full-page because densePageRegionThreshold=${routingConfig.densePageRegionThreshold}.`
      );
      provisionalAssumptions.push(
        `Provisional dense-page threshold triggered (${includedRegions.length} >= ${routingConfig.densePageRegionThreshold} regions). Multi-region full-page extraction fidelity is NOT YET VALIDATED.`
      );
      pageWarnings.push(provisionalAssumptions[0]!);
    } else if (page.pageRouting === "native-plus-regions") {
      strategyApplied = `targeted-localized(${routingConfig.defaultLocalizedApproach})`;
    } else if (page.pageRouting === "full-page-vision" || page.pageRouting === "native-plus-full-page") {
      strategyApplied = "full-page-vision(A-full-page)";
    }

    const routingDecision: PageRoutingDecision = {
      routing: effectiveRouting,
      basePdfJsRouting: page.pageRouting,
      strategyApplied,
      reasons: routingReasons,
      provisionalAssumptions,
    };

    // Prepare visual jobs & register visual assets
    const plannedJobs: PlannedVisualJob[] = [];

    const registerAsset = (params: {
      regionId: string;
      visualKind: VisualRegionKind;
      assetKind: VisualAssetRecord["assetKind"];
      relPath: string | undefined;
      width: number;
      height: number;
      dpi: number | null;
      nativeSourceDpi: number | null;
      upscaledFromNative: boolean | null;
      bbox: NormalizedBBox;
      originalBbox?: NormalizedBBox;
      expansionNotes?: string[];
    }): { asset: VisualAssetRecord; absPath: string } => {
      const absPath = params.relPath ? path.join(pdfjsAssetRoot, params.relPath) : "";
      const exists = Boolean(absPath && fs.existsSync(absPath));
      const buf = exists ? fs.readFileSync(absPath) : Buffer.alloc(0);
      const assetId = `asset-${pageTag}-${String(pageAssetIds.length + 1).padStart(2, "0")}-${params.assetKind}`;
      const asset: VisualAssetRecord = {
        assetId,
        documentId,
        documentSha256: nativeDoc.fileHashSha256,
        physicalPageNumber: pageNum,
        sourceLocation: { format: "pdf", physicalPageNumber: pageNum },
        regionId: params.regionId,
        visualKind: params.visualKind,
        assetKind: params.assetKind,
        relativePath: params.relPath ?? "",
        mimeType: "image/png",
        imageSha256: exists ? sha256Hex(buf) : null,
        pixelWidth: params.width,
        pixelHeight: params.height,
        encodedBytes: buf.length,
        dpi: params.dpi,
        nativeSourceDpi: params.nativeSourceDpi,
        upscaledFromNative: params.upscaledFromNative,
        normalizedBbox: params.bbox,
        originalBbox: params.originalBbox,
        expansionNotes: params.expansionNotes,
        filePresent: exists,
      };
      allAssets.push(asset);
      pageAssetIds.push(assetId);
      return { asset, absPath };
    };

    if (effectiveRouting === "full-page-vision" || effectiveRouting === "native-plus-full-page") {
      const fullRegionId = `${docSlug}-${pageTag}-fullpage`;
      const useFallback = Boolean(page.artifacts.fullPageFallbackPath);
      const relPath = useFallback
        ? page.artifacts.fullPageFallbackPath
        : page.artifacts.referenceImagePath;
      const w = useFallback
        ? (page.artifacts.fullPageFallbackWidth ?? page.artifacts.referenceImageWidth ?? 0)
        : (page.artifacts.referenceImageWidth ?? 0);
      const h = useFallback
        ? (page.artifacts.fullPageFallbackHeight ?? page.artifacts.referenceImageHeight ?? 0)
        : (page.artifacts.referenceImageHeight ?? 0);
      const dpi = useFallback
        ? (page.artifacts.fullPageFallbackDpi ?? nativeDoc.renderDpi)
        : nativeDoc.renderDpi;
      const nativeDpi = page.artifacts.fullPageNativeSourceDpi ?? null;

      const { asset, absPath } = registerAsset({
        regionId: fullRegionId,
        visualKind: "full-page",
        assetKind: useFallback ? "full-page-fallback" : "full-page-render",
        relPath,
        width: w,
        height: h,
        dpi,
        nativeSourceDpi: nativeDpi,
        upscaledFromNative: nativeDpi !== null ? dpi > nativeDpi * 1.1 : null,
        bbox: FULL_PAGE_BBOX,
      });

      regionMetaMap.set(fullRegionId, { visualKind: "full-page" });
      plannedJobs.push({
        physicalPageNumber: pageNum,
        regionId: fullRegionId,
        visualKind: "full-page",
        approach: "A-full-page",
        coordinateGranularity: "full-page",
        normalizedBbox: FULL_PAGE_BBOX,
        asset,
        assetAbsolutePath: absPath,
        relevantNativeContext: null,
      });
    } else if (effectiveRouting === "native-plus-regions") {
      for (const region of includedRegions) {
        let approach = routingConfig.defaultLocalizedApproach;
        if (
          approach === "B-crop-only" &&
          routingConfig.enableContextForUncaptionedOnly &&
          !region.nearbyCaption
        ) {
          approach = "C-crop-plus-context";
          routingReasons.push(
            `Enabled optional native context for uncaptioned region "${region.id}".`
          );
        }

        const isFullPageApproach = approach === "A-full-page";
        const relPath = isFullPageApproach
          ? page.artifacts.referenceImagePath
          : region.crop?.relativePath;
        const w = isFullPageApproach
          ? (page.artifacts.referenceImageWidth ?? 0)
          : (region.crop?.pixelWidth ?? 0);
        const h = isFullPageApproach
          ? (page.artifacts.referenceImageHeight ?? 0)
          : (region.crop?.pixelHeight ?? 0);
        const dpi = isFullPageApproach
          ? nativeDoc.renderDpi
          : (region.crop?.dpi ?? nativeDoc.renderDpi);

        const { asset, absPath } = registerAsset({
          regionId: region.id,
          visualKind: region.kind,
          assetKind: isFullPageApproach ? "full-page-render" : "region-crop",
          relPath,
          width: w,
          height: h,
          dpi,
          nativeSourceDpi: region.crop?.nativeSourceDpi ?? null,
          upscaledFromNative: region.crop?.upscaledFromNative ?? null,
          bbox: region.bbox,
          originalBbox: region.originalBbox,
          expansionNotes: region.expansionNotes,
        });

        regionMetaMap.set(region.id, {
          visualKind: region.kind,
          nearbyCaption: region.nearbyCaption,
        });

        plannedJobs.push({
          physicalPageNumber: pageNum,
          regionId: region.id,
          visualKind: region.kind,
          approach,
          coordinateGranularity: isFullPageApproach ? "full-page" : "region-crop",
          normalizedBbox: region.bbox,
          asset,
          assetAbsolutePath: absPath,
          nearbyCaption: region.nearbyCaption,
          relevantNativeContext:
            approach === "C-crop-plus-context"
              ? selectNearbyNativeContext(page, region.bbox)
              : null,
        });
      }
    }

    totalVisualCandidates += plannedJobs.length;

    // Collect sortable items (block + sort key y0/x0/priority) for ordered page blocks
    interface SortableBlock {
      y0: number;
      x0: number;
      priority: number;
      block: UnifiedContentBlock;
    }
    const sortableBlocks: SortableBlock[] = [];

    // 3a. Always emit authoritative native text blocks first (NEVER replaced or modified by AI)
    const pdfLoc = { format: "pdf" as const, physicalPageNumber: pageNum };
    for (const nb of page.nativeTextBlocks) {
      const prov: BlockProvenance = {
        documentId,
        documentFilename: nativeDoc.filename,
        documentSha256: nativeDoc.fileHashSha256,
        physicalPageNumber: pageNum,
        sourceLocation: pdfLoc,
        normalizedBbox: nb.bbox,
        coordinateGranularity: "text-block",
        regionId: null,
        assetId: null,
        imageSha256: null,
        origin: "native-pdf-text",
        provider: nativeDoc.parserName,
        extractionMode: mode,
        modelId: null,
        returnedModelVersion: null,
        promptVersion: null,
        responseSchemaVersion: null,
        replayedFromRecordedAt: null,
        isMockDerived: false,
        isNewLiveInference: false,
      };
      sortableBlocks.push({
        y0: nb.bbox.y0,
        x0: nb.bbox.x0,
        priority: 0,
        block: {
          blockId: `${documentId}-${nb.id}`,
          orderIndex: 0,
          physicalPageNumber: pageNum,
          sourceLocation: pdfLoc,
          blockType: "native-text",
          text: nb.text,
          fontSizePt: nb.fontSizePt,
          fontName: nb.fontName,
          provenance: prov,
        },
      });
    }

    // Helper to append an unresolved visual block cleanly
    let pageResolvedVisuals = 0;
    let pageUnresolvedVisuals = 0;
    let pageMockVisuals = 0;
    let pageReplayedVisuals = 0;

    const pushUnresolved = (
      job: PlannedVisualJob,
      state: UnresolvedVisualReasonCode,
      reason: string,
      errorDetail: string | null
    ) => {
      pageUnresolvedVisuals += 1;
      totalUnresolvedVisuals += 1;
      const prov: BlockProvenance = {
        documentId,
        documentFilename: nativeDoc.filename,
        documentSha256: nativeDoc.fileHashSha256,
        physicalPageNumber: pageNum,
        sourceLocation: pdfLoc,
        normalizedBbox:
          job.coordinateGranularity === "full-page" ? FULL_PAGE_BBOX : job.normalizedBbox,
        coordinateGranularity: job.coordinateGranularity,
        regionId: job.regionId,
        assetId: job.asset.assetId,
        imageSha256: job.asset.imageSha256,
        origin: "unresolved-visual-asset",
        provider:
          mode === "native-only"
            ? "none"
            : mode === "recorded-replay"
              ? "recorded-exp06-live-replay"
              : (mockProvider?.providerName ?? "deterministic-mock-v2"),
        extractionMode: mode,
        modelId: mode === "native-only" ? null : modelId,
        returnedModelVersion: null,
        promptVersion: mode === "native-only" ? null : promptVersion,
        responseSchemaVersion: mode === "native-only" ? null : responseSchemaVersion,
        replayedFromRecordedAt: null,
        isMockDerived: false,
        isNewLiveInference: false,
      };
      sortableBlocks.push({
        y0: prov.normalizedBbox?.y0 ?? 0,
        x0: prov.normalizedBbox?.x0 ?? 0,
        priority: 2,
        block: {
          blockId: `${documentId}-${job.regionId}-unresolved`,
          orderIndex: 0,
          physicalPageNumber: pageNum,
          sourceLocation: pdfLoc,
          blockType: "unresolved-visual",
          visualKind: job.visualKind,
          resolutionState: state,
          reason,
          errorDetail,
          nearbyCaption: job.nearbyCaption,
          provenance: prov,
        },
      });
    };

    const emitValidatedVisualBlocks = (
      job: PlannedVisualJob,
      payload: VisualExtractionPayloadV2,
      prov: BlockProvenance
    ) => {
      // Conservative application-side deduplication (scoped strictly to THIS page)
      const dedup = deduplicatePageVisualTextConservatively({
        physicalPageNumber: pageNum,
        regionId: job.regionId,
        payload,
        pageNativeBlocks: page.nativeTextBlocks,
      });
      pageNormDecisions.push(...dedup.decisions);
      allNormalizationDecisions.push(...dedup.decisions);
      deduplicatedTextLineCount += dedup.deduplicatedLines.length;
      retainedVisualTextLineCount += dedup.retainedLines.length;

      let subIdx = 0;
      const baseY = prov.normalizedBbox?.y0 ?? 0;
      const baseX = prov.normalizedBbox?.x0 ?? 0;

      if (dedup.retainedLines.length > 0) {
        subIdx += 1;
        sortableBlocks.push({
          y0: baseY,
          x0: baseX,
          priority: 10 + subIdx,
          block: {
            blockId: `${documentId}-${job.regionId}-vtext-${subIdx}`,
            orderIndex: 0,
            physicalPageNumber: pageNum,
            sourceLocation: pdfLoc,
            blockType: "visually-recovered-text",
            lines: dedup.retainedLines,
            deduplicatedLineCount: dedup.deduplicatedLines.length,
            provenance: prov,
          },
        });
      }

      for (const tbl of payload.tables) {
        subIdx += 1;
        sortableBlocks.push({
          y0: baseY,
          x0: baseX,
          priority: 10 + subIdx,
          block: {
            blockId: `${documentId}-${job.regionId}-table-${subIdx}`,
            orderIndex: 0,
            physicalPageNumber: pageNum,
            sourceLocation: pdfLoc,
            blockType: "table",
            table: tbl,
            provenance: prov,
          },
        });
      }

      for (const expr of payload.mathematicalExpressions) {
        subIdx += 1;
        sortableBlocks.push({
          y0: baseY,
          x0: baseX,
          priority: 10 + subIdx,
          block: {
            blockId: `${documentId}-${job.regionId}-math-${subIdx}`,
            orderIndex: 0,
            physicalPageNumber: pageNum,
            sourceLocation: pdfLoc,
            blockType: "mathematical-expression",
            expression: expr,
            provenance: prov,
          },
        });
      }

      if (payload.chartObservations.length > 0) {
        subIdx += 1;
        sortableBlocks.push({
          y0: baseY,
          x0: baseX,
          priority: 10 + subIdx,
          block: {
            blockId: `${documentId}-${job.regionId}-chart-${subIdx}`,
            orderIndex: 0,
            physicalPageNumber: pageNum,
            sourceLocation: pdfLoc,
            blockType: "chart-observation",
            chartObservations: payload.chartObservations,
            optionalInterpretation: payload.optionalInterpretation,
            unreadableOrUncertain: payload.unreadableOrUncertain,
            extractionLimitations: payload.extractionLimitations,
            provenance: prov,
          },
        });
      }

      const shouldEmitFigureBlock =
        payload.observableComponents.length > 0 ||
        payload.observableRelationships.length > 0 ||
        payload.contentClassification === "diagram" ||
        payload.contentClassification === "flowchart" ||
        payload.contentClassification === "mixed-visual" ||
        payload.contentClassification === "document-scan" ||
        payload.contentClassification === "uncertain" ||
        (payload.tables.length === 0 &&
          payload.mathematicalExpressions.length === 0 &&
          payload.chartObservations.length === 0);

      if (shouldEmitFigureBlock) {
        subIdx += 1;
        sortableBlocks.push({
          y0: baseY,
          x0: baseX,
          priority: 10 + subIdx,
          block: {
            blockId: `${documentId}-${job.regionId}-figure-${subIdx}`,
            orderIndex: 0,
            physicalPageNumber: pageNum,
            sourceLocation: pdfLoc,
            blockType: "figure-description",
            contentClassification: payload.contentClassification,
            observableComponents: payload.observableComponents,
            observableRelationships: payload.observableRelationships,
            optionalInterpretation: payload.optionalInterpretation,
            unreadableOrUncertain: payload.unreadableOrUncertain,
            extractionLimitations: payload.extractionLimitations,
            rawValidatedObservation: payload,
            provenance: prov,
          },
        });
      }
    };

    // 3b. Execute planned visual jobs for this page sequentially
    for (const job of plannedJobs) {
      if (!job.asset.filePresent || !job.asset.imageSha256) {
        missingAssetCount += 1;
        const msg = `Visual asset missing on disk for region "${job.regionId}" (${job.asset.relativePath || "no path"}).`;
        pageWarnings.push(msg);
        pushUnresolved(job, "missing-visual-asset", msg, null);
        continue;
      }

      if (mode === "native-only") {
        const msg = `Visual region "${job.regionId}" (${job.visualKind}) retained unresolved because mode=native-only (AI disabled).`;
        pushUnresolved(job, "ai-disabled-native-only", msg, null);
        continue;
      }

      if (options.abortSignal?.aborted) {
        const msg = `Skipped region "${job.regionId}" due to caller AbortSignal cancellation.`;
        pageWarnings.push(msg);
        pushUnresolved(job, "cancelled-or-budget-stopped", msg, null);
        continue;
      }

      const preflight = budget.checkPreflight({
        byteLength: job.asset.encodedBytes,
        widthPx: job.asset.pixelWidth,
        heightPx: job.asset.pixelHeight,
        projectedMaxRequestCostMyr: 0,
      });
      if (!preflight.ok) {
        const state: UnresolvedVisualReasonCode =
          preflight.code === "budget-exhausted" || preflight.code === "spend-cap"
            ? "cancelled-or-budget-stopped"
            : "preflight-rejected";
        const msg = preflight.reason ?? "Preflight rejected visual job";
        pageWarnings.push(`Region "${job.regionId}": ${msg}`);
        pushUnresolved(job, state, msg, null);
        continue;
      }

      const jobStart = performance.now();
      visualJobsAttempted += 1;

      if (mode === "recorded-replay" && replayProvider) {
        budget.beginAttempt(0);
        const lookup = replayProvider.lookup({
          documentSha256: nativeDoc.fileHashSha256,
          physicalPageNumber: pageNum,
          regionId: job.regionId,
          imageSha256: job.asset.imageSha256,
          approach: job.approach,
          modelId,
          promptVersion,
          responseSchemaVersion,
          thinkingLevel,
          mediaResolution,
          temperature,
          maxOutputTokens,
        });
        const elapsed = performance.now() - jobStart;
        providerDurationMs += elapsed;

        if (!lookup.matched || !lookup.match) {
          budget.finishAttempt(false, null, 0, null);
          const detail = lookup.mismatchDetails.join("; ");
          pageWarnings.push(`Replay unresolved for "${job.regionId}": ${detail}`);
          pushUnresolved(
            job,
            lookup.reasonCode === "replay-identity-mismatch"
              ? "replay-identity-mismatch"
              : "replay-not-found",
            `Recorded live replay unavailable (${lookup.reasonCode}); never falling back to mock.`,
            detail
          );
          continue;
        }

        const validation = validateVisualResponseStrict(
          lookup.match.rawPayloadJson,
          job.regionId,
          seenRegionIds,
          lookup.match.finishReason,
          lookup.match.responseSchemaVersion as "exp06-response-v1" | "exp07-response-v2"
        );
        budget.finishAttempt(validation.ok, null, 0, null);

        if (!validation.ok || !validation.payload) {
          validationFailureCount += 1;
          const errStr = validation.errors.join("; ");
          pageWarnings.push(`Replay validation failed for "${job.regionId}": ${errStr}`);
          pushUnresolved(job, "validation-failed", "Replayed payload failed strict validation.", errStr);
          continue;
        }

        seenRegionIds.add(validation.payload.regionId);
        pageResolvedVisuals += 1;
        pageReplayedVisuals += 1;
        totalResolvedVisuals += 1;
        totalReplayResults += 1;

        // Track historical live metrics separately from current run (which costs RM0)
        const hu = lookup.match.historicalUsage;
        historicalUsage.replayedEntryCount += 1;
        historicalUsage.historicalInputTokens += hu.inputTokenCount ?? 0;
        historicalUsage.historicalOutputTokens += hu.outputTokenCount ?? 0;
        historicalUsage.historicalThinkingTokens += hu.thinkingTokenCount ?? 0;
        historicalUsage.historicalTotalTokens += hu.totalTokenCount ?? 0;
        historicalUsage.historicalEstimatedCostUsd = Number(
          (historicalUsage.historicalEstimatedCostUsd + (hu.estimatedCostUsd ?? 0)).toFixed(6)
        );
        historicalUsage.historicalEstimatedCostMyr = Number(
          (historicalUsage.historicalEstimatedCostMyr + (hu.estimatedCostMyr ?? 0)).toFixed(6)
        );
        if (hu.promptTokensDetails) {
          historicalUsage.modalityBreakdownsAvailable += 1;
        }
        capturedModalityBreakdowns.push({
          regionId: job.regionId,
          promptTokensDetails: hu.promptTokensDetails,
          candidatesTokensDetails: hu.candidatesTokensDetails,
        });

        const prov: BlockProvenance = {
          documentId,
          documentFilename: nativeDoc.filename,
          documentSha256: nativeDoc.fileHashSha256,
          physicalPageNumber: pageNum,
          sourceLocation: pdfLoc,
          normalizedBbox:
            job.coordinateGranularity === "full-page" ? FULL_PAGE_BBOX : job.normalizedBbox,
          coordinateGranularity: job.coordinateGranularity,
          regionId: job.regionId,
          assetId: job.asset.assetId,
          imageSha256: job.asset.imageSha256,
          origin: "recorded-live-vision-replay",
          provider: lookup.match.providerName,
          extractionMode: mode,
          modelId: lookup.match.requestedModel,
          returnedModelVersion: lookup.match.returnedModelVersion,
          promptVersion: lookup.match.promptVersion,
          responseSchemaVersion: lookup.match.responseSchemaVersion,
          replayedFromRecordedAt: lookup.match.recordedAt,
          isMockDerived: false,
          isNewLiveInference: false,
        };
        emitValidatedVisualBlocks(job, validation.payload, prov);
        continue;
      }

      // Mock-hybrid execution path (zero external network calls)
      if (mode === "mock-hybrid" && mockProvider) {
        budget.beginAttempt(0);
        const controller = new AbortController();
        const timeoutMs = options.requestTimeoutMs ?? 30_000;
        const timer = setTimeout(() => {
          controller.abort(new Error(`Mock extraction deadline (${timeoutMs}ms) exceeded`));
        }, timeoutMs);
        const onExtAbort = () => controller.abort(options.abortSignal?.reason ?? new Error("Cancelled"));
        if (options.abortSignal) {
          if (options.abortSignal.aborted) onExtAbort();
          else options.abortSignal.addEventListener("abort", onExtAbort, { once: true });
        }

        try {
          const imgBuf = fs.readFileSync(job.assetAbsolutePath);
          const userPrompt = buildExp07UserPrompt({
            promptVersion,
            regionId: job.regionId,
            visualKind: job.visualKind,
            documentFilename: nativeDoc.filename,
            pageNumber: pageNum,
            normalizedBbox: job.normalizedBbox,
            approach: job.approach,
            targetInstruction: buildDefaultTargetInstruction(
              job.visualKind,
              pageNum,
              job.approach,
              job.nearbyCaption
            ),
            relevantNativeContext: job.relevantNativeContext,
          });

          const rawResp = await mockProvider.extract({
            caseId: `${docSlug}-p${pageNum}`,
            regionId: job.regionId,
            approach: job.approach,
            modelId,
            systemInstruction,
            userPrompt,
            imageBase64: imgBuf.toString("base64"),
            imageMimeType: "image/png",
            responseJsonSchema,
            thinkingLevel,
            mediaResolution,
            temperature,
            maxOutputTokens,
            deadlineMs: timeoutMs,
            abortSignal: controller.signal,
          });
          providerDurationMs += performance.now() - jobStart;

          const validation = validateVisualResponseStrict(
            rawResp.rawText,
            job.regionId,
            seenRegionIds,
            rawResp.finishReason,
            responseSchemaVersion
          );
          budget.finishAttempt(validation.ok, null, 0, null);

          capturedModalityBreakdowns.push({
            regionId: job.regionId,
            promptTokensDetails: rawResp.promptTokensDetails ?? null,
            candidatesTokensDetails: rawResp.candidatesTokensDetails ?? null,
          });

          if (!validation.ok || !validation.payload) {
            validationFailureCount += 1;
            const errStr = validation.errors.join("; ");
            pageWarnings.push(`Mock validation failed for "${job.regionId}": ${errStr}`);
            pushUnresolved(job, "validation-failed", "Provider response failed strict Zod/provenance validation.", errStr);
            continue;
          }

          seenRegionIds.add(validation.payload.regionId);
          pageResolvedVisuals += 1;
          pageMockVisuals += 1;
          totalResolvedVisuals += 1;
          totalMockResults += 1;

          const prov: BlockProvenance = {
            documentId,
            documentFilename: nativeDoc.filename,
            documentSha256: nativeDoc.fileHashSha256,
            physicalPageNumber: pageNum,
            sourceLocation: pdfLoc,
            normalizedBbox:
              job.coordinateGranularity === "full-page" ? FULL_PAGE_BBOX : job.normalizedBbox,
            coordinateGranularity: job.coordinateGranularity,
            regionId: job.regionId,
            assetId: job.asset.assetId,
            imageSha256: job.asset.imageSha256,
            origin: "mock-vision-synthetic",
            provider: rawResp.providerName,
            extractionMode: mode,
            modelId,
            returnedModelVersion: rawResp.returnedModelVersion,
            promptVersion,
            responseSchemaVersion,
            replayedFromRecordedAt: null,
            isMockDerived: true,
            isNewLiveInference: false,
          };
          emitValidatedVisualBlocks(job, validation.payload, prov);
        } catch (err) {
          providerDurationMs += performance.now() - jobStart;
          budget.finishAttempt(false, null, 0, null);
          const isAbort = (err instanceof Error && err.name === "AbortError") || controller.signal.aborted;
          const safeErr = sanitizeSecrets(err instanceof Error ? err.message : String(err));
          if (isAbort) {
            pageWarnings.push(`Region "${job.regionId}" cancelled/timed out: ${safeErr}`);
            pushUnresolved(job, "cancelled-or-budget-stopped", "Visual extraction cancelled or timed out.", safeErr);
          } else {
            providerFailureCount += 1;
            pageWarnings.push(`Provider failed for "${job.regionId}": ${safeErr}`);
            pushUnresolved(job, "provider-failed", "Visual extraction provider threw an error; native text preserved.", safeErr);
          }
        } finally {
          clearTimeout(timer);
          if (options.abortSignal) {
            options.abortSignal.removeEventListener("abort", onExtAbort);
          }
        }
      }
    }

    // Sort blocks cleanly by vertical top-down y0, then x0, then priority
    sortableBlocks.sort((a, b) => {
      if (Math.abs(a.y0 - b.y0) > 0.008) return a.y0 - b.y0;
      if (Math.abs(a.x0 - b.x0) > 0.008) return a.x0 - b.x0;
      return a.priority - b.priority;
    });
    const orderedPageBlocks = sortableBlocks.map((s, idx) => ({
      ...s.block,
      orderIndex: idx,
    }));

    // Determine page-level status cleanly
    let pageStatus: UnifiedPageStatus;
    if (effectiveRouting === "failed") {
      pageStatus = "failed";
    } else if (effectiveRouting === "blank-page") {
      pageStatus = "blank-page";
    } else if (pageUnresolvedVisuals > 0) {
      pageStatus = "partial-unresolved";
    } else if (pageMockVisuals > 0) {
      pageStatus = "mock-derived";
    } else if (plannedJobs.length === 0) {
      pageStatus = "native-complete";
    } else if (effectiveRouting === "full-page-vision") {
      pageStatus = "vision-complete";
    } else {
      pageStatus = "hybrid-complete";
    }

    pageResults.push({
      physicalPageNumber: pageNum,
      rotation: page.rotation,
      displayedWidthPt: page.dimensions.displayedWidthPt,
      displayedHeightPt: page.dimensions.displayedHeightPt,
      pageStatus,
      routingDecision,
      nativeTextCharCount: page.nativeTextCharCount,
      nativeBlockCount: page.nativeTextBlocks.length,
      visualCandidateCount: plannedJobs.length,
      decorativeSuppressedCount: decorativeRegions.length,
      resolvedVisualCount: pageResolvedVisuals,
      unresolvedVisualCount: pageUnresolvedVisuals,
      mockVisualCount: pageMockVisuals,
      replayedVisualCount: pageReplayedVisuals,
      assetIds: pageAssetIds,
      blocks: orderedPageBlocks,
      normalizationDecisions: pageNormDecisions,
      warnings: pageWarnings,
      limitations: pageLimitations,
    });
  }

  // Flatten ordered blocks strictly by physical page order, then within-page orderIndex
  const orderedBlocks: UnifiedContentBlock[] = [];
  for (const pr of pageResults) {
    for (const b of pr.blocks) {
      orderedBlocks.push({ ...b, orderIndex: orderedBlocks.length });
    }
  }

  const totalNativeBlocks = pageResults.reduce((acc, p) => acc + p.nativeBlockCount, 0);
  const failedPages = pageResults.filter((p) => p.pageStatus === "failed").length;
  const blankPages = pageResults.filter((p) => p.pageStatus === "blank-page").length;
  const imageOnlyPages = pageResults.filter((p) => p.routingDecision.routing === "full-page-vision").length;
  const containsMockDerivedContent = totalMockResults > 0;
  const containsRecordedReplayContent = totalReplayResults > 0;

  if (containsMockDerivedContent) {
    docWarnings.push(
      `Document contains ${totalMockResults} deterministic mock-derived visual observation(s). Mock outputs are pipeline placeholders only and must NOT be treated as real extracted educational content.`
    );
  }
  if (containsRecordedReplayContent) {
    docWarnings.push(
      `Document incorporates ${totalReplayResults} recorded EXP-06 live response(s) replayed from "${replaySourcePath}" (zero new live API calls executed).`
    );
  }
  for (const pr of pageResults) {
    for (const w of pr.warnings) {
      docWarnings.push(`Page ${pr.physicalPageNumber}: ${w}`);
    }
  }

  // 4. Determine PaperForge-compatible extractionStatus ("ready" | "partial" | "unusable")
  const statusReasons: string[] = [];
  let extractionStatus: UnifiedExtractionStatus;

  const hasAnyRealContent = totalNativeBlocks > 0 || totalReplayResults > 0;
  const hasAnyVisualOrMockContent = hasAnyRealContent || totalMockResults > 0;

  if (pageResults.length === 0 || failedPages === pageResults.length) {
    extractionStatus = "unusable";
    statusReasons.push("All pages failed extraction or document has 0 pages.");
  } else if (!hasAnyVisualOrMockContent && totalUnresolvedVisuals > 0) {
    extractionStatus = "unusable";
    statusReasons.push(
      `Zero usable text or visual content recovered (${totalUnresolvedVisuals} unresolved visual region(s)/page(s), ${imageOnlyPages} image-only page(s)). Visual AI extraction is required.`
    );
  } else if (!hasAnyVisualOrMockContent && blankPages === pageResults.length) {
    extractionStatus = "unusable";
    statusReasons.push(`All ${blankPages} page(s) are blank with zero extractable text or visual content.`);
  } else if (
    failedPages === 0 &&
    totalUnresolvedVisuals === 0 &&
    !containsMockDerivedContent &&
    hasAnyRealContent
  ) {
    extractionStatus = "ready";
    statusReasons.push(
      totalVisualCandidates === 0
        ? `All ${totalNativeBlocks} native text block(s) extracted cleanly across ${pageResults.length} page(s) with 0 unresolved visuals.`
        : `All ${totalNativeBlocks} native text block(s) and ${totalResolvedVisuals}/${totalVisualCandidates} real visual region(s) resolved with complete provenance.`
    );
  } else {
    extractionStatus = "partial";
    if (totalUnresolvedVisuals > 0) {
      statusReasons.push(
        `${totalUnresolvedVisuals}/${totalVisualCandidates} meaningful visual region(s) remain unresolved (native content preserved: ${totalNativeBlocks} block(s)).`
      );
    }
    if (containsMockDerivedContent) {
      statusReasons.push(
        `${totalMockResults} visual region(s) populated by deterministic mock provider (not real extracted educational content; document cannot be marked 'ready').`
      );
    }
    if (failedPages > 0) {
      statusReasons.push(`${failedPages} page(s) failed extraction while other pages succeeded.`);
    }
  }

  const totalDurationMs = Number((performance.now() - startTotal).toFixed(2));
  const generatedAt = new Date().toISOString();

  const document: UnifiedDocumentResult = {
    schemaVersion: EXP07_DOCUMENT_SCHEMA_VERSION,
    documentId,
    originalFilename: nativeDoc.filename,
    fileHashSha256: nativeDoc.fileHashSha256,
    fileSizeBytes: nativeDoc.fileSizeBytes,
    documentFormat: "application/pdf",
    physicalPageCount: nativeDoc.physicalPageCount,
    executionMode: mode,
    containsMockDerivedContent,
    containsRecordedReplayContent,
    extractionStatus,
    statusReasons,
    routingConfig,
    providerConfigSummary: {
      providerName:
        mode === "native-only"
          ? "none"
          : mode === "recorded-replay"
            ? "recorded-exp06-live-replay"
            : (mockProvider?.providerName ?? "deterministic-mock-v2"),
      modelId: mode === "native-only" ? null : modelId,
      promptVersion: mode === "native-only" ? null : promptVersion,
      responseSchemaVersion: mode === "native-only" ? null : responseSchemaVersion,
      replaySourcePath,
    },
    generatedAt,
    pages: pageResults,
    orderedBlocks,
    visualAssets: allAssets,
    normalizationDecisions: allNormalizationDecisions,
    warnings: docWarnings,
    metrics: {
      totalDurationMs,
      nativeExtractionDurationMs: nativeDurationMs,
      providerExecutionDurationMs: Number(providerDurationMs.toFixed(2)),
      physicalPageCount: nativeDoc.physicalPageCount,
      nativeBlockCount: totalNativeBlocks,
      visualCandidateCount: totalVisualCandidates,
      decorativeSuppressedCount: totalDecorativeSuppressed,
      visualJobsAttempted,
      resolvedVisualCount: totalResolvedVisuals,
      unresolvedVisualCount: totalUnresolvedVisuals,
      mockResultCount: totalMockResults,
      replayResultCount: totalReplayResults,
      providerFailureCount,
      validationFailureCount,
      missingAssetCount,
      associatedAssetCount: allAssets.length,
      deduplicatedTextLineCount,
      retainedVisualTextLineCount,
      newExternalApiCallsMade: 0,
      currentRunApiCostMyr: 0,
      historicalReplayedUsage:
        historicalUsage.replayedEntryCount > 0 ? historicalUsage : null,
      capturedModalityBreakdowns,
    },
  };

  const assetManifest: VisualAssetManifest = {
    schemaVersion: EXP07_ASSET_MANIFEST_VERSION,
    documentId,
    originalFilename: nativeDoc.filename,
    fileHashSha256: nativeDoc.fileHashSha256,
    generatedAt,
    assetRootDir: pdfjsAssetRoot,
    assetCount: allAssets.length,
    missingAssetCount,
    assets: allAssets,
  };

  let documentOutputPath: string | null = null;
  let assetManifestOutputPath: string | null = null;
  if (writeOutputs) {
    fs.mkdirSync(modeOutDir, { recursive: true });
    documentOutputPath = path.join(modeOutDir, "unified-source.json");
    assetManifestOutputPath = path.join(modeOutDir, "asset-manifest.json");
    fs.writeFileSync(documentOutputPath, JSON.stringify(document, null, 2));
    fs.writeFileSync(assetManifestOutputPath, JSON.stringify(assetManifest, null, 2));
  }

  return {
    document,
    assetManifest,
    documentOutputPath,
    assetManifestOutputPath,
  };
}
