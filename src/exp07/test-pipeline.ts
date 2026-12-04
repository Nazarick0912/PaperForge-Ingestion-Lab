import fs from "node:fs";
import path from "node:path";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { extractWithPdfJs } from "../pdfjs-extractor.js";
import type { NativeTextBlock } from "../schema.js";
import {
  countTrueNativeTextOverlap,
  deduplicatePageVisualTextConservatively,
} from "./dedup.js";
import { Exp07MockProvider } from "./mock-provider-v2.js";
import { ingestPdfHybrid } from "./pipeline.js";
import { RecordedResponseReplayProvider } from "./replay-provider.js";
import type { VisualExtractionPayloadV2 } from "./schema.js";

const TMP_DIR = path.resolve("tmp/exp07-tests");
const OUT_DIR = path.resolve("outputs/exp07");

interface TestRecord {
  testName: string;
  passed: boolean;
  detail: string;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function runTest(name: string, fn: () => Promise<string>): Promise<TestRecord> {
  try {
    const detail = await fn();
    return { testName: name, passed: true, detail };
  } catch (err) {
    return {
      testName: name,
      passed: false,
      detail: `FAILED: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function createPureTextPdf(destPath: string): Promise<void> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([612, 792]);
  p1.drawText("Chapter 1: Pure Native Educational Text", { x: 64, y: 720, size: 16, font, color: rgb(0, 0, 0) });
  p1.drawText("Identical review note repeated intentionally on both pages.", { x: 64, y: 685, size: 12, font });
  p1.drawText("Force equals mass times acceleration (F = ma).", { x: 64, y: 660, size: 12, font });

  const p2 = doc.addPage([612, 792]);
  p2.drawText("Chapter 2: Continuation", { x: 64, y: 720, size: 16, font, color: rgb(0, 0, 0) });
  p2.drawText("Identical review note repeated intentionally on both pages.", { x: 64, y: 685, size: 12, font });
  p2.drawText("Conservation of momentum holds in isolated systems.", { x: 64, y: 660, size: 12, font });

  fs.writeFileSync(destPath, await doc.save());
}

async function createPdfWithBlankPage(destPath: string): Promise<void> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([612, 792]);
  p1.drawText("Page 1: Question stem before blank page.", { x: 64, y: 720, size: 13, font });

  doc.addPage([612, 792]); // Page 2 intentionally blank

  const p3 = doc.addPage([612, 792]);
  p3.drawText("Page 3: Continuation after intentional blank page.", { x: 64, y: 720, size: 13, font });

  fs.writeFileSync(destPath, await doc.save());
}

async function createAllBlankPdf(destPath: string): Promise<void> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  fs.writeFileSync(destPath, await doc.save());
}

async function main(): Promise<void> {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Guard: assert ZERO external network calls across the entire test suite
  let fetchCallCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (..._args: unknown[]) => {
    fetchCallCount += 1;
    throw new Error("FORBIDDEN_EXTERNAL_NETWORK_CALL during EXP-07 offline test suite");
  }) as typeof fetch;

  const pureTextPdf = path.join(TMP_DIR, "pure-native.pdf");
  const blankMidPdf = path.join(TMP_DIR, "with-blank-page.pdf");
  const allBlankPdf = path.join(TMP_DIR, "all-blank.pdf");
  await createPureTextPdf(pureTextPdf);
  await createPdfWithBlankPage(blankMidPdf);
  await createAllBlankPdf(allBlankPdf);

  const syntheticPdf = path.resolve("fixtures/synthetic-eval.pdf");
  const mathPdf = path.resolve("fixtures/Pdf Math Testing.pdf");
  const scannedPdf = path.resolve("fixtures/Pdf Scanned Exam Testing.pdf");
  const diagramPdf = path.resolve("fixtures/Pdf Diagram Testing.pdf");

  const results: TestRecord[] = [];

  try {
    // 1. Pure native text document (ready in both native-only & mock-hybrid; no cross-page dedup)
    results.push(
      await runTest("1-pure-native-text-document", async () => {
        const nativeRes = await ingestPdfHybrid(pureTextPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-pure-native"),
          writeOutputs: true,
        });
        const mockRes = await ingestPdfHybrid(pureTextPdf, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-pure-mock"),
          writeOutputs: false,
        });
        const d = nativeRes.document;
        assert(d.extractionStatus === "ready", `Expected ready, got ${d.extractionStatus}`);
        assert(d.physicalPageCount === 2, `Expected 2 pages, got ${d.physicalPageCount}`);
        assert(d.metrics.visualCandidateCount === 0, "Expected 0 visual candidates");
        assert(d.metrics.unresolvedVisualCount === 0, "Expected 0 unresolved visuals");
        assert(!d.containsMockDerivedContent, "Pure native doc must have no mock content");
        assert(mockRes.document.extractionStatus === "ready" && !mockRes.document.containsMockDerivedContent, "Pure native doc in mock-hybrid must invoke 0 mock calls and remain ready");
        const p1Texts = d.pages[0]!.blocks.filter((b) => b.blockType === "native-text").map((b) => b.text);
        const p2Texts = d.pages[1]!.blocks.filter((b) => b.blockType === "native-text").map((b) => b.text);
        assert(
          p1Texts.some((t) => t.includes("Identical review note")) &&
            p2Texts.some((t) => t.includes("Identical review note")),
          "Identical text on pages 1 and 2 must NOT be globally deduplicated"
        );
        return `Pure native 2-page PDF -> status=ready, 0 visual calls, cross-page identical note preserved on both pages`;
      })
    );

    // 2. Mixed text + visual pages via verified recorded EXP-06 replay (never mixes mock)
    results.push(
      await runTest("2-mixed-text-and-visual-recorded-replay", async () => {
        const res = await ingestPdfHybrid(syntheticPdf, {
          mode: "recorded-replay",
          outputDir: path.join(TMP_DIR, "out-synthetic-replay"),
          routingConfig: { defaultLocalizedApproach: "B-crop-only" },
          writeOutputs: false,
        });
        const d = res.document;
        assert(d.containsRecordedReplayContent, "Expected recorded replay content");
        assert(!d.containsMockDerivedContent, "Replay mode must NEVER mix mock content");
        assert(d.metrics.replayResultCount === 4, `Expected 4 verified EXP-06 replayed synthetic regions, got ${d.metrics.replayResultCount}`);
        assert(d.metrics.newExternalApiCallsMade === 0 && d.metrics.currentRunApiCostMyr === 0, "Replay must incur 0 live calls & RM0 current cost");
        assert(d.metrics.historicalReplayedUsage !== null && d.metrics.historicalReplayedUsage.replayedEntryCount === 4, "Historical usage must be tracked separately");
        // Verify p03 figure, p04 flowchart, p05 table (16 cells), p06 equation (Gaussian integral)
        const p3Fig = d.pages[2]!.blocks.find((b) => b.blockType === "figure-description");
        const p5Table = d.pages[4]!.blocks.find((b) => b.blockType === "table");
        const p6Math = d.pages[5]!.blocks.find((b) => b.blockType === "mathematical-expression");
        assert(p3Fig && p3Fig.provenance.origin === "recorded-live-vision-replay", "Page 3 diagram must replay from EXP-06");
        assert(p5Table && p5Table.table.rows.length === 4, "Page 5 table must preserve 4 data rows");
        assert(p6Math && p6Math.expression.latex.includes("\\sqrt{\\pi}"), "Page 6 Gaussian integral must replay verbatim");
        // Non-recorded regions (e.g. p06 Part B, p07 scan, p09, p11) must be explicitly unresolved -> partial
        assert(d.metrics.unresolvedVisualCount > 0 && d.extractionStatus === "partial", "Unrecorded regions must remain unresolved -> status=partial");
        return `Replayed 4/4 EXP-06 B-crop-only live entries with exact SHA-256 identity match (0 mock fallback, 0 new calls, status=partial due to ${d.metrics.unresolvedVisualCount} unrecorded regions)`;
      })
    );

    // 3. Image-only page (native-only -> unusable for scan-only PDF; mock-hybrid -> full-page page-level coords, never 'ready')
    results.push(
      await runTest("3-image-only-scanned-pdf-routing-and-status", async () => {
        assert(fs.existsSync(scannedPdf), `Missing fixture: ${scannedPdf}`);
        const nativeRes = await ingestPdfHybrid(scannedPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-scan-native"),
          writeOutputs: false,
        });
        const mockRes = await ingestPdfHybrid(scannedPdf, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-scan-mock"),
          writeOutputs: false,
        });
        assert(nativeRes.document.extractionStatus === "unusable", `Expected unusable for scan-only in native-only mode, got ${nativeRes.document.extractionStatus}`);
        assert(nativeRes.document.pages.every((p) => p.routingDecision.routing === "full-page-vision"), "All 6 scanned pages must route to full-page-vision");
        assert(nativeRes.document.visualAssets.every((a) => a.nativeSourceDpi === 96 && a.upscaledFromNative === false), "Low-DPI scans must stay at native 96 DPI without upscaling");
        assert(mockRes.document.extractionStatus === "partial" && mockRes.document.containsMockDerivedContent, "Mock-resolved scan must be marked partial + containsMockDerivedContent (never ready)");
        const mockBlocks = mockRes.document.orderedBlocks.filter((b) => b.provenance.isMockDerived);
        assert(mockBlocks.length > 0 && mockBlocks.every((b) => b.provenance.coordinateGranularity === "full-page"), "Full-page observations must stay page-level without fabricated sub-page coords");
        return `6-page 96-DPI scan: native-only=unusable (0 upscaling), mock-hybrid=partial (page-level coords only, clearly flagged mock-derived)`;
      })
    );

    // 4. Multiple visual regions + provisional dense-page threshold
    results.push(
      await runTest("4-multiple-visual-regions-and-provisional-dense-threshold", async () => {
        const defaultRes = await ingestPdfHybrid(syntheticPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-multi-default"),
          routingConfig: { densePageRegionThreshold: null },
          writeOutputs: false,
        });
        const denseRes = await ingestPdfHybrid(syntheticPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-multi-dense"),
          routingConfig: { densePageRegionThreshold: 2 },
          writeOutputs: false,
        });
        // Synthetic page 6 has 2 regions (Part A + Part B); page 9 has 2+ regions
        const p6Default = defaultRes.document.pages[5]!;
        const p6Dense = denseRes.document.pages[5]!;
        assert(p6Default.routingDecision.routing === "native-plus-regions" && p6Default.visualCandidateCount >= 2, `Expected >=2 targeted regions on p6 by default, got ${p6Default.visualCandidateCount}`);
        assert(p6Dense.routingDecision.routing === "native-plus-full-page" && p6Dense.visualCandidateCount === 1, "Expected dense threshold=2 to escalate p6 to 1 full-page job");
        assert(
          p6Dense.routingDecision.provisionalAssumptions.some((a) => a.includes("NOT YET VALIDATED")),
          "Dense-page escalation must explicitly warn that multi-region full-page accuracy is unvalidated"
        );
        return `Verified multi-region default (${p6Default.visualCandidateCount} crops on p6) vs provisional dense threshold>=2 (escalated to full-page with explicit unvalidated warning)`;
      })
    );

    // 5. Blank page handling (not a failure in mixed doc; all-blank doc -> unusable)
    results.push(
      await runTest("5-blank-page-routing-and-physical-page-numbering", async () => {
        const midRes = await ingestPdfHybrid(blankMidPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-blank-mid"),
          writeOutputs: false,
        });
        const allBlankRes = await ingestPdfHybrid(allBlankPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-all-blank"),
          writeOutputs: false,
        });
        assert(midRes.document.extractionStatus === "ready", `Expected mixed doc with blank page to be ready, got ${midRes.document.extractionStatus}`);
        assert(midRes.document.pages[1]!.routingDecision.routing === "blank-page" && midRes.document.pages[1]!.pageStatus === "blank-page", "Page 2 must be blank-page");
        assert(midRes.document.pages.map((p) => p.physicalPageNumber).join(",") === "1,2,3", "Physical page numbers must remain 1,2,3");
        assert(allBlankRes.document.extractionStatus === "unusable", "100%-blank PDF must be unusable");
        return "Blank page routed cleanly without failing mixed document (pages 1,2,3 intact); 100%-blank PDF marked unusable";
      })
    );

    // 6. Native mathematical accent recovery / expansion preservation on Pdf Math Testing.pdf
    results.push(
      await runTest("6-native-math-accent-expansion-and-limitation-reporting", async () => {
        assert(fs.existsSync(mathPdf), `Missing fixture: ${mathPdf}`);
        const res = await ingestPdfHybrid(mathPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-math-native"),
          writeOutputs: false,
        });
        const p1Assets = res.assetManifest.assets.filter((a) => a.physicalPageNumber === 1);
        const expandedAsset = p1Assets.find((a) => a.originalBbox && (a.expansionNotes?.length ?? 0) > 0);
        assert(expandedAsset !== undefined, "Expected Page 1 math asset to preserve originalBbox and expansionNotes from inline overbar expansion");
        assert(expandedAsset.pixelWidth > 200, `Expected contextual line crop width > 200px (not 56px micro-crop), got ${expandedAsset.pixelWidth}px`);
        return `Preserved inline math accent originalBbox + expansionNotes on Pdf Math Testing.pdf p01 (${expandedAsset.pixelWidth}x${expandedAsset.pixelHeight}px contextual crop)`;
      })
    );

    // 7. Partial provider failure preserves native text + successful regions
    results.push(
      await runTest("7-partial-provider-failure-preserves-native-and-other-regions", async () => {
        const failingProvider = new Exp07MockProvider("fail-second-region");
        const res = await ingestPdfHybrid(syntheticPdf, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-partial-fail"),
          customMockProvider: failingProvider,
          writeOutputs: false,
        });
        const d = res.document;
        assert(d.extractionStatus === "partial", `Expected partial, got ${d.extractionStatus}`);
        assert(d.metrics.providerFailureCount === 1, `Expected exactly 1 provider failure, got ${d.metrics.providerFailureCount}`);
        assert(d.metrics.resolvedVisualCount >= 5, `Expected remaining regions to still resolve, got ${d.metrics.resolvedVisualCount}`);
        assert(d.metrics.nativeBlockCount > 40, "All native text blocks must remain preserved");
        const failedBlock = d.orderedBlocks.find(
          (b) => b.blockType === "unresolved-visual" && b.resolutionState === "provider-failed"
        );
        assert(failedBlock !== undefined, "Failed region must emit unresolved-visual(provider-failed) block");
        return `Region 2 provider error isolated cleanly: 1 failed, ${d.metrics.resolvedVisualCount} other regions resolved, ${d.metrics.nativeBlockCount} native blocks intact`;
      })
    );

    // 8. Invalid provider response (malformed JSON & fabricated regionId) rejected strictly
    results.push(
      await runTest("8-invalid-provider-responses-strictly-rejected", async () => {
        const malRes = await ingestPdfHybrid(syntheticPdf, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-malformed"),
          customMockProvider: new Exp07MockProvider("malformed-json"),
          maxVisualRequests: 2,
          writeOutputs: false,
        });
        const wrongIdRes = await ingestPdfHybrid(syntheticPdf, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-wrong-id"),
          customMockProvider: new Exp07MockProvider("wrong-region-id"),
          maxVisualRequests: 2,
          writeOutputs: false,
        });
        assert(malRes.document.metrics.validationFailureCount === 2 && malRes.document.metrics.resolvedVisualCount === 0, "Malformed JSON must fail validation with 0 accepted visual results");
        assert(wrongIdRes.document.metrics.validationFailureCount === 2 && wrongIdRes.document.metrics.resolvedVisualCount === 0, "Fabricated regionId must fail validation with 0 accepted visual results");
        return "Rejected both malformed JSON and fabricated regionId responses cleanly (0 invalid blocks admitted)";
      })
    );

    // 9 & 10. Conservative per-page deduplication + repeated labels in visual relationships + fixed overlap metric
    results.push(
      await runTest("9-10-conservative-dedup-and-visual-relationship-label-retention", async () => {
        const pageNative: NativeTextBlock[] = [
          {
            id: "p3-txt-1",
            text: "Analyze the forces acting on the 5 kg block: normal force N, gravity mg, and applied force F_app = 30 N.",
            bbox: { x0: 0.1, y0: 0.1, x1: 0.8, y1: 0.15 },
          },
          {
            id: "p3-txt-2",
            text: "Figure 1: Free-body diagram on a 25-degree incline.",
            bbox: { x0: 0.1, y0: 0.48, x1: 0.5, y1: 0.5 },
          },
        ];
        const samplePayload: VisualExtractionPayloadV2 = {
          regionId: "r-test-1",
          contentClassification: "diagram",
          newlyRecoveredText: [
            "N",
            "mg",
            "m = 5kg",
            "theta = 25 deg",
            "Figure 1: Free-body diagram on a 25-degree incline.",
            "normal force N, gravity mg",
          ],
          mathematicalExpressions: [],
          tables: [],
          observableComponents: [
            { id: "c1", label: "N", componentType: "force-vector", approximatedValue: null },
            { id: "c2", label: "mg", componentType: "force-vector", approximatedValue: null },
          ],
          observableRelationships: [
            { from: "block", to: "c1", relationType: "force", label: "N", direction: "directed" },
          ],
          chartObservations: [],
          optionalInterpretation: null,
          unreadableOrUncertain: [],
          extractionLimitations: [],
        };

        const dedup = deduplicatePageVisualTextConservatively({
          physicalPageNumber: 3,
          regionId: "r-test-1",
          payload: samplePayload,
          pageNativeBlocks: pageNative,
        });
        assert(dedup.deduplicatedLines.length === 1 && dedup.deduplicatedLines.includes("Figure 1: Free-body diagram on a 25-degree incline."), "Only exact standalone caption duplicate must be deduplicated");
        assert(dedup.retainedLines.includes("N") && dedup.retainedLines.includes("mg"), "Short labels in visual relationships appearing inside native prose must be RETAINED");
        assert(dedup.retainedLines.includes("m = 5kg") && dedup.retainedLines.includes("theta = 25 deg"), "Math labels must be RETAINED");
        assert(dedup.retainedLines.includes("normal force N, gravity mg"), "Uncertain partial substring overlap must be RETAINED conservatively");

        const overlap = countTrueNativeTextOverlap(samplePayload.newlyRecoveredText, pageNative);
        assert(overlap.overlappingLineCount === 2 && overlap.genuinelyNewLineCount === 4, `Expected 2 overlapping spans + 4 genuinely new, got ${overlap.overlappingLineCount}/${overlap.genuinelyNewLineCount}`);
        return "Exact standalone duplicate removed (1); math, short visual labels ('N','mg'), and partial substring retained conservatively (5); overlap metric accurately detects 2/6 overlapping spans vs raw 6/6";
      })
    );

    // 11. Recorded-response replay identity mismatch (changed promptVersion v2 vs v1, and tampered imageSha256)
    results.push(
      await runTest("11-recorded-replay-identity-mismatch-refused", async () => {
        const resV2 = await ingestPdfHybrid(syntheticPdf, {
          mode: "recorded-replay",
          promptVersion: "exp07-prompt-v2",
          responseSchemaVersion: "exp07-response-v2",
          outputDir: path.join(TMP_DIR, "out-replay-v2-mismatch"),
          writeOutputs: false,
        });
        assert(resV2.document.metrics.replayResultCount === 0, `Expected 0 replayed results when requesting promptVersion=exp07-prompt-v2, got ${resV2.document.metrics.replayResultCount}`);
        assert(!resV2.document.containsMockDerivedContent, "Mismatch must never fall back to mock");
        const mismatchBlocks = resV2.document.orderedBlocks.filter(
          (b) => b.blockType === "unresolved-visual" && b.resolutionState === "replay-identity-mismatch"
        );
        assert(mismatchBlocks.length === 4, `Expected 4 explicit replay-identity-mismatch blocks for EXP-06 regions, got ${mismatchBlocks.length}`);

        const replayProv = new RecordedResponseReplayProvider(path.resolve("outputs/exp06/live-results.json"));
        const badHash = replayProv.lookup({
          documentSha256: "d7e9fd82652d30ab256d2b03e37058bba8ffb80f314896b88a6d9ed2b624990f",
          physicalPageNumber: 3,
          regionId: "synthetic-eval-p03-r01-embedded-image",
          imageSha256: "0000000000000000000000000000000000000000000000000000000000000000",
          approach: "B-crop-only",
          modelId: "gemini-4-hydrogen",
          promptVersion: "exp06-prompt-v1",
          responseSchemaVersion: "exp06-response-v1",
          thinkingLevel: "LOW",
          mediaResolution: "MEDIA_RESOLUTION_HIGH",
          temperature: 0,
          maxOutputTokens: 2048,
        });
        assert(!badHash.matched && badHash.reasonCode === "replay-identity-mismatch", "Altered imageSha256 must trigger replay-identity-mismatch");
        return "Refused cross-version replay (exp07-prompt-v2 vs recorded exp06-prompt-v1) and altered imageSha256 cleanly (0 silent reuse, 0 mock fallback)";
      })
    );

    // 12. Missing visual asset handled cleanly without crashing
    results.push(
      await runTest("12-missing-visual-asset-handled-cleanly", async () => {
        const assetRoot = path.join(TMP_DIR, "missing-asset-pdfjs");
        fs.rmSync(assetRoot, { recursive: true, force: true });
        const extracted = await extractWithPdfJs(syntheticPdf, { outputDir: assetRoot, writeImages: true });
        const p3Region = extracted.pages[2]!.proposedVisualRegions.find((r) => r.includedForVision && r.crop);
        assert(p3Region?.crop, "Expected p3 crop");
        const victimPath = path.join(assetRoot, p3Region.crop.relativePath);
        fs.unlinkSync(victimPath); // Intentionally delete crop PNG on disk

        const res = await ingestPdfHybrid(syntheticPdf, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-missing-asset"),
          preExtracted: { doc: extracted, assetRootDir: assetRoot },
          writeOutputs: false,
        });
        assert(res.document.metrics.missingAssetCount === 1, `Expected missingAssetCount=1, got ${res.document.metrics.missingAssetCount}`);
        assert(res.assetManifest.missingAssetCount === 1, "Asset manifest must report missingAssetCount=1");
        const missingBlock = res.document.orderedBlocks.find(
          (b) => b.blockType === "unresolved-visual" && b.resolutionState === "missing-visual-asset"
        );
        assert(missingBlock !== undefined, "Missing crop must produce unresolved-visual(missing-visual-asset) block");
        return `Detected deleted crop asset cleanly (missingAssetCount=1, unresolved block emitted, pipeline completed)`;
      })
    );

    // 13. Cancellation and bounded processing (AbortController + maxVisualRequests)
    results.push(
      await runTest("13-cancellation-and-bounded-processing", async () => {
        // 13a: Pre-aborted signal returns unusable cleanly without executing PDF.js
        const preAc = new AbortController();
        preAc.abort(new Error("Caller cancelled before start"));
        const cancelledRes = await ingestPdfHybrid(pureTextPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-cancelled"),
          abortSignal: preAc.signal,
          writeOutputs: false,
        });
        assert(cancelledRes.document.extractionStatus === "unusable", "Pre-cancelled ingestion must return unusable");

        // 13b: Bounded maxVisualRequests=2 stops provider after 2 calls on synthetic-eval.pdf
        const boundedProvider = new Exp07MockProvider("none");
        const boundedRes = await ingestPdfHybrid(syntheticPdf, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-bounded"),
          customMockProvider: boundedProvider,
          maxVisualRequests: 2,
          writeOutputs: false,
        });
        assert(boundedProvider.callCount === 2, `Expected maxVisualRequests=2 to cap calls at 2, got ${boundedProvider.callCount}`);
        assert(
          boundedRes.document.orderedBlocks.some(
            (b) => b.blockType === "unresolved-visual" && b.resolutionState === "cancelled-or-budget-stopped"
          ),
          "Excess visual regions past budget must be marked cancelled-or-budget-stopped"
        );
        return `Verified AbortSignal cancellation and maxVisualRequests=2 strict cap (${boundedProvider.callCount} calls executed; remaining regions marked budget-stopped)`;
      })
    );

    // 14. Stable physical page attribution (including rotated p08 & blank p10) + real diagram fixture
    results.push(
      await runTest("14-stable-physical-page-attribution", async () => {
        const res = await ingestPdfHybrid(syntheticPdf, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-page-attr"),
          writeOutputs: false,
        });
        const pages = res.document.pages;
        assert(pages.length === 11, `Expected 11 pages, got ${pages.length}`);
        for (let i = 0; i < 11; i++) {
          assert(pages[i]!.physicalPageNumber === i + 1, `Page index ${i} expected physicalPageNumber ${i + 1}`);
          for (const b of pages[i]!.blocks) {
            assert(b.physicalPageNumber === i + 1 && b.provenance.physicalPageNumber === i + 1, `Block page mismatch on page ${i + 1}`);
          }
        }
        assert(pages[6]!.pageStatus === "blank-page", `Expected page 7 blank-page, got ${pages[6]!.pageStatus}`);
        assert(pages[8]!.routingDecision.routing === "full-page-vision", `Expected page 9 full-page-vision, got ${pages[8]!.routingDecision.routing}`);
        assert(pages[9]!.rotation === 90 && pages[9]!.displayedWidthPt === 792, `Expected page 10 rotation=90 landscape, got rot=${pages[9]!.rotation}, w=${pages[9]!.displayedWidthPt}`);
        assert(pages[10]!.displayedWidthPt === 468 && pages[10]!.displayedHeightPt === 592, `Expected page 11 CropBox 468x592, got ${pages[10]!.displayedWidthPt}x${pages[10]!.displayedHeightPt}`);
        // Also verify real PDF diagram fixture preserves physical pages 1..5 cleanly
        if (fs.existsSync(diagramPdf)) {
          const diagRes = await ingestPdfHybrid(diagramPdf, {
            mode: "native-only",
            outputDir: path.join(TMP_DIR, "out-diag-attr"),
            writeOutputs: false,
          });
          assert(diagRes.document.pages.map((p) => p.physicalPageNumber).join(",") === "1,2,3,4,5", "Real diagram PDF pages must stay 1..5");
        }
        return "Verified monotonic 1-based physical page numbers across all 11 synthetic pages (blank p07, scan p09, 90-deg rotated p10, CropBox p11) and 5-page diagram PDF";
      })
    );

    // 15. Zero external network calls across all modes
    results.push(
      await runTest("15-zero-external-network-calls-verified", async () => {
        assert(fetchCallCount === 0, `Expected 0 fetch calls across native/mock/replay tests, observed ${fetchCallCount}`);
        return "Verified globalThis.fetch was invoked 0 times across native-only, mock-hybrid, and recorded-replay executions";
      })
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  const passedCount = results.filter((r) => r.passed).length;
  const report = {
    suite: "exp07-combined-pipeline-tests",
    recordedAt: new Date().toISOString(),
    passedCount,
    totalCount: results.length,
    fetchCallsObserved: fetchCallCount,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, "pipeline-test-results.json"), JSON.stringify(report, null, 2));

  console.log(`\n=== EXP-07 Combined Pipeline Tests: ${passedCount}/${results.length} passed ===`);
  for (const r of results) {
    console.log(`  [${r.passed ? "PASS" : "FAIL"}] ${r.testName}: ${r.detail}`);
  }
  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
