import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { MediaResolution, ThinkingLevel } from "@google/genai";
import type { NativeTextBlock, NormalizedBBox, VisualRegionKind } from "../schema.js";
import { RequestBudgetGuard } from "../exp06/budget.js";
import { sanitizeSecrets } from "../exp06/config.js";
import type { VisualExtractionProvider } from "../exp06/provider.js";
import {
  buildResponseJsonSchema,
  PROMPT_VERSION as EXP06_PROMPT_VERSION,
  RESPONSE_SCHEMA_VERSION as EXP06_RESPONSE_SCHEMA_VERSION,
} from "../exp06/schema.js";
import { deduplicatePageVisualTextConservatively } from "../exp07/dedup.js";
import { Exp07MockProvider, type Exp07MockJobMeta } from "../exp07/mock-provider-v2.js";
import {
  ingestPdfHybrid,
  type HybridIngestionOptions,
  type HybridIngestionOutput,
} from "../exp07/pipeline.js";
import {
  buildDefaultTargetInstruction,
  buildExp07UserPrompt,
  getSystemInstructionForVersion,
} from "../exp07/prompt-v2.js";
import { RecordedResponseReplayProvider } from "../exp07/replay-provider.js";
import {
  buildResponseJsonSchemaV2,
  EXP07_ASSET_MANIFEST_VERSION,
  EXP07_DOCUMENT_SCHEMA_VERSION,
  EXP07_PROMPT_VERSION,
  EXP07_RESPONSE_SCHEMA_VERSION,
  validateVisualResponseStrict,
  type BlockProvenance,
  type DocumentFormatMime,
  type IngestionMode,
  type NormalizationDecision,
  type RoutingStrategyConfig,
  type SourceLocation,
  type UnifiedContentBlock,
  type UnifiedDocumentResult,
  type UnifiedExtractionStatus,
  type UnifiedSlideResult,
  type UnresolvedVisualReasonCode,
  type VisualAssetManifest,
  type VisualAssetRecord,
  type VisualExtractionPayloadV2,
} from "../exp07/schema.js";
import {
  CONVERTIBLE_RASTER_MIMES,
  validateAndPrepareProviderImage,
} from "../exp09/image-mime.js";
import { extractDocxNative } from "./docx-adapter.js";
import {
  DEFAULT_OOXML_SECURITY_LIMITS,
  detectDocumentFormatFromBytes,
  OoxmlSecurityError,
  type BoundedOoxmlPackage,
  type OoxmlSecurityLimits,
} from "./ooxml-security.js";
import { extractPptxNative } from "./pptx-adapter.js";

export interface UnifiedIngestionOptions extends HybridIngestionOptions {
  ooxmlSecurityLimits?: Partial<OoxmlSecurityLimits>;
}

