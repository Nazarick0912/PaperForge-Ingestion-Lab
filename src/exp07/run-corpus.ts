import fs from "node:fs";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { ingestPdfHybrid } from "./pipeline.js";
import type { IngestionMode } from "./schema.js";

const OUT_DIR = path.resolve("outputs/exp07");
const PURE_NATIVE_FIXTURE = path.resolve("tmp/exp07-pure-native-demo.pdf");

async function ensurePureNativeDemoPdf(): Promise<string> {
  fs.mkdirSync(path.dirname(PURE_NATIVE_FIXTURE), { recursive: true });
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([612, 792]);
  p1.drawText("PaperForge EXP-07 — Pure Native Educational Source", { x: 64, y: 720, size: 16, font });
  p1.drawText("1. Define Newton's Second Law of Motion and state SI units for force.", { x: 64, y: 685, size: 12, font });
  p1.drawText("2. Explain why momentum is conserved in a closed system with zero net external force.", { x: 64, y: 660, size: 12, font });
  fs.writeFileSync(PURE_NATIVE_FIXTURE, await doc.save());
  return PURE_NATIVE_FIXTURE;
}

interface CorpusRunSpec {
  label: string;
  filePath: string;
  mode: IngestionMode;
  denseThreshold?: number | null;
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const pureDemo = await ensurePureNativeDemoPdf();

