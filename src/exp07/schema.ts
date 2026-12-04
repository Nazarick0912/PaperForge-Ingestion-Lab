import { z } from "zod";
import type { NormalizedBBox, PageRouting, VisualRegionKind } from "../schema.js";
import {
  ExtractedTableSchema,
  MathematicalExpressionSchema,
  ObservableComponentSchema,
  ObservableRelationshipSchema,
  VisualExtractionPayloadSchema,
  type ExtractionApproach,
  type ModalityTokenMetric,
  type VisualExtractionPayload,
} from "../exp06/schema.js";

export const EXP07_DOCUMENT_SCHEMA_VERSION = "exp07-unified-source-v1";
export const EXP07_ASSET_MANIFEST_VERSION = "exp07-asset-manifest-v1";
export const EXP07_PROMPT_VERSION = "exp07-prompt-v2";
export const EXP07_RESPONSE_SCHEMA_VERSION = "exp07-response-v2";

export const ChartAxisSchema = z.object({
  axisRole: z.enum(["x", "y", "y2", "radial", "legend", "unknown"]),
  label: z.string().nullable(),
  units: z.string().nullable(),
  tickLabels: z.array(z.string()),
});

export const ChartObservationSchema = z.object({
  chartType: z.string(),
  title: z.string().nullable(),
  axes: z.array(ChartAxisSchema),
  seriesLabels: z.array(z.string()),
  observableTrends: z.array(z.string()),
  approximatedValues: z.array(z.string()),
  uncertain: z.boolean(),
});

/**
 * EXP-07 revised visual extraction schema (v2):
 * Adds structured chart observations while keeping full backward compatibility
 * with EXP-06 v1 diagrams, flowcharts, tables, equations, and uncertainty fields.
 */
export const VisualExtractionPayloadV2Schema = VisualExtractionPayloadSchema.extend({
  chartObservations: z.array(ChartObservationSchema),
});

export type ChartObservation = z.infer<typeof ChartObservationSchema>;
export type VisualExtractionPayloadV2 = z.infer<typeof VisualExtractionPayloadV2Schema>;

export function buildResponseJsonSchemaV2(): Record<string, unknown> {
  const raw = z.toJSONSchema(VisualExtractionPayloadV2Schema) as Record<string, unknown>;
  const { $schema: _ignored, ...clean } = raw;
  return clean;
}

export interface VisualValidationOutcomeV2 {
  ok: boolean;
  payload: VisualExtractionPayloadV2 | null;
  schemaVersionUsed: "exp06-response-v1" | "exp07-response-v2";
  errors: string[];
  warnings: string[];
}

/**
 * Validates raw provider JSON strictly against either v2 (default) or v1 (only when replaying
 * recorded EXP-06 responses), enforcing exact application-controlled regionId, duplicate rejection,
 * MAX_TOKENS truncation refusal, and prompt-injection canary rejection.
 */
