import fs from "node:fs";
import path from "node:path";
import { bboxArea, bboxIoU, bboxOverlapRatioOfFirst } from "./geometry.js";
import type {
  DocumentExtractionResult,
  SyntheticFixtureGroundTruth,
} from "./schema.js";

const OUTPUTS_ROOT = path.resolve("outputs");
const SYNTHETIC_GT_PATH = path.resolve("fixtures/synthetic-eval.expected.json");

const PARSERS = [
  { key: "pdfjs", label: "pdfjs-dist" },
  { key: "pymupdf", label: "PyMuPDF" },
  { key: "docling", label: "Docling" },
] as const;

const DOC_SLUGS = [
  "synthetic-eval",
  "pdf-diagram-testing",
  "pdf-math-testing",
  "pdf-table-testing",
  "pdf-scanned-exam-testing",
];

function readJsonIfExists<T>(p: string): T | null {
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")) as T;
}

function evaluateSynthetic(
  doc: DocumentExtractionResult,
  gt: SyntheticFixtureGroundTruth
) {
  let routingExact = 0;
  let totalExpectedRegions = 0;
  let detectedExpectedRegions = 0;
  let totalDecoRegions = 0;
  let suppressedDecoRegions = 0;
  let totalTextChecks = 0;
  let passedTextChecks = 0;
  let falsePositiveRegions = 0;

  const pageChecks = gt.pages.map((exp) => {
    const page = doc.pages.find((p) => p.pageNumber === exp.pageNumber);
    if (!page) {
      return { pageNumber: exp.pageNumber, error: "Page missing" };
    }
    const routingMatch = page.pageRouting === exp.expectedRouting;
    if (routingMatch) routingExact++;

    const normText = page.extractedNativeText.toLowerCase().replace(/\s+/g, " ");
    const missingSubstrings: string[] = [];
    for (const sub of exp.expectedTextSubstrings) {
      totalTextChecks++;
      if (normText.includes(sub.toLowerCase().replace(/\s+/g, " "))) {
        passedTextChecks++;
      } else {
        missingSubstrings.push(sub);
      }
    }

    const activeRegions = page.proposedVisualRegions.filter((r) => r.includedForVision);
    const matchedActiveIds = new Set<string>();

    const regionMatches = exp.expectedRegions.map((er) => {
      totalExpectedRegions++;
      let bestIoU = 0;
      let bestCoverage = 0;
      let bestId: string | null = null;
      for (const ar of activeRegions) {
        const iou = bboxIoU(er.bbox, ar.bbox);
        const cov = bboxOverlapRatioOfFirst(er.bbox, ar.bbox);
        if (cov > bestCoverage || (cov === bestCoverage && iou > bestIoU)) {
          bestCoverage = cov;
          bestIoU = iou;
          bestId = ar.id;
        }
      }
      const detected = bestCoverage >= 0.7 || bestIoU >= 0.5;
      if (detected) {
        detectedExpectedRegions++;
        if (bestId) matchedActiveIds.add(bestId);
      }
      return {
        expectedId: er.id,
        expectedKind: er.kind,
        detected,
        matchedRegionId: bestId,
        iou: Number(bestIoU.toFixed(4)),
        coverage: Number(bestCoverage.toFixed(4)),
      };
    });

    const decoMatches = exp.decorativeRegions.map((dr) => {
      totalDecoRegions++;
      // Suppressed if NO active (includedForVision) region overlaps >= 0.5 of the decorative logo
      const leakedToVision = activeRegions.some((ar) => bboxOverlapRatioOfFirst(dr.bbox, ar.bbox) >= 0.5);
      if (!leakedToVision) suppressedDecoRegions++;
      return {
        decorativeId: dr.id,
        suppressedFromVision: !leakedToVision,
      };
    });

    const extraActive = activeRegions.filter((ar) => !matchedActiveIds.has(ar.id));
    falsePositiveRegions += extraActive.length;

    return {
      pageNumber: exp.pageNumber,
      scenario: exp.scenario,
      expectedRouting: exp.expectedRouting,
      actualRouting: page.pageRouting,
      routingMatch,
      displayedSizeMatch:
        Math.abs(page.dimensions.displayedWidthPt - exp.displayedWidthPt) < 1 &&
        Math.abs(page.dimensions.displayedHeightPt - exp.displayedHeightPt) < 1,
      missingSubstrings,
      regionMatches,
      decoMatches,
      extraActiveRegions: extraActive.map((a) => ({ id: a.id, kind: a.kind, bbox: a.bbox })),
    };
  });

  return {
    routingAccuracy: `${routingExact}/${gt.pageCount}`,
    routingExactCount: routingExact,
    totalPages: gt.pageCount,
    expectedRegionRecall: `${detectedExpectedRegions}/${totalExpectedRegions}`,
    detectedExpectedRegions,
    totalExpectedRegions,
    decorativeSuppression: `${suppressedDecoRegions}/${totalDecoRegions}`,
    suppressedDecoRegions,
    totalDecoRegions,
    textSubstringRecall: `${passedTextChecks}/${totalTextChecks}`,
    falsePositiveRegions,
    pages: pageChecks,
  };
}

