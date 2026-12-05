import fs from "node:fs";
import path from "node:path";
import { MediaResolution, ThinkingLevel } from "@google/genai";
import { computeExtractionCacheKey, type CacheKeyInputs } from "../exp06/cache.js";
import type { LiveEligibilityCheck, RunMode } from "../exp06/config.js";
import type { PersistedUsageLedgerFile, UsageLedgerTotals } from "../exp06/ledger.js";
import { resolveModelPricing, type ModelPricingSpec } from "../exp06/pricing.js";
import {
  EXP07_PROMPT_VERSION,
  EXP07_RESPONSE_SCHEMA_VERSION,
  VisualExtractionPayloadV2Schema,
  type VisualExtractionPayloadV2,
} from "../exp07/schema.js";

export const EXP09_EXPERIMENT_ID = "EXP-09-LIVE";
export const EXP09_MAX_AUTHORIZED_REQUESTS = 6;
export const EXP09_MAX_AUTHORIZED_SPEND_MYR = 2.0;

export const EXP09_AUTHORIZED_CASES = new Set<string>([
  "exp09-case-1-pdf-diagram",
  "exp09-case-2-pdf-multi-visual",
  "exp09-case-3-pdf-scanned-page",
  "exp09-case-4-pdf-chart",
  "exp09-case-5-docx-image",
  "exp09-case-6-pptx-image",
]);

export const EXP09_AUTHORIZED_FIXTURES = new Set<string>([
  "synthetic-eval.pdf",
  "synthetic-eval.docx",
  "synthetic-eval.pptx",
]);

export interface Exp09RuntimeConfig {
  experimentId: typeof EXP09_EXPERIMENT_ID;
  mode: RunMode;
  modelId: string;
  apiKeyPresent: boolean;
  /** Stored in memory only; NEVER printed, logged, or serialized to disk. */
  apiKey: string | null;
  liveModeEnvOptIn: boolean;
  liveCreditTierAuthorized: boolean;
  exp09LiveAuthorized: boolean;
  maxLiveRequests: number;
  maxEstimatedSpendMyr: number;
  usdToMyrRate: number;
  modelPricing: ModelPricingSpec | null;
  exp09UsageLedgerPath: string;
  historicalExp06LedgerPath: string;
  liveLockPath: string;
  requestTimeoutMs: number;
  maxImageBytes: number;
  maxImagePixels: number;
  thinkingLevel: ThinkingLevel;
  mediaResolution: MediaResolution;
  temperature: number;
  maxOutputTokens: number;
  promptVersion: typeof EXP07_PROMPT_VERSION;
  responseSchemaVersion: typeof EXP07_RESPONSE_SCHEMA_VERSION;
  bypassCache: boolean;
  verifyModelList: boolean;
}

