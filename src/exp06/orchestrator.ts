import fs from "node:fs";
import { performance } from "node:perf_hooks";
import type { NormalizedBBox } from "../schema.js";
import { isQuotaOrBillingError, type RequestBudgetGuard } from "./budget.js";
import {
  computeExtractionCacheKey,
  sha256Hex,
  type LocalExtractionCache,
} from "./cache.js";
import type { Exp06RuntimeConfig } from "./config.js";
import {
  buildExtractionUserPrompt,
  EXTRACTION_SYSTEM_INSTRUCTION,
} from "./prompts.js";
import type { VisualExtractionProvider } from "./provider.js";
import {
  buildResponseJsonSchema,
  PROMPT_VERSION,
  RESPONSE_SCHEMA_VERSION,
  validateExtractionResponse,
  type ExtractionApproach,
  type ExtractionAttemptResult,
  type ExtractionProvenance,
} from "./schema.js";

export interface PreparedExtractionJob {
  caseId: string;
  regionId: string;
  approach: ExtractionApproach;
  documentFilename: string;
  documentSha256: string;
  pageNumber: number;
  normalizedBbox: NormalizedBBox;
  imagePath: string;
  imageRelativePath: string;
  imageWidthPx: number;
  imageHeightPx: number;
  targetInstruction: string;
  relevantNativeContext: string | null;
  pageNativeCharCount: number;
}

