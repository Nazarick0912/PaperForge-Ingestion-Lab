import fs from "node:fs";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { extractWithPdfJs } from "./pdfjs-extractor.js";

const TMP_DIR = path.resolve("tmp/safety-pdfjs");
const OUT_DIR = path.resolve("outputs/safety/pdfjs");

interface SafetyTestResult {
  testName: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

async function createHugePagePdf(dest: string): Promise<void> {
  const doc = await PDFDocument.create();
  // Maximum valid PDF user-space page (14400 x 14400 pt = 200 x 200 in)
  const page = doc.addPage([14400, 14400]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText("Huge page dimension clamping test", { x: 200, y: 14000, size: 72, font });
  fs.writeFileSync(dest, await doc.save());
}

async function runTest(name: string, fn: () => Promise<string>): Promise<SafetyTestResult> {
  const t0 = performance.now();
  try {
    const detail = await fn();
    return { testName: name, passed: true, durationMs: Number((performance.now() - t0).toFixed(2)), detail };
  } catch (err) {
    return {
      testName: name,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      detail: `FAILED: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function main(): Promise<void> {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const malformedPath = path.join(TMP_DIR, "malformed.pdf");
  fs.writeFileSync(malformedPath, "%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 99 0 R >>\nendobj\n%%CORRUPT_TRUNCATED");

  const emptyPath = path.join(TMP_DIR, "empty.pdf");
  fs.writeFileSync(emptyPath, Buffer.alloc(0));

  const missingPath = path.join(TMP_DIR, "does-not-exist.pdf");
  if (fs.existsSync(missingPath)) fs.unlinkSync(missingPath);

  const hugePagePath = path.join(TMP_DIR, "huge-page.pdf");
  await createHugePagePdf(hugePagePath);

  const encryptedPath = path.resolve("tmp/safety-fixtures/encrypted.pdf");
  const syntheticPath = path.resolve("fixtures/synthetic-eval.pdf");

  const results: SafetyTestResult[] = [];

  results.push(
    await runTest("malformed-pdf", async () => {
      try {
        await extractWithPdfJs(malformedPath, { outputDir: OUT_DIR, writeImages: false });
      } catch (err) {
        return `Rejected cleanly: ${err instanceof Error ? err.message : String(err)}`;
      }
      throw new Error("Expected malformed PDF to fail");
    })
  );

  results.push(
    await runTest("encrypted-pdf", async () => {
      if (!fs.existsSync(encryptedPath)) {
        throw new Error(`Encrypted fixture not prepared yet at ${encryptedPath}`);
      }
      try {
        await extractWithPdfJs(encryptedPath, { outputDir: OUT_DIR, writeImages: false });
      } catch (err) {
        return `Rejected encrypted PDF without password cleanly: ${err instanceof Error ? err.message : String(err)}`;
      }
      throw new Error("Expected encrypted PDF without password to fail");
    })
  );

  results.push(
    await runTest("empty-input", async () => {
      try {
        await extractWithPdfJs(emptyPath, { outputDir: OUT_DIR, writeImages: false });
      } catch (err) {
        return `Rejected 0-byte input cleanly: ${err instanceof Error ? err.message : String(err)}`;
      }
      throw new Error("Expected empty PDF to fail");
    })
  );

  results.push(
    await runTest("missing-file", async () => {
      try {
        await extractWithPdfJs(missingPath, { outputDir: OUT_DIR, writeImages: false });
      } catch (err) {
        return `Rejected missing path cleanly: ${err instanceof Error ? err.message : String(err)}`;
      }
      throw new Error("Expected missing file to fail");
    })
  );

  results.push(
    await runTest("oversized-input-rejection", async () => {
      try {
        await extractWithPdfJs(syntheticPath, {
          outputDir: OUT_DIR,
          writeImages: false,
          maxFileSizeBytes: 50_000, // synthetic-eval.pdf is ~115 KB
        });
      } catch (err) {
        return `Rejected oversized input before load: ${err instanceof Error ? err.message : String(err)}`;
      }
      throw new Error("Expected oversized file guard to trigger");
    })
  );

  results.push(
    await runTest("excessive-rendering-dimensions-clamped", async () => {
      const cap = 2_000_000; // 2 MP cap on a 14400x14400 pt (30000x30000 px @ 150 DPI = 900 MP!) page
      const res = await extractWithPdfJs(hugePagePath, {
        outputDir: OUT_DIR,
        renderDpi: 150,
        maxRenderPixels: cap,
        writeImages: false,
      });
      const p = res.pages[0]!;
      const pxCount = (p.artifacts.referenceImageWidth ?? 0) * (p.artifacts.referenceImageHeight ?? 0);
      if (pxCount === 0 || pxCount > cap * 1.05) {
        throw new Error(`Pixel cap violated: ${p.artifacts.referenceImageWidth}x${p.artifacts.referenceImageHeight} = ${pxCount}`);
      }
      return `Clamped 14400x14400pt page to ${p.artifacts.referenceImageWidth}x${p.artifacts.referenceImageHeight}px (${pxCount} px <= cap ${cap})`;
    })
  );

  results.push(
    await runTest("extraction-deadline-enforcement", async () => {
      try {
        await extractWithPdfJs(syntheticPath, {
          outputDir: OUT_DIR,
          writeImages: false,
          deadlineMs: 1,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("deadline")) throw new Error(`Wrong error: ${msg}`);
        return `Aborted cleanly on deadline: ${msg}`;
      }
      throw new Error("Expected deadline enforcement error");
    })
  );

  results.push(
    await runTest("resource-cleanup-after-failure", async () => {
      const tempCorrupt = path.join(TMP_DIR, "cleanup-target.pdf");
      for (let i = 0; i < 5; i++) {
        fs.writeFileSync(tempCorrupt, `%PDF-1.7\nBAD_CYCLE_${i}`);
        try {
          await extractWithPdfJs(tempCorrupt, { outputDir: OUT_DIR, writeImages: false });
        } catch {
          // Expected failure
        }
        // On Windows, unlink fails with EBUSY/EPERM if any handle leaked
        fs.unlinkSync(tempCorrupt);
      }
      return "5 consecutive failure cycles released all handles and allowed immediate file unlink on Windows";
    })
  );

  const report = {
    parser: "pdfjs-dist",
    recordedAt: new Date().toISOString(),
    passedCount: results.filter((r) => r.passed).length,
    totalCount: results.length,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, "safety-results.json"), JSON.stringify(report, null, 2));

  console.log(`\n=== PDF.js Safety Tests: ${report.passedCount}/${report.totalCount} passed ===`);
  for (const r of results) {
    console.log(`  [${r.passed ? "PASS" : "FAIL"}] ${r.testName} (${r.durationMs}ms): ${r.detail}`);
  }
  if (report.passedCount !== report.totalCount) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