const VALID_THINKING_LEVELS = new Set<string>(Object.values(ThinkingLevel));
const VALID_MEDIA_RESOLUTIONS = new Set<string>(Object.values(MediaResolution));

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadExp09Config(overrides?: {
  mode?: RunMode;
  modelId?: string;
  maxLiveRequests?: number;
  maxEstimatedSpendMyr?: number;
  usdToMyrRate?: number;
  exp09UsageLedgerPath?: string;
  historicalExp06LedgerPath?: string;
  liveLockPath?: string;
  thinkingLevel?: ThinkingLevel;
  mediaResolution?: MediaResolution;
  bypassCache?: boolean;
  verifyModelList?: boolean;
  env?: Record<string, string | undefined>;
}): Exp09RuntimeConfig {
  const env = overrides?.env ?? process.env;
  const rawKey = env["GEMINI_API_KEY"]?.trim() || null;
  const modelId = (overrides?.modelId ?? env["PAPERFORGE_GEMINI_MODEL"] ?? "gemini-4-hydrogen").trim();

  const rawThinking = (
    overrides?.thinkingLevel ??
    env["PAPERFORGE_THINKING_LEVEL"] ??
    ThinkingLevel.LOW
  )
    .toString()
    .trim()
    .toUpperCase();
  const thinkingLevel = VALID_THINKING_LEVELS.has(rawThinking)
    ? (rawThinking as ThinkingLevel)
    : ThinkingLevel.LOW;

  const rawMediaRes = (
    overrides?.mediaResolution ??
    env["PAPERFORGE_MEDIA_RESOLUTION"] ??
    MediaResolution.MEDIA_RESOLUTION_HIGH
  )
    .toString()
    .trim()
    .toUpperCase();
  const mediaResolution = VALID_MEDIA_RESOLUTIONS.has(rawMediaRes)
    ? (rawMediaRes as MediaResolution)
    : MediaResolution.MEDIA_RESOLUTION_HIGH;

  const maxLiveRequests =
    overrides?.maxLiveRequests ??
    parsePositiveInt(env["PAPERFORGE_EXP09_MAX_LIVE_REQUESTS"], EXP09_MAX_AUTHORIZED_REQUESTS);
  const maxEstimatedSpendMyr =
    overrides?.maxEstimatedSpendMyr ??
    parsePositiveFloat(
      env["PAPERFORGE_EXP09_MAX_ESTIMATED_SPEND_MYR"],
      EXP09_MAX_AUTHORIZED_SPEND_MYR
    );
  const usdToMyrRate =
    overrides?.usdToMyrRate ?? parsePositiveFloat(env["PAPERFORGE_USD_TO_MYR_RATE"], 4.2);

  const exp09UsageLedgerPath = path.resolve(
    overrides?.exp09UsageLedgerPath ??
      env["PAPERFORGE_EXP09_USAGE_LEDGER_PATH"] ??
      "outputs/exp09/usage-ledger-exp09.json"
  );
  const historicalExp06LedgerPath = path.resolve(
    overrides?.historicalExp06LedgerPath ?? "outputs/exp06/usage-ledger.json"
  );
  const liveLockPath = path.resolve(
    overrides?.liveLockPath ?? "outputs/exp09/live-run-exp09.lock"
  );

  return {
    experimentId: EXP09_EXPERIMENT_ID,
    mode: overrides?.mode ?? "dry-run",
    modelId,
    apiKeyPresent: Boolean(rawKey),
    apiKey: rawKey,
    liveModeEnvOptIn: env["PAPERFORGE_LIVE_MODE"]?.toLowerCase() === "true",
    liveCreditTierAuthorized:
      env["PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER"]?.toLowerCase() === "true",
    exp09LiveAuthorized:
      env["PAPERFORGE_EXP09_LIVE_AUTHORIZED"]?.toLowerCase() === "true",
    maxLiveRequests,
    maxEstimatedSpendMyr,
    usdToMyrRate,
    modelPricing: resolveModelPricing(modelId, env),
    exp09UsageLedgerPath,
    historicalExp06LedgerPath,
    liveLockPath,
    requestTimeoutMs: parsePositiveInt(env["PAPERFORGE_REQUEST_TIMEOUT_MS"], 45_000),
    maxImageBytes: parsePositiveInt(env["PAPERFORGE_MAX_IMAGE_BYTES"], 10 * 1024 * 1024),
    maxImagePixels: parsePositiveInt(env["PAPERFORGE_MAX_IMAGE_PIXELS"], 16_000_000),
    thinkingLevel,
    mediaResolution,
    temperature: 0,
    maxOutputTokens: 2048,
    promptVersion: EXP07_PROMPT_VERSION,
    responseSchemaVersion: EXP07_RESPONSE_SCHEMA_VERSION,
    bypassCache: overrides?.bypassCache ?? false,
    verifyModelList: overrides?.verifyModelList ?? false,
  };
}

