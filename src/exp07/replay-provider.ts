import fs from "node:fs";
import type {
  ExtractionApproach,
  ExtractionAttemptResult,
  ModalityTokenMetric,
} from "../exp06/schema.js";

export interface ReplayLookupKey {
  documentSha256: string;
  physicalPageNumber: number;
  regionId: string;
  imageSha256: string;
  approach: ExtractionApproach;
  modelId: string;
  promptVersion: string;
  responseSchemaVersion: string;
  thinkingLevel: string;
  mediaResolution: string;
  temperature: number;
  maxOutputTokens: number;
}

export interface RecordedReplayMatch {
  recordedAt: string;
  providerName: string;
  requestedModel: string;
  returnedModelVersion: string | null;
  promptVersion: string;
  responseSchemaVersion: string;
  rawPayloadJson: string;
  finishReason: string | null;
  historicalUsage: {
    inputTokenCount: number | null;
    outputTokenCount: number | null;
    thinkingTokenCount: number | null;
    totalTokenCount: number | null;
    estimatedCostUsd: number | null;
    estimatedCostMyr: number | null;
    promptTokensDetails: ModalityTokenMetric[] | null;
    candidatesTokensDetails: ModalityTokenMetric[] | null;
    durationMs: number;
  };
}

export interface RecordedReplayLookupResult {
  matched: boolean;
  match: RecordedReplayMatch | null;
  reasonCode: "matched" | "replay-identity-mismatch" | "replay-not-found";
  mismatchDetails: string[];
}

interface RecordedLiveResultsFile {
  isLiveApiExecution?: boolean;
  recordedAt?: string;
  config?: {
    modelId?: string;
    thinkingLevel?: string;
    mediaResolution?: string;
    temperature?: number;
    maxOutputTokens?: number;
  };
  results?: ExtractionAttemptResult[];
}

/**
 * Strictly verified read-only replay provider backed by recorded EXP-06 live results.
 * - Never executes network requests.
 * - Never mutates outputs/exp06/live-results.json or usage-ledger.json.
 * - Never silently mixes mock outputs or reuses responses under a changed prompt/schema/config.
 */
export class RecordedResponseReplayProvider {
  public readonly providerName = "recorded-exp06-live-replay";
  private readonly recordedAt: string;
  private readonly recordedConfig: NonNullable<RecordedLiveResultsFile["config"]>;
  private readonly entries: ExtractionAttemptResult[];

