import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  VisualExtractionPayloadSchema,
  type VisualExtractionPayload,
} from "./schema.js";

export interface CacheKeyInputs {
  providerName: string;
  imageSha256: string;
  contextSha256: string;
  modelId: string;
  promptVersion: string;
  responseSchemaVersion: string;
  modelConfig: {
    thinkingLevel: string;
    mediaResolution: string;
    temperature: number;
    maxOutputTokens: number;
  };
}

export interface CachedExtractionEntry {
  cacheKey: string;
  cachedAt: string;
  keyInputs: CacheKeyInputs;
  provider: string;
  isLiveVerified: boolean;
  returnedModelVersion: string | null;
  payload: VisualExtractionPayload;
}

export function sha256Hex(input: Buffer | string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function computeExtractionCacheKey(inputs: CacheKeyInputs): string {
  const canonical = JSON.stringify({
    providerName: inputs.providerName,
    imageSha256: inputs.imageSha256,
    contextSha256: inputs.contextSha256,
    modelId: inputs.modelId,
    promptVersion: inputs.promptVersion,
    responseSchemaVersion: inputs.responseSchemaVersion,
    modelConfig: {
      maxOutputTokens: inputs.modelConfig.maxOutputTokens,
      mediaResolution: inputs.modelConfig.mediaResolution,
      temperature: inputs.modelConfig.temperature,
      thinkingLevel: inputs.modelConfig.thinkingLevel,
    },
  });
  return sha256Hex(canonical);
}

/**
 * Minimal local file-backed cache for EXP-06 reuse investigation.
 * - Only stores schema-validated successful results.
 * - Strictly isolates mock entries from live Gemini entries (provider + isLiveVerified checks).
 * - Supports explicit bypass.
 */
export class LocalExtractionCache {
  constructor(private readonly cacheDir: string) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  private filePath(cacheKey: string): string {
    return path.join(this.cacheDir, `${cacheKey}.json`);
  }

  public get(
    cacheKey: string,
    bypassCache: boolean,
    expectedProvider: string
  ): CachedExtractionEntry | null {
    if (bypassCache) return null;
    const fp = this.filePath(cacheKey);
    if (!fs.existsSync(fp)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8")) as CachedExtractionEntry;
      // Strict provider & live-vs-mock isolation: mock results can NEVER serve a live Gemini run
      if (parsed.provider !== expectedProvider) {
        return null;
      }
      if (expectedProvider === "@google/genai") {
        if (parsed.isLiveVerified !== true || parsed.provider.toLowerCase().includes("mock")) {
          return null;
        }
      }
      const valid = VisualExtractionPayloadSchema.safeParse(parsed.payload);
      if (!valid.success) {
        return null;
      }
      return { ...parsed, payload: valid.data };
    } catch {
      return null;
    }
  }

  public set(entry: CachedExtractionEntry): void {
    const valid = VisualExtractionPayloadSchema.safeParse(entry.payload);
    if (!valid.success) {
      throw new Error("Refusing to cache invalid extraction payload.");
    }
    const fp = this.filePath(entry.cacheKey);
    fs.writeFileSync(fp, JSON.stringify({ ...entry, payload: valid.data }, null, 2));
  }

  public clear(): void {
    if (!fs.existsSync(this.cacheDir)) return;
    for (const f of fs.readdirSync(this.cacheDir)) {
      if (f.endsWith(".json")) {
        fs.unlinkSync(path.join(this.cacheDir, f));
      }
    }
  }
}