/**
 * Strict authorization gate for EXP-09-LIVE:
 * - Requires explicit CLI --mode live + PAPERFORGE_LIVE_MODE=true + PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER=true
 *   + dedicated PAPERFORGE_EXP09_LIVE_AUTHORIZED=true + GEMINI_API_KEY + verified model pricing.
 * - Caps requests at 1..6 and estimated spend at 0.01..2.00 MYR.
 * - Refuses to target or overwrite the historical EXP-06 usage ledger.
 */
export function checkExp09LiveEligibility(cfg: Exp09RuntimeConfig): LiveEligibilityCheck {
  const blockers: string[] = [];
  if (cfg.mode !== "live") {
    blockers.push(`CLI mode is "${cfg.mode}" (must pass --mode live).`);
  }
  if (!cfg.liveModeEnvOptIn) {
    blockers.push('PAPERFORGE_LIVE_MODE is not set to "true".');
  }
  if (!cfg.liveCreditTierAuthorized) {
    blockers.push('PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER is not set to "true".');
  }
  if (!cfg.exp09LiveAuthorized) {
    blockers.push(
      'PAPERFORGE_EXP09_LIVE_AUTHORIZED is not set to "true" (explicit EXP-09-LIVE operator opt-in required).'
    );
  }
  if (!cfg.apiKeyPresent || !cfg.apiKey) {
    blockers.push("GEMINI_API_KEY environment variable is missing.");
  }
  if (!cfg.modelId) {
    blockers.push("PAPERFORGE_GEMINI_MODEL is empty.");
  }
  if (!cfg.modelPricing) {
    blockers.push(
      `No verified pricing spec found for model "${cfg.modelId}". Refusing live run because RM2.00 spend cap cannot be safely enforced.`
    );
  }
  if (cfg.maxLiveRequests < 1 || cfg.maxLiveRequests > EXP09_MAX_AUTHORIZED_REQUESTS) {
    blockers.push(
      `maxLiveRequests (${cfg.maxLiveRequests}) must be within 1..${EXP09_MAX_AUTHORIZED_REQUESTS} for EXP-09-LIVE.`
    );
  }
  if (cfg.maxEstimatedSpendMyr <= 0 || cfg.maxEstimatedSpendMyr > EXP09_MAX_AUTHORIZED_SPEND_MYR) {
    blockers.push(
      `maxEstimatedSpendMyr (RM${cfg.maxEstimatedSpendMyr}) must be within 0.01..${EXP09_MAX_AUTHORIZED_SPEND_MYR.toFixed(2)} MYR for EXP-09-LIVE.`
    );
  }
  if (
    path.resolve(cfg.exp09UsageLedgerPath).toLowerCase() ===
    path.resolve(cfg.historicalExp06LedgerPath).toLowerCase()
  ) {
    blockers.push(
      "EXP-09-LIVE usage ledger path MUST be separate from outputs/exp06/usage-ledger.json to preserve historical EXP-06 evidence."
    );
  }
  return { eligible: blockers.length === 0, blockers };
}

export function validateExp09AuthorizedCases(
  jobs: Array<{ caseId: string; documentFilename: string }>
): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  for (const j of jobs) {
    if (!EXP09_AUTHORIZED_CASES.has(j.caseId)) {
      violations.push(`Unauthorized EXP-09 caseId "${j.caseId}".`);
    }
    if (!EXP09_AUTHORIZED_FIXTURES.has(j.documentFilename)) {
      violations.push(
        `Unauthorized source document "${j.documentFilename}" for EXP-09-LIVE (only authorized synthetic fixtures permitted).`
      );
    }
  }
  return { ok: violations.length === 0, violations };
}

