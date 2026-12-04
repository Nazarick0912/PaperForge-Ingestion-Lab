import { MediaResolution, ThinkingLevel } from "@google/genai";

export type RunMode = "dry-run" | "mock" | "live";

export interface Exp06RuntimeConfig {
  mode: RunMode;
  modelId: string;
  apiKeyPresent: boolean;
  /** Stored in memory only when present; NEVER logged, printed, or serialized to disk. */
  apiKey: string | null;
  liveModeEnvOptIn: boolean;
  liveFreeTierAuthorized: boolean;
  maxLiveRequests: number;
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

export function loadExp06Config(overrides?: {
  mode?: RunMode;
  modelId?: string;
  maxLiveRequests?: number;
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

  const maxLiveRequests = overrides?.maxLiveRequests ?? parsePositiveInt(env["PAPERFORGE_MAX_LIVE_REQUESTS"], 12);

  return {
    mode: overrides?.mode ?? "dry-run",
    modelId,
    apiKeyPresent: Boolean(rawKey),
    apiKey: rawKey,
    liveModeEnvOptIn: env["PAPERFORGE_LIVE_MODE"]?.toLowerCase() === "true",
    liveFreeTierAuthorized: env["PAPERFORGE_LIVE_AUTHORIZED_FREE_TIER"]?.toLowerCase() === "true",
    maxLiveRequests,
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
 * Strict gate enforcing Section 4 & Section 5:
 * Live requests require ALL FOUR conditions:
 *   1. Explicit CLI `--mode live`
 *   2. Explicit env opt-in `PAPERFORGE_LIVE_MODE=true`
 *   3. Explicit free-tier authorization `PAPERFORGE_LIVE_AUTHORIZED_FREE_TIER=true`
 *   4. Non-empty `GEMINI_API_KEY` env var
 */
export function checkLiveEligibility(cfg: Exp06RuntimeConfig): LiveEligibilityCheck {
  const blockers: string[] = [];
  if (cfg.mode !== "live") {
    blockers.push(`CLI mode is "${cfg.mode}" (must pass --mode live).`);
  }
  if (!cfg.liveModeEnvOptIn) {
    blockers.push("PAPERFORGE_LIVE_MODE is not set to \"true\".");
  }
  if (!cfg.liveFreeTierAuthorized) {
    blockers.push("PAPERFORGE_LIVE_AUTHORIZED_FREE_TIER is not set to \"true\" (free-tier project confirmation required).");
  }
  if (!cfg.apiKeyPresent || !cfg.apiKey) {
    blockers.push("GEMINI_API_KEY environment variable is missing.");
  }
  if (!cfg.modelId) {
    blockers.push("PAPERFORGE_GEMINI_MODEL is empty.");
  }
  if (cfg.maxLiveRequests < 1 || cfg.maxLiveRequests > 12) {
    blockers.push(`maxLiveRequests (${cfg.maxLiveRequests}) must be within 1..12 for initial EXP-06 budget.`);
  }
  return { eligible: blockers.length === 0, blockers };
}

/** Redacted configuration snapshot safe for manifests, logs, and reports. */
export function getSafeConfigSnapshot(cfg: Exp06RuntimeConfig): Record<string, unknown> {
  return {
    mode: cfg.mode,
    modelId: cfg.modelId,
    apiKeyPresent: cfg.apiKeyPresent,
    liveModeEnvOptIn: cfg.liveModeEnvOptIn,
    liveFreeTierAuthorized: cfg.liveFreeTierAuthorized,
    maxLiveRequests: cfg.maxLiveRequests,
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