  // Strictly block any external network call
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("FORBIDDEN_EXTERNAL_NETWORK_CALL during EXP-07 local corpus run");
  }) as typeof fetch;

  const specs: CorpusRunSpec[] = [
    { label: "pure-native-demo (native-only)", filePath: pureDemo, mode: "native-only" },
    { label: "synthetic-eval.pdf (native-only)", filePath: path.resolve("fixtures/synthetic-eval.pdf"), mode: "native-only" },
    { label: "synthetic-eval.pdf (recorded-replay)", filePath: path.resolve("fixtures/synthetic-eval.pdf"), mode: "recorded-replay" },
    { label: "synthetic-eval.pdf (mock-hybrid)", filePath: path.resolve("fixtures/synthetic-eval.pdf"), mode: "mock-hybrid" },
    { label: "Pdf Diagram Testing.pdf (native-only)", filePath: path.resolve("fixtures/Pdf Diagram Testing.pdf"), mode: "native-only" },
    { label: "Pdf Diagram Testing.pdf (mock-hybrid)", filePath: path.resolve("fixtures/Pdf Diagram Testing.pdf"), mode: "mock-hybrid" },
    { label: "Pdf Math Testing.pdf (native-only)", filePath: path.resolve("fixtures/Pdf Math Testing.pdf"), mode: "native-only" },
    { label: "Pdf Math Testing.pdf (mock-hybrid)", filePath: path.resolve("fixtures/Pdf Math Testing.pdf"), mode: "mock-hybrid" },
    { label: "Pdf Table Testing.pdf (native-only)", filePath: path.resolve("fixtures/Pdf Table Testing.pdf"), mode: "native-only" },
    { label: "Pdf Table Testing.pdf (mock-hybrid)", filePath: path.resolve("fixtures/Pdf Table Testing.pdf"), mode: "mock-hybrid" },
    { label: "Pdf Scanned Exam Testing.pdf (native-only)", filePath: path.resolve("fixtures/Pdf Scanned Exam Testing.pdf"), mode: "native-only" },
    { label: "Pdf Scanned Exam Testing.pdf (mock-hybrid)", filePath: path.resolve("fixtures/Pdf Scanned Exam Testing.pdf"), mode: "mock-hybrid" },
  ];

  const summaries: Array<Record<string, unknown>> = [];

  try {
    console.log("=== EXP-07 Local Corpus Evaluation (0 external network calls) ===");
    for (const spec of specs) {
      if (!fs.existsSync(spec.filePath)) {
        console.warn(`  [SKIP] Missing fixture: ${spec.filePath}`);
        continue;
      }
      const res = await ingestPdfHybrid(spec.filePath, {
        mode: spec.mode,
        outputDir: OUT_DIR,
        routingConfig: {
          defaultLocalizedApproach: "B-crop-only",
          densePageRegionThreshold: spec.denseThreshold ?? null,
        },
        maxVisualRequests: 50,
        writeOutputs: true,
      });

      const d = res.document;
      const m = d.metrics;
      const routeCounts: Record<string, number> = {};
      for (const p of d.pages) {
        routeCounts[p.routingDecision.routing] = (routeCounts[p.routingDecision.routing] ?? 0) + 1;
      }

      const row = {
        label: spec.label,
        filename: d.originalFilename,
        mode: d.executionMode,
        status: d.extractionStatus,
        pages: d.physicalPageCount,
        routeCounts,
        nativeMs: m.nativeExtractionDurationMs,
        providerMs: m.providerExecutionDurationMs,
        totalMs: m.totalDurationMs,
        nativeBlocks: m.nativeBlockCount,
        orderedBlocks: d.orderedBlocks.length,
        visualCandidates: m.visualCandidateCount,
        decoSuppressed: m.decorativeSuppressedCount,
        resolved: m.resolvedVisualCount,
        replay: m.replayResultCount,
        mock: m.mockResultCount,
        unresolved: m.unresolvedVisualCount,
        assets: m.associatedAssetCount,
        dedupLines: m.deduplicatedTextLineCount,
        retainedVisualLines: m.retainedVisualTextLineCount,
        containsMock: d.containsMockDerivedContent,
        containsReplay: d.containsRecordedReplayContent,
        historicalReplayedUsage: m.historicalReplayedUsage,
        outputPath: res.documentOutputPath,
      };
      summaries.push(row);

      console.log(
        `  ${spec.label.padEnd(44)} | status=${d.extractionStatus.padEnd(8)} | ` +
          `p=${String(d.physicalPageCount).padStart(2)} | natBlk=${String(m.nativeBlockCount).padStart(3)} | ` +
          `vis=${String(m.visualCandidateCount).padStart(2)} (rep=${m.replayResultCount}, mock=${m.mockResultCount}, unres=${m.unresolvedVisualCount}) | ` +
          `assets=${String(m.associatedAssetCount).padStart(2)} | dedup=${m.deduplicatedTextLineCount}/${m.retainedVisualTextLineCount} | ${m.totalDurationMs}ms`
      );
    }

    // Also run provisional dense-page threshold (>=3) diagnostic comparison on real corpus (native-only, separate subdir)
    const denseDiagnostics: Array<Record<string, unknown>> = [];
    for (const fn of [
      "synthetic-eval.pdf",
      "Pdf Diagram Testing.pdf",
      "Pdf Math Testing.pdf",
      "Pdf Table Testing.pdf",
    ]) {
      const fp = path.resolve("fixtures", fn);
      if (!fs.existsSync(fp)) continue;
      const dRes = await ingestPdfHybrid(fp, {
        mode: "native-only",
        outputDir: path.join(OUT_DIR, "dense-threshold-probe"),
        routingConfig: { densePageRegionThreshold: 3 },
        writeOutputs: false,
      });
      const escalatedPages = dRes.document.pages
        .filter((p) => p.routingDecision.strategyApplied.startsWith("provisional-dense-page-threshold"))
        .map((p) => ({ page: p.physicalPageNumber, reason: p.routingDecision.reasons.at(-1) }));
      denseDiagnostics.push({
        filename: fn,
        totalVisualJobsAtThreshold3: dRes.document.metrics.visualCandidateCount,
        escalatedPages,
      });
    }

    const corpusSummary = {
      schemaVersion: "exp07-corpus-summary-v1",
      recordedAt: new Date().toISOString(),
      externalFetchCallsObserved: fetchCalls,
      runs: summaries,
      provisionalDenseThreshold3Diagnostics: denseDiagnostics,
    };
    const outPath = path.join(OUT_DIR, "corpus-summary.json");
    fs.writeFileSync(outPath, JSON.stringify(corpusSummary, null, 2));
    console.log(`\nWrote corpus summary to ${outPath} (fetchCalls=${fetchCalls})`);
  } finally {
    globalThis.fetch = origFetch;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