export async function executeExtractionJob(
  job: PreparedExtractionJob,
  provider: VisualExtractionProvider,
  config: Exp06RuntimeConfig,
  budget: RequestBudgetGuard,
  cache: LocalExtractionCache | null,
  seenRegionIds: Set<string>,
  externalAbortSignal?: AbortSignal
): Promise<ExtractionAttemptResult> {
  const startMs = performance.now();
  const imageBuf = fs.existsSync(job.imagePath) ? fs.readFileSync(job.imagePath) : Buffer.alloc(0);
  const imageSha256 = sha256Hex(imageBuf);
  const contextText = job.approach === "C-crop-plus-context" ? job.relevantNativeContext : null;
  const contextSha256 = sha256Hex(contextText ?? "");

  const baseProvenance: ExtractionProvenance = {
    documentFilename: job.documentFilename,
    documentSha256: job.documentSha256,
    physicalPageNumber: job.pageNumber,
    normalizedBbox: job.normalizedBbox,
    regionId: job.regionId,
    imageSha256,
    imageRelativePath: job.imageRelativePath,
    approach: job.approach,
    provider: provider.providerName,
    requestedModel: config.modelId,
    returnedModelVersion: null,
    promptVersion: PROMPT_VERSION,
    responseSchemaVersion: RESPONSE_SCHEMA_VERSION,
    extractedAt: new Date().toISOString(),
    cacheHit: false,
    nativeTextPreservedSeparately: true,
  };

  const preservedNativeTextRef = {
    pageNumber: job.pageNumber,
    nativeCharCount: job.pageNativeCharCount,
    contextSnippetIncludedInPrompt: contextText,
    nativeTextAuthoritative: true as const,
  };

  // 1. Check local cache first (never counts as a new model inference request)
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

  if (cache) {
    const cached = cache.get(cacheKey, config.bypassCache);
    if (cached) {
      const validation = validateExtractionResponse(
        JSON.stringify(cached.payload),
        job.regionId,
        seenRegionIds,
        "STOP"
      );
      if (validation.ok && validation.payload) {
        seenRegionIds.add(validation.payload.regionId);
        return {
          caseId: job.caseId,
          regionId: job.regionId,
          approach: job.approach,
          outcome: "success",
          validationPassed: true,
          validationErrors: [],
          warnings: ["Served from validated local extraction cache; zero model inference executed."],
          errorMessage: null,
          provenance: {
            ...baseProvenance,
            provider: cached.provider,
            returnedModelVersion: cached.returnedModelVersion,
            cacheHit: true,
          },
          usage: {
            durationMs: Number((performance.now() - startMs).toFixed(2)),
            imageWidthPx: job.imageWidthPx,
            imageHeightPx: job.imageHeightPx,
            imageEncodedBytes: imageBuf.length,
            imageCount: 1,
            inputTokenCount: null,
            outputTokenCount: null,
            thinkingTokenCount: null,
            totalTokenCount: null,
            finishReason: "CACHE_HIT",
            usageSource: "cache-hit-no-inference",
            countedTowardRequestBudget: false,
          },
          extractedPayload: validation.payload,
          rawModelTextPreview: null,
          preservedNativeTextRef,
        };
      }
    }
  }

  // 2. Preflight checks (size, dimensions, budget, halt status)
  const preflight = budget.checkPreflight({
    byteLength: imageBuf.length,
    widthPx: job.imageWidthPx,
    heightPx: job.imageHeightPx,
  });

  if (!preflight.ok) {
    const isBudget =
      preflight.reason?.includes("budget exhausted") || preflight.reason?.includes("quota/billing");
    return {
      caseId: job.caseId,
      regionId: job.regionId,
      approach: job.approach,
      outcome: budget.isHalted()
        ? "quota-stopped"
        : isBudget
          ? "budget-exhausted"
          : "preflight-rejected",
      validationPassed: false,
      validationErrors: [],
      warnings: [],
      errorMessage: preflight.reason ?? "Preflight check failed",
      provenance: baseProvenance,
      usage: {
        durationMs: Number((performance.now() - startMs).toFixed(2)),
        imageWidthPx: job.imageWidthPx,
        imageHeightPx: job.imageHeightPx,
        imageEncodedBytes: imageBuf.length,
        imageCount: 1,
        inputTokenCount: null,
        outputTokenCount: null,
        thinkingTokenCount: null,
        totalTokenCount: null,
        finishReason: null,
        usageSource:
          provider.providerName === "@google/genai"
            ? "live-gemini-api"
            : "deterministic-mock-not-live",
        countedTowardRequestBudget: false,
      },
      extractedPayload: null,
      rawModelTextPreview: null,
      preservedNativeTextRef,
    };
  }

  // 3. Reserve 1 sequential attempt slot + wire explicit deadline & external cancellation
  budget.beginAttempt();

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request deadline (${config.requestTimeoutMs}ms) exceeded`));
  }, config.requestTimeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalAbortSignal?.reason ?? new Error("Cancelled by caller"));
  };
  if (externalAbortSignal) {
    if (externalAbortSignal.aborted) {
      onExternalAbort();
    } else {
      externalAbortSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    const userPrompt = buildExtractionUserPrompt({
      regionId: job.regionId,
      documentFilename: job.documentFilename,
      pageNumber: job.pageNumber,
      normalizedBbox: job.normalizedBbox,
      approach: job.approach,
      targetInstruction: job.targetInstruction,
      relevantNativeContext: contextText,
    });

    const rawResp = await provider.extract({
      caseId: job.caseId,
      regionId: job.regionId,
      approach: job.approach,
      modelId: config.modelId,
      systemInstruction: EXTRACTION_SYSTEM_INSTRUCTION,
      userPrompt,
      imageBase64: imageBuf.toString("base64"),
      imageMimeType: "image/png",
      responseJsonSchema: buildResponseJsonSchema(),
      thinkingLevel: config.thinkingLevel,
      mediaResolution: config.mediaResolution,
      temperature: config.temperature,
      maxOutputTokens: config.maxOutputTokens,
      deadlineMs: config.requestTimeoutMs,
      abortSignal: controller.signal,
    });

    const durationMs = Number((performance.now() - startMs).toFixed(2));
    const validation = validateExtractionResponse(
      rawResp.rawText,
      job.regionId,
      seenRegionIds,
      rawResp.finishReason
    );

    budget.finishAttempt(validation.ok, null);
    budget.logNetworkOperation({
      timestamp: new Date().toISOString(),
      operation: `generateContent(${job.caseId}:${job.approach})`,
      modelId: config.modelId,
      outcome: validation.ok ? "success" : "validation-failed",
      durationMs,
      countedTowardInferenceBudget: true,
    });

    if (validation.ok && validation.payload) {
      seenRegionIds.add(validation.payload.regionId);
      if (cache) {
        cache.set({
          cacheKey,
          cachedAt: new Date().toISOString(),
          keyInputs: {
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
          },
          provider: rawResp.providerName,
          returnedModelVersion: rawResp.returnedModelVersion,
          payload: validation.payload,
        });
      }
    }

    return {
      caseId: job.caseId,
      regionId: job.regionId,
      approach: job.approach,
      outcome: validation.ok ? "success" : "validation-failed",
      validationPassed: validation.ok,
      validationErrors: validation.errors,
      warnings: [...rawResp.warnings, ...validation.warnings],
      errorMessage: validation.ok ? null : validation.errors.join("; "),
      provenance: {
        ...baseProvenance,
        returnedModelVersion: rawResp.returnedModelVersion,
      },
      usage: {
        durationMs,
        imageWidthPx: job.imageWidthPx,
        imageHeightPx: job.imageHeightPx,
        imageEncodedBytes: imageBuf.length,
        imageCount: 1,
        inputTokenCount: rawResp.inputTokenCount,
        outputTokenCount: rawResp.outputTokenCount,
        thinkingTokenCount: rawResp.thinkingTokenCount,
        totalTokenCount: rawResp.totalTokenCount,
        finishReason: rawResp.finishReason,
        usageSource: rawResp.usageSource,
        countedTowardRequestBudget: true,
      },
      extractedPayload: validation.payload,
      rawModelTextPreview: validation.ok ? null : (rawResp.rawText?.slice(0, 400) ?? null),
      preservedNativeTextRef,
    };
  } catch (err) {
    const durationMs = Number((performance.now() - startMs).toFixed(2));
    const quotaErr = isQuotaOrBillingError(err);
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      controller.signal.aborted;

    budget.finishAttempt(false, quotaErr);
    const outcome = quotaErr
      ? "quota-stopped"
      : isAbort
        ? timedOut
          ? "timeout"
          : "cancelled"
        : "provider-error";

    const errMsg = err instanceof Error ? err.message : String(err);
    budget.logNetworkOperation({
      timestamp: new Date().toISOString(),
      operation: `generateContent(${job.caseId}:${job.approach})`,
      modelId: config.modelId,
      outcome,
      durationMs,
      countedTowardInferenceBudget: true,
    });

    return {
      caseId: job.caseId,
      regionId: job.regionId,
      approach: job.approach,
      outcome,
      validationPassed: false,
      validationErrors: [],
      warnings: [],
      errorMessage: errMsg,
      provenance: baseProvenance,
      usage: {
        durationMs,
        imageWidthPx: job.imageWidthPx,
        imageHeightPx: job.imageHeightPx,
        imageEncodedBytes: imageBuf.length,
        imageCount: 1,
        inputTokenCount: null,
        outputTokenCount: null,
        thinkingTokenCount: null,
        totalTokenCount: null,
        finishReason: null,
        usageSource:
          provider.providerName === "@google/genai"
            ? "live-gemini-api"
            : "deterministic-mock-not-live",
        countedTowardRequestBudget: true,
      },
      extractedPayload: null,
      rawModelTextPreview: null,
      preservedNativeTextRef,
    };
  } finally {
    clearTimeout(timer);
    if (externalAbortSignal) {
      externalAbortSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}