  constructor(public readonly sourcePath: string) {
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Recorded live results file not found at ${sourcePath}`);
    }
    const parsed = JSON.parse(fs.readFileSync(sourcePath, "utf8")) as RecordedLiveResultsFile;
    if (parsed.isLiveApiExecution !== true || !Array.isArray(parsed.results)) {
      throw new Error(
        `Refusing replay source "${sourcePath}": isLiveApiExecution must be true (mock results can never be replayed as live).`
      );
    }
    this.recordedAt = parsed.recordedAt ?? "unknown";
    this.recordedConfig = parsed.config ?? {};
    this.entries = parsed.results.filter(
      (r) =>
        r.outcome === "success" &&
        r.validationPassed &&
        r.extractedPayload !== null &&
        r.provenance.provider === "@google/genai" &&
        r.usage.usageSource === "live-gemini-api"
    );
  }

  public getSourceRecordedAt(): string {
    return this.recordedAt;
  }

  public getEntryCount(): number {
    return this.entries.length;
  }

  public lookup(key: ReplayLookupKey): RecordedReplayLookupResult {
    // Find entries for the same document + page + region first so we can produce precise mismatch diagnostics
    const regionCandidates = this.entries.filter(
      (e) =>
        e.provenance.documentSha256 === key.documentSha256 &&
        e.provenance.physicalPageNumber === key.physicalPageNumber &&
        e.provenance.regionId === key.regionId
    );

    if (regionCandidates.length === 0) {
      return {
        matched: false,
        match: null,
        reasonCode: "replay-not-found",
        mismatchDetails: [
          `No recorded EXP-06 live entry exists for documentSha256=${key.documentSha256.slice(0, 12)}..., ` +
            `page=${key.physicalPageNumber}, regionId="${key.regionId}".`,
        ],
      };
    }

    // Prefer candidate matching requested approach if present for clearest diff reporting
    const approachMatch = regionCandidates.find((e) => e.approach === key.approach);
    const candidatesToInspect = approachMatch ? [approachMatch] : regionCandidates;

    const mismatchDetails: string[] = [];
    for (const cand of candidatesToInspect) {
      const diffs: string[] = [];
      if (cand.approach !== key.approach) {
        diffs.push(`approach mismatch: requested "${key.approach}", recorded "${cand.approach}"`);
      }
      if (cand.provenance.imageSha256 !== key.imageSha256) {
        diffs.push(
          `imageSha256 mismatch: requested "${key.imageSha256.slice(0, 12)}...", recorded "${cand.provenance.imageSha256.slice(0, 12)}..."`
        );
      }
      if (cand.provenance.requestedModel !== key.modelId) {
        diffs.push(
          `modelId mismatch: requested "${key.modelId}", recorded "${cand.provenance.requestedModel}"`
        );
      }
      if (cand.provenance.promptVersion !== key.promptVersion) {
        diffs.push(
          `promptVersion mismatch: requested "${key.promptVersion}", recorded "${cand.provenance.promptVersion}" (refusing cross-version reuse)`
        );
      }
      if (cand.provenance.responseSchemaVersion !== key.responseSchemaVersion) {
        diffs.push(
          `responseSchemaVersion mismatch: requested "${key.responseSchemaVersion}", recorded "${cand.provenance.responseSchemaVersion}" (refusing cross-version reuse)`
        );
      }
      if (
        this.recordedConfig.thinkingLevel !== undefined &&
        this.recordedConfig.thinkingLevel !== key.thinkingLevel
      ) {
        diffs.push(
          `thinkingLevel mismatch: requested "${key.thinkingLevel}", recorded "${this.recordedConfig.thinkingLevel}"`
        );
      }
      if (
        this.recordedConfig.mediaResolution !== undefined &&
        this.recordedConfig.mediaResolution !== key.mediaResolution
      ) {
        diffs.push(
          `mediaResolution mismatch: requested "${key.mediaResolution}", recorded "${this.recordedConfig.mediaResolution}"`
        );
      }
      if (
        this.recordedConfig.temperature !== undefined &&
        this.recordedConfig.temperature !== key.temperature
      ) {
        diffs.push(
          `temperature mismatch: requested ${key.temperature}, recorded ${this.recordedConfig.temperature}`
        );
      }
      if (
        this.recordedConfig.maxOutputTokens !== undefined &&
        this.recordedConfig.maxOutputTokens !== key.maxOutputTokens
      ) {
        diffs.push(
          `maxOutputTokens mismatch: requested ${key.maxOutputTokens}, recorded ${this.recordedConfig.maxOutputTokens}`
        );
      }

      if (diffs.length === 0) {
        return {
          matched: true,
          reasonCode: "matched",
          mismatchDetails: [],
          match: {
            recordedAt: cand.provenance.extractedAt || this.recordedAt,
            providerName: this.providerName,
            requestedModel: cand.provenance.requestedModel,
            returnedModelVersion: cand.provenance.returnedModelVersion,
            promptVersion: cand.provenance.promptVersion,
            responseSchemaVersion: cand.provenance.responseSchemaVersion,
            rawPayloadJson: JSON.stringify(cand.extractedPayload),
            finishReason: cand.usage.finishReason,
            historicalUsage: {
              inputTokenCount: cand.usage.inputTokenCount,
              outputTokenCount: cand.usage.outputTokenCount,
              thinkingTokenCount: cand.usage.thinkingTokenCount,
              totalTokenCount: cand.usage.totalTokenCount,
              estimatedCostUsd: cand.usage.estimatedCostUsd,
              estimatedCostMyr: cand.usage.estimatedCostMyr,
              promptTokensDetails: cand.usage.promptTokensDetails ?? null,
              candidatesTokensDetails: cand.usage.candidatesTokensDetails ?? null,
              durationMs: cand.usage.durationMs,
            },
          },
        };
      }
      mismatchDetails.push(...diffs);
    }

    return {
      matched: false,
      match: null,
      reasonCode: "replay-identity-mismatch",
      mismatchDetails,
    };
  }
}
