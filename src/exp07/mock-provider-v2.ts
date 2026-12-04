import type { VisualRegionKind } from "../schema.js";
import type {
  ProviderExtractionRequest,
  ProviderRawResponse,
  VisualExtractionProvider,
} from "../exp06/provider.js";
import type { VisualExtractionPayloadV2 } from "./schema.js";

export type Exp07MockFaultMode =
  | "none"
  | "fail-second-region"
  | "malformed-json"
  | "schema-invalid"
  | "wrong-region-id"
  | "slow-timeout";

export interface Exp07MockJobMeta {
  visualKind?: VisualRegionKind;
  nearbyCaption?: string;
}

/**
 * Deterministic local mock provider for EXP-07 full-pipeline testing (v2 schema).
 * - Never performs network calls.
 * - Clearly tags all outputs as mock-derived placeholders (not real visual extraction).
 */
export class Exp07MockProvider implements VisualExtractionProvider {
  public readonly providerName = "deterministic-mock-v2";
  public callCount = 0;

  constructor(
    private readonly faultMode: Exp07MockFaultMode = "none",
    private readonly regionMetaById: Map<string, Exp07MockJobMeta> = new Map(),
    private readonly simulatedDelayMs = 0
  ) {}

  private buildMockPayload(req: ProviderExtractionRequest): VisualExtractionPayloadV2 {
    const meta = this.regionMetaById.get(req.regionId);
    const kind = meta?.visualKind ?? "mixed-visual";
    const idLower = req.regionId.toLowerCase();

    // Rich deterministic v2 mock fixtures for synthetic-eval.pdf regions (distinct from recorded live!)
    if (idLower.includes("synthetic-eval-p03-r01")) {
      return {
        regionId: req.regionId,
        contentClassification: "diagram",
        newlyRecoveredText: [
          "m = 5kg",
          "mg",
          "N",
          "F_app",
          "theta = 25 deg",
          "Figure 1: Free-body diagram on a 25-degree incline.",
        ],
        mathematicalExpressions: [
          {
            latex: "m = 5\\,\\text{kg}",
            displayText: "m = 5kg",
            isApproximated: false,
            uncertain: false,
            notes: "Mock-derived synthetic expression.",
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
          { id: "wedge", label: "theta = 25 deg", componentType: "inclined-plane", approximatedValue: null },
          { id: "block", label: "m = 5kg", componentType: "block", approximatedValue: null },
          { id: "vec-n", label: "N", componentType: "force-vector (perpendicular up-left)", approximatedValue: null },
          { id: "vec-f", label: "F_app", componentType: "force-vector (parallel up-incline)", approximatedValue: null },
          { id: "vec-mg", label: "mg", componentType: "force-vector (vertically downward)", approximatedValue: null },
        ],
        observableRelationships: [
          { from: "block", to: "wedge", relationType: "rests-on", label: null, direction: "undirected" },
          { from: "block", to: "vec-n", relationType: "force-perpendicular-up-left", label: "N", direction: "directed" },
          { from: "block", to: "vec-f", relationType: "force-up-incline", label: "F_app", direction: "directed" },
          { from: "block", to: "vec-mg", relationType: "force-vertically-downward", label: "mg", direction: "directed" },
        ],
        chartObservations: [],
        optionalInterpretation: "[MOCK] Deterministic mock free-body diagram observation for pipeline verification.",
        unreadableOrUncertain: [],
        extractionLimitations: ["Mock-derived placeholder output (not live Gemini extraction)."],
      };
    }

    if (idLower.includes("synthetic-eval-p04-r01")) {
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
          { from: "n3", to: "n2", relationType: "feedback-loop", label: "retry", direction: "undirected" },
        ],
        chartObservations: [],
        optionalInterpretation: "[MOCK] Four-stage pipeline flowchart with an undirected retry bracket.",
        unreadableOrUncertain: [],
        extractionLimitations: [
          "Mock-derived placeholder output (not live Gemini extraction).",
          "Source retry bracket lacks a visible arrowhead; encoded as undirected.",
        ],
      };
    }

