import path from "node:path";
import { MediaResolution, ThinkingLevel } from "@google/genai";
import { resolveModelPricing, type ModelPricingSpec } from "./pricing.js";

export type RunMode = "dry-run" | "mock" | "live";

export interface Exp06RuntimeConfig {
  mode: RunMode;
  modelId: string;
  apiKeyPresent: boolean;
  /** Stored in memory only when present; NEVER logged, printed, or serialized to disk. */
  apiKey: string | null;
  liveModeEnvOptIn: boolean;
  /** Explicit confirmation that the project is credit-funded paid-tier with spend cap (RM35 monthly / RM5 experiment). */
  liveCreditTierAuthorized: boolean;
  maxLiveRequests: number;
  maxEstimatedSpendMyr: number;
  usdToMyrRate: number;
  modelPricing: ModelPricingSpec | null;
  usageLedgerPath: string;
  requestTimeoutMs: number;
  maxImageBytes: number;
  maxImagePixels: number;
  thinkingLevel: ThinkingLevel;
  mediaResolution: MediaResolution;
  temperature: number;
  maxOutputTokens: number;
  bypassCache: boolean;
  verifyModelList: boolean;
}

export interface LiveEligibilityCheck {
  eligible: boolean;
  blockers: string[];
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

export function loadExp06Config(overrides?: {
  mode?: RunMode;
  modelId?: string;
  maxLiveRequests?: number;
  maxEstimatedSpendMyr?: number;
  usdToMyrRate?: number;
  usageLedgerPath?: string;
  bypassCache?: boolean;
  verifyModelList?: boolean;
  env?: Record<string, string | undefined>;
}): Exp06RuntimeConfig {
  const env = overrides?.env ?? process.env;
  const rawKey = env["GEMINI_API_KEY"]?.trim() || null;
  const modelId = (overrides?.modelId ?? env["PAPERFORGE_GEMINI_MODEL"] ?? "gemini-4-hydrogen").trim();

  const rawThinking = (env["PAPERFORGE_THINKING_LEVEL"] ?? ThinkingLevel.LOW).trim().toUpperCase();
  const thinkingLevel = VALID_THINKING_LEVELS.has(rawThinking)
    ? (rawThinking as ThinkingLevel)
    : ThinkingLevel.LOW;

  const rawMediaRes = (env["PAPERFORGE_MEDIA_RESOLUTION"] ?? MediaResolution.MEDIA_RESOLUTION_HIGH)
    .trim()
    .toUpperCase();
  const mediaResolution = VALID_MEDIA_RESOLUTIONS.has(rawMediaRes)
    ? (rawMediaRes as MediaResolution)
    : MediaResolution.MEDIA_RESOLUTION_HIGH;

  const maxLiveRequests =
    overrides?.maxLiveRequests ?? parsePositiveInt(env["PAPERFORGE_MAX_LIVE_REQUESTS"], 12);
  const maxEstimatedSpendMyr =
    overrides?.maxEstimatedSpendMyr ??
    parsePositiveFloat(env["PAPERFORGE_MAX_ESTIMATED_SPEND_MYR"], 5.0);
  // Conservative default (4.20) slightly above verified Dec 2026 mid-market (~4.16 MYR/USD)
  const usdToMyrRate =
    overrides?.usdToMyrRate ?? parsePositiveFloat(env["PAPERFORGE_USD_TO_MYR_RATE"], 4.2);

  const ledgerRel =
    overrides?.usageLedgerPath ??
    env["PAPERFORGE_USAGE_LEDGER_PATH"] ??
    "outputs/exp06/usage-ledger.json";

  return {
    mode: overrides?.mode ?? "dry-run",
    modelId,
    apiKeyPresent: Boolean(rawKey),
    apiKey: rawKey,
    liveModeEnvOptIn: env["PAPERFORGE_LIVE_MODE"]?.toLowerCase() === "true",
    liveCreditTierAuthorized:
      env["PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER"]?.toLowerCase() === "true",
    maxLiveRequests,
    maxEstimatedSpendMyr,
    usdToMyrRate,
    modelPricing: resolveModelPricing(modelId, env),
    usageLedgerPath: path.resolve(ledgerRel),
    requestTimeoutMs: parsePositiveInt(env["PAPERFORGE_REQUEST_TIMEOUT_MS"], 45_000),
    maxImageBytes: parsePositiveInt(env["PAPERFORGE_MAX_IMAGE_BYTES"], 4 * 1024 * 1024),
    maxImagePixels: parsePositiveInt(env["PAPERFORGE_MAX_IMAGE_PIXELS"], 16_000_000),
    thinkingLevel,
    mediaResolution,
    temperature: 0,
    maxOutputTokens: 2048,
    bypassCache: overrides?.bypassCache ?? false,
    verifyModelList: overrides?.verifyModelList ?? false,
  };
}

/**
 * Strict gate enforcing EXP-06 amended credit-funded paid-tier billing constraints:
 *   1. Explicit CLI `--mode live`
 *   2. Explicit env opt-in `PAPERFORGE_LIVE_MODE=true`
 *   3. Explicit credit-funded paid-tier authorization `PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER=true`
 *   4. Non-empty `GEMINI_API_KEY` env var
 *   5. Verified model pricing entry (so RM5 experimental spend cap can be strictly enforced)
 *   6. Bounded caps: 1..12 live requests AND 0.01..5.00 MYR estimated spend
 */
export function checkLiveEligibility(cfg: Exp06RuntimeConfig): LiveEligibilityCheck {
  const blockers: string[] = [];
  if (cfg.mode !== "live") {
    blockers.push(`CLI mode is "${cfg.mode}" (must pass --mode live).`);
  }
  if (!cfg.liveModeEnvOptIn) {
    blockers.push('PAPERFORGE_LIVE_MODE is not set to "true".');
  }
  if (!cfg.liveCreditTierAuthorized) {
    blockers.push(
      'PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER is not set to "true" (credit-funded paid-tier project authorization required).'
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
      `No verified pricing spec found for model "${cfg.modelId}". Refusing live run because RM5 spend cap cannot be reliably enforced.`
    );
  }
  if (cfg.maxLiveRequests < 1 || cfg.maxLiveRequests > 12) {
    blockers.push(
      `maxLiveRequests (${cfg.maxLiveRequests}) must be within 1..12 for initial EXP-06 budget.`
    );
  }
  if (cfg.maxEstimatedSpendMyr <= 0 || cfg.maxEstimatedSpendMyr > 5.0) {
    blockers.push(
      `maxEstimatedSpendMyr (RM${cfg.maxEstimatedSpendMyr}) must be within 0.01..5.00 MYR for EXP-06 experimental budget.`
    );
  }
  return { eligible: blockers.length === 0, blockers };
}

/** Redacted configuration snapshot safe for manifests, logs, and reports. */
export function getSafeConfigSnapshot(cfg: Exp06RuntimeConfig): Record<string, unknown> {
  return {
    mode: cfg.mode,
    modelId: cfg.modelId,
    billingPolicy: "credit-funded-paid-tier (RM35 monthly project cap / USD 10 monthly credits; RM5 experiment cap)",
    apiKeyPresent: cfg.apiKeyPresent,
    liveModeEnvOptIn: cfg.liveModeEnvOptIn,
    liveCreditTierAuthorized: cfg.liveCreditTierAuthorized,
    maxLiveRequests: cfg.maxLiveRequests,
    maxEstimatedSpendMyr: cfg.maxEstimatedSpendMyr,
    usdToMyrRate: cfg.usdToMyrRate,
    modelPricing: cfg.modelPricing,
    usageLedgerPath: cfg.usageLedgerPath,
    requestTimeoutMs: cfg.requestTimeoutMs,
    maxImageBytes: cfg.maxImageBytes,
    maxImagePixels: cfg.maxImagePixels,
    thinkingLevel: cfg.thinkingLevel,
    mediaResolution: cfg.mediaResolution,
    temperature: cfg.temperature,
    maxOutputTokens: cfg.maxOutputTokens,
    bypassCache: cfg.bypassCache,
  };
}

/**
 * Scrubs any configured API key or Google API key pattern from logs, exception strings,
 * ledger entries, and output reports.
 */
export function sanitizeSecrets(text: string, apiKey?: string | null): string {
  let out = text;
  if (apiKey && apiKey.trim().length > 0) {
    out = out.split(apiKey.trim()).join("[REDACTED_API_KEY]");
  }
  out = out.replace(/AIza[0-9A-Za-z_-]{16,}/g, "[REDACTED_API_KEY]");
  out = out.replace(/([?&]key=)([^&\s"'`]+)/gi, "$1[REDACTED_API_KEY]");
  out = out.replace(/(x-goog-api-key\s*[:=]\s*)([^\s,"'}\]]+)/gi, "$1[REDACTED_API_KEY]");
  return out;
}

export const AUTHORIZED_LIVE_SYNTHETIC_DOCUMENT = "synthetic-eval.pdf";
export const AUTHORIZED_LIVE_SYNTHETIC_CASE_IDS = [
  "case-1-diagram",
  "case-2-flowchart",
  "case-3-table",
  "case-4-equation",
] as const;

const AUTHORIZED_CASE_ID_SET = new Set<string>(AUTHORIZED_LIVE_SYNTHETIC_CASE_IDS);

export interface LiveJobAllowlistItem {
  caseId: string;
  documentFilename: string;
  documentSha256: string;
}

/**
 * Enforces that live Gemini execution can ONLY submit the four authorized synthetic cases
 * from synthetic-eval.pdf (never confidential or real educational fixtures).
 */
export function validateAuthorizedSyntheticLiveJobs(params: {
  sourceDocumentFilename: string;
  sourceDocumentSha256: string;
  expectedSyntheticSha256: string;
  jobs: LiveJobAllowlistItem[];
}): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (params.sourceDocumentFilename !== AUTHORIZED_LIVE_SYNTHETIC_DOCUMENT) {
    errors.push(
      `Unauthorized live source document "${params.sourceDocumentFilename}". Only "${AUTHORIZED_LIVE_SYNTHETIC_DOCUMENT}" is permitted.`
    );
  }
  if (params.sourceDocumentSha256 !== params.expectedSyntheticSha256) {
    errors.push(
      `Source document SHA-256 mismatch: expected "${params.expectedSyntheticSha256}", got "${params.sourceDocumentSha256}".`
    );
  }
  const seenCases = new Set<string>();
  for (const j of params.jobs) {
    if (j.documentFilename !== AUTHORIZED_LIVE_SYNTHETIC_DOCUMENT) {
      errors.push(`Job "${j.caseId}" references unauthorized document "${j.documentFilename}".`);
    }
    if (j.documentSha256 !== params.expectedSyntheticSha256) {
      errors.push(`Job "${j.caseId}" has unauthorized document SHA-256 "${j.documentSha256}".`);
    }
    if (!AUTHORIZED_CASE_ID_SET.has(j.caseId)) {
      errors.push(`Unauthorized live caseId "${j.caseId}".`);
    }
    seenCases.add(j.caseId);
  }
  if (seenCases.size !== AUTHORIZED_LIVE_SYNTHETIC_CASE_IDS.length) {
    errors.push(
      `Expected exactly ${AUTHORIZED_LIVE_SYNTHETIC_CASE_IDS.length} authorized synthetic cases, found ${seenCases.size}.`
    );
  }
  if (params.jobs.length !== 12) {
    errors.push(`Expected exactly 12 planned live jobs (4 cases x 3 approaches), found ${params.jobs.length}.`);
  }
  return { ok: errors.length === 0, errors };
}
