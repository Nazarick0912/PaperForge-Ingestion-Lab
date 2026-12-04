export interface ModelPricingSpec {
  modelId: string;
  tier: "paid-standard";
  inputUsdPer1M: number;
  cachedInputUsdPer1M: number;
  /** In Gemini API billing, thinking/reasoning tokens are billed at the output token rate. */
  outputAndThinkingUsdPer1M: number;
  verifiedDate: string;
  sourceNote: string;
}

/**
 * Verified published Gemini API paid-tier standard pricing.
 * Never silently invent pricing for unlisted models; require verified entry or explicit env override.
 */
export const MODEL_PRICING_REGISTRY: Record<string, ModelPricingSpec> = {
  "gemini-4-hydrogen": {
    modelId: "gemini-4-hydrogen",
    tier: "paid-standard",
    inputUsdPer1M: 1.5,
    cachedInputUsdPer1M: 0.075,
    outputAndThinkingUsdPer1M: 7.5,
    verifiedDate: "2026-12-04",
    sourceNote:
      "Flat paid standard-tier pricing across 1M context window: $1.50/1M input ($0.075/1M cached), $7.50/1M output including thinking tokens.",
  },
};

export interface CostEstimateInput {
  inputTokenCount: number | null;
  cachedInputTokenCount: number | null;
  outputTokenCount: number | null;
  thinkingTokenCount: number | null;
  pricing: ModelPricingSpec;
  usdToMyrRate: number;
}

export interface CostEstimateResult {
  estimatedCostUsd: number | null;
  estimatedCostMyr: number | null;
  usdToMyrRate: number;
  basis: string;
}

