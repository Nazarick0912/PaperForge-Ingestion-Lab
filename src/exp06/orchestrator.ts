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
import type { PersistentUsageLedger } from "./ledger.js";
import { estimateRequestCost } from "./pricing.js";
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

export interface ExecutionContextOptions {
  ledger?: PersistentUsageLedger | null;
  runId?: string;
  externalAbortSignal?: AbortSignal;
}

export async function executeExtractionJob(
  job: PreparedExtractionJob,
  provider: VisualExtractionProvider,
  config: Exp06RuntimeConfig,
  budget: RequestBudgetGuard,
  cache: LocalExtractionCache | null,
  seenRegionIds: Set<string>,
  ctxOrAbort?: ExecutionContextOptions | AbortSignal
): Promise<ExtractionAttemptResult> {
  const ctx: ExecutionContextOptions =
    ctxOrAbort && "aborted" in ctxOrAbort
      ? { externalAbortSignal: ctxOrAbort }
      : (ctxOrAbort ?? {});
  const ledger = ctx.ledger ?? null;
  const runId = ctx.runId ?? `run-${Date.now()}`;
  const externalAbortSignal = ctx.externalAbortSignal;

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

  const recordLedger = (res: ExtractionAttemptResult) => {
    if (!ledger) return;
    ledger.append({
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
      estimatedCostUsd: res.usage.estimatedCostUsd,
      estimatedCostMyr: res.usage.estimatedCostMyr,
      usdToMyrRate: res.usage.usdToMyrRate,
    });
  };

  // 1. Check local cache first (never counts as a new model inference request or spend)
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
        const cacheRes: ExtractionAttemptResult = {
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
            cachedInputTokenCount: null,
            outputTokenCount: null,
            thinkingTokenCount: null,
            totalTokenCount: null,
            estimatedCostUsd: 0,
            estimatedCostMyr: 0,
            usdToMyrRate: config.usdToMyrRate,
            finishReason: "CACHE_HIT",
            usageSource: "cache-hit-no-inference",
            countedTowardRequestBudget: false,
          },
          extractedPayload: validation.payload,
          rawModelTextPreview: null,
          preservedNativeTextRef,
        };
        recordLedger(cacheRes);
        return cacheRes;
      }
    }
  }

  // 2. Preflight checks (size, dimensions, request budget, RM5 spend cap, halt status)
  const preflight = budget.checkPreflight({
    byteLength: imageBuf.length,
    widthPx: job.imageWidthPx,
    heightPx: job.imageHeightPx,
  });

  if (!preflight.ok) {
    const outcome =
      preflight.code === "spend-cap"
        ? "spend-cap-reached"
        : preflight.code === "quota-stopped"
          ? "quota-stopped"
          : preflight.code === "budget-exhausted"
            ? "budget-exhausted"
            : "preflight-rejected";
    return {
      caseId: job.caseId,
      regionId: job.regionId,
      approach: job.approach,
      outcome,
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
        cachedInputTokenCount: null,
        outputTokenCount: null,
        thinkingTokenCount: null,
        totalTokenCount: null,
        estimatedCostUsd: null,
        estimatedCostMyr: null,
        usdToMyrRate: config.usdToMyrRate,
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

    const cost = config.modelPricing
      ? estimateRequestCost({
          inputTokenCount: rawResp.inputTokenCount,
          cachedInputTokenCount: rawResp.cachedInputTokenCount ?? null,
          outputTokenCount: rawResp.outputTokenCount,
          thinkingTokenCount: rawResp.thinkingTokenCount,
          pricing: config.modelPricing,
          usdToMyrRate: config.usdToMyrRate,
        })
      : { estimatedCostUsd: null, estimatedCostMyr: null, usdToMyrRate: config.usdToMyrRate, basis: "No pricing spec" };

    budget.finishAttempt(validation.ok, null, cost.estimatedCostMyr);
    budget.logNetworkOperation({
      timestamp: new Date().toISOString(),
      operation: `generateContent(${job.caseId}:${job.approach})`,
      modelId: config.modelId,
      outcome: validation.ok ? "success" : "validation-failed",
      durationMs,
      countedTowardInferenceBudget: true,
      estimatedCostMyr: cost.estimatedCostMyr,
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

    const result: ExtractionAttemptResult = {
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
        cachedInputTokenCount: rawResp.cachedInputTokenCount ?? null,
        outputTokenCount: rawResp.outputTokenCount,
        thinkingTokenCount: rawResp.thinkingTokenCount,
        totalTokenCount: rawResp.totalTokenCount,
        estimatedCostUsd: cost.estimatedCostUsd,
        estimatedCostMyr: cost.estimatedCostMyr,
        usdToMyrRate: config.usdToMyrRate,
        finishReason: rawResp.finishReason,
        usageSource: rawResp.usageSource,
        countedTowardRequestBudget: true,
      },
      extractedPayload: validation.payload,
      rawModelTextPreview: validation.ok ? null : (rawResp.rawText?.slice(0, 400) ?? null),
      preservedNativeTextRef,
    };

    recordLedger(result);
    return result;
  } catch (err) {
    const durationMs = Number((performance.now() - startMs).toFixed(2));
    const quotaErr = isQuotaOrBillingError(err);
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      controller.signal.aborted;

    budget.finishAttempt(false, quotaErr, null);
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
      estimatedCostMyr: null,
    });

    const errRes: ExtractionAttemptResult = {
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
        cachedInputTokenCount: null,
        outputTokenCount: null,
        thinkingTokenCount: null,
        totalTokenCount: null,
        estimatedCostUsd: null,
        estimatedCostMyr: null,
        usdToMyrRate: config.usdToMyrRate,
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
    recordLedger(errRes);
    return errRes;
  } finally {
    clearTimeout(timer);
    if (externalAbortSignal) {
      externalAbortSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}