function slugify(filename: string): string {
  return path
    .basename(filename, path.extname(filename))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildUnusableOfficeOutput(params: {
  filename: string;
  fileSizeBytes: number;
  fileHashSha256: string;
  documentFormat: DocumentFormatMime;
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
    documentFormat: params.documentFormat,
    physicalPageCount: null,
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

interface OfficeVisualJob {
  regionId: string;
  visualKind: VisualRegionKind;
  asset: VisualAssetRecord;
  assetAbsPath: string;
  sourceLocation: SourceLocation;
  coordinateGranularity: BlockProvenance["coordinateGranularity"];
  normalizedBbox: NormalizedBBox | null;
  nearbyCaption: string | null;
  contextNativeBlocks: NativeTextBlock[];
  pageOrSlideNumForDedup: number;
}

async function runOfficeVisualJob(params: {
  job: OfficeVisualJob;
  documentId: string;
  filename: string;
  documentSha256: string;
  mode: IngestionMode;
  modelId: string;
  promptVersion: "exp07-prompt-v2" | "exp06-prompt-v1";
  responseSchemaVersion: "exp07-response-v2" | "exp06-response-v1";
  systemInstruction: string;
  responseJsonSchema: Record<string, unknown>;
  thinkingLevel: ThinkingLevel;
  mediaResolution: MediaResolution;
  temperature: number;
  maxOutputTokens: number;
  requestTimeoutMs: number;
  budget: RequestBudgetGuard;
  seenRegionIds: Set<string>;
  mockProvider: VisualExtractionProvider | null;
  replayProvider: RecordedResponseReplayProvider | null;
  abortSignal?: AbortSignal;
}): Promise<{
  blocks: UnifiedContentBlock[];
  decisions: NormalizationDecision[];
  warnings: string[];
  outcome: "resolved-mock" | "resolved-replay" | "unresolved";
  providerMs: number;
  providerFailed: boolean;
  validationFailed: boolean;
  dedupCount: number;
  retainedCount: number;
}> {
  const { job, mode } = params;
  const warnings: string[] = [];

  const makeUnresolved = (
    state: UnresolvedVisualReasonCode,
    reason: string,
    errorDetail: string | null
  ): UnifiedContentBlock => ({
    blockId: `${params.documentId}-${job.regionId}-unresolved`,
    orderIndex: 0,
    physicalPageNumber: null,
    sourceLocation: job.sourceLocation,
    blockType: "unresolved-visual",
    visualKind: job.visualKind,
    resolutionState: state,
    reason,
    errorDetail,
    nearbyCaption: job.nearbyCaption ?? undefined,
    provenance: {
      documentId: params.documentId,
      documentFilename: params.filename,
      documentSha256: params.documentSha256,
      physicalPageNumber: null,
      sourceLocation: job.sourceLocation,
      normalizedBbox: job.normalizedBbox,
      coordinateGranularity: job.coordinateGranularity,
      regionId: job.regionId,
      assetId: job.asset.assetId,
      relationshipId: job.asset.relationshipId ?? null,
      imageSha256: job.asset.imageSha256,
      origin: "unresolved-visual-asset",
      provider:
        mode === "native-only"
          ? "none"
          : mode === "recorded-replay"
            ? "recorded-exp06-live-replay"
            : (params.mockProvider?.providerName ?? "deterministic-mock-v2"),
      extractionMode: mode,
      modelId: mode === "native-only" ? null : params.modelId,
      returnedModelVersion: null,
      promptVersion: mode === "native-only" ? null : params.promptVersion,
      responseSchemaVersion: mode === "native-only" ? null : params.responseSchemaVersion,
      replayedFromRecordedAt: null,
      isMockDerived: false,
      isNewLiveInference: false,
    },
  });

  // Unsupported format or oversized image cannot go to raster vision (except explicitly convertible static GIF/BMP)
  const isConvertibleRaster = Boolean(
    job.asset.mimeType && CONVERTIBLE_RASTER_MIMES.has(job.asset.mimeType)
  );
  const isOversizedPixel =
    job.asset.pixelWidth * job.asset.pixelHeight > DEFAULT_OOXML_SECURITY_LIMITS.maxImagePixels;
  if (
    job.asset.supportedForMultimodalVision === false &&
    (!isConvertibleRaster || isOversizedPixel)
  ) {
    const state: UnresolvedVisualReasonCode = isOversizedPixel
      ? "oversized-image"
      : "unsupported-media-format";
    const msg = `Embedded asset "${job.asset.sourcePartPath ?? job.asset.relativePath}" (${job.asset.mimeType ?? "unknown"}) is unsupported for direct raster vision; PDF-export fallback recommended.`;
    return {
      blocks: [makeUnresolved(state, msg, null)],
      decisions: [],
      warnings: [msg],
      outcome: "unresolved",
      providerMs: 0,
      providerFailed: false,
      validationFailed: false,
      dedupCount: 0,
      retainedCount: 0,
    };
  }

  if (!job.asset.filePresent || !job.asset.imageSha256) {
    const msg = `Embedded image asset file missing for "${job.regionId}".`;
    return {
      blocks: [makeUnresolved("missing-visual-asset", msg, null)],
      decisions: [],
      warnings: [msg],
      outcome: "unresolved",
      providerMs: 0,
      providerFailed: false,
      validationFailed: false,
      dedupCount: 0,
      retainedCount: 0,
    };
  }

  if (mode === "native-only") {
    const msg = `Embedded raster asset "${job.regionId}" (${job.asset.mimeType}, ${job.asset.pixelWidth}x${job.asset.pixelHeight}px) preserved for optional multimodal extraction; unresolved in native-only mode.`;
    return {
      blocks: [makeUnresolved("ai-disabled-native-only", msg, null)],
      decisions: [],
      warnings: [],
      outcome: "unresolved",
      providerMs: 0,
      providerFailed: false,
      validationFailed: false,
      dedupCount: 0,
      retainedCount: 0,
    };
  }

  if (params.abortSignal?.aborted) {
    return {
      blocks: [
        makeUnresolved("cancelled-or-budget-stopped", "Skipped due to caller AbortSignal.", null),
      ],
      decisions: [],
      warnings: [`Cancelled visual job "${job.regionId}".`],
      outcome: "unresolved",
      providerMs: 0,
      providerFailed: false,
      validationFailed: false,
      dedupCount: 0,
      retainedCount: 0,
    };
  }

  const preflight = params.budget.checkPreflight({
    byteLength: job.asset.encodedBytes,
    widthPx: job.asset.pixelWidth || 1,
    heightPx: job.asset.pixelHeight || 1,
    projectedMaxRequestCostMyr: 0,
  });
  if (!preflight.ok) {
    const state: UnresolvedVisualReasonCode =
      preflight.code === "budget-exhausted" || preflight.code === "spend-cap"
        ? "cancelled-or-budget-stopped"
        : "preflight-rejected";
    return {
      blocks: [makeUnresolved(state, preflight.reason ?? "Preflight rejected", null)],
      decisions: [],
      warnings: [preflight.reason ?? "Preflight rejected"],
      outcome: "unresolved",
      providerMs: 0,
      providerFailed: false,
      validationFailed: false,
      dedupCount: 0,
      retainedCount: 0,
    };
  }

  const t0 = performance.now();

  if (mode === "recorded-replay" && params.replayProvider) {
    params.budget.beginAttempt(0);
    const lookup = params.replayProvider.lookup({
      documentSha256: params.documentSha256,
      physicalPageNumber: job.pageOrSlideNumForDedup,
      regionId: job.regionId,
      imageSha256: job.asset.imageSha256,
      approach: "B-crop-only",
      modelId: params.modelId,
      promptVersion: params.promptVersion,
      responseSchemaVersion: params.responseSchemaVersion,
      thinkingLevel: params.thinkingLevel,
      mediaResolution: params.mediaResolution,
      temperature: params.temperature,
      maxOutputTokens: params.maxOutputTokens,
    });
    const elapsed = performance.now() - t0;
    params.budget.finishAttempt(lookup.matched, null, 0, null);
    if (!lookup.matched || !lookup.match) {
      const detail = lookup.mismatchDetails.join("; ");
      return {
        blocks: [
          makeUnresolved(
            lookup.reasonCode === "replay-identity-mismatch"
              ? "replay-identity-mismatch"
              : "replay-not-found",
            "No matching recorded EXP-06 live response for this Office visual asset; never fabricating replay or falling back to mock.",
            detail
          ),
        ],
        decisions: [],
        warnings: [`Replay unresolved for "${job.regionId}": ${detail}`],
        outcome: "unresolved",
        providerMs: elapsed,
        providerFailed: false,
        validationFailed: false,
        dedupCount: 0,
        retainedCount: 0,
      };
    }
  }

  // Mock-hybrid execution
  if (mode === "mock-hybrid" && params.mockProvider) {
    params.budget.beginAttempt(0);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Timeout (${params.requestTimeoutMs}ms)`));
    }, params.requestTimeoutMs);
    const onAbort = () => controller.abort(params.abortSignal?.reason ?? new Error("Cancelled"));
    if (params.abortSignal) {
      if (params.abortSignal.aborted) onAbort();
      else params.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const preparedImg = await validateAndPrepareProviderImage({
        imagePath: job.assetAbsPath,
        assetRootDir: path.dirname(job.assetAbsPath),
        declaredMimeType: job.asset.mimeType,
        maxImageBytes: params.budget.maxImageBytes,
        maxImagePixels: params.budget.maxImagePixels,
        allowSafeRasterConversion: true,
      });
      warnings.push(...preparedImg.warnings);
      if (!preparedImg.ok || !preparedImg.providerImageBuffer || !preparedImg.providerMimeType) {
        params.budget.finishAttempt(false, null, 0, null);
        const rejState: UnresolvedVisualReasonCode =
          preparedImg.rejectionCode ?? "unsupported-media-format";
        const rejReason = preparedImg.rejectionReason ?? "Image MIME validation rejected.";
        return {
          blocks: [makeUnresolved(rejState, rejReason, preparedImg.originalMimeType)],
          decisions: [],
          warnings: [...warnings, rejReason],
          outcome: "unresolved",
          providerMs: performance.now() - t0,
          providerFailed: false,
          validationFailed: false,
          dedupCount: 0,
          retainedCount: 0,
        };
      }
      if (preparedImg.derivedImage) {
        job.asset.derivedImage = preparedImg.derivedImage;
      }

      const userPrompt = buildExp07UserPrompt({
        promptVersion: params.promptVersion,
        regionId: job.regionId,
        visualKind: job.visualKind,
        documentFilename: params.filename,
        pageNumber: null,
        sourceLocation: job.sourceLocation,
        normalizedBbox: job.normalizedBbox,
        approach: "B-crop-only",
        targetInstruction: buildDefaultTargetInstruction(
          job.visualKind,
          null,
          "B-crop-only",
          job.nearbyCaption ?? undefined,
          job.sourceLocation
        ),
        relevantNativeContext: null,
      });

      const rawResp = await params.mockProvider.extract({
        caseId: job.regionId,
        regionId: job.regionId,
        approach: "B-crop-only",
        modelId: params.modelId,
        systemInstruction: params.systemInstruction,
        userPrompt,
        imageBase64: preparedImg.providerImageBuffer.toString("base64"),
        imageMimeType: preparedImg.providerMimeType,
        responseJsonSchema: params.responseJsonSchema,
        thinkingLevel: params.thinkingLevel,
        mediaResolution: params.mediaResolution,
        temperature: params.temperature,
        maxOutputTokens: params.maxOutputTokens,
        deadlineMs: params.requestTimeoutMs,
        abortSignal: controller.signal,
      });
      const elapsed = performance.now() - t0;

      const validation = validateVisualResponseStrict(
        rawResp.rawText,
        job.regionId,
        params.seenRegionIds,
        rawResp.finishReason,
        params.responseSchemaVersion
      );
      params.budget.finishAttempt(validation.ok, null, 0, null);

      if (!validation.ok || !validation.payload) {
        const errStr = validation.errors.join("; ");
        return {
          blocks: [makeUnresolved("validation-failed", "Mock response failed validation.", errStr)],
          decisions: [],
          warnings: [`Validation failed for "${job.regionId}": ${errStr}`],
          outcome: "unresolved",
          providerMs: elapsed,
          providerFailed: false,
          validationFailed: true,
          dedupCount: 0,
          retainedCount: 0,
        };
      }

      params.seenRegionIds.add(validation.payload.regionId);
      const payload: VisualExtractionPayloadV2 = validation.payload;

      const dedup = deduplicatePageVisualTextConservatively({
        physicalPageNumber: job.pageOrSlideNumForDedup,
        regionId: job.regionId,
        payload,
        pageNativeBlocks: job.contextNativeBlocks,
      });

      const prov: BlockProvenance = {
        documentId: params.documentId,
        documentFilename: params.filename,
        documentSha256: params.documentSha256,
        physicalPageNumber: null,
        sourceLocation: job.sourceLocation,
        normalizedBbox: job.normalizedBbox,
        coordinateGranularity: job.coordinateGranularity,
        regionId: job.regionId,
        assetId: job.asset.assetId,
        relationshipId: job.asset.relationshipId ?? null,
        imageSha256: job.asset.imageSha256,
        origin: "mock-vision-synthetic",
        provider: rawResp.providerName,
        extractionMode: mode,
        modelId: params.modelId,
        returnedModelVersion: rawResp.returnedModelVersion,
        promptVersion: params.promptVersion,
        responseSchemaVersion: params.responseSchemaVersion,
        replayedFromRecordedAt: null,
        isMockDerived: true,
        isNewLiveInference: false,
      };

      const blocks: UnifiedContentBlock[] = [];
      if (dedup.retainedLines.length > 0) {
        blocks.push({
          blockId: `${params.documentId}-${job.regionId}-vtext`,
          orderIndex: 0,
          physicalPageNumber: null,
          sourceLocation: job.sourceLocation,
          blockType: "visually-recovered-text",
          lines: dedup.retainedLines,
          deduplicatedLineCount: dedup.deduplicatedLines.length,
          provenance: prov,
        });
      }
      blocks.push({
        blockId: `${params.documentId}-${job.regionId}-figure`,
        orderIndex: 0,
        physicalPageNumber: null,
        sourceLocation: job.sourceLocation,
        blockType: "figure-description",
        contentClassification: payload.contentClassification,
        observableComponents: payload.observableComponents,
        observableRelationships: payload.observableRelationships,
        optionalInterpretation: payload.optionalInterpretation,
        unreadableOrUncertain: payload.unreadableOrUncertain,
        extractionLimitations: payload.extractionLimitations,
        rawValidatedObservation: payload,
        provenance: prov,
      });

      return {
        blocks,
        decisions: dedup.decisions,
        warnings,
        outcome: "resolved-mock",
        providerMs: elapsed,
        providerFailed: false,
        validationFailed: false,
        dedupCount: dedup.deduplicatedLines.length,
        retainedCount: dedup.retainedLines.length,
      };
    } catch (err) {
      const elapsed = performance.now() - t0;
      params.budget.finishAttempt(false, null, 0, null);
      const safeErr = sanitizeSecrets(err instanceof Error ? err.message : String(err));
      return {
        blocks: [
          makeUnresolved(
            controller.signal.aborted ? "cancelled-or-budget-stopped" : "provider-failed",
            "Visual extraction provider failed; native content preserved.",
            safeErr
          ),
        ],
        decisions: [],
        warnings: [`Provider error for "${job.regionId}": ${safeErr}`],
        outcome: "unresolved",
        providerMs: elapsed,
        providerFailed: !controller.signal.aborted,
        validationFailed: false,
        dedupCount: 0,
        retainedCount: 0,
      };
    } finally {
      clearTimeout(timer);
      if (params.abortSignal) params.abortSignal.removeEventListener("abort", onAbort);
    }
  }

  return {
    blocks: [makeUnresolved("ai-disabled-native-only", "No provider enabled.", null)],
    decisions: [],
    warnings: [],
    outcome: "unresolved",
    providerMs: 0,
    providerFailed: false,
    validationFailed: false,
    dedupCount: 0,
    retainedCount: 0,
  };
}

export async function ingestDocxHybrid(
  filePath: string,
  options: UnifiedIngestionOptions,
  preOpenedPackage?: BoundedOoxmlPackage
): Promise<HybridIngestionOutput> {
  const startTotal = performance.now();
  const mode = options.mode;
  const routingConfig: RoutingStrategyConfig = {
    defaultLocalizedApproach: options.routingConfig?.defaultLocalizedApproach ?? "B-crop-only",
    densePageRegionThreshold: options.routingConfig?.densePageRegionThreshold ?? null,
    includeUncertainRegions: options.routingConfig?.includeUncertainRegions ?? true,
    enableContextForUncaptionedOnly: options.routingConfig?.enableContextForUncaptionedOnly ?? false,
  };
  const absPath = path.resolve(filePath);
  const filename = path.basename(absPath);
  const docSlug = slugify(filename);
  const writeOutputs = options.writeOutputs ?? true;
  const modeOutDir = path.join(path.resolve(options.outputDir), `${docSlug}-docx-${mode}`);
  const assetsDir = path.join(modeOutDir, "office-assets");

  const docx = extractDocxNative(absPath, {
    assetOutputDir: assetsDir,
    existingPackage: preOpenedPackage,
    limits: options.ooxmlSecurityLimits,
    abortSignal: options.abortSignal,
  });

  const documentId = `doc-${docx.fileHashSha256.slice(0, 12)}`;
  const modelId = options.modelId ?? "gemini-4-hydrogen";
  const promptVersion =
    options.promptVersion ??
    (mode === "recorded-replay" ? EXP06_PROMPT_VERSION : EXP07_PROMPT_VERSION);
  const responseSchemaVersion =
    options.responseSchemaVersion ??
    (promptVersion === EXP06_PROMPT_VERSION
      ? EXP06_RESPONSE_SCHEMA_VERSION
      : EXP07_RESPONSE_SCHEMA_VERSION);
  const systemInstruction = getSystemInstructionForVersion(promptVersion);
  const responseJsonSchema =
    responseSchemaVersion === EXP07_RESPONSE_SCHEMA_VERSION
      ? buildResponseJsonSchemaV2()
      : buildResponseJsonSchema();

  const regionMetaMap = new Map<string, Exp07MockJobMeta>();
  const mockProvider =
    mode === "mock-hybrid"
      ? (options.customMockProvider ?? new Exp07MockProvider("none", regionMetaMap))
      : null;
  const replaySourcePath =
    mode === "recorded-replay"
      ? path.resolve(options.replaySourcePath ?? "outputs/exp06/live-results.json")
      : null;
  const replayProvider =
    mode === "recorded-replay" ? new RecordedResponseReplayProvider(replaySourcePath!) : null;
  const budget = new RequestBudgetGuard(
    options.maxVisualRequests ?? 30,
    options.maxImageBytes ?? DEFAULT_OOXML_SECURITY_LIMITS.maxImageBytes,
    options.maxImagePixels ?? DEFAULT_OOXML_SECURITY_LIMITS.maxImagePixels
  );
  const seenRegionIds = new Set<string>();

  const orderedBlocks: UnifiedContentBlock[] = [];
  const auxiliaryBlocks: UnifiedContentBlock[] = [];
  const visualAssets: VisualAssetRecord[] = [];
  const allDecisions: NormalizationDecision[] = [];
  const warnings: string[] = [...docx.warnings, ...docx.limitations];

  // Collect body native paragraphs as comparison context for conservative visual text dedup
  const bodyNativeForDedup: NativeTextBlock[] = docx.bodyItems
    .filter((i) => i.kind === "paragraph")
    .map((p) => ({
      id: p.structuralId,
      text: p.text,
      bbox: { x0: 0, y0: 0, x1: 1, y1: 1 },
    }));

  let nativeBlockCount = 0;
  let visualCandidateCount = 0;
  let resolvedVisualCount = 0;
  let unresolvedVisualCount = 0;
  let mockResultCount = 0;
  let replayResultCount = 0;
  let providerFailureCount = 0;
  let validationFailureCount = 0;
  let providerDurationMs = 0;
  let dedupLines = 0;
  let retainedVisualLines = 0;
  let visualJobsAttempted = 0;

  for (const item of docx.bodyItems) {
    if (item.kind === "paragraph") {
      nativeBlockCount += 1;
      const loc: SourceLocation = {
        format: "docx",
        structuralId: item.structuralId,
        section: "body",
        bodyOrderIndex: item.bodyOrderIndex,
        bodyParagraphIndex: item.bodyParagraphIndex,
      };
      orderedBlocks.push({
        blockId: `${documentId}-${item.structuralId}`,
        orderIndex: orderedBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "native-text",
        text: item.text,
        structuralRole: item.role,
        headingLevel: item.headingLevel,
        listInfo: item.listInfo,
        isAuxiliary: false,
        provenance: {
          documentId,
          documentFilename: docx.filename,
          documentSha256: docx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: null,
          coordinateGranularity: "docx-structural",
          regionId: null,
          assetId: null,
          imageSha256: null,
          origin: "native-docx-xml",
          provider: "ooxml-docx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    } else if (item.kind === "table") {
      nativeBlockCount += 1;
      const loc: SourceLocation = {
        format: "docx",
        structuralId: item.structuralId,
        section: "body",
        bodyOrderIndex: item.bodyOrderIndex,
      };
      orderedBlocks.push({
        blockId: `${documentId}-${item.structuralId}`,
        orderIndex: orderedBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "table",
        table: {
          caption: null,
          headers: item.headers,
          headerCells: item.headerRowCells.some((c) => c.colSpan > 1 || c.rowSpan > 1)
            ? item.headerRowCells.map((c) => ({
                displayText: c.displayText,
                status: c.status,
                rowSpan: c.rowSpan,
                colSpan: c.colSpan,
                structuralId: c.structuralId,
              }))
            : undefined,
          rows: item.rows.map((r) =>
            r.map((c) => ({
              displayText: c.displayText,
              status: c.status,
              rowSpan: c.rowSpan,
              colSpan: c.colSpan,
              structuralId: c.structuralId,
            }))
          ),
          hasMergedCells: item.hasMergedCells,
        },
        provenance: {
          documentId,
          documentFilename: docx.filename,
          documentSha256: docx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: null,
          coordinateGranularity: "docx-structural",
          regionId: null,
          assetId: null,
          imageSha256: null,
          origin: "native-docx-xml",
          provider: "ooxml-docx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    } else if (item.kind === "math") {
      nativeBlockCount += 1;
      const loc: SourceLocation = {
        format: "docx",
        structuralId: item.structuralId,
        section: "body",
        bodyOrderIndex: item.bodyOrderIndex,
        bodyParagraphIndex: item.bodyParagraphIndex,
      };
      orderedBlocks.push({
        blockId: `${documentId}-${item.structuralId}`,
        orderIndex: orderedBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "mathematical-expression",
        expression: {
          latex: item.latexApprox,
          displayText: item.displayText,
          isApproximated: item.isApproximated,
          uncertain: item.isApproximated,
          notes: item.notes,
        },
        provenance: {
          documentId,
          documentFilename: docx.filename,
          documentSha256: docx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: null,
          coordinateGranularity: "docx-structural",
          regionId: null,
          assetId: null,
          imageSha256: null,
          origin: "native-docx-omml",
          provider: "ooxml-docx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    } else if (item.kind === "image") {
      visualCandidateCount += 1;
      const loc: SourceLocation = {
        format: "docx",
        structuralId: item.structuralId,
        section: "body",
        bodyOrderIndex: item.bodyOrderIndex,
        bodyParagraphIndex: item.bodyParagraphIndex,
      };
      const assetId = `asset-docx-${String(visualAssets.length + 1).padStart(3, "0")}`;
      const regionId = `${docSlug}-${item.structuralId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      const absAssetPath = item.savedRelativePath
        ? path.join(assetsDir, item.savedRelativePath)
        : "";
      const filePresent = Boolean(absAssetPath && fs.existsSync(absAssetPath));

      const asset: VisualAssetRecord = {
        assetId,
        documentId,
        documentSha256: docx.fileHashSha256,
        physicalPageNumber: null,
        sourceLocation: loc,
        regionId,
        visualKind: "embedded-image",
        assetKind: "embedded-media",
        relativePath: item.savedRelativePath ?? "",
        mimeType: item.inspected.mimeType,
        relationshipId: item.relationshipId,
        sourcePartPath: item.mediaPartPath,
        placement: item.placement,
        associatedCaption: item.associatedCaption,
        emuDimensions: { widthEmu: item.emuWidth, heightEmu: item.emuHeight },
        supportedForMultimodalVision: item.inspected.supportedForMultimodalVision,
        imageSha256: item.imageSha256,
        pixelWidth: item.inspected.widthPx ?? 0,
        pixelHeight: item.inspected.heightPx ?? 0,
        encodedBytes: item.encodedBytes,
        dpi: null,
        nativeSourceDpi: null,
        upscaledFromNative: null,
        normalizedBbox: null,
        filePresent,
      };
      visualAssets.push(asset);
      regionMetaMap.set(regionId, {
        visualKind: "embedded-image",
        nearbyCaption: item.associatedCaption ?? undefined,
      });

      if (
        mode !== "native-only" &&
        (item.inspected.supportedForMultimodalVision ||
          (CONVERTIBLE_RASTER_MIMES.has(item.inspected.mimeType) &&
            !item.inspected.exceedsPixelLimit &&
            !item.inspected.exceedsByteLimit))
      ) {
        visualJobsAttempted += 1;
      }

      const jobRes = await runOfficeVisualJob({
        job: {
          regionId,
          visualKind: "embedded-image",
          asset,
          assetAbsPath: absAssetPath,
          sourceLocation: loc,
          coordinateGranularity: "docx-structural",
          normalizedBbox: null,
          nearbyCaption: item.associatedCaption,
          contextNativeBlocks: bodyNativeForDedup,
          pageOrSlideNumForDedup: 1,
        },
        documentId,
        filename: docx.filename,
        documentSha256: docx.fileHashSha256,
        mode,
        modelId,
        promptVersion,
        responseSchemaVersion,
        systemInstruction,
        responseJsonSchema,
        thinkingLevel: options.thinkingLevel ?? ThinkingLevel.LOW,
        mediaResolution: options.mediaResolution ?? MediaResolution.MEDIA_RESOLUTION_HIGH,
        temperature: options.temperature ?? 0,
        maxOutputTokens: options.maxOutputTokens ?? 2048,
        requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
        budget,
        seenRegionIds,
        mockProvider,
        replayProvider,
        abortSignal: options.abortSignal,
      });

      providerDurationMs += jobRes.providerMs;
      warnings.push(...jobRes.warnings);
      allDecisions.push(...jobRes.decisions);
      dedupLines += jobRes.dedupCount;
      retainedVisualLines += jobRes.retainedCount;
      if (jobRes.providerFailed) providerFailureCount += 1;
      if (jobRes.validationFailed) validationFailureCount += 1;
      if (jobRes.outcome === "resolved-mock") {
        resolvedVisualCount += 1;
        mockResultCount += 1;
      } else if (jobRes.outcome === "resolved-replay") {
        resolvedVisualCount += 1;
        replayResultCount += 1;
      } else {
        unresolvedVisualCount += 1;
      }

      for (const b of jobRes.blocks) {
        orderedBlocks.push({ ...b, orderIndex: orderedBlocks.length });
      }
    } else if (item.kind === "unsupported") {
      visualCandidateCount += 1;
      unresolvedVisualCount += 1;
      const loc: SourceLocation = {
        format: "docx",
        structuralId: item.structuralId,
        section: "body",
        bodyOrderIndex: item.bodyOrderIndex,
        bodyParagraphIndex: item.bodyParagraphIndex,
      };
      const state: UnresolvedVisualReasonCode =
        item.featureKind === "external-media-link"
          ? "external-media-blocked"
          : item.featureKind === "missing-media-part"
            ? "missing-visual-asset"
            : item.featureKind === "unsupported-media-format"
              ? "unsupported-media-format"
              : "unsupported-ooxml-visual";
      orderedBlocks.push({
        blockId: `${documentId}-${item.structuralId}-unresolved`,
        orderIndex: orderedBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "unresolved-visual",
        visualKind: "uncertain",
        resolutionState: state,
        reason: item.summary,
        errorDetail: item.featureKind,
        provenance: {
          documentId,
          documentFilename: docx.filename,
          documentSha256: docx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: null,
          coordinateGranularity: "docx-structural",
          regionId: item.structuralId,
          assetId: null,
          relationshipId: item.relationshipId ?? null,
          imageSha256: null,
          origin: "unresolved-visual-asset",
          provider: "ooxml-docx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    }
  }

  // Strictly separate DOCX headers, footers, comments, footnotes, and floating text boxes into auxiliaryBlocks
  for (const aux of docx.auxiliaryItems) {
    const loc: SourceLocation = {
      format: "docx",
      structuralId: aux.structuralId,
      section: aux.section,
    };
    auxiliaryBlocks.push({
      blockId: `${documentId}-${aux.structuralId}`,
      orderIndex: auxiliaryBlocks.length,
      physicalPageNumber: null,
      sourceLocation: loc,
      blockType: "native-text",
      text: aux.text,
      structuralRole: aux.section,
      isAuxiliary: true,
      provenance: {
        documentId,
        documentFilename: docx.filename,
        documentSha256: docx.fileHashSha256,
        physicalPageNumber: null,
        sourceLocation: loc,
        normalizedBbox: null,
        coordinateGranularity: "docx-structural",
        regionId: null,
        assetId: null,
        imageSha256: null,
        origin: "native-docx-xml",
        provider: "ooxml-docx-adapter",
        extractionMode: mode,
        modelId: null,
        returnedModelVersion: null,
        promptVersion: null,
        responseSchemaVersion: null,
        replayedFromRecordedAt: null,
        isMockDerived: false,
        isNewLiveInference: false,
      },
    });
  }

  const containsMockDerivedContent = mockResultCount > 0;
  const containsRecordedReplayContent = replayResultCount > 0;
  if (containsMockDerivedContent) {
    warnings.push(
      `DOCX contains ${mockResultCount} deterministic mock-derived visual observation(s); not real extracted content.`
    );
  }

  const statusReasons: string[] = [];
  let extractionStatus: UnifiedExtractionStatus;
  if (nativeBlockCount === 0 && resolvedVisualCount === 0) {
    extractionStatus = "unusable";
    statusReasons.push("DOCX document contained zero recoverable native body blocks or resolved visuals.");
  } else if (unresolvedVisualCount === 0 && !containsMockDerivedContent) {
    extractionStatus = "ready";
    statusReasons.push(
      `Recovered ${nativeBlockCount} native DOCX structural block(s) with 0 unresolved visuals.`
    );
  } else {
    extractionStatus = "partial";
    if (unresolvedVisualCount > 0) {
      statusReasons.push(
        `${unresolvedVisualCount}/${visualCandidateCount} visual/unsupported DOCX element(s) remain unresolved while ${nativeBlockCount} native body block(s) were preserved.`
      );
    }
    if (containsMockDerivedContent) {
      statusReasons.push(
        `${mockResultCount} embedded image(s) processed by deterministic mock provider (cannot mark 'ready').`
      );
    }
  }

  const totalDurationMs = Number((performance.now() - startTotal).toFixed(2));
  const generatedAt = new Date().toISOString();

  const document: UnifiedDocumentResult = {
    schemaVersion: EXP07_DOCUMENT_SCHEMA_VERSION,
    documentId,
    originalFilename: docx.filename,
    fileHashSha256: docx.fileHashSha256,
    fileSizeBytes: docx.fileSizeBytes,
    documentFormat: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    physicalPageCount: null,
    docxBodyElementCount: docx.bodyItems.length,
    paragraphNumberingConvention: docx.paragraphNumberingConvention,
    executionMode: mode,
    containsMockDerivedContent,
    containsRecordedReplayContent,
    extractionStatus,
    statusReasons,
    routingConfig,
    providerConfigSummary: {
      providerName:
        mode === "native-only"
          ? "ooxml-docx-adapter"
          : mode === "recorded-replay"
            ? "recorded-exp06-live-replay"
            : (mockProvider?.providerName ?? "deterministic-mock-v2"),
      modelId: mode === "native-only" ? null : modelId,
      promptVersion: mode === "native-only" ? null : promptVersion,
      responseSchemaVersion: mode === "native-only" ? null : responseSchemaVersion,
      replaySourcePath,
    },
    generatedAt,
    pages: [],
    auxiliaryBlocks,
    orderedBlocks,
    visualAssets,
    normalizationDecisions: allDecisions,
    warnings,
    metrics: {
      totalDurationMs,
      nativeExtractionDurationMs: docx.processingDurationMs,
      providerExecutionDurationMs: Number(providerDurationMs.toFixed(2)),
      physicalPageCount: 0,
      nativeBlockCount,
      visualCandidateCount,
      decorativeSuppressedCount: 0,
      visualJobsAttempted,
      resolvedVisualCount,
      unresolvedVisualCount,
      mockResultCount,
      replayResultCount,
      providerFailureCount,
      validationFailureCount,
      missingAssetCount: visualAssets.filter((a) => !a.filePresent).length,
      associatedAssetCount: visualAssets.length,
      deduplicatedTextLineCount: dedupLines,
      retainedVisualTextLineCount: retainedVisualLines,
      newExternalApiCallsMade: 0,
      currentRunApiCostMyr: 0,
      historicalReplayedUsage: null,
      capturedModalityBreakdowns: [],
    },
  };

  const assetManifest: VisualAssetManifest = {
    schemaVersion: EXP07_ASSET_MANIFEST_VERSION,
    documentId,
    originalFilename: docx.filename,
    fileHashSha256: docx.fileHashSha256,
    generatedAt,
    assetRootDir: assetsDir,
    assetCount: visualAssets.length,
    missingAssetCount: visualAssets.filter((a) => !a.filePresent).length,
    assets: visualAssets,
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

  return { document, assetManifest, documentOutputPath, assetManifestOutputPath };
}

export async function ingestPptxHybrid(
  filePath: string,
  options: UnifiedIngestionOptions,
  preOpenedPackage?: BoundedOoxmlPackage
): Promise<HybridIngestionOutput> {
  const startTotal = performance.now();
  const mode = options.mode;
  const routingConfig: RoutingStrategyConfig = {
    defaultLocalizedApproach: options.routingConfig?.defaultLocalizedApproach ?? "B-crop-only",
    densePageRegionThreshold: options.routingConfig?.densePageRegionThreshold ?? null,
    includeUncertainRegions: options.routingConfig?.includeUncertainRegions ?? true,
    enableContextForUncaptionedOnly: options.routingConfig?.enableContextForUncaptionedOnly ?? false,
  };
  const absPath = path.resolve(filePath);
  const filename = path.basename(absPath);
  const docSlug = slugify(filename);
  const writeOutputs = options.writeOutputs ?? true;
  const modeOutDir = path.join(path.resolve(options.outputDir), `${docSlug}-pptx-${mode}`);
  const assetsDir = path.join(modeOutDir, "office-assets");

  const pptx = extractPptxNative(absPath, {
    assetOutputDir: assetsDir,
    existingPackage: preOpenedPackage,
    limits: options.ooxmlSecurityLimits,
    abortSignal: options.abortSignal,
  });

  const documentId = `doc-${pptx.fileHashSha256.slice(0, 12)}`;
  const modelId = options.modelId ?? "gemini-4-hydrogen";
  const promptVersion =
    options.promptVersion ??
    (mode === "recorded-replay" ? EXP06_PROMPT_VERSION : EXP07_PROMPT_VERSION);
  const responseSchemaVersion =
    options.responseSchemaVersion ??
    (promptVersion === EXP06_PROMPT_VERSION
      ? EXP06_RESPONSE_SCHEMA_VERSION
      : EXP07_RESPONSE_SCHEMA_VERSION);
  const systemInstruction = getSystemInstructionForVersion(promptVersion);
  const responseJsonSchema =
    responseSchemaVersion === EXP07_RESPONSE_SCHEMA_VERSION
      ? buildResponseJsonSchemaV2()
      : buildResponseJsonSchema();

  const regionMetaMap = new Map<string, Exp07MockJobMeta>();
  const mockProvider =
    mode === "mock-hybrid"
      ? (options.customMockProvider ?? new Exp07MockProvider("none", regionMetaMap))
      : null;
  const replaySourcePath =
    mode === "recorded-replay"
      ? path.resolve(options.replaySourcePath ?? "outputs/exp06/live-results.json")
      : null;
  const replayProvider =
    mode === "recorded-replay" ? new RecordedResponseReplayProvider(replaySourcePath!) : null;
  const budget = new RequestBudgetGuard(
    options.maxVisualRequests ?? 30,
    options.maxImageBytes ?? DEFAULT_OOXML_SECURITY_LIMITS.maxImageBytes,
    options.maxImagePixels ?? DEFAULT_OOXML_SECURITY_LIMITS.maxImagePixels
  );
  const seenRegionIds = new Set<string>();

  const unifiedSlides: UnifiedSlideResult[] = [];
  const orderedBlocks: UnifiedContentBlock[] = [];
  const auxiliaryBlocks: UnifiedContentBlock[] = [];
  const visualAssets: VisualAssetRecord[] = [];
  const allDecisions: NormalizationDecision[] = [];
  const warnings: string[] = [...pptx.warnings, ...pptx.limitations];

  let totalNativeBlocks = 0;
  let totalVisualCandidates = 0;
  let totalDecoSuppressed = 0;
  let totalResolvedVisuals = 0;
  let totalUnresolvedVisuals = 0;
  let totalMockResults = 0;
  let totalReplayResults = 0;
  let providerFailureCount = 0;
  let validationFailureCount = 0;
  let providerDurationMs = 0;
  let dedupLines = 0;
  let retainedVisualLines = 0;
  let visualJobsAttempted = 0;

  for (const slide of pptx.slides) {
    const slideTag = `s${String(slide.slideNumber).padStart(2, "0")}`;
    const slideBlocks: UnifiedContentBlock[] = [];
    const slideAssetIds: string[] = [];
    let slideNativeCount = 0;
    let slideVisualCandidates = 0;
    let slideDecoSuppressed = 0;
    let slideResolved = 0;
    let slideUnresolved = 0;
    let slideMock = 0;
    let slideReplay = 0;

    const slideNativeForDedup: NativeTextBlock[] = slide.textShapes.map((ts) => ({
      id: `slide${slide.slideNumber}-sp-${ts.shapeId}`,
      text: ts.text,
      bbox: ts.normalizedBbox ?? { x0: 0, y0: 0, x1: 1, y1: 1 },
    }));

    // 1. Native text shapes (titles, body boxes, shape labels)
    for (const ts of slide.textShapes) {
      slideNativeCount += 1;
      totalNativeBlocks += 1;
      const loc: SourceLocation = {
        format: "pptx",
        slideNumber: slide.slideNumber,
        slidePartPath: slide.slidePartPath,
        shapeId: ts.shapeId,
        shapeName: ts.shapeName,
        section: "slide-body",
      };
      slideBlocks.push({
        blockId: `${documentId}-${slideTag}-sp-${ts.shapeId}`,
        orderIndex: slideBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "native-text",
        text: ts.text,
        structuralRole: ts.role,
        isAuxiliary: false,
        provenance: {
          documentId,
          documentFilename: pptx.filename,
          documentSha256: pptx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: ts.normalizedBbox,
          coordinateGranularity: ts.normalizedBbox ? "slide-shape" : "slide-level",
          regionId: null,
          assetId: null,
          imageSha256: null,
          origin: "native-pptx-xml",
          provider: "ooxml-pptx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    }

    // 2. Native tables
    for (const tbl of slide.tables) {
      slideNativeCount += 1;
      totalNativeBlocks += 1;
      const loc: SourceLocation = {
        format: "pptx",
        slideNumber: slide.slideNumber,
        slidePartPath: slide.slidePartPath,
        shapeId: tbl.shapeId,
        shapeName: tbl.shapeName,
        section: "slide-body",
      };
      slideBlocks.push({
        blockId: `${documentId}-${slideTag}-tbl-${tbl.shapeId}`,
        orderIndex: slideBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "table",
        table: {
          caption: tbl.shapeName,
          headers: tbl.headers,
          headerCells: tbl.headerCells.some((c) => c.colSpan > 1 || c.rowSpan > 1)
            ? tbl.headerCells.map((c) => ({
                displayText: c.displayText,
                status: c.status,
                rowSpan: c.rowSpan,
                colSpan: c.colSpan,
              }))
            : undefined,
          rows: tbl.rows.map((r) =>
            r.map((c) => ({
              displayText: c.displayText,
              status: c.status,
              rowSpan: c.rowSpan,
              colSpan: c.colSpan,
            }))
          ),
          hasMergedCells: tbl.hasMergedCells,
        },
        provenance: {
          documentId,
          documentFilename: pptx.filename,
          documentSha256: pptx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: tbl.normalizedBbox,
          coordinateGranularity: tbl.normalizedBbox ? "slide-shape" : "slide-level",
          regionId: null,
          assetId: null,
          imageSha256: null,
          origin: "native-pptx-xml",
          provider: "ooxml-pptx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    }

    // 3. Native XML charts (exact cached categories/values recovered locally without AI!)
    for (const ch of slide.charts) {
      slideNativeCount += 1;
      totalNativeBlocks += 1;
      const loc: SourceLocation = {
        format: "pptx",
        slideNumber: slide.slideNumber,
        slidePartPath: slide.slidePartPath,
        shapeId: ch.shapeId,
        shapeName: ch.shapeName,
        section: "slide-body",
      };
      const allCats = ch.series[0]?.categories ?? [];
      const exactValues = ch.series.flatMap((s) =>
        s.values.map((v, i) => `${s.name}[${s.categories[i] ?? i}] = ${v}`)
      );
      slideBlocks.push({
        blockId: `${documentId}-${slideTag}-chart-${ch.shapeId}`,
        orderIndex: slideBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "chart-observation",
        chartObservations: [
          {
            chartType: ch.chartType,
            title: ch.title,
            axes: [
              {
                axisRole: "x",
                label: null,
                units: null,
                tickLabels: allCats,
              },
            ],
            seriesLabels: ch.series.map((s) => s.name),
            observableTrends: [],
            approximatedValues: exactValues,
            uncertain: false,
          },
        ],
        optionalInterpretation: null,
        unreadableOrUncertain: [],
        extractionLimitations: [
          `Chart data recovered directly from native OOXML chart cache (${ch.chartPartPath}); visual chart styling/annotations are not rendered.`,
        ],
        provenance: {
          documentId,
          documentFilename: pptx.filename,
          documentSha256: pptx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: ch.normalizedBbox,
          coordinateGranularity: ch.normalizedBbox ? "slide-shape" : "slide-level",
          regionId: null,
          assetId: null,
          relationshipId: ch.relationshipId,
          imageSha256: null,
          origin: "native-pptx-chart",
          provider: "ooxml-pptx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    }

    // 4. Native shape connector topology (when slide has editable flowchart connectors)
    if (slide.connectors.length > 0) {
      slideNativeCount += 1;
      totalNativeBlocks += 1;
      const loc: SourceLocation = {
        format: "pptx",
        slideNumber: slide.slideNumber,
        slidePartPath: slide.slidePartPath,
        section: "slide-body",
      };
      const connectedShapeIds = new Set<string>();
      for (const cx of slide.connectors) {
        if (cx.fromShapeId) connectedShapeIds.add(cx.fromShapeId);
        if (cx.toShapeId) connectedShapeIds.add(cx.toShapeId);
      }
      const nodeShapes = slide.textShapes.filter((ts) => connectedShapeIds.has(ts.shapeId));
      const obsComponents = nodeShapes.map((ts) => ({
        id: ts.shapeId,
        label: ts.text,
        componentType: "pptx-editable-shape",
        approximatedValue: null,
      }));
      const obsRels = slide.connectors.map((cx) => ({
        from: cx.fromShapeId ?? "unattached-start",
        to: cx.toShapeId ?? "unattached-end",
        relationType: "pptx-connector",
        label: cx.shapeName,
        direction:
          cx.hasStartArrow && cx.hasEndArrow
            ? ("bidirectional" as const)
            : cx.hasEndArrow || cx.hasStartArrow
              ? ("directed" as const)
              : ("undirected" as const),
      }));

      slideBlocks.push({
        blockId: `${documentId}-${slideTag}-native-flowchart`,
        orderIndex: slideBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "figure-description",
        contentClassification: "flowchart",
        observableComponents: obsComponents,
        observableRelationships: obsRels,
        optionalInterpretation: null,
        unreadableOrUncertain: [],
        extractionLimitations: [
          "Recovered native PPTX shape nodes and connector IDs (a:stCxn/a:endCxn); exact visual geometry requires PDF-export fallback.",
        ],
        rawValidatedObservation: {
          regionId: `${docSlug}-${slideTag}-native-flowchart`,
          contentClassification: "flowchart",
          newlyRecoveredText: nodeShapes.map((n) => n.text),
          mathematicalExpressions: [],
          tables: [],
          observableComponents: obsComponents,
          observableRelationships: obsRels,
          chartObservations: [],
          optionalInterpretation: null,
          unreadableOrUncertain: [],
          extractionLimitations: [
            "Native OOXML connector graph extracted without Office rendering.",
          ],
        },
        provenance: {
          documentId,
          documentFilename: pptx.filename,
          documentSha256: pptx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: null,
          coordinateGranularity: "slide-level",
          regionId: `${docSlug}-${slideTag}-native-flowchart`,
          assetId: null,
          imageSha256: null,
          origin: "native-pptx-xml",
          provider: "ooxml-pptx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    }

    // 5. Embedded raster images (skipping repeated decorative logos)
    for (const img of slide.images) {
      if (img.isDecorative) {
        slideDecoSuppressed += 1;
        totalDecoSuppressed += 1;
        continue;
      }

      slideVisualCandidates += 1;
      totalVisualCandidates += 1;

      const loc: SourceLocation = {
        format: "pptx",
        slideNumber: slide.slideNumber,
        slidePartPath: slide.slidePartPath,
        shapeId: img.shapeId,
        shapeName: img.shapeName,
        section: "slide-body",
      };
      const assetId = `asset-pptx-${slideTag}-${String(slideAssetIds.length + 1).padStart(2, "0")}`;
      const regionId = `${docSlug}-${slideTag}-pic-${img.shapeId}`;
      const absAssetPath = img.savedRelativePath ? path.join(assetsDir, img.savedRelativePath) : "";
      const filePresent = Boolean(absAssetPath && fs.existsSync(absAssetPath));

      const asset: VisualAssetRecord = {
        assetId,
        documentId,
        documentSha256: pptx.fileHashSha256,
        physicalPageNumber: null,
        sourceLocation: loc,
        regionId,
        visualKind: "embedded-image",
        assetKind: "embedded-media",
        relativePath: img.savedRelativePath ?? "",
        mimeType: img.inspected.mimeType,
        relationshipId: img.relationshipId,
        sourcePartPath: img.mediaPartPath,
        placement: "slide-picture",
        associatedCaption: img.altText,
        supportedForMultimodalVision: img.inspected.supportedForMultimodalVision,
        imageSha256: img.imageSha256,
        pixelWidth: img.inspected.widthPx ?? 0,
        pixelHeight: img.inspected.heightPx ?? 0,
        encodedBytes: img.encodedBytes,
        dpi: null,
        nativeSourceDpi: null,
        upscaledFromNative: null,
        normalizedBbox: img.normalizedBbox,
        filePresent,
      };
      visualAssets.push(asset);
      slideAssetIds.push(assetId);
      regionMetaMap.set(regionId, {
        visualKind: "embedded-image",
        nearbyCaption: img.altText ?? undefined,
      });

      if (
        mode !== "native-only" &&
        (img.inspected.supportedForMultimodalVision ||
          (CONVERTIBLE_RASTER_MIMES.has(img.inspected.mimeType) &&
            !img.inspected.exceedsPixelLimit &&
            !img.inspected.exceedsByteLimit))
      ) {
        visualJobsAttempted += 1;
      }

      const jobRes = await runOfficeVisualJob({
        job: {
          regionId,
          visualKind: "embedded-image",
          asset,
          assetAbsPath: absAssetPath,
          sourceLocation: loc,
          coordinateGranularity: img.normalizedBbox ? "slide-shape" : "slide-level",
          normalizedBbox: img.normalizedBbox,
          nearbyCaption: img.altText,
          contextNativeBlocks: slideNativeForDedup,
          pageOrSlideNumForDedup: slide.slideNumber,
        },
        documentId,
        filename: pptx.filename,
        documentSha256: pptx.fileHashSha256,
        mode,
        modelId,
        promptVersion,
        responseSchemaVersion,
        systemInstruction,
        responseJsonSchema,
        thinkingLevel: options.thinkingLevel ?? ThinkingLevel.LOW,
        mediaResolution: options.mediaResolution ?? MediaResolution.MEDIA_RESOLUTION_HIGH,
        temperature: options.temperature ?? 0,
        maxOutputTokens: options.maxOutputTokens ?? 2048,
        requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
        budget,
        seenRegionIds,
        mockProvider,
        replayProvider,
        abortSignal: options.abortSignal,
      });

      providerDurationMs += jobRes.providerMs;
      warnings.push(...jobRes.warnings);
      allDecisions.push(...jobRes.decisions);
      dedupLines += jobRes.dedupCount;
      retainedVisualLines += jobRes.retainedCount;
      if (jobRes.providerFailed) providerFailureCount += 1;
      if (jobRes.validationFailed) validationFailureCount += 1;
      if (jobRes.outcome === "resolved-mock") {
        slideResolved += 1;
        slideMock += 1;
        totalResolvedVisuals += 1;
        totalMockResults += 1;
      } else if (jobRes.outcome === "resolved-replay") {
        slideResolved += 1;
        slideReplay += 1;
        totalResolvedVisuals += 1;
        totalReplayResults += 1;
      } else {
        slideUnresolved += 1;
        totalUnresolvedVisuals += 1;
      }
      for (const b of jobRes.blocks) {
        slideBlocks.push({ ...b, orderIndex: slideBlocks.length });
      }
    }

    // 6. Explicit unsupported OOXML visuals (SmartArt, OLE, grouped-shape layout, editable flowchart rendering warning, external links)
    for (const uv of slide.unsupportedVisuals) {
      slideVisualCandidates += 1;
      slideUnresolved += 1;
      totalVisualCandidates += 1;
      totalUnresolvedVisuals += 1;
      const loc: SourceLocation = {
        format: "pptx",
        slideNumber: slide.slideNumber,
        slidePartPath: slide.slidePartPath,
        shapeId: uv.shapeId,
        shapeName: uv.shapeName,
        section: "slide-body",
      };
      const state: UnresolvedVisualReasonCode =
        uv.featureKind === "external-media-link"
          ? "external-media-blocked"
          : uv.featureKind === "missing-media-part"
            ? "missing-visual-asset"
            : uv.featureKind === "unsupported-media-format"
              ? "unsupported-media-format"
              : "unsupported-ooxml-visual";
      slideBlocks.push({
        blockId: `${documentId}-${slideTag}-unsup-${uv.shapeId}`,
        orderIndex: slideBlocks.length,
        physicalPageNumber: null,
        sourceLocation: loc,
        blockType: "unresolved-visual",
        visualKind: "uncertain",
        resolutionState: state,
        reason: uv.summary,
        errorDetail: uv.featureKind,
        provenance: {
          documentId,
          documentFilename: pptx.filename,
          documentSha256: pptx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: loc,
          normalizedBbox: uv.normalizedBbox,
          coordinateGranularity: uv.normalizedBbox ? "slide-shape" : "slide-level",
          regionId: `${docSlug}-${slideTag}-${uv.shapeId}`,
          assetId: null,
          relationshipId: uv.relationshipId ?? null,
          imageSha256: null,
          origin: "unresolved-visual-asset",
          provider: "ooxml-pptx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      });
    }

    // 7. Speaker notes strictly attributed separately from slide body
    let speakerNotesBlock: UnifiedSlideResult["speakerNotesBlock"] = null;
    if (slide.speakerNotes) {
      const notesLoc: SourceLocation = {
        format: "pptx",
        slideNumber: slide.slideNumber,
        slidePartPath: slide.notesPartPath ?? slide.slidePartPath,
        section: "speaker-notes",
      };
      speakerNotesBlock = {
        blockId: `${documentId}-${slideTag}-speaker-notes`,
        orderIndex: auxiliaryBlocks.length,
        physicalPageNumber: null,
        sourceLocation: notesLoc,
        blockType: "native-text",
        text: slide.speakerNotes,
        structuralRole: "speaker-notes",
        isAuxiliary: true,
        provenance: {
          documentId,
          documentFilename: pptx.filename,
          documentSha256: pptx.fileHashSha256,
          physicalPageNumber: null,
          sourceLocation: notesLoc,
          normalizedBbox: null,
          coordinateGranularity: "slide-level",
          regionId: null,
          assetId: null,
          imageSha256: null,
          origin: "native-pptx-xml",
          provider: "ooxml-pptx-adapter",
          extractionMode: mode,
          modelId: null,
          returnedModelVersion: null,
          promptVersion: null,
          responseSchemaVersion: null,
          replayedFromRecordedAt: null,
          isMockDerived: false,
          isNewLiveInference: false,
        },
      };
      auxiliaryBlocks.push(speakerNotesBlock);
    }

    let slideStatus: UnifiedSlideResult["slideStatus"];
    if (slide.isBlankSlide) {
      slideStatus = "blank-slide";
    } else if (slideUnresolved > 0) {
      slideStatus = "partial-unresolved";
    } else if (slideMock > 0) {
      slideStatus = "mock-derived";
    } else if (slideVisualCandidates === 0) {
      slideStatus = "native-complete";
    } else {
      slideStatus = "hybrid-complete";
    }

    unifiedSlides.push({
      slideNumber: slide.slideNumber,
      slidePartPath: slide.slidePartPath,
      slideRelationshipId: slide.slideRelationshipId,
      slideStatus,
      nativeBlockCount: slideNativeCount,
      visualCandidateCount: slideVisualCandidates,
      decorativeSuppressedCount: slideDecoSuppressed,
      resolvedVisualCount: slideResolved,
      unresolvedVisualCount: slideUnresolved,
      mockVisualCount: slideMock,
      replayedVisualCount: slideReplay,
      assetIds: slideAssetIds,
      blocks: slideBlocks,
      speakerNotesBlock,
      warnings: slide.warnings,
    });

    for (const b of slideBlocks) {
      orderedBlocks.push({ ...b, orderIndex: orderedBlocks.length });
    }
  }

  const containsMockDerivedContent = totalMockResults > 0;
  const containsRecordedReplayContent = totalReplayResults > 0;
  if (containsMockDerivedContent) {
    warnings.push(
      `PPTX contains ${totalMockResults} deterministic mock-derived visual observation(s); not real extracted content.`
    );
  }

  const nonBlankSlides = unifiedSlides.filter((s) => s.slideStatus !== "blank-slide").length;
  const statusReasons: string[] = [];
  let extractionStatus: UnifiedExtractionStatus;

  if (unifiedSlides.length === 0 || (nonBlankSlides === 0 && auxiliaryBlocks.length === 0)) {
    extractionStatus = "unusable";
    statusReasons.push("Presentation contains zero non-blank slides or extractable content.");
  } else if (totalNativeBlocks === 0 && totalResolvedVisuals === 0) {
    extractionStatus = "unusable";
    statusReasons.push("Presentation recovered zero usable native text or visual content.");
  } else if (totalUnresolvedVisuals === 0 && !containsMockDerivedContent) {
    extractionStatus = "ready";
    statusReasons.push(
      `Extracted ${totalNativeBlocks} native slide block(s) across ${unifiedSlides.length} slide(s) (${unifiedSlides.length - nonBlankSlides} blank slide(s) handled cleanly) with 0 unresolved visuals.`
    );
  } else {
    extractionStatus = "partial";
    if (totalUnresolvedVisuals > 0) {
      statusReasons.push(
        `${totalUnresolvedVisuals}/${totalVisualCandidates} slide visual/unsupported element(s) remain unresolved while ${totalNativeBlocks} native block(s) across ${unifiedSlides.length} slide(s) were preserved.`
      );
    }
    if (containsMockDerivedContent) {
      statusReasons.push(
        `${totalMockResults} embedded slide image(s) populated by deterministic mock provider (cannot mark 'ready').`
      );
    }
  }

  const totalDurationMs = Number((performance.now() - startTotal).toFixed(2));
  const generatedAt = new Date().toISOString();

  const document: UnifiedDocumentResult = {
    schemaVersion: EXP07_DOCUMENT_SCHEMA_VERSION,
    documentId,
    originalFilename: pptx.filename,
    fileHashSha256: pptx.fileHashSha256,
    fileSizeBytes: pptx.fileSizeBytes,
    documentFormat:
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    physicalPageCount: null,
    slideCount: unifiedSlides.length,
    executionMode: mode,
    containsMockDerivedContent,
    containsRecordedReplayContent,
    extractionStatus,
    statusReasons,
    routingConfig,
    providerConfigSummary: {
      providerName:
        mode === "native-only"
          ? "ooxml-pptx-adapter"
          : mode === "recorded-replay"
            ? "recorded-exp06-live-replay"
            : (mockProvider?.providerName ?? "deterministic-mock-v2"),
      modelId: mode === "native-only" ? null : modelId,
      promptVersion: mode === "native-only" ? null : promptVersion,
      responseSchemaVersion: mode === "native-only" ? null : responseSchemaVersion,
      replaySourcePath,
    },
    generatedAt,
    pages: [],
    slides: unifiedSlides,
    auxiliaryBlocks,
    orderedBlocks,
    visualAssets,
    normalizationDecisions: allDecisions,
    warnings,
    metrics: {
      totalDurationMs,
      nativeExtractionDurationMs: pptx.processingDurationMs,
      providerExecutionDurationMs: Number(providerDurationMs.toFixed(2)),
      physicalPageCount: 0,
      nativeBlockCount: totalNativeBlocks,
      visualCandidateCount: totalVisualCandidates,
      decorativeSuppressedCount: totalDecoSuppressed,
      visualJobsAttempted,
      resolvedVisualCount: totalResolvedVisuals,
      unresolvedVisualCount: totalUnresolvedVisuals,
      mockResultCount: totalMockResults,
      replayResultCount: totalReplayResults,
      providerFailureCount,
      validationFailureCount,
      missingAssetCount: visualAssets.filter((a) => !a.filePresent).length,
      associatedAssetCount: visualAssets.length,
      deduplicatedTextLineCount: dedupLines,
      retainedVisualTextLineCount: retainedVisualLines,
      newExternalApiCallsMade: 0,
      currentRunApiCostMyr: 0,
      historicalReplayedUsage: null,
      capturedModalityBreakdowns: [],
    },
  };

  const assetManifest: VisualAssetManifest = {
    schemaVersion: EXP07_ASSET_MANIFEST_VERSION,
    documentId,
    originalFilename: pptx.filename,
    fileHashSha256: pptx.fileHashSha256,
    generatedAt,
    assetRootDir: assetsDir,
    assetCount: visualAssets.length,
    missingAssetCount: visualAssets.filter((a) => !a.filePresent).length,
    assets: visualAssets,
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

  return { document, assetManifest, documentOutputPath, assetManifestOutputPath };
}

/**
 * Unified multi-format experimental ingestion entry point (PDF, DOCX, PPTX).
 * Detects actual file format from magic bytes & OOXML package structure (never trusting extension alone)
 * and routes cleanly to the format-specific adapter beneath the shared normalization/status pipeline.
 */
export async function ingestDocumentHybrid(
  filePath: string,
  options: UnifiedIngestionOptions
): Promise<HybridIngestionOutput> {
  const start = performance.now();
  const absPath = path.resolve(filePath);
  const filename = path.basename(absPath);
  const routingConfig: RoutingStrategyConfig = {
    defaultLocalizedApproach: options.routingConfig?.defaultLocalizedApproach ?? "B-crop-only",
    densePageRegionThreshold: options.routingConfig?.densePageRegionThreshold ?? null,
    includeUncertainRegions: options.routingConfig?.includeUncertainRegions ?? true,
    enableContextForUncaptionedOnly: options.routingConfig?.enableContextForUncaptionedOnly ?? false,
  };

  try {
    const { detection, ooxmlPackage } = detectDocumentFormatFromBytes(
      absPath,
      options.ooxmlSecurityLimits,
      options.abortSignal
    );

    let res: HybridIngestionOutput;
    if (detection.detectedKind === "pdf") {
      res = await ingestPdfHybrid(absPath, options);
    } else if (detection.detectedKind === "docx") {
      res = await ingestDocxHybrid(absPath, options, ooxmlPackage);
    } else {
      res = await ingestPptxHybrid(absPath, options, ooxmlPackage);
    }

    if (detection.warnings.length > 0) {
      res.document.warnings.unshift(...detection.warnings);
      if (res.documentOutputPath && fs.existsSync(res.documentOutputPath)) {
        fs.writeFileSync(res.documentOutputPath, JSON.stringify(res.document, null, 2));
      }
    }
    return res;
  } catch (err) {
    const codePrefix = err instanceof OoxmlSecurityError ? `[${err.code}] ` : "";
    const msg = `${codePrefix}${err instanceof Error ? err.message : String(err)}`;
    const ext = path.extname(filename).toLowerCase();
    const fallbackMime: DocumentFormatMime =
      ext === ".docx"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : ext === ".pptx"
          ? "application/vnd.openxmlformats-officedocument.presentationml.presentation"
          : "application/pdf";
    return buildUnusableOfficeOutput({
      filename,
      fileSizeBytes: fs.existsSync(absPath) ? fs.statSync(absPath).size : 0,
      fileHashSha256: "",
      documentFormat: fallbackMime,
      mode: options.mode,
      routingConfig,
      reason: msg,
      durationMs: performance.now() - start,
    });
  }
}