function main(): void {
  const gt = readJsonIfExists<SyntheticFixtureGroundTruth>(SYNTHETIC_GT_PATH);
  if (!gt) {
    throw new Error(`Missing synthetic ground truth at ${SYNTHETIC_GT_PATH}`);
  }

  const parsersSummary: Record<string, unknown> = {};
  const routingMatrix: Record<string, Array<Record<string, unknown>>> = {};

  for (const slug of DOC_SLUGS) {
    routingMatrix[slug] = [];
  }

  for (const parser of PARSERS) {
    const parserDir = path.join(OUTPUTS_ROOT, parser.key);
    const bench = readJsonIfExists<Record<string, unknown>>(path.join(parserDir, "benchmark-summary.json"));
    const safety = readJsonIfExists<Record<string, unknown>>(
      path.join(OUTPUTS_ROOT, "safety", parser.key, "safety-results.json")
    );

    const docs: Record<string, unknown> = {};
    let syntheticEval: unknown = null;
    let parserVersion = "unknown";
    let runtimeInfo = "unknown";

    for (const slug of DOC_SLUGS) {
      const doc = readJsonIfExists<DocumentExtractionResult>(
        path.join(parserDir, slug, "extraction.json")
      );
      if (!doc) continue;
      parserVersion = doc.parserVersion;
      runtimeInfo = doc.runtimeInfo;

      if (slug === "synthetic-eval") {
        syntheticEval = evaluateSynthetic(doc, gt);
      }

      const cropDims: Array<{ regionId: string; w: number; h: number; page: number }> = [];
      let totalIncludedRegions = 0;
      let totalDecorative = 0;
      let fullPageFallbackPages = 0;
      let blankPages = 0;
      let totalChars = 0;
      let totalTables = 0;

      for (const p of doc.pages) {
        totalChars += p.nativeTextCharCount;
        totalTables += p.tableCandidates.length;
        if (p.pageRouting === "full-page-vision" || p.pageRouting === "native-plus-full-page") {
          fullPageFallbackPages++;
        }
        if (p.pageRouting === "blank-page") blankPages++;
        for (const r of p.proposedVisualRegions) {
          if (r.includedForVision) totalIncludedRegions++;
          if (r.isDecorative) totalDecorative++;
          if (r.crop) {
            cropDims.push({
              regionId: r.id,
              w: r.crop.pixelWidth,
              h: r.crop.pixelHeight,
              page: p.pageNumber,
            });
          }
        }

        const existingRow = routingMatrix[slug]!.find((row) => row.pageNumber === p.pageNumber);
        if (existingRow) {
          existingRow[parser.key] = {
            routing: p.pageRouting,
            chars: p.nativeTextCharCount,
            includedRegions: p.proposedVisualRegions.filter((r) => r.includedForVision).length,
            decorative: p.proposedVisualRegions.filter((r) => r.isDecorative).length,
            tables: p.tableCandidates.length,
          };
        } else {
          routingMatrix[slug]!.push({
            pageNumber: p.pageNumber,
            [parser.key]: {
              routing: p.pageRouting,
              chars: p.nativeTextCharCount,
              includedRegions: p.proposedVisualRegions.filter((r) => r.includedForVision).length,
              decorative: p.proposedVisualRegions.filter((r) => r.isDecorative).length,
              tables: p.tableCandidates.length,
            },
          });
        }
      }

      docs[slug] = {
        filename: doc.filename,
        fileHashSha256: doc.fileHashSha256,
        fileSizeBytes: doc.fileSizeBytes,
        physicalPageCount: doc.physicalPageCount,
        processingDurationMs: doc.processingDurationMs,
        peakRssMb: doc.peakRssMb,
        totalNativeChars: totalChars,
        totalIncludedRegions,
        totalDecorative,
        totalTables,
        fullPageFallbackPages,
        blankPages,
        cropCount: cropDims.length,
        crops: cropDims,
        perPageLatenciesMs: doc.pages.map((p) => p.processingDurationMs),
      };
    }

    if (Object.keys(docs).length > 0) {
      parsersSummary[parser.key] = {
        parserName: parser.label,
        parserVersion,
        runtimeInfo,
        benchmark: bench,
        safetyTests: safety,
        syntheticEvaluation: syntheticEval,
        documents: docs,
      };
    }
  }

  const out = {
    generatedAt: new Date().toISOString(),
    parsers: parsersSummary,
    routingMatrix,
  };

  const outPath = path.join(OUTPUTS_ROOT, "metrics-summary.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`Wrote aggregated metrics to ${outPath}`);

  // Print concise synthetic comparison summary
  for (const [k, v] of Object.entries(parsersSummary)) {
    const syn = (v as { syntheticEvaluation?: Record<string, unknown>; parserVersion?: string }).syntheticEvaluation;
    if (syn) {
      console.log(
        `[${k}] routing=${syn.routingAccuracy} regions=${syn.expectedRegionRecall} ` +
          `decoSuppressed=${syn.decorativeSuppression} textChecks=${syn.textSubstringRecall} fp=${syn.falsePositiveRegions}`
      );
    }
  }
}

main();
