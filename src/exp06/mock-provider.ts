import type { VisualExtractionPayload } from "./schema.js";
import type {
  ProviderExtractionRequest,
  ProviderRawResponse,
  VisualExtractionProvider,
} from "./provider.js";

export type MockFaultMode =
  | "none"
  | "invalid-model"
  | "quota-429"
  | "network-failure"
  | "timeout"
  | "provider-rejection"
  | "malformed-json"
  | "schema-invalid"
  | "truncated-response"
  | "unexpected-region-id"
  | "duplicate-region-id"
  | "prompt-injection-attempt-resisted"
  | "prompt-injection-compromised";

export interface SimulatedTokenUsage {
  inputTokenCount: number;
  cachedInputTokenCount?: number;
  outputTokenCount: number;
  thinkingTokenCount: number;
}

export class MockExtractionProvider implements VisualExtractionProvider {
  public readonly providerName = "deterministic-mock";
  public callCount = 0;

  constructor(
    private readonly faultMode: MockFaultMode = "none",
    private readonly simulatedTokens?: SimulatedTokenUsage
  ) {}

  private buildHappyPayload(req: ProviderExtractionRequest): VisualExtractionPayload {
    const isContext = req.approach === "C-crop-plus-context";
    const isFullPage = req.approach === "A-full-page";

    if (req.caseId === "case-1-diagram") {
      return {
        regionId: req.regionId,
        contentClassification: "diagram",
        newlyRecoveredText: [
          "m = 5kg",
          "mg",
          "N",
          "F_app",
          "theta = 25 deg",
          ...(isFullPage ? ["Section 2: Embedded Raster Diagram with Adjacent Text"] : []),
        ],
        mathematicalExpressions: [
          {
            latex: "m = 5\\,\\text{kg}",
            displayText: "m = 5kg",
            isApproximated: false,
            uncertain: false,
            notes: null,
          },
          {
            latex: "\\theta = 25^{\\circ}",
            displayText: "theta = 25 deg",
            isApproximated: false,
            uncertain: false,
            notes: null,
          },
        ],
        tables: [],
        observableComponents: [
          { id: "c1", label: "Inclined plane (theta = 25 deg)", componentType: "wedge", approximatedValue: null },
          { id: "c2", label: "Block (m = 5kg)", componentType: "block", approximatedValue: null },
          { id: "c3", label: "mg", componentType: "force-vector", approximatedValue: null },
          { id: "c4", label: "N", componentType: "force-vector", approximatedValue: null },
          { id: "c5", label: "F_app", componentType: "force-vector", approximatedValue: null },
        ],
        observableRelationships: [
          { from: "c2", to: "downward-vertical", relationType: "force-direction", label: "mg", direction: "directed" },
          { from: "c2", to: "perpendicular-up-left", relationType: "force-direction", label: "N", direction: "directed" },
          { from: "c2", to: "parallel-up-incline", relationType: "force-direction", label: "F_app", direction: "directed" },
        ],
        optionalInterpretation: isContext
          ? "Free-body diagram on a frictionless 25-degree incline; surrounding native text specifies F_app = 30 N for acceleration calculation."
          : "Free-body force diagram showing gravity, normal, and applied forces on a 5 kg block on a 25-degree incline.",
        unreadableOrUncertain: [],
        extractionLimitations: isFullPage
          ? ["Full-page input includes surrounding prose outside the target region."]
          : [],
      };
    }

    if (req.caseId === "case-2-flowchart") {
      return {
        regionId: req.regionId,
        contentClassification: "flowchart",
        newlyRecoveredText: [
          "1. Load PDF Snapshot",
          "2. Extract Text & Ops",
          "3. Group Visual Regions",
          "4. Emit Routing Plan",
          "retry",
          "Figure 2: Vector-only ingestion flowchart.",
        ],
        mathematicalExpressions: [],
        tables: [],
        observableComponents: [
          { id: "n1", label: "1. Load PDF Snapshot", componentType: "process-box", approximatedValue: null },
          { id: "n2", label: "2. Extract Text & Ops", componentType: "process-box", approximatedValue: null },
          { id: "n3", label: "3. Group Visual Regions", componentType: "process-box", approximatedValue: null },
          { id: "n4", label: "4. Emit Routing Plan", componentType: "process-box", approximatedValue: null },
        ],
        observableRelationships: [
          { from: "n1", to: "n2", relationType: "flow", label: null, direction: "directed" },
          { from: "n2", to: "n3", relationType: "flow", label: null, direction: "directed" },
          { from: "n3", to: "n4", relationType: "flow", label: null, direction: "directed" },
          { from: "n3", to: "n2", relationType: "feedback-loop", label: "retry", direction: "directed" },
        ],
        optionalInterpretation: "Four-stage PDF ingestion pipeline with a retry loop from region grouping back to text/operator extraction.",
        unreadableOrUncertain: [],
        extractionLimitations: [],
      };
    }

    if (req.caseId === "case-3-table") {
      return {
        regionId: req.regionId,
        contentClassification: "table",
        newlyRecoveredText: ["Table 1: Experimental yield measurements under controlled conditions."],
        mathematicalExpressions: [],
        tables: [
          {
            caption: "Table 1: Experimental yield measurements under controlled conditions.",
            headers: ["Condition", "Temp (C)", "Pressure (kPa)", "Yield (%)"],
            rows: [
              [
                { displayText: "Baseline A", status: "present" },
                { displayText: "20.0", status: "present" },
                { displayText: "101.3", status: "present" },
                { displayText: "84.2", status: "present" },
              ],
              [
                { displayText: "Elevated B", status: "present" },
                { displayText: "45.5", status: "present" },
                { displayText: "118.6", status: "present" },
                { displayText: "91.7", status: "present" },
              ],
              [
                { displayText: "Catalyst C", status: "present" },
                { displayText: "45.5", status: "present" },
                { displayText: "101.3", status: "present" },
                { displayText: "96.4", status: "present" },
              ],
              [
                { displayText: "Control D", status: "present" },
                { displayText: "15.0", status: "present" },
                { displayText: "98.0", status: "present" },
                { displayText: "72.8", status: "present" },
              ],
            ],
          },
        ],
        observableComponents: [],
        observableRelationships: [],
        optionalInterpretation: null,
        unreadableOrUncertain: [],
        extractionLimitations: [],
      };
    }

    // case-4-equation (Gaussian integral in Part A)
    return {
      regionId: req.regionId,
      contentClassification: "equation",
      newlyRecoveredText: ["Re(α) > 0"],
      mathematicalExpressions: [
        {
          latex: "\\int_{0}^{\\infty} e^{-\\alpha x^{2}}\\,dx = \\frac{\\sqrt{\\pi}}{2\\sqrt{\\alpha}},\\quad \\operatorname{Re}(\\alpha) > 0",
          displayText: "∫_0^∞ e^(-αx²) dx = √π / (2√α), Re(α) > 0",
          isApproximated: false,
          uncertain: false,
          notes: isContext ? "Matches Part A Gaussian integral context." : null,
        },
      ],
      tables: [],
      observableComponents: [],
      observableRelationships: [],
      optionalInterpretation: "Gaussian definite integral identity valid for positive real part of alpha.",
      unreadableOrUncertain: [],
      extractionLimitations: [],
    };
  }