    if (idLower.includes("synthetic-eval-p05-r01") || kind === "table") {
      if (idLower.includes("synthetic-eval-p05-r01")) {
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
          chartObservations: [],
          optionalInterpretation: null,
          unreadableOrUncertain: [],
          extractionLimitations: ["Mock-derived placeholder output (not live Gemini extraction)."],
        };
      }
      return {
        regionId: req.regionId,
        contentClassification: "table",
        newlyRecoveredText: meta?.nearbyCaption ? [meta.nearbyCaption] : [],
        mathematicalExpressions: [],
        tables: [
          {
            caption: meta?.nearbyCaption ?? `[MOCK] Table placeholder (${req.regionId})`,
            headers: ["[MOCK Col 1]", "[MOCK Col 2]"],
            rows: [
              [
                { displayText: "[MOCK cell]", status: "present" },
                { displayText: "", status: "blank" },
              ],
            ],
          },
        ],
        observableComponents: [],
        observableRelationships: [],
        chartObservations: [],
        optionalInterpretation: null,
        unreadableOrUncertain: ["Real cell values require authorized live visual inference."],
        extractionLimitations: ["Mock-derived placeholder output for real PDF; not extraction accuracy evidence."],
      };
    }

    if (idLower.includes("synthetic-eval-p06-r01")) {
      return {
        regionId: req.regionId,
        contentClassification: "equation",
        newlyRecoveredText: ["∫_0^∞ e^(-αx²) dx = √π / (2√α) , Re(α) > 0"],
        mathematicalExpressions: [
          {
            latex: "\\int_{0}^{\\infty} e^{-\\alpha x^{2}} \\, dx = \\frac{\\sqrt{\\pi}}{2\\sqrt{\\alpha}}, \\quad \\operatorname{Re}(\\alpha) > 0",
            displayText: "∫_0^∞ e^(-αx²) dx = √π / (2√α) , Re(α) > 0",
            isApproximated: false,
            uncertain: false,
            notes: null,
          },
        ],
        tables: [],
        observableComponents: [],
        observableRelationships: [],
        chartObservations: [],
        optionalInterpretation: null,
        unreadableOrUncertain: [],
        extractionLimitations: ["Mock-derived placeholder output (not live Gemini extraction)."],
      };
    }

    if (kind === "equation-candidate") {
      return {
        regionId: req.regionId,
        contentClassification: "equation",
        newlyRecoveredText: ["[MOCK] Visual mathematical expression placeholder"],
        mathematicalExpressions: [
          {
            latex: "\\text{[MOCK EQUATION]}",
            displayText: "[MOCK EQUATION]",
            isApproximated: false,
            uncertain: true,
            notes: "Mock-derived placeholder; real LaTeX requires live visual inference.",
          },
        ],
        tables: [],
        observableComponents: [],
        observableRelationships: [],
        chartObservations: [],
        optionalInterpretation: null,
        unreadableOrUncertain: ["Real equation symbols require live visual inference."],
        extractionLimitations: ["Mock-derived placeholder output (not live Gemini extraction)."],
      };
    }

    if (kind === "full-page" || req.approach === "A-full-page") {
      return {
        regionId: req.regionId,
        contentClassification: "document-scan",
        newlyRecoveredText: [`[MOCK] Full-page visual placeholder for ${req.regionId}`],
        mathematicalExpressions: [],
        tables: [],
        observableComponents: [],
        observableRelationships: [],
        chartObservations: [],
        optionalInterpretation: "[MOCK] Full-page visual placeholder (page-level coordinates only).",
        unreadableOrUncertain: ["Real scanned page content requires live visual inference."],
        extractionLimitations: [
          "Mock-derived placeholder output (not live Gemini extraction).",
          "Page-level observation only; finer-grained sub-page coordinates not fabricated.",
        ],
      };
    }

    // Include chart observation demonstration on synthetic p10/p11 charts or chart-tagged regions
    if (idLower.includes("chart") || idLower.includes("synthetic-eval-p10-") || idLower.includes("synthetic-eval-p11-")) {
      return {
        regionId: req.regionId,
        contentClassification: "chart",
        newlyRecoveredText: ["[MOCK] Chart title & axis labels"],
        mathematicalExpressions: [],
        tables: [],
        observableComponents: [],
        observableRelationships: [],
        chartObservations: [
          {
            chartType: "line-chart",
            title: "[MOCK] Synthetic trend chart",
            axes: [
              { axisRole: "x", label: "Time", units: "s", tickLabels: ["0", "5", "10"] },
              { axisRole: "y", label: "Response", units: "%", tickLabels: ["0", "50", "100"] },
            ],
            seriesLabels: ["Series A"],
            observableTrends: ["Monotonic increase across observed range"],
            approximatedValues: ["y ≈ 80% at t = 10 s (visually approximated)"],
            uncertain: false,
          },
        ],
        optionalInterpretation: "[MOCK] Placeholder chart observation.",
        unreadableOrUncertain: [],
        extractionLimitations: ["Mock-derived placeholder output (not live Gemini extraction)."],
      };
    }

    return {
      regionId: req.regionId,
      contentClassification: kind === "uncertain" ? "uncertain" : "diagram",
      newlyRecoveredText: meta?.nearbyCaption ? [meta.nearbyCaption] : [`[MOCK] Visual label (${req.regionId})`],
      mathematicalExpressions: [],
      tables: [],
      observableComponents: [
        {
          id: "mock-comp-1",
          label: `[MOCK] Visual component (${req.regionId})`,
          componentType: kind,
          approximatedValue: null,
        },
      ],
      observableRelationships: [],
      chartObservations: [],
      optionalInterpretation: `[MOCK] Deterministic placeholder for ${kind} region (not real visual extraction).`,
      unreadableOrUncertain: ["Actual visual semantics require live multimodal inference."],
      extractionLimitations: ["Mock-derived placeholder output (not live Gemini extraction)."],
    };
  }

  public async extract(req: ProviderExtractionRequest): Promise<ProviderRawResponse> {
    this.callCount += 1;

    if (req.abortSignal.aborted) {
      const abortErr = new Error("Aborted before mock execution");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    if (this.simulatedDelayMs > 0 || this.faultMode === "slow-timeout") {
      const waitMs = this.faultMode === "slow-timeout" ? Math.max(50, req.deadlineMs + 200) : this.simulatedDelayMs;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, waitMs);
        req.abortSignal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            const e = new Error("Mock extraction aborted");
            e.name = "AbortError";
            reject(e);
          },
          { once: true }
        );
      });
    }

    if (this.faultMode === "fail-second-region" && this.callCount === 2) {
      throw new Error("Simulated transient provider error on second visual region (503 UNAVAILABLE)");
    }

    if (this.faultMode === "malformed-json") {
      return {
        providerName: this.providerName,
        rawText: '{"regionId": "broken", "contentClassification": ',
        returnedModelVersion: `${req.modelId}-mock-v2`,
        finishReason: "STOP",
        inputTokenCount: null,
        outputTokenCount: null,
        thinkingTokenCount: null,
        totalTokenCount: null,
        promptTokensDetails: null,
        candidatesTokensDetails: null,
        usageSource: "deterministic-mock-not-live",
        warnings: ["Simulated malformed JSON response."],
      };
    }

    if (this.faultMode === "schema-invalid") {
      return {
        providerName: this.providerName,
        rawText: JSON.stringify({ regionId: req.regionId, contentClassification: "invalid-kind" }),
        returnedModelVersion: `${req.modelId}-mock-v2`,
        finishReason: "STOP",
        inputTokenCount: null,
        outputTokenCount: null,
        thinkingTokenCount: null,
        totalTokenCount: null,
        promptTokensDetails: null,
        candidatesTokensDetails: null,
        usageSource: "deterministic-mock-not-live",
        warnings: ["Simulated schema-invalid response."],
      };
    }

    const payload = this.buildMockPayload(req);
    if (this.faultMode === "wrong-region-id") {
      payload.regionId = "unauthorized-fabricated-region-999";
    }

    return {
      providerName: this.providerName,
      rawText: JSON.stringify(payload),
      returnedModelVersion: `${req.modelId}-mock-v2`,
      finishReason: "STOP",
      inputTokenCount: null,
      cachedInputTokenCount: null,
      outputTokenCount: null,
      thinkingTokenCount: null,
      totalTokenCount: null,
      promptTokensDetails: null,
      candidatesTokensDetails: null,
      usageSource: "deterministic-mock-not-live",
      warnings: ["Mock-derived deterministic response (zero external API calls; not live extraction)."],
    };
  }
}
