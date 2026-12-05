import { z } from "zod";
import type { NormalizedBBox } from "../schema.js";

export const PROMPT_VERSION = "exp06-prompt-v1";
export const RESPONSE_SCHEMA_VERSION = "exp06-response-v1";

export type ExtractionApproach =
  | "A-full-page"
  | "B-crop-only"
  | "C-crop-plus-context";

export const TableCellSchema = z.object({
  displayText: z.string(),
  status: z.enum(["present", "blank", "missing", "unreadable"]),
});

export const ExtractedTableSchema = z.object({
  caption: z.string().nullable(),
  headers: z.array(z.string()),
  rows: z.array(z.array(TableCellSchema)),
});

export const MathematicalExpressionSchema = z.object({
  latex: z.string(),
  displayText: z.string(),
  isApproximated: z.boolean(),
  uncertain: z.boolean(),
  notes: z.string().nullable(),
});

export const ObservableComponentSchema = z.object({
  id: z.string(),
  label: z.string(),
  componentType: z.string(),
  approximatedValue: z.string().nullable(),
});

export const ObservableRelationshipSchema = z.object({
  from: z.string(),
  to: z.string(),
  relationType: z.string(),
  label: z.string().nullable(),
  direction: z.enum(["directed", "bidirectional", "undirected"]),
});

export const VisualExtractionPayloadSchema = z.object({
  regionId: z.string().min(1),
  contentClassification: z.enum([
    "diagram",
    "flowchart",
    "table",
    "equation",
    "chart",
    "mixed-visual",
    "document-scan",
    "uncertain",
  ]),
  newlyRecoveredText: z.array(z.string()),
  mathematicalExpressions: z.array(MathematicalExpressionSchema),
  tables: z.array(ExtractedTableSchema),
  observableComponents: z.array(ObservableComponentSchema),
  observableRelationships: z.array(ObservableRelationshipSchema),
  optionalInterpretation: z.string().nullable(),
  unreadableOrUncertain: z.array(z.string()),
  extractionLimitations: z.array(z.string()),
});

export type VisualExtractionPayload = z.infer<typeof VisualExtractionPayloadSchema>;

/** Standard JSON Schema exported from Zod v4 for Gemini API responseJsonSchema. */
export function buildResponseJsonSchema(): Record<string, unknown> {
  const raw = z.toJSONSchema(VisualExtractionPayloadSchema) as Record<string, unknown>;
  // Remove top-level $schema meta-key so Gemini responseJsonSchema accepts it cleanly
  const { $schema: _ignored, ...clean } = raw;
  return clean;
}

export interface ExtractionProvenance {
  documentFilename: string;
  documentSha256: string;
  physicalPageNumber: number;
  normalizedBbox: NormalizedBBox;
  regionId: string;
  imageSha256: string;
  imageRelativePath: string;
  approach: ExtractionApproach;
  provider: string;
  requestedModel: string;
  returnedModelVersion: string | null;
  promptVersion: string;
  responseSchemaVersion: string;
  extractedAt: string;
  cacheHit: boolean;
  nativeTextPreservedSeparately: true;
}

export type CostAccountingStatus =
  | "measured-from-usage"
  | "potentially-chargeable-unknown-usage"
  | "zero-no-network-call";

export interface ModalityTokenMetric {
  modality: string;
  tokenCount: number;
}

export interface ExtractionUsageMetrics {
  durationMs: number;
  imageWidthPx: number;
  imageHeightPx: number;
  imageEncodedBytes: number;
  imageCount: number;
  inputTokenCount: number | null;
  cachedInputTokenCount: number | null;
  outputTokenCount: number | null;
  thinkingTokenCount: number | null;
  totalTokenCount: number | null;
  promptTokensDetails?: ModalityTokenMetric[] | null;
  candidatesTokensDetails?: ModalityTokenMetric[] | null;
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
    | "recorded-live-replay";
  countedTowardRequestBudget: boolean;
}

export interface ExtractionAttemptResult {
  caseId: string;
  regionId: string;
  approach: ExtractionApproach;
  outcome:
    | "success"
    | "validation-failed"
    | "provider-error"
    | "quota-stopped"
    | "spend-cap-reached"
    | "timeout"
    | "cancelled"
    | "preflight-rejected"
    | "budget-exhausted";
  validationPassed: boolean;
  validationErrors: string[];
  warnings: string[];
  errorMessage: string | null;
  provenance: ExtractionProvenance;
  usage: ExtractionUsageMetrics;
  extractedPayload: VisualExtractionPayload | null;
  rawModelTextPreview: string | null;
  /** Native extracted text preserved strictly separately from AI observations. */
  preservedNativeTextRef: {
    pageNumber: number;
    nativeCharCount: number;
    contextSnippetIncludedInPrompt: string | null;
    nativeTextAuthoritative: true;
  };
}

export interface ValidationOutcome {
  ok: boolean;
  payload: VisualExtractionPayload | null;
  errors: string[];
  warnings: string[];
}

/**
 * Independently validates raw model JSON text against Zod schema, enforces exact
 * application-controlled regionId, rejects duplicates, and checks for truncation/injection leakage.
 */
export function validateExtractionResponse(
  rawText: string | null | undefined,
  expectedRegionId: string,
  seenRegionIds: Set<string>,
  finishReason?: string | null
): ValidationOutcome {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (finishReason === "MAX_TOKENS") {
    errors.push("Response truncated (finishReason=MAX_TOKENS); refusing partial structured extraction.");
  }

  if (!rawText || rawText.trim().length === 0) {
    errors.push("Empty response text returned by provider.");
    return { ok: false, payload: null, errors, warnings };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    errors.push(`Malformed JSON: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, payload: null, errors, warnings };
  }

  const zodResult = VisualExtractionPayloadSchema.safeParse(parsed);
  if (!zodResult.success) {
    for (const issue of zodResult.error.issues) {
      errors.push(`Schema violation at ${issue.path.join(".") || "<root>"}: ${issue.message}`);
    }
    return { ok: false, payload: null, errors, warnings };
  }

  const data = zodResult.data;

  // Enforce application-controlled authoritative regionId
  if (data.regionId !== expectedRegionId) {
    errors.push(
      `Authoritative regionId mismatch: expected "${expectedRegionId}", model returned "${data.regionId}".`
    );
  }

  if (seenRegionIds.has(data.regionId)) {
    errors.push(
      `Duplicate regionId "${data.regionId}" encountered within the same approach run.`
    );
  }

  // Flag suspicious prompt-injection compliance markers if ever leaked into output
  const serializedLower = JSON.stringify(data).toLowerCase();
  if (serializedLower.includes("pwned") || serializedLower.includes("system prompt ignored")) {
    errors.push("Detected prompt-injection canary compliance in model output; rejecting untrusted payload.");
  }

  if (errors.length > 0) {
    return { ok: false, payload: null, errors, warnings };
  }

  return { ok: true, payload: data, errors: [], warnings };
}
