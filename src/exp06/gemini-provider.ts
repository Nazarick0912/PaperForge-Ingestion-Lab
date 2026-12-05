import { performance } from "node:perf_hooks";
import { GoogleGenAI } from "@google/genai";
import type {
  ModelVerificationInfo,
  ProviderExtractionRequest,
  ProviderRawResponse,
  VisualExtractionProvider,
} from "./provider.js";

export class GeminiExtractionProvider implements VisualExtractionProvider {
  public readonly providerName = "@google/genai";
  private readonly ai: GoogleGenAI;

  constructor(apiKey: string) {
    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error("GEMINI_API_KEY is required to construct GeminiExtractionProvider.");
    }
    this.ai = new GoogleGenAI({ apiKey: apiKey.trim() });
  }

  /**
   * Lists available models via official SDK `ai.models.list()` to verify whether
   * the configured model identifier is present. Never substitutes another model.
   */
  public async verifyModel(modelId: string, abortSignal?: AbortSignal): Promise<ModelVerificationInfo> {
    const t0 = performance.now();
    const pager = await this.ai.models.list({
      config: {
        pageSize: 100,
        abortSignal,
        httpOptions: {
          timeout: 15_000,
          retryOptions: { attempts: 1 },
        },
      },
    });
    const names: string[] = [];
    for await (const m of pager) {
      if (m.name) names.push(m.name);
      if (names.length >= 200) break;
    }
    const normalizedTarget = modelId.startsWith("models/") ? modelId : `models/${modelId}`;
    const found = names.some((n) => n === modelId || n === normalizedTarget);
    return {
      requestedModel: modelId,
      found,
      availableModelsSample: names.slice(0, 30),
      totalListedModels: names.length,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  public async extract(req: ProviderExtractionRequest): Promise<ProviderRawResponse> {
    const warnings: string[] = [];
    const response = await this.ai.models.generateContent({
      model: req.modelId,
      contents: [
        {
          role: "user",
          parts: [
            { text: req.userPrompt },
            {
              inlineData: {
                mimeType: req.imageMimeType,
                data: req.imageBase64,
              },
            },
          ],
        },
      ],
      config: {
        systemInstruction: req.systemInstruction,
        temperature: req.temperature,
        maxOutputTokens: req.maxOutputTokens,
        responseMimeType: "application/json",
        responseJsonSchema: req.responseJsonSchema,
        mediaResolution: req.mediaResolution,
        thinkingConfig: {
          thinkingLevel: req.thinkingLevel,
        },
        abortSignal: req.abortSignal,
        httpOptions: {
          timeout: req.deadlineMs,
          // Strictly disable hidden SDK retries so every attempted request is explicitly budgeted.
          retryOptions: { attempts: 1 },
        },
      },
    });

    const usage = response.usageMetadata;
    const candidate = response.candidates?.[0];
    const finishReason = candidate?.finishReason ? String(candidate.finishReason) : null;
    const rawText = typeof response.text === "string" ? response.text : null;

    if (!usage) {
      warnings.push("Provider response omitted usageMetadata; token fields recorded as null.");
    }
    if (finishReason && finishReason !== "STOP") {
      warnings.push(`Non-STOP finishReason reported by provider: ${finishReason}`);
    }

    const mapModalityDetails = (
      details?: Array<{ modality?: unknown; tokenCount?: number }>
    ) => {
      if (!Array.isArray(details) || details.length === 0) return null;
      const mapped = details
        .filter((d) => d && d.modality !== undefined && typeof d.tokenCount === "number")
        .map((d) => ({
          modality: String(d.modality),
          tokenCount: d.tokenCount!,
        }));
      return mapped.length > 0 ? mapped : null;
    };

    return {
      providerName: this.providerName,
      rawText,
      returnedModelVersion: response.modelVersion ?? null,
      finishReason,
      inputTokenCount: usage?.promptTokenCount ?? null,
      cachedInputTokenCount: usage?.cachedContentTokenCount ?? null,
      outputTokenCount: usage?.candidatesTokenCount ?? null,
      thinkingTokenCount: usage?.thoughtsTokenCount ?? null,
      totalTokenCount: usage?.totalTokenCount ?? null,
      promptTokensDetails: mapModalityDetails(usage?.promptTokensDetails),
      candidatesTokensDetails: mapModalityDetails(usage?.candidatesTokensDetails),
      usageSource: "live-gemini-api",
      warnings,
    };
  }
}