export function getSafeExp09ConfigSnapshot(cfg: Exp09RuntimeConfig): Record<string, unknown> {
  return {
    experimentId: cfg.experimentId,
    mode: cfg.mode,
    modelId: cfg.modelId,
    apiKeyPresent: cfg.apiKeyPresent,
    liveModeEnvOptIn: cfg.liveModeEnvOptIn,
    liveCreditTierAuthorized: cfg.liveCreditTierAuthorized,
    exp09LiveAuthorized: cfg.exp09LiveAuthorized,
    maxLiveRequests: cfg.maxLiveRequests,
    maxEstimatedSpendMyr: cfg.maxEstimatedSpendMyr,
    usdToMyrRate: cfg.usdToMyrRate,
    modelPricing: cfg.modelPricing,
    exp09UsageLedgerPath: cfg.exp09UsageLedgerPath,
    historicalExp06LedgerPath: cfg.historicalExp06LedgerPath,
    liveLockPath: cfg.liveLockPath,
    requestTimeoutMs: cfg.requestTimeoutMs,
    maxImageBytes: cfg.maxImageBytes,
    maxImagePixels: cfg.maxImagePixels,
    thinkingLevel: cfg.thinkingLevel,
    mediaResolution: cfg.mediaResolution,
    temperature: cfg.temperature,
    maxOutputTokens: cfg.maxOutputTokens,
    promptVersion: cfg.promptVersion,
    responseSchemaVersion: cfg.responseSchemaVersion,
    bypassCache: cfg.bypassCache,
    verifyModelList: cfg.verifyModelList,
  };
}

export interface HistoricalExp06LedgerSummary {
  ledgerPath: string;
  present: boolean;
  updatedAt: string | null;
  budgetedRequestsAttempted: number;
  budgetedRequestsSucceeded: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  totalEstimatedCostMyr: number;
  totalConservativeCommittedSpendMyr: number;
}

/** Reads outputs/exp06/usage-ledger.json strictly READ-ONLY to aggregate historical + new spend. */
export function readHistoricalExp06LedgerReadOnly(
  ledgerPath: string
): HistoricalExp06LedgerSummary {
  if (!fs.existsSync(ledgerPath)) {
    return {
      ledgerPath,
      present: false,
      updatedAt: null,
      budgetedRequestsAttempted: 0,
      budgetedRequestsSucceeded: 0,
      totalTokens: 0,
      totalEstimatedCostUsd: 0,
      totalEstimatedCostMyr: 0,
      totalConservativeCommittedSpendMyr: 0,
    };
  }
  const raw = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as PersistedUsageLedgerFile;
  const t = raw.totals;
  const committed =
    t.totalConservativeCommittedSpendMyr ??
    Number(((t.totalEstimatedCostMyr ?? 0) + (t.totalPotentialChargeableReserveMyr ?? 0)).toFixed(6));
  return {
    ledgerPath,
    present: true,
    updatedAt: raw.updatedAt ?? null,
    budgetedRequestsAttempted: t.budgetedRequestsAttempted ?? 0,
    budgetedRequestsSucceeded: t.budgetedRequestsSucceeded ?? 0,
    totalTokens: t.totalTokens ?? 0,
    totalEstimatedCostUsd: t.totalEstimatedCostUsd ?? 0,
    totalEstimatedCostMyr: t.totalEstimatedCostMyr ?? 0,
    totalConservativeCommittedSpendMyr: committed,
  };
}

