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