export function resolveModelPricing(
  modelId: string,
  env: Record<string, string | undefined> = process.env
): ModelPricingSpec | null {
  const normalized = modelId.replace(/^models\//, "").trim();
  const base = MODEL_PRICING_REGISTRY[normalized];

  const overrideIn = env["PAPERFORGE_INPUT_USD_PER_1M"];
  const overrideOut = env["PAPERFORGE_OUTPUT_USD_PER_1M"];
  if (overrideIn !== undefined && overrideOut !== undefined) {
    const inVal = Number(overrideIn);
    const outVal = Number(overrideOut);
    if (Number.isFinite(inVal) && inVal >= 0 && Number.isFinite(outVal) && outVal >= 0) {
      return {
        modelId: normalized,
        tier: "paid-standard",
        inputUsdPer1M: inVal,
        cachedInputUsdPer1M: base?.cachedInputUsdPer1M ?? Number((inVal * 0.05).toFixed(4)),
        outputAndThinkingUsdPer1M: outVal,
        verifiedDate: new Date().toISOString().slice(0, 10),
        sourceNote: "Operator-supplied explicit pricing override via env vars.",
      };
    }
  }

  return base ?? null;
}

export interface ProjectedCostInput {
  systemInstructionCharCount: number;
  userPromptCharCount: number;
  responseSchemaCharCount: number;
  imageWidthPx: number;
  imageHeightPx: number;
  mediaResolution: string;
  maxOutputTokens: number;
  thinkingLevel: string;
  pricing: ModelPricingSpec;
  usdToMyrRate: number;
}

export interface ProjectedCostResult {
  projectedMaxInputTokens: number;
  projectedMaxOutputTokens: number;
  projectedMaxThinkingTokens: number;
  projectedMaxCostUsd: number;
  projectedMaxCostMyr: number;
  usdToMyrRate: number;
  basis: string;
}

/**
 * Conservative thinking-token upper reserve by ThinkingLevel so pre-dispatch
 * cost checks never under-project reasoning expenditure.
 */
const CONSERVATIVE_THINKING_RESERVE_BY_LEVEL: Record<string, number> = {
  MINIMAL: 512,
  LOW: 2048,
  MEDIUM: 8192,
  HIGH: 16384,
  XHIGH: 32768,
  THINKING_LEVEL_UNSPECIFIED: 8192,
};

/**
 * Computes a conservative pre-dispatch maximum cost estimate (USD & MYR)
 * BEFORE calling the provider, explicitly accounting for prompt + schema + image
 * input upper bounds, maxOutputTokens, and thinking-token reserve.
 */
export function projectMaxRequestCost(input: ProjectedCostInput): ProjectedCostResult {
  // Conservative 3 chars/token for text + schema overhead
  const textTokens = Math.ceil(
    (input.systemInstructionCharCount + input.userPromptCharCount + input.responseSchemaCharCount) / 3
  );

  // Conservative upper bound for multimodal image tiling by mediaResolution
  const tileCount = Math.max(1, Math.ceil(input.imageWidthPx / 768) * Math.ceil(input.imageHeightPx / 768));
  let imageTokens = 1536;
  if (input.mediaResolution === "MEDIA_RESOLUTION_HIGH") {
    imageTokens = Math.max(2048, tileCount * 1120);
  } else if (input.mediaResolution === "MEDIA_RESOLUTION_MEDIUM") {
    imageTokens = Math.max(1024, tileCount * 560);
  } else if (input.mediaResolution === "MEDIA_RESOLUTION_LOW") {
    imageTokens = Math.max(512, tileCount * 258);
  } else {
    imageTokens = Math.max(2048, tileCount * 1120);
  }

  const projectedMaxInputTokens = textTokens + imageTokens;
  const projectedMaxOutputTokens = Math.max(0, input.maxOutputTokens);
  const projectedMaxThinkingTokens =
    CONSERVATIVE_THINKING_RESERVE_BY_LEVEL[input.thinkingLevel.toUpperCase()] ?? 8192;

  const usd =
    (projectedMaxInputTokens / 1_000_000) * input.pricing.inputUsdPer1M +
    ((projectedMaxOutputTokens + projectedMaxThinkingTokens) / 1_000_000) *
      input.pricing.outputAndThinkingUsdPer1M;
  const myr = usd * input.usdToMyrRate;

  return {
    projectedMaxInputTokens,
    projectedMaxOutputTokens,
    projectedMaxThinkingTokens,
    projectedMaxCostUsd: Number(usd.toFixed(6)),
    projectedMaxCostMyr: Number(myr.toFixed(6)),
    usdToMyrRate: input.usdToMyrRate,
    basis:
      `Conservative pre-dispatch ceiling: maxIn=${projectedMaxInputTokens} tok ($${input.pricing.inputUsdPer1M}/1M) + ` +
      `maxOut=${projectedMaxOutputTokens} + thinkingReserve(${input.thinkingLevel})=${projectedMaxThinkingTokens} tok ` +
      `($${input.pricing.outputAndThinkingUsdPer1M}/1M), FX=${input.usdToMyrRate}.`,
  };
}

/**
 * Estimates USD and MYR expenditure from actual reported token counts.
 * Returns nulls when token counts are absent (e.g., mock runs or failed calls without usageMetadata).
 */
export function estimateRequestCost(input: CostEstimateInput): CostEstimateResult {
  if (input.inputTokenCount === null && input.outputTokenCount === null && input.thinkingTokenCount === null) {
    return {
      estimatedCostUsd: null,
      estimatedCostMyr: null,
      usdToMyrRate: input.usdToMyrRate,
      basis: "Token usageMetadata absent; cost not fabricated.",
    };
  }

  const totalIn = Math.max(0, input.inputTokenCount ?? 0);
  const cachedIn = Math.min(totalIn, Math.max(0, input.cachedInputTokenCount ?? 0));
  const uncachedIn = Math.max(0, totalIn - cachedIn);
  const outTokens = Math.max(0, input.outputTokenCount ?? 0);
  const thinkTokens = Math.max(0, input.thinkingTokenCount ?? 0);

  const usd =
    (uncachedIn / 1_000_000) * input.pricing.inputUsdPer1M +
    (cachedIn / 1_000_000) * input.pricing.cachedInputUsdPer1M +
    ((outTokens + thinkTokens) / 1_000_000) * input.pricing.outputAndThinkingUsdPer1M;

  const myr = usd * input.usdToMyrRate;

  return {
    estimatedCostUsd: Number(usd.toFixed(6)),
    estimatedCostMyr: Number(myr.toFixed(6)),
    usdToMyrRate: input.usdToMyrRate,
    basis: `Estimated from actual usageMetadata at $${input.pricing.inputUsdPer1M}/1M in, $${input.pricing.outputAndThinkingUsdPer1M}/1M out+thinking, FX=${input.usdToMyrRate} MYR/USD.`,
  };
}