export function buildCombinedProgramSpendSummary(
  historicalExp06: HistoricalExp06LedgerSummary,
  exp09Totals: UsageLedgerTotals
) {
  return {
    historicalExp06: {
      ledgerPath: historicalExp06.ledgerPath,
      present: historicalExp06.present,
      updatedAt: historicalExp06.updatedAt,
      requestsAttempted: historicalExp06.budgetedRequestsAttempted,
      requestsSucceeded: historicalExp06.budgetedRequestsSucceeded,
      totalTokens: historicalExp06.totalTokens,
      estimatedCostUsd: historicalExp06.totalEstimatedCostUsd,
      estimatedCostMyr: historicalExp06.totalEstimatedCostMyr,
      conservativeCommittedSpendMyr: historicalExp06.totalConservativeCommittedSpendMyr,
    },
    exp09Live: {
      requestsAttempted: exp09Totals.budgetedRequestsAttempted,
      requestsSucceeded: exp09Totals.budgetedRequestsSucceeded,
      requestsFailed: exp09Totals.budgetedRequestsFailed,
      potentiallyChargeableUnknownUsageCount: exp09Totals.potentiallyChargeableUnknownUsageCount,
      totalTokens: exp09Totals.totalTokens,
      estimatedCostUsd: exp09Totals.totalEstimatedCostUsd,
      estimatedCostMyr: exp09Totals.totalEstimatedCostMyr,
      potentialChargeableReserveMyr: exp09Totals.totalPotentialChargeableReserveMyr,
      conservativeCommittedSpendMyr: exp09Totals.totalConservativeCommittedSpendMyr,
    },
    combinedTotals: {
      totalLiveRequestsAttempted:
        historicalExp06.budgetedRequestsAttempted + exp09Totals.budgetedRequestsAttempted,
      totalTokens: historicalExp06.totalTokens + exp09Totals.totalTokens,
      totalEstimatedCostUsd: Number(
        (historicalExp06.totalEstimatedCostUsd + exp09Totals.totalEstimatedCostUsd).toFixed(6)
      ),
      totalEstimatedCostMyr: Number(
        (historicalExp06.totalEstimatedCostMyr + exp09Totals.totalEstimatedCostMyr).toFixed(6)
      ),
      totalConservativeCommittedSpendMyr: Number(
        (
          historicalExp06.totalConservativeCommittedSpendMyr +
          exp09Totals.totalConservativeCommittedSpendMyr
        ).toFixed(6)
      ),
    },
  };
}

export interface CachedExtractionEntryV2 {
  cacheKey: string;
  cachedAt: string;
  keyInputs: CacheKeyInputs;
  provider: string;
  isLiveVerified: boolean;
  returnedModelVersion: string | null;
  payload: VisualExtractionPayloadV2;
}

/**
 * Isolated v2 extraction cache for EXP-09:
 * - Strictly validates VisualExtractionPayloadV2Schema + exp07-prompt-v2 + exp07-response-v2.
 * - Never serves historical v1 responses or mock entries to live Gemini runs.
 */
export class LocalExtractionCacheV2 {
  constructor(private readonly cacheDir: string) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  private filePath(cacheKey: string): string {
    return path.join(this.cacheDir, `${cacheKey}.json`);
  }

  public computeKey(inputs: CacheKeyInputs): string {
    return computeExtractionCacheKey(inputs);
  }

  public get(
    cacheKey: string,
    bypassCache: boolean,
    expectedProvider: string
  ): CachedExtractionEntryV2 | null {
    if (bypassCache) return null;
    const fp = this.filePath(cacheKey);
    if (!fs.existsSync(fp)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8")) as CachedExtractionEntryV2;
      if (parsed.provider !== expectedProvider) return null;
      if (
        parsed.keyInputs?.promptVersion !== EXP07_PROMPT_VERSION ||
        parsed.keyInputs?.responseSchemaVersion !== EXP07_RESPONSE_SCHEMA_VERSION
      ) {
        return null;
      }
      if (expectedProvider === "@google/genai") {
        if (parsed.isLiveVerified !== true || parsed.provider.toLowerCase().includes("mock")) {
          return null;
        }
      }
      const valid = VisualExtractionPayloadV2Schema.safeParse(parsed.payload);
      if (!valid.success) return null;
      return { ...parsed, payload: valid.data };
    } catch {
      return null;
    }
  }

  public set(entry: CachedExtractionEntryV2): void {
    const valid = VisualExtractionPayloadV2Schema.safeParse(entry.payload);
    if (!valid.success) {
      throw new Error("Refusing to cache schema-invalid v2 extraction payload.");
    }
    fs.writeFileSync(
      this.filePath(entry.cacheKey),
      JSON.stringify({ ...entry, payload: valid.data }, null, 2)
    );
  }
}
