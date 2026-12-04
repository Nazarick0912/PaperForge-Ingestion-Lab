import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { extractWithPdfJs } from "./pdfjs-extractor.js";
import type { DocumentExtractionResult } from "./schema.js";

const DEFAULT_OUTPUT_DIR = path.resolve("outputs/pdfjs");
const FIXTURES_DIR = path.resolve("fixtures");

const CORPUS_ORDER = [
  "synthetic-eval.pdf",
  "Pdf Diagram Testing.pdf",
  "Pdf Math Testing.pdf",
  "Pdf Table Testing.pdf",
  "Pdf Scanned Exam Testing.pdf",
];

function parseArgs(): { files: string[]; dpi: number; benchmark: boolean } {
  const args = process.argv.slice(2);
  const files: string[] = [];
  let dpi = 150;
  let benchmark = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--file" && args[i + 1]) {
      files.push(path.resolve(args[++i]!));
    } else if (a === "--dpi" && args[i + 1]) {
      dpi = Number(args[++i]!);
    } else if (a === "--benchmark") {
      benchmark = true;
    }
  }

  if (files.length === 0) {
    for (const name of CORPUS_ORDER) {
      const full = path.join(FIXTURES_DIR, name);
      if (fs.existsSync(full)) files.push(full);
    }
  }
  return { files, dpi, benchmark };
}

function summarizeDoc(doc: DocumentExtractionResult): void {
  console.log(`\n=== PDF.js ${doc.parserVersion}: ${doc.filename} ===`);
  console.log(
    `Pages: ${doc.physicalPageCount} | Total: ${doc.processingDurationMs} ms | Peak RSS: ${doc.peakRssMb} MB | SHA256: ${doc.fileHashSha256.slice(0, 12)}...`
  );
  for (const p of doc.pages) {
    const vis = p.proposedVisualRegions.filter((r) => r.includedForVision);
    const deco = p.proposedVisualRegions.filter((r) => r.isDecorative);
    console.log(
      `  p${String(p.pageNumber).padStart(2, "0")} [${p.dimensions.displayedWidthPt}x${p.dimensions.displayedHeightPt} rot=${p.rotation}] ` +
        `route=${p.pageRouting.padEnd(21)} chars=${String(p.nativeTextCharCount).padStart(4)} ` +
        `imgs=${p.embeddedImageCandidates.length} vecs=${p.vectorDrawingCandidates.length} tbls=${p.tableCandidates.length} ` +
        `vis=${vis.length} deco=${deco.length} (${p.processingDurationMs}ms)`
    );
  }
}

async function main(): Promise<void> {
  const { files, dpi, benchmark } = parseArgs();
  fs.mkdirSync(DEFAULT_OUTPUT_DIR, { recursive: true });

  const benchRecords: Array<{
    filename: string;
    pageCount: number;
    coldDurationMs: number;
    warmDurationMs: number;
    perPageWarmMs: number;
    peakRssMb: number;
    totalNativeChars: number;
    totalIncludedRegions: number;
    totalCrops: number;
    routingCounts: Record<string, number>;
  }> = [];

  for (const file of files) {
    const t0 = performance.now();
    const resCold = await extractWithPdfJs(file, {
      outputDir: DEFAULT_OUTPUT_DIR,
      renderDpi: dpi,
      writeImages: true,
    });
    const coldMs = Number((performance.now() - t0).toFixed(2));
    summarizeDoc(resCold);

    let warmMs = coldMs;
    let peakRssMb = resCold.peakRssMb ?? 0;

    if (benchmark) {
      const t1 = performance.now();
      const resWarm = await extractWithPdfJs(file, {
        outputDir: DEFAULT_OUTPUT_DIR,
        renderDpi: dpi,
        writeImages: true,
      });
      warmMs = Number((performance.now() - t1).toFixed(2));
      peakRssMb = Math.max(peakRssMb, resWarm.peakRssMb ?? 0);
      console.log(`  [benchmark] cold=${coldMs}ms warm=${warmMs}ms perPageWarm=${(warmMs / resCold.physicalPageCount).toFixed(2)}ms`);
    }

    const routingCounts: Record<string, number> = {};
    let totalNativeChars = 0;
    let totalIncludedRegions = 0;
    let totalCrops = 0;
    for (const p of resCold.pages) {
      routingCounts[p.pageRouting] = (routingCounts[p.pageRouting] ?? 0) + 1;
      totalNativeChars += p.nativeTextCharCount;
      totalIncludedRegions += p.proposedVisualRegions.filter((r) => r.includedForVision).length;
      totalCrops += p.proposedVisualRegions.filter((r) => r.crop !== undefined).length;
    }

    benchRecords.push({
      filename: resCold.filename,
      pageCount: resCold.physicalPageCount,
      coldDurationMs: coldMs,
      warmDurationMs: warmMs,
      perPageWarmMs: Number((warmMs / Math.max(1, resCold.physicalPageCount)).toFixed(2)),
      peakRssMb,
      totalNativeChars,
      totalIncludedRegions,
      totalCrops,
      routingCounts,
    });
  }

  if (benchmark) {
    const summaryPath = path.join(DEFAULT_OUTPUT_DIR, "benchmark-summary.json");
    fs.writeFileSync(
      summaryPath,
      JSON.stringify(
        {
          parser: "pdfjs-dist",
          recordedAt: new Date().toISOString(),
          renderDpi: dpi,
          documents: benchRecords,
        },
        null,
        2
      )
    );
    console.log(`\nWrote PDF.js benchmark summary to ${summaryPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