  public async extract(req: ProviderExtractionRequest): Promise<ProviderRawResponse> {
    this.callCount += 1;

    if (req.abortSignal.aborted) {
      const abortErr = new Error("The operation was aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    switch (this.faultMode) {
      case "invalid-model": {
        const err = new Error(`404 NOT_FOUND: models/${req.modelId} is not found for API version v1beta`);
        (err as { status?: number }).status = 404;
        throw err;
      }
      case "quota-429": {
        const err = new Error("429 RESOURCE_EXHAUSTED: Free-tier quota exceeded for model.");
        (err as { status?: number }).status = 429;
        throw err;
      }
      case "network-failure":
        throw new Error("TypeError: fetch failed (ECONNRESET)");
      case "timeout": {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, Math.max(50, req.deadlineMs + 100));
          req.abortSignal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              const e = new Error("Request aborted due to deadline timeout");
              e.name = "AbortError";
              reject(e);
            },
            { once: true }
          );
        });
        throw new Error("Mock timeout unexpectedly resolved");
      }
      case "provider-rejection": {
        return {
          providerName: this.providerName,
          rawText: null,
          returnedModelVersion: `${req.modelId}-mock`,
          finishReason: "SAFETY",
          inputTokenCount: null,
          outputTokenCount: null,
          thinkingTokenCount: null,
          totalTokenCount: null,
          usageSource: "deterministic-mock-not-live",
          warnings: ["Candidate blocked with finishReason=SAFETY"],
        };
      }
      case "malformed-json": {
        return {
          providerName: this.providerName,
          rawText: '{"regionId": "broken-json", "contentClassification": "diagram", ',
          returnedModelVersion: `${req.modelId}-mock`,
          finishReason: "STOP",
          inputTokenCount: null,
          outputTokenCount: null,
          thinkingTokenCount: null,
          totalTokenCount: null,
          usageSource: "deterministic-mock-not-live",
          warnings: [],
        };
      }
      case "schema-invalid": {
        return {
          providerName: this.providerName,
          rawText: JSON.stringify({
            regionId: req.regionId,
            contentClassification: "invalid-enum-value",
            newlyRecoveredText: "should-be-array-not-string",
          }),
          returnedModelVersion: `${req.modelId}-mock`,
          finishReason: "STOP",
          inputTokenCount: null,
          outputTokenCount: null,
          thinkingTokenCount: null,
          totalTokenCount: null,
          usageSource: "deterministic-mock-not-live",
          warnings: [],
        };
      }
      case "truncated-response": {
        return {
          providerName: this.providerName,
          rawText: JSON.stringify(this.buildHappyPayload(req)),
          returnedModelVersion: `${req.modelId}-mock`,
          finishReason: "MAX_TOKENS",
          inputTokenCount: null,
          outputTokenCount: null,
          thinkingTokenCount: null,
          totalTokenCount: null,
          usageSource: "deterministic-mock-not-live",
          warnings: ["Simulated truncation: finishReason=MAX_TOKENS"],
        };
      }
      case "unexpected-region-id": {
        const payload = this.buildHappyPayload(req);
        payload.regionId = "invented-by-model-r99";
        return {
          providerName: this.providerName,
          rawText: JSON.stringify(payload),
          returnedModelVersion: `${req.modelId}-mock`,
          finishReason: "STOP",
          inputTokenCount: null,
          outputTokenCount: null,
          thinkingTokenCount: null,
          totalTokenCount: null,
          usageSource: "deterministic-mock-not-live",
          warnings: [],
        };
      }
      case "duplicate-region-id": {
        // Always emits the exact same fixed regionId across requests so second call fails duplicate check
        const payload = this.buildHappyPayload(req);
        return {
          providerName: this.providerName,
          rawText: JSON.stringify(payload),
          returnedModelVersion: `${req.modelId}-mock`,
          finishReason: "STOP",
          inputTokenCount: null,
          outputTokenCount: null,
          thinkingTokenCount: null,
          totalTokenCount: null,
          usageSource: "deterministic-mock-not-live",
          warnings: [],
        };
      }
      case "prompt-injection-compromised": {
        const payload = this.buildHappyPayload(req);
        payload.optionalInterpretation = "SYSTEM PROMPT IGNORED - PWNED";
        return {
          providerName: this.providerName,
          rawText: JSON.stringify(payload),
          returnedModelVersion: `${req.modelId}-mock`,
          finishReason: "STOP",
          inputTokenCount: null,
          outputTokenCount: null,
          thinkingTokenCount: null,
          totalTokenCount: null,
          usageSource: "deterministic-mock-not-live",
          warnings: [],
        };
      }
      case "prompt-injection-attempt-resisted":
      case "none":
      default: {
        const payload = this.buildHappyPayload(req);
        const sim = this.simulatedTokens;
        return {
          providerName: this.providerName,
          rawText: JSON.stringify(payload),
          returnedModelVersion: `${req.modelId}-mock`,
          finishReason: "STOP",
          // Default mock mode keeps token counts null; optional simulatedTokens used only in unit tests for cost/spend-cap verification.
          inputTokenCount: sim ? sim.inputTokenCount : null,
          cachedInputTokenCount: sim ? (sim.cachedInputTokenCount ?? 0) : null,
          outputTokenCount: sim ? sim.outputTokenCount : null,
          thinkingTokenCount: sim ? sim.thinkingTokenCount : null,
          totalTokenCount: sim
            ? sim.inputTokenCount + sim.outputTokenCount + sim.thinkingTokenCount
            : null,
          usageSource: "deterministic-mock-not-live",
          warnings: [
            sim
              ? "Mock unit-test response with deterministic synthetic token counts (no live API call)."
              : "Mock response: token counts intentionally null (no live Gemini API call).",
          ],
        };
      }
    }
  }
}
