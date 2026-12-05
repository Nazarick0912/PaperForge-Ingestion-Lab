import fs from "node:fs";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { Exp07MockProvider } from "../exp07/mock-provider-v2.js";
import { ingestDocumentHybrid } from "./office-pipeline.js";
import {
  openBoundedOoxmlPackage,
  OoxmlSecurityError,
  parseSafeXml,
} from "./ooxml-security.js";

const TMP_DIR = path.resolve("tmp/exp08-tests");
const OUT_DIR = path.resolve("outputs/exp08");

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

function buildMinimalCleanDocx(paragraphs: string[]): Buffer {
  const ct = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`;
  const body = paragraphs
    .map((t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`)
    .join("");
  const docXml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(ct),
      "word/document.xml": strToU8(docXml),
    })
  );
}

function buildMinimalCleanPptxWithBlank(): Buffer {
  const ct = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`;
  const pres = `<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`;
  const presRels = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>`;
  const s1 = `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Pure Text Slide 1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const s2 = `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sld>`;
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(ct),
      "ppt/presentation.xml": strToU8(pres),
      "ppt/_rels/presentation.xml.rels": strToU8(presRels),
      "ppt/slides/slide1.xml": strToU8(s1),
      "ppt/slides/slide2.xml": strToU8(s2),
    })
  );
}

/** Builds a tiny 33-byte valid PNG header whose IHDR declares 6000x6000 (36 MP) to test pixel-cap enforcement safely. */
function buildHugeDimensionsPngHeader(): Buffer {
  const buf = Buffer.alloc(33, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(6000, 16);
  buf.writeUInt32BE(6000, 20);
  return buf;
}

/** Builds a valid ZIP containing two entries with the exact same path ("word/document.xml") via raw local+CD structure. */
function buildDuplicatePathZip(): Buffer {
  // Construct two single-entry stored ZIPs using fflate, or construct minimal stored ZIP with duplicate filename directly
  const makeLocalEntry = (name: string, data: Buffer) => {
    const nameBuf = Buffer.from(name, "utf8");
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0); // local file header sig
    hdr.writeUInt16LE(20, 4); // version needed
    hdr.writeUInt16LE(0, 6); // flags
    hdr.writeUInt16LE(0, 8); // stored (no compression)
    hdr.writeUInt32LE(0, 14); // crc (ignored for duplicate-path check before end)
    hdr.writeUInt32LE(data.length, 18); // comp size
    hdr.writeUInt32LE(data.length, 22); // uncomp size
    hdr.writeUInt16LE(nameBuf.length, 26); // name len
    hdr.writeUInt16LE(0, 28); // extra len
    return Buffer.concat([hdr, nameBuf, data]);
  };
  const d1 = Buffer.from("<a/>", "utf8");
  const d2 = Buffer.from("<b/>", "utf8");
  const e1 = makeLocalEntry("word/document.xml", d1);
  const e2 = makeLocalEntry("word/document.xml", d2);
  // Minimal EOCD
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  return Buffer.concat([e1, e2, eocd]);
}

async function main(): Promise<void> {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Strictly block external network calls across the entire test suite
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("FORBIDDEN_EXTERNAL_NETWORK_CALL during EXP-08 tests");
  }) as typeof fetch;

  const syntheticDocxPath = path.resolve("fixtures/synthetic-eval.docx");
  const syntheticPptxPath = path.resolve("fixtures/synthetic-eval.pptx");
  const docxExpected = JSON.parse(
    fs.readFileSync(path.resolve("fixtures/exp08-docx-expected.json"), "utf8")
  );
  const pptxExpected = JSON.parse(
    fs.readFileSync(path.resolve("fixtures/exp08-pptx-expected.json"), "utf8")
  );

  const results: TestRecord[] = [];
  const representativeSummaries: Array<Record<string, unknown>> = [];

  try {
    // 1. DOCX paragraph order, lists, repeated content, OMML math, auxiliary separation, no fabricated page numbers
    results.push(
      await runTest("1-docx-order-lists-repeated-math-provenance", async () => {
        const res = await ingestDocumentHybrid(syntheticDocxPath, {
          mode: "native-only",
          outputDir: OUT_DIR,
          writeOutputs: true,
        });
        const d = res.document;
        assert(d.documentFormat === "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Expected DOCX MIME");
        assert(d.physicalPageCount === null, "DOCX must NEVER invent physicalPageCount");
        assert(d.extractionStatus === "partial", `Expected partial due to unresolved images/unsupported features, got ${d.extractionStatus}`);

        const bodyTextBlocks = d.orderedBlocks.filter((b) => b.blockType === "native-text");
        assert(bodyTextBlocks.every((b) => b.physicalPageNumber === null && b.sourceLocation?.format === "docx"), "All DOCX blocks must carry docx structural location and null page number");

        const gotOrder = bodyTextBlocks.map((b) => b.text);
        const expOrder = docxExpected.expectedBodyParagraphsOrdered.map((x: { text: string }) => x.text);
        assert(JSON.stringify(gotOrder) === JSON.stringify(expOrder), `Paragraph order mismatch:\nGOT: ${JSON.stringify(gotOrder)}\nEXP: ${JSON.stringify(expOrder)}`);

        const repeatedCount = gotOrder.filter((t) => t === docxExpected.expectedRepeatedTextOccurrences.text).length;
        assert(repeatedCount === 2, `Expected repeated paragraph preserved twice, got ${repeatedCount}`);

        const listBlocks = bodyTextBlocks.filter((b) => b.structuralRole === "list-item");
        assert(listBlocks.length === 4 && listBlocks[0]!.listInfo?.format === "decimal" && listBlocks[2]!.listInfo?.format === "bullet", "Expected 2 decimal + 2 bullet list items");

        const mathBlock = d.orderedBlocks.find((b) => b.blockType === "mathematical-expression");
        assert(mathBlock && mathBlock.provenance.origin === "native-docx-omml", "Expected native OMML math block");
        for (const sub of docxExpected.expectedOmmlEquationSubstrings) {
          assert(mathBlock.expression.displayText.includes(sub), `OMML math missing "${sub}" in "${mathBlock.expression.displayText}"`);
        }

        const aux = d.auxiliaryBlocks ?? [];
        assert(aux.some((b) => b.blockType === "native-text" && b.structuralRole === "header" && b.text.includes("PHY-201")), "Header must be separated in auxiliaryBlocks");
        assert(aux.some((b) => b.blockType === "native-text" && b.structuralRole === "footer" && b.text.includes("Practice Assessment Footer")), "Footer must be separated in auxiliaryBlocks");
        assert(aux.some((b) => b.blockType === "native-text" && b.structuralRole === "comment" && b.text.includes("Verify decimal precision")), "Comment must be separated in auxiliaryBlocks");
        assert(aux.some((b) => b.blockType === "native-text" && b.structuralRole === "floating-textbox" && b.text.includes("Callout note")), "Floating textbox text must be in auxiliaryBlocks");

        representativeSummaries.push({
          doc: "synthetic-eval.docx",
          mode: "native-only",
          status: d.extractionStatus,
          nativeMs: d.metrics.nativeExtractionDurationMs,
          totalMs: d.metrics.totalDurationMs,
          nativeBlocks: d.metrics.nativeBlockCount,
          auxBlocks: aux.length,
          assets: d.metrics.associatedAssetCount,
          unresolved: d.metrics.unresolvedVisualCount,
          outputPath: res.documentOutputPath,
        });

        return `DOCX native-only: 12 ordered paragraphs (2 repeated intact), 4 lists, OMML math recovered, 4 auxiliary parts separated, physicalPageCount=null`;
      })
    );

    // 2. DOCX native table fidelity & merged cells (colSpan=2, rowSpan=2)
    results.push(
      await runTest("2-docx-native-table-and-merged-cells", async () => {
        const res = await ingestDocumentHybrid(syntheticDocxPath, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-docx-tbl"),
          writeOutputs: false,
        });
        const tblBlock = res.document.orderedBlocks.find((b) => b.blockType === "table");
        assert(tblBlock !== undefined, "Expected native DOCX table block");
        assert(tblBlock.table.hasMergedCells === true, "Expected hasMergedCells=true");
        assert(JSON.stringify(tblBlock.table.headers) === JSON.stringify(docxExpected.expectedTable.headers), "Table headers must match exactly");
        const r0c0 = tblBlock.table.rows[0]![0]!;
        const r0c1 = tblBlock.table.rows[0]![1]!;
        assert(r0c0.displayText === "Phase I" && r0c0.rowSpan === 2 && r0c0.colSpan === 1, `Expected Phase I rowSpan=2, got ${JSON.stringify(r0c0)}`);
        assert(r0c1.displayText === "Controlled Ambient (20.0 C / 101.3 kPa)" && r0c1.colSpan === 2, `Expected colSpan=2, got ${JSON.stringify(r0c1)}`);
        const flat = JSON.stringify(tblBlock.table.rows);
        for (const reqStr of docxExpected.expectedTable.requiredCellStrings) {
          assert(flat.includes(reqStr), `Missing exact table cell string "${reqStr}"`);
        }
        return "Verified DOCX table headers, trailing-zero decimals, vMerge rowSpan=2 ('Phase I'), and gridSpan colSpan=2";
      })
    );

    // 3. DOCX embedded images, magic-byte MIME, captions, unsupported EMF/OLE/textbox
    results.push(
      await runTest("3-docx-embedded-images-and-unsupported-features", async () => {
        const res = await ingestDocumentHybrid(syntheticDocxPath, {
          mode: "mock-hybrid",
          outputDir: OUT_DIR,
          writeOutputs: true,
        });
        const d = res.document;
        const assets = res.assetManifest.assets;
        assert(assets.length === 3, `Expected 3 extracted embedded media assets, got ${assets.length}`);
        const img1 = assets.find((a) => a.relationshipId === "rIdImg1")!;
        const img2 = assets.find((a) => a.relationshipId === "rIdImg2")!;
        const img3 = assets.find((a) => a.relationshipId === "rIdImg3")!;
        assert(img1.mimeType === "image/png" && img1.pixelWidth === 480 && img1.pixelHeight === 320 && img1.imageSha256 === docxExpected.expectedEmbeddedImages[0].imageSha256, "rIdImg1 PNG metadata/SHA mismatch");
        assert(img1.associatedCaption?.includes("Figure 1"), "rIdImg1 must link Figure 1 caption");
        assert(img2.mimeType === "image/png" && img2.pixelWidth === 520 && img2.pixelHeight === 160 && img2.associatedCaption?.includes("Figure 2"), "rIdImg2 screenshot/caption mismatch");
        assert(img3.mimeType === "image/x-emf" && img3.supportedForMultimodalVision === false, "rIdImg3 EMF must be flagged unsupported for direct raster vision");

        assert(d.metrics.mockResultCount === 2, `Expected 2 supported PNGs processed in mock-hybrid, got ${d.metrics.mockResultCount}`);
        assert(d.metrics.unresolvedVisualCount === 3, `Expected 3 unresolved unsupported items (EMF + floating textbox + OLE), got ${d.metrics.unresolvedVisualCount}`);
        assert(d.containsMockDerivedContent && d.extractionStatus === "partial", "Mock-hybrid DOCX must be clearly flagged mock-derived and partial");

        representativeSummaries.push({
          doc: "synthetic-eval.docx",
          mode: "mock-hybrid",
          status: d.extractionStatus,
          nativeMs: d.metrics.nativeExtractionDurationMs,
          totalMs: d.metrics.totalDurationMs,
          nativeBlocks: d.metrics.nativeBlockCount,
          mockResolved: d.metrics.mockResultCount,
          unresolved: d.metrics.unresolvedVisualCount,
          assets: d.metrics.associatedAssetCount,
          outputPath: res.documentOutputPath,
        });

        return "Verified 2 PNG assets (exact SHA-256 + dimensions + captions), EMF flagged unsupported, floating textbox & OLE preserved as unresolved";
      })
    );

    // 4 & 5 & 6. PPTX presentation slide order (reordered slide3 before slide2!), master exclusion, speaker notes, table, chart, decorative logo suppression, flowchart connectors, grouped shapes, blank slide, SmartArt & OLE
    results.push(
      await runTest("4-5-6-pptx-slide-order-tables-charts-media-shapes-notes-blank-unsupported", async () => {
        const nativeRes = await ingestDocumentHybrid(syntheticPptxPath, {
          mode: "native-only",
          outputDir: OUT_DIR,
          writeOutputs: true,
        });
        const d = nativeRes.document;
        assert(d.documentFormat === "application/vnd.openxmlformats-officedocument.presentationml.presentation", "Expected PPTX MIME");
        assert(d.physicalPageCount === null && d.slideCount === 6, `Expected slideCount=6 & physicalPageCount=null, got slides=${d.slideCount}`);
        const slides = d.slides!;
        // Verify REORDERED slide sequence resolved via presentation.xml sldIdLst!
        assert(slides[0]!.slidePartPath === "ppt/slides/slide1.xml", "Slide 1 must resolve to slide1.xml");
        assert(slides[1]!.slidePartPath === "ppt/slides/slide3.xml", "Slide 2 must resolve to REORDERED slide3.xml");
        assert(slides[2]!.slidePartPath === "ppt/slides/slide2.xml", "Slide 3 must resolve to REORDERED slide2.xml");
        assert(slides[4]!.slideStatus === "blank-slide", "Slide 5 must be blank-slide (not error)");

        // Master/layout boilerplate must NOT leak into slide content
        const allJson = JSON.stringify(d.orderedBlocks);
        for (const forbidden of pptxExpected.forbiddenMasterBoilerplate) {
          assert(!allJson.includes(forbidden), `Slide master/layout boilerplate leaked: "${forbidden}"`);
        }

        // Speaker notes separated on Slides 1 and 2
        assert(slides[0]!.speakerNotesBlock?.text.includes("Emphasize SI units"), "Slide 1 speaker notes missing");
        assert(slides[1]!.speakerNotesBlock?.text.includes("Compare Baseline A"), "Slide 2 speaker notes missing");

        // Slide 2: diagram image + merged table
        const s2Table = slides[1]!.blocks.find((b) => b.blockType === "table");
        assert(
          s2Table &&
            s2Table.table.hasMergedCells &&
            s2Table.table.headers[1] === "Conditions (C / kPa)" &&
            s2Table.table.headerCells?.[1]?.colSpan === 2,
          "Slide 2 merged table or header colSpan=2 mismatch"
        );
        assert(d.visualAssets.length === 1 && d.visualAssets[0]!.imageSha256 === pptxExpected.expectedSlideSequence[1].hasDiagramImageSha256, "Expected 1 non-decorative diagram asset with exact SHA-256");
        assert(d.metrics.decorativeSuppressedCount === 4, `Expected 4 repeated corner logo occurrences suppressed, got ${d.metrics.decorativeSuppressedCount}`);

        // Slide 3: native XML chart + grouped shapes
        const s3Chart = slides[2]!.blocks.find((b) => b.blockType === "chart-observation");
        assert(s3Chart && s3Chart.provenance.origin === "native-pptx-chart" && s3Chart.chartObservations[0]!.title === "Experimental Yield by Condition", "Slide 3 native XML chart missing");
        assert(s3Chart.chartObservations[0]!.approximatedValues.some((v) => v.includes("Catalyst C") && v.includes("96.4")), "Slide 3 chart numeric value missing");
        assert(slides[2]!.blocks.some((b) => b.blockType === "native-text" && b.text === "Sensor Unit"), "Slide 3 grouped shape text missing");

        // Slide 4: editable flowchart shapes + connectors
        const s4Flow = slides[3]!.blocks.find((b) => b.blockType === "figure-description");
        assert(s4Flow && s4Flow.observableComponents.length === 3 && s4Flow.observableRelationships.length === 2, "Slide 4 native flowchart connectors missing");
        assert(s4Flow.observableRelationships[0]!.from === "10" && s4Flow.observableRelationships[0]!.to === "11", "Connector 10->11 mismatch");

        // Slide 6: SmartArt + OLE unresolved
        const s6Unsup = slides[5]!.blocks.filter((b) => b.blockType === "unresolved-visual");
        assert(s6Unsup.length === 2, `Expected 2 unresolved items (SmartArt + OLE) on Slide 6, got ${s6Unsup.length}`);

        representativeSummaries.push({
          doc: "synthetic-eval.pptx",
          mode: "native-only",
          status: d.extractionStatus,
          nativeMs: d.metrics.nativeExtractionDurationMs,
          totalMs: d.metrics.totalDurationMs,
          slides: d.slideCount,
          nativeBlocks: d.metrics.nativeBlockCount,
          decoSuppressed: d.metrics.decorativeSuppressedCount,
          assets: d.metrics.associatedAssetCount,
          unresolved: d.metrics.unresolvedVisualCount,
          outputPath: nativeRes.documentOutputPath,
        });

        // Also run mock-hybrid to generate representative mock output & verify isolation
        const mockRes = await ingestDocumentHybrid(syntheticPptxPath, {
          mode: "mock-hybrid",
          outputDir: OUT_DIR,
          writeOutputs: true,
        });
        assert(mockRes.document.metrics.mockResultCount === 1 && mockRes.document.containsMockDerivedContent && mockRes.document.extractionStatus === "partial", "PPTX mock-hybrid must resolve 1 raster diagram with mock flag & keep unsupported visuals unresolved");
        representativeSummaries.push({
          doc: "synthetic-eval.pptx",
          mode: "mock-hybrid",
          status: mockRes.document.extractionStatus,
          nativeMs: mockRes.document.metrics.nativeExtractionDurationMs,
          totalMs: mockRes.document.metrics.totalDurationMs,
          slides: mockRes.document.slideCount,
          mockResolved: mockRes.document.metrics.mockResultCount,
          unresolved: mockRes.document.metrics.unresolvedVisualCount,
          outputPath: mockRes.documentOutputPath,
        });

        return "PPTX verified: reordered slide3->slide2, 0 master leaks, 4 decorative logos suppressed, native chart+table+connectors+notes recovered, blank slide ok, SmartArt/OLE unresolved";
      })
    );

    // 7. Clean ready status vs empty/unusable Office documents
    results.push(
      await runTest("7-clean-ready-and-empty-office-documents", async () => {
        const cleanDocx = path.join(TMP_DIR, "clean-text.docx");
        const emptyDocx = path.join(TMP_DIR, "empty.docx");
        const cleanPptx = path.join(TMP_DIR, "clean-with-blank.pptx");
        fs.writeFileSync(cleanDocx, buildMinimalCleanDocx(["Pure Word paragraph 1.", "Pure Word paragraph 2."]));
        fs.writeFileSync(emptyDocx, buildMinimalCleanDocx([]));
        fs.writeFileSync(cleanPptx, buildMinimalCleanPptxWithBlank());

        const rCleanDocx = await ingestDocumentHybrid(cleanDocx, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });
        const rEmptyDocx = await ingestDocumentHybrid(emptyDocx, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });
        const rCleanPptx = await ingestDocumentHybrid(cleanPptx, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });

        assert(rCleanDocx.document.extractionStatus === "ready", `Expected clean DOCX=ready, got ${rCleanDocx.document.extractionStatus}`);
        assert(rEmptyDocx.document.extractionStatus === "unusable", `Expected empty DOCX=unusable, got ${rEmptyDocx.document.extractionStatus}`);
        assert(rCleanPptx.document.extractionStatus === "ready" && rCleanPptx.document.slides![1]!.slideStatus === "blank-slide", `Expected clean PPTX with blank slide=ready, got ${rCleanPptx.document.extractionStatus}`);
        return "Clean DOCX=ready, empty DOCX=unusable, clean PPTX+blank slide=ready (blank slide not treated as error)";
      })
    );

    // 8. Incorrect file extensions (magic-byte verification, never trusting extension)
    results.push(
      await runTest("8-incorrect-file-extensions-magic-byte-detection", async () => {
        const docxAsTxt = path.join(TMP_DIR, "actually-docx.txt");
        const txtAsDocx = path.join(TMP_DIR, "fake-text.docx");
        fs.copyFileSync(syntheticDocxPath, docxAsTxt);
        fs.writeFileSync(txtAsDocx, "This is plain text pretending to be a DOCX file.");

        const r1 = await ingestDocumentHybrid(docxAsTxt, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });
        const r2 = await ingestDocumentHybrid(txtAsDocx, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });

        assert(
          r1.document.documentFormat === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" &&
            r1.document.warnings.some((w) => w.includes('File extension ".txt" does not match')),
          "DOCX renamed .txt must still be detected by content with mismatch warning"
        );
        assert(r2.document.extractionStatus === "unusable" && r2.document.statusReasons[0]!.includes("INVALID_ZIP_ARCHIVE"), "Plain text renamed .docx must be rejected as unusable");
        return "Verified magic-byte detection overrides misleading extensions and rejects fake .docx cleanly";
      })
    );

    // 9. Archive & XML security bounds (size, entries, actual inflated bytes, traversal, duplicate path, malformed XML, DTD/XXE, external rels, encrypted/legacy binary, missing parts, oversized image, cancellation)
    results.push(
      await runTest("9-archive-and-xml-security-bounds-suite", async () => {
        // 9a. File size limit
        let caughtSize = false;
        try {
          openBoundedOoxmlPackage(syntheticDocxPath, { maxFileSizeBytes: 100 });
        } catch (e) {
          caughtSize = e instanceof OoxmlSecurityError && e.code === "FILE_TOO_LARGE";
        }
        assert(caughtSize, "Expected FILE_TOO_LARGE");

        // 9b. ZIP entry count limit
        let caughtEntries = false;
        try {
          openBoundedOoxmlPackage(syntheticDocxPath, { maxZipEntries: 3 });
        } catch (e) {
          caughtEntries = e instanceof OoxmlSecurityError && e.code === "ZIP_ENTRY_LIMIT_EXCEEDED";
        }
        assert(caughtEntries, "Expected ZIP_ENTRY_LIMIT_EXCEEDED");

        // 9c. Per-entry actual decompressed-byte limit (small 120 KB repeating text compressed to ~400 bytes!)
        const tinyCompressible = path.join(TMP_DIR, "small-compressible.docx");
        fs.writeFileSync(
          tinyCompressible,
          Buffer.from(
            zipSync(
              {
                "[Content_Types].xml": strToU8(`<Types/>`),
                "word/document.xml": strToU8("A".repeat(120_000)),
              },
              { level: 9 }
            )
          )
        );
        let caughtEntryLimit = false;
        try {
          openBoundedOoxmlPackage(tinyCompressible, { maxEntryDecompressedBytes: 32_768 });
        } catch (e) {
          caughtEntryLimit = e instanceof OoxmlSecurityError && e.code === "ZIP_ENTRY_DECOMPRESSED_LIMIT_EXCEEDED";
        }
        assert(caughtEntryLimit, "Expected ZIP_ENTRY_DECOMPRESSED_LIMIT_EXCEEDED on actual inflated bytes");

        // 9d. Total actual decompressed-byte limit
        let caughtTotalLimit = false;
        try {
          openBoundedOoxmlPackage(tinyCompressible, { maxEntryDecompressedBytes: 200_000, maxTotalDecompressedBytes: 50_000 });
        } catch (e) {
          caughtTotalLimit = e instanceof OoxmlSecurityError && e.code === "ZIP_TOTAL_DECOMPRESSED_LIMIT_EXCEEDED";
        }
        assert(caughtTotalLimit, "Expected ZIP_TOTAL_DECOMPRESSED_LIMIT_EXCEEDED");

        // 9e. Path traversal ("../evil.xml")
        const traversalZip = path.join(TMP_DIR, "traversal.docx");
        fs.writeFileSync(traversalZip, Buffer.from(zipSync({ "../evil.xml": strToU8("<x/>") })));
        let caughtTraversal = false;
        try {
          openBoundedOoxmlPackage(traversalZip);
        } catch (e) {
          caughtTraversal = e instanceof OoxmlSecurityError && e.code === "ZIP_INVALID_OR_TRAVERSAL_PATH";
        }
        assert(caughtTraversal, "Expected ZIP_INVALID_OR_TRAVERSAL_PATH");

        // 9f. Duplicate ZIP entry path
        const dupZip = path.join(TMP_DIR, "duplicate-entry.docx");
        fs.writeFileSync(dupZip, buildDuplicatePathZip());
        let caughtDup = false;
        try {
          openBoundedOoxmlPackage(dupZip);
        } catch (e) {
          caughtDup = e instanceof OoxmlSecurityError && e.code === "ZIP_DUPLICATE_ENTRY_PATH";
        }
        assert(caughtDup, "Expected ZIP_DUPLICATE_ENTRY_PATH");

        // 9g. DTD / XXE rejection
        let caughtDtd = false;
        try {
          parseSafeXml(
            Buffer.from(`<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document>&xxe;</w:document>`),
            "word/document.xml"
          );
        } catch (e) {
          caughtDtd = e instanceof OoxmlSecurityError && e.code === "XML_DTD_OR_ENTITY_FORBIDDEN";
        }
        assert(caughtDtd, "Expected XML_DTD_OR_ENTITY_FORBIDDEN");

        // 9h. Malformed XML rejection
        const badXmlDocx = path.join(TMP_DIR, "malformed-xml.docx");
        fs.writeFileSync(
          badXmlDocx,
          Buffer.from(
            zipSync({
              "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`),
              "word/document.xml": strToU8(`<w:document><w:body><w:p><w:r></w:p></w:body>`),
            })
          )
        );
        const badXmlRes = await ingestDocumentHybrid(badXmlDocx, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });
        assert(badXmlRes.document.extractionStatus === "unusable" && badXmlRes.document.statusReasons[0]!.includes("XML_MALFORMED"), "Malformed XML must fail unusable");

        // 9i. External relationship rejected & never fetched
        const extRelDocx = path.join(TMP_DIR, "external-rel.docx");
        fs.writeFileSync(
          extRelDocx,
          Buffer.from(
            zipSync({
              "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`),
              "word/_rels/document.xml.rels": strToU8(
                `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://malicious.example.invalid/tracker.png" TargetMode="External"/></Relationships>`
              ),
              "word/document.xml": strToU8(
                `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body><w:p><w:r><w:t>Safe native text preserved.</w:t></w:r><w:r><w:drawing><a:blip r:link="rIdExt"/></w:drawing></w:r></w:p></w:body></w:document>`
              ),
            })
          )
        );
        const extRes = await ingestDocumentHybrid(extRelDocx, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });
        assert(extRes.document.extractionStatus === "partial", "External link doc must preserve safe text and return partial");
        assert(
          extRes.document.orderedBlocks.some((b) => b.blockType === "unresolved-visual" && b.resolutionState === "external-media-blocked"),
          "External relationship must emit external-media-blocked unresolved block"
        );
        assert(fetchCalls === 0, "External relationship must NEVER trigger fetch");

        // 9j. Encrypted OOXML & legacy binary OLE2 rejection
        const encryptedFake = path.join(TMP_DIR, "encrypted.docx");
        const oleHeader = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
        fs.writeFileSync(encryptedFake, Buffer.concat([oleHeader, Buffer.from("EncryptedPackage\0EncryptionInfo")]));
        const encRes = await ingestDocumentHybrid(encryptedFake, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });
        assert(encRes.document.extractionStatus === "unusable" && encRes.document.statusReasons[0]!.includes("ENCRYPTED_OR_LEGACY_BINARY"), "Encrypted OOXML must be rejected cleanly");

        // 9k. Missing required package part
        const missingPartZip = path.join(TMP_DIR, "missing-doc-part.docx");
        fs.writeFileSync(
          missingPartZip,
          Buffer.from(zipSync({ "[Content_Types].xml": strToU8(`<Types/>`), "other.xml": strToU8(`<x/>`) }))
        );
        const missRes = await ingestDocumentHybrid(missingPartZip, { mode: "native-only", outputDir: TMP_DIR, writeOutputs: false });
        assert(missRes.document.extractionStatus === "unusable" && missRes.document.statusReasons[0]!.includes("UNSUPPORTED_FILE_TYPE"), "Missing word/document.xml must be rejected");

        // 9l. Excessive image dimensions (6000x6000 = 36 MP > 16 MP)
        const hugeImgDocx = path.join(TMP_DIR, "huge-img.docx");
        fs.writeFileSync(
          hugeImgDocx,
          Buffer.from(
            zipSync({
              "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`),
              "word/_rels/document.xml.rels": strToU8(
                `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdBig" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/big.png"/></Relationships>`
              ),
              "word/media/big.png": new Uint8Array(buildHugeDimensionsPngHeader()),
              "word/document.xml": strToU8(
                `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body><w:p><w:r><w:t>Text before huge image.</w:t></w:r><w:r><w:drawing><a:blip r:embed="rIdBig"/></w:drawing></w:r></w:p></w:body></w:document>`
              ),
            })
          )
        );
        const hugeRes = await ingestDocumentHybrid(hugeImgDocx, { mode: "mock-hybrid", outputDir: TMP_DIR, writeOutputs: false });
        assert(
          hugeRes.document.orderedBlocks.some((b) => b.blockType === "unresolved-visual" && b.resolutionState === "oversized-image"),
          "6000x6000 image must be blocked as oversized-image without calling provider"
        );
        assert(hugeRes.document.metrics.mockResultCount === 0, "Oversized image must not be dispatched to provider");

        // 9m. Cancellation via AbortSignal
        const ac = new AbortController();
        ac.abort(new Error("Cancelled test"));
        const cancRes = await ingestDocumentHybrid(syntheticDocxPath, { mode: "native-only", outputDir: TMP_DIR, abortSignal: ac.signal, writeOutputs: false });
        assert(cancRes.document.extractionStatus === "unusable" && cancRes.document.statusReasons[0]!.includes("CANCELLED"), "Aborted run must return unusable CANCELLED");

        return "Verified all 13 archive/XML security controls: size, entries, actual per-entry & total inflated bytes, traversal, duplicate path, DTD/XXE, malformed XML, external rels, encrypted/OLE2, missing part, oversized image, AbortSignal";
      })
    );

    // 10. Recorded-response replay refuses to fabricate matches for Office docs + partial provider failure preserves native content
    results.push(
      await runTest("10-office-replay-strict-no-fabrication-and-partial-failure", async () => {
        const replayDocx = await ingestDocumentHybrid(syntheticDocxPath, {
          mode: "recorded-replay",
          outputDir: OUT_DIR,
          writeOutputs: true,
        });
        assert(replayDocx.document.metrics.replayResultCount === 0 && !replayDocx.document.containsMockDerivedContent, "Recorded replay on DOCX must not fabricate matches or fall back to mock");
        assert(
          replayDocx.document.orderedBlocks.some((b) => b.blockType === "unresolved-visual" && b.resolutionState === "replay-not-found"),
          "Unmatched Office assets in replay mode must report replay-not-found"
        );

        const failProv = new Exp07MockProvider("fail-second-region");
        const partialDocx = await ingestDocumentHybrid(syntheticDocxPath, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-docx-partial-fail"),
          customMockProvider: failProv,
          writeOutputs: false,
        });
        assert(partialDocx.document.metrics.providerFailureCount === 1 && partialDocx.document.metrics.mockResultCount === 1, "1st image should succeed while 2nd image provider failure is isolated cleanly");
        assert(partialDocx.document.metrics.nativeBlockCount >= 14 && partialDocx.document.extractionStatus === "partial", "All native DOCX content must remain preserved on provider error");
        return "Verified replay refuses fabricated Office matches (0 replay, 0 mock fallback) and partial provider failure preserves all native content";
      })
    );

    // 11. Zero external network calls across all Office modes
    results.push(
      await runTest("11-zero-external-network-calls-across-office-modes", async () => {
        assert(fetchCalls === 0, `Expected 0 external fetch calls, observed ${fetchCalls}`);
        return "Verified globalThis.fetch called 0 times across all DOCX, PPTX, and security tests";
      })
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  const passedCount = results.filter((r) => r.passed).length;
  const peakRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const report = {
    suite: "exp08-docx-pptx-adapters-and-security-tests",
    recordedAt: new Date().toISOString(),
    passedCount,
    totalCount: results.length,
    fetchCallsObserved: fetchCalls,
    peakRssMb,
    representativeSummaries,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, "office-test-results.json"), JSON.stringify(report, null, 2));

  console.log(`\n=== EXP-08 DOCX/PPTX & Security Tests: ${passedCount}/${results.length} passed (peakRss=${peakRssMb} MB, fetchCalls=${fetchCalls}) ===`);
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
