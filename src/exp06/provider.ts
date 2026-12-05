import type { MediaResolution, ThinkingLevel } from "@google/genai";
import type { ExtractionApproach } from "./schema.js";

export type SupportedGeminiImageMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/heic"
  | "image/heif";

export interface ProviderExtractionRequest {
  caseId: string;
  regionId: string;
  approach: ExtractionApproach;
  modelId: string;
  systemInstruction: string;
  userPrompt: string;
  imageBase64: string;
  imageMimeType: SupportedGeminiImageMime;
  responseJsonSchema: Record<string, unknown>;
  thinkingLevel: ThinkingLevel;
  mediaResolution: MediaResolution;
  temperature: number;
  maxOutputTokens: number;
  deadlineMs: number;
  abortSignal: AbortSignal;
}

export interface ModalityTokenCountEntry {
  modality: string;
  tokenCount: number;
}

export interface ProviderRawResponse {
  providerName: string;
  rawText: string | null;
  returnedModelVersion: string | null;
  finishReason: string | null;
  inputTokenCount: number | null;
  cachedInputTokenCount?: number | null;
  outputTokenCount: number | null;
  thinkingTokenCount: number | null;
  totalTokenCount: number | null;
  /** Modality-specific input token counts (e.g. IMAGE, TEXT) when exposed by the SDK; null when absent (never invented). */
  promptTokensDetails?: ModalityTokenCountEntry[] | null;
  candidatesTokensDetails?: ModalityTokenCountEntry[] | null;
  usageSource: "live-gemini-api" | "deterministic-mock-not-live" | "recorded-live-replay";
  warnings: string[];
}

export interface ModelVerificationInfo {
  requestedModel: string;
  found: boolean;
  availableModelsSample: string[];
  totalListedModels: number;
  durationMs: number;
}

export interface VisualExtractionProvider {
  readonly providerName: string;
  verifyModel?(modelId: string, abortSignal?: AbortSignal): Promise<ModelVerificationInfo>;
  extract(req: ProviderExtractionRequest): Promise<ProviderRawResponse>;
}