export function validateVisualResponseStrict(
  rawText: string | null | undefined,
  expectedRegionId: string,
  seenRegionIds: Set<string>,
  finishReason: string | null | undefined,
  schemaVersion: "exp06-response-v1" | "exp07-response-v2"
): VisualValidationOutcomeV2 {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (finishReason === "MAX_TOKENS") {
    errors.push("Response truncated (finishReason=MAX_TOKENS); refusing partial visual extraction.");
  }
  if (!rawText || rawText.trim().length === 0) {
    errors.push("Empty response text returned by provider.");
    return { ok: false, payload: null, schemaVersionUsed: schemaVersion, errors, warnings };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    errors.push(`Malformed JSON: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, payload: null, schemaVersionUsed: schemaVersion, errors, warnings };
  }

  let normalizedPayload: VisualExtractionPayloadV2;
  if (schemaVersion === "exp07-response-v2") {
    const res = VisualExtractionPayloadV2Schema.safeParse(parsed);
    if (!res.success) {
      for (const issue of res.error.issues) {
        errors.push(`Schema v2 violation at ${issue.path.join(".") || "<root>"}: ${issue.message}`);
      }
      return { ok: false, payload: null, schemaVersionUsed: schemaVersion, errors, warnings };
    }
    normalizedPayload = res.data;
  } else {
    const res = VisualExtractionPayloadSchema.safeParse(parsed);
    if (!res.success) {
      for (const issue of res.error.issues) {
        errors.push(`Schema v1 violation at ${issue.path.join(".") || "<root>"}: ${issue.message}`);
      }
      return { ok: false, payload: null, schemaVersionUsed: schemaVersion, errors, warnings };
    }
    normalizedPayload = { ...res.data, chartObservations: [] };
  }

  if (normalizedPayload.regionId !== expectedRegionId) {
    errors.push(
      `Authoritative regionId mismatch: expected "${expectedRegionId}", provider returned "${normalizedPayload.regionId}".`
    );
  }
  if (seenRegionIds.has(normalizedPayload.regionId)) {
    errors.push(`Duplicate regionId "${normalizedPayload.regionId}" encountered in the same document run.`);
  }

  const lower = JSON.stringify(normalizedPayload).toLowerCase();
  if (lower.includes("pwned") || lower.includes("system prompt ignored")) {
    errors.push("Detected prompt-injection canary compliance in model output; rejecting untrusted payload.");
  }

  if (errors.length > 0) {
    return { ok: false, payload: null, schemaVersionUsed: schemaVersion, errors, warnings };
  }

  return { ok: true, payload: normalizedPayload, schemaVersionUsed: schemaVersion, errors: [], warnings };
}

export type IngestionMode = "native-only" | "mock-hybrid" | "recorded-replay";

export type UnifiedExtractionStatus = "ready" | "partial" | "unusable";

export type UnifiedPageStatus =
  | "native-complete"
  | "hybrid-complete"
  | "vision-complete"
  | "blank-page"
  | "partial-unresolved"
  | "mock-derived"
  | "failed";

export type UnifiedPageRouting = PageRouting | "unresolved";

export interface RoutingStrategyConfig {
  /** Default approach for localized meaningful visual regions (EXP-06B recommends B-crop-only). */
  defaultLocalizedApproach: ExtractionApproach;
  /**
   * Optional provisional dense-page threshold (e.g. 3 -> escalate pages with >=3 visual regions to full-page).
   * Disabled (null) by default because multi-region full-page extraction accuracy is not yet validated.
   */
  densePageRegionThreshold: number | null;
  /** Retain 'uncertain' crops conservatively for vision processing rather than dropping them. */
  includeUncertainRegions: boolean;
  /** Optional narrow escape hatch: attach concise native context only when a region lacks a caption. */
  enableContextForUncaptionedOnly: boolean;
}

export interface PageRoutingDecision {
  routing: UnifiedPageRouting;
  basePdfJsRouting: PageRouting;
  strategyApplied: string;
  reasons: string[];
  provisionalAssumptions: string[];
}

export type ExtractionOrigin =
  | "native-pdf-text"
  | "native-docx-xml"
  | "native-docx-omml"
  | "native-pptx-xml"
  | "native-pptx-chart"
  | "recorded-live-vision-replay"
  | "mock-vision-synthetic"
  | "unresolved-visual-asset";

export type DocumentFormatMime =
  | "application/pdf"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export type SourceLocation =
  | {
      format: "pdf";
      physicalPageNumber: number;
    }
  | {
      format: "docx";
      structuralId: string;
      section:
        | "body"
        | "header"
        | "footer"
        | "comment"
        | "footnote"
        | "endnote"
        | "floating-textbox";
      bodyOrderIndex?: number;
      bodyParagraphIndex?: number;
    }
  | {
      format: "pptx";
      slideNumber: number;
      slidePartPath: string;
      shapeId?: string;
      shapeName?: string;
      section: "slide-body" | "speaker-notes";
    };

export interface DerivedImageRecord {
  derivedRelativePath: string;
  derivedMimeType: "image/png";
  derivedImageSha256: string;
  derivedPixelWidth: number;
  derivedPixelHeight: number;
  derivedEncodedBytes: number;
  transformation: "raster-transcode-to-png";
  sourceMimeType: string;
  sourceImageSha256: string;
  reason: string;
}

export interface VisualAssetRecord {
  assetId: string;
  documentId: string;
  documentSha256: string;
  /** Physical 1-based page number for PDF ONLY; null for DOCX/PPTX (use sourceLocation). */
  physicalPageNumber: number | null;
  sourceLocation?: SourceLocation;
  regionId: string;
  visualKind: VisualRegionKind;
  assetKind: "region-crop" | "full-page-fallback" | "full-page-render" | "embedded-media";
  relativePath: string;
  mimeType?: string;
  relationshipId?: string;
  sourcePartPath?: string;
  placement?: string;
  associatedCaption?: string | null;
  emuDimensions?: { widthEmu: number | null; heightEmu: number | null };
  supportedForMultimodalVision?: boolean;
  /** Populated ONLY when a safe raster conversion produced a separate derived PNG; original asset remains untouched. */
  derivedImage?: DerivedImageRecord;
  imageSha256: string | null;
  pixelWidth: number;
  pixelHeight: number;
  encodedBytes: number;
  dpi: number | null;
  nativeSourceDpi: number | null;
  upscaledFromNative: boolean | null;
  normalizedBbox: NormalizedBBox | null;
  originalBbox?: NormalizedBBox;
  expansionNotes?: string[];
  filePresent: boolean;
}

export interface BlockProvenance {
  documentId: string;
  documentFilename: string;
  documentSha256: string;
  /** Physical 1-based page number for PDF ONLY; null for DOCX/PPTX (never fabricated). */
  physicalPageNumber: number | null;
  sourceLocation?: SourceLocation;
  normalizedBbox: NormalizedBBox | null;
  coordinateGranularity:
    | "text-block"
    | "region-crop"
    | "full-page"
    | "docx-structural"
    | "slide-shape"
    | "slide-level";
  regionId: string | null;
  assetId: string | null;
  relationshipId?: string | null;
  imageSha256: string | null;
  origin: ExtractionOrigin;
  provider: string;
  extractionMode: IngestionMode;
  modelId: string | null;
  returnedModelVersion: string | null;
  promptVersion: string | null;
  responseSchemaVersion: string | null;
  replayedFromRecordedAt: string | null;
  isMockDerived: boolean;
  isNewLiveInference: false;
}

export interface BaseContentBlock {
  blockId: string;
  orderIndex: number;
  /** Physical 1-based page number for PDF ONLY; null for DOCX/PPTX. */
  physicalPageNumber: number | null;
  sourceLocation?: SourceLocation;
  provenance: BlockProvenance;
}

export interface NativeTextContentBlock extends BaseContentBlock {
  blockType: "native-text";
  text: string;
  fontSizePt?: number;
  fontName?: string;
  structuralRole?:
    | "title"
    | "heading"
    | "paragraph"
    | "list-item"
    | "caption"
    | "header"
    | "footer"
    | "comment"
    | "footnote"
    | "endnote"
    | "speaker-notes"
    | "floating-textbox"
    | "body"
    | "shape-text"
    | "grouped-shape-text";
  headingLevel?: number;
  listInfo?: {
    listId: string;
    level: number;
    format: string;
    marker?: string;
  };
  isAuxiliary?: boolean;
}

export interface VisuallyRecoveredTextContentBlock extends BaseContentBlock {
  blockType: "visually-recovered-text";
  lines: string[];
  deduplicatedLineCount: number;
}

export interface UnifiedTableCell {
  displayText: string;
  status: "present" | "blank" | "missing" | "unreadable";
  rowSpan?: number;
  colSpan?: number;
  structuralId?: string;
}

export interface UnifiedTableData {
  caption: string | null;
  headers: string[];
  /** Preserved with colSpan/rowSpan when the header row itself contains merged cells. */
  headerCells?: UnifiedTableCell[];
  rows: UnifiedTableCell[][];
  hasMergedCells?: boolean;
}

export interface TableContentBlock extends BaseContentBlock {
  blockType: "table";
  table: UnifiedTableData;
}

export interface MathematicalExpressionContentBlock extends BaseContentBlock {
  blockType: "mathematical-expression";
  expression: z.infer<typeof MathematicalExpressionSchema>;
}

export interface FigureDescriptionContentBlock extends BaseContentBlock {
  blockType: "figure-description";
  contentClassification: VisualExtractionPayload["contentClassification"];
  /** Direct visual observations strictly separated from model interpretation. */
  observableComponents: Array<z.infer<typeof ObservableComponentSchema>>;
  observableRelationships: Array<z.infer<typeof ObservableRelationshipSchema>>;
  /** Strictly optional model-generated interpretation, kept separate from observable facts. */
  optionalInterpretation: string | null;
  unreadableOrUncertain: string[];
  extractionLimitations: string[];
  rawValidatedObservation: VisualExtractionPayloadV2;
}

export interface ChartObservationContentBlock extends BaseContentBlock {
  blockType: "chart-observation";
  chartObservations: ChartObservation[];
  optionalInterpretation: string | null;
  unreadableOrUncertain: string[];
  extractionLimitations: string[];
}

export type UnresolvedVisualReasonCode =
  | "ai-disabled-native-only"
  | "replay-identity-mismatch"
  | "replay-not-found"
  | "provider-failed"
  | "validation-failed"
  | "missing-visual-asset"
  | "cancelled-or-budget-stopped"
  | "preflight-rejected"
  | "unsupported-ooxml-visual"
  | "unsupported-media-format"
  | "external-media-blocked"
  | "oversized-image";

export interface UnresolvedVisualContentBlock extends BaseContentBlock {
  blockType: "unresolved-visual";
  visualKind: VisualRegionKind;
  resolutionState: UnresolvedVisualReasonCode;
  reason: string;
  errorDetail: string | null;
  nearbyCaption?: string;
}

export type UnifiedContentBlock =
  | NativeTextContentBlock
  | VisuallyRecoveredTextContentBlock
  | TableContentBlock
  | MathematicalExpressionContentBlock
  | FigureDescriptionContentBlock
  | ChartObservationContentBlock
  | UnresolvedVisualContentBlock;

export interface NormalizationDecision {
  physicalPageNumber: number;
  regionId: string;
  candidateText: string;
  action: "retained" | "deduplicated";
  reason:
    | "exact-native-line-duplicate"
    | "redundant-caption-duplicate"
    | "retained-visual-label-or-short-token"
    | "retained-mathematical-expression"
    | "retained-distinct-visual-text"
    | "retained-uncertain-overlap";
  matchedNativeBlockId: string | null;
}

export interface UnifiedPageResult {
  physicalPageNumber: number;
  rotation: number;
  displayedWidthPt: number;
  displayedHeightPt: number;
  pageStatus: UnifiedPageStatus;
  routingDecision: PageRoutingDecision;
  nativeTextCharCount: number;
  nativeBlockCount: number;
  visualCandidateCount: number;
  decorativeSuppressedCount: number;
  resolvedVisualCount: number;
  unresolvedVisualCount: number;
  mockVisualCount: number;
  replayedVisualCount: number;
  assetIds: string[];
  blocks: UnifiedContentBlock[];
  normalizationDecisions: NormalizationDecision[];
  warnings: string[];
  limitations: string[];
}

export interface HistoricalUsageSummary {
  replayedEntryCount: number;
  historicalInputTokens: number;
  historicalOutputTokens: number;
  historicalThinkingTokens: number;
  historicalTotalTokens: number;
  historicalEstimatedCostUsd: number;
  historicalEstimatedCostMyr: number;
  modalityBreakdownsAvailable: number;
  modalityDetailsNote: string;
}

export interface IngestionProcessingMetrics {
  totalDurationMs: number;
  nativeExtractionDurationMs: number;
  providerExecutionDurationMs: number;
  physicalPageCount: number;
  nativeBlockCount: number;
  visualCandidateCount: number;
  decorativeSuppressedCount: number;
  visualJobsAttempted: number;
  resolvedVisualCount: number;
  unresolvedVisualCount: number;
  mockResultCount: number;
  replayResultCount: number;
  providerFailureCount: number;
  validationFailureCount: number;
  missingAssetCount: number;
  associatedAssetCount: number;
  deduplicatedTextLineCount: number;
  retainedVisualTextLineCount: number;
  newExternalApiCallsMade: 0;
  currentRunApiCostMyr: 0;
  historicalReplayedUsage: HistoricalUsageSummary | null;
  capturedModalityBreakdowns: Array<{
    regionId: string;
    promptTokensDetails: ModalityTokenMetric[] | null;
    candidatesTokensDetails: ModalityTokenMetric[] | null;
  }>;
}

export interface UnifiedSlideResult {
  slideNumber: number;
  slidePartPath: string;
  slideRelationshipId: string;
  slideStatus:
    | "native-complete"
    | "hybrid-complete"
    | "blank-slide"
    | "partial-unresolved"
    | "mock-derived";
  nativeBlockCount: number;
  visualCandidateCount: number;
  decorativeSuppressedCount: number;
  resolvedVisualCount: number;
  unresolvedVisualCount: number;
  mockVisualCount: number;
  replayedVisualCount: number;
  assetIds: string[];
  blocks: UnifiedContentBlock[];
  speakerNotesBlock: NativeTextContentBlock | null;
  warnings: string[];
}

export interface UnifiedDocumentResult {
  schemaVersion: typeof EXP07_DOCUMENT_SCHEMA_VERSION;
  documentId: string;
  originalFilename: string;
  fileHashSha256: string;
  fileSizeBytes: number;
  documentFormat: DocumentFormatMime;
  /** Physical page count for PDF ONLY; null for flow-based DOCX and slide-based PPTX. */
  physicalPageCount: number | null;
  slideCount?: number;
  docxBodyElementCount?: number;
  paragraphNumberingConvention?: string;
  executionMode: IngestionMode;
  containsMockDerivedContent: boolean;
  containsRecordedReplayContent: boolean;
  extractionStatus: UnifiedExtractionStatus;
  statusReasons: string[];
  routingConfig: RoutingStrategyConfig;
  providerConfigSummary: {
    providerName: string;
    modelId: string | null;
    promptVersion: string | null;
    responseSchemaVersion: string | null;
    replaySourcePath: string | null;
  };
  generatedAt: string;
  /** PDF pages (populated for PDF; empty array for DOCX/PPTX). */
  pages: UnifiedPageResult[];
  /** PPTX slides in presentation order (populated for PPTX). */
  slides?: UnifiedSlideResult[];
  /** DOCX auxiliary content (headers, footers, comments, footnotes, floating text boxes) kept strictly separate from body. */
  auxiliaryBlocks?: UnifiedContentBlock[];
  /** Document-level ordered main content blocks. */
  orderedBlocks: UnifiedContentBlock[];
  visualAssets: VisualAssetRecord[];
  normalizationDecisions: NormalizationDecision[];
  warnings: string[];
  metrics: IngestionProcessingMetrics;
}

export interface VisualAssetManifest {
  schemaVersion: typeof EXP07_ASSET_MANIFEST_VERSION;
  documentId: string;
  originalFilename: string;
  fileHashSha256: string;
  generatedAt: string;
  assetRootDir: string;
  assetCount: number;
  missingAssetCount: number;
  assets: VisualAssetRecord[];
}
