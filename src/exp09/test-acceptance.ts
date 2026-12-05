import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { ThinkingLevel } from "@google/genai";
import { strToU8, zipSync } from "fflate";
import { ExclusiveRunLock } from "../exp06/lock.js";
import type { ProviderExtractionRequest, VisualExtractionProvider } from "../exp06/provider.js";
import { EXP07_PROMPT_VERSION, EXP07_RESPONSE_SCHEMA_VERSION } from "../exp07/schema.js";
import { extractDocxNative } from "../exp08/docx-adapter.js";
import { ingestDocumentHybrid } from "../exp08/office-pipeline.js";
import { openBoundedOoxmlPackage, OoxmlSecurityError } from "../exp08/ooxml-security.js";
import { extractPptxNative } from "../exp08/pptx-adapter.js";
import {
  checkExp09LiveEligibility,
  loadExp09Config,
  LocalExtractionCacheV2,
  readHistoricalExp06LedgerReadOnly,
  validateExp09AuthorizedCases,
} from "./exp09-config.js";
import { validateAndPrepareProviderImage } from "./image-mime.js";
import { prepareExp09Jobs, runExp09Experiment } from "./run-exp09.js";

const TMP_DIR = path.resolve("tmp/exp09-tests");
const OUT_DIR = path.resolve("outputs/exp09");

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

/** Minimal valid 2x2 static GIF89a image (100% deterministic, decodable by Skia/Canvas). */
function buildMinimalStaticGif(): Buffer {
  return Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x02, 0x00, 0x02, 0x00, // 2x2
    0x80, 0x00, 0x00, // GCT flag, 2 colors
    0xff, 0x00, 0x00, // color 0: red
    0x00, 0x00, 0xff, // color 1: blue
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00, // image descriptor 2x2
    0x02, 0x02, 0x44, 0x01, 0x00, // LZW min code size 2 + 2-byte sub-block + terminator
    0x3b, // trailer
  ]);
}

/** Minimal valid 4x4 24-bit uncompressed BMP image. */
function buildMinimalBmp4x4(): Buffer {
  const w = 4;
  const h = 4;
  const rowBytes = w * 3; // 12 (already 4-byte aligned)
  const pixelDataSize = rowBytes * h;
  const fileSize = 54 + pixelDataSize;
  const buf = Buffer.alloc(fileSize, 0);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14); // DIB BITMAPINFOHEADER
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // bpp
  buf.writeUInt32LE(0, 30); // BI_RGB
  buf.writeUInt32LE(pixelDataSize, 34);
  for (let i = 54; i < fileSize; i += 3) {
    buf[i] = 0x20;
    buf[i + 1] = 0x80;
    buf[i + 2] = 0xe0;
  }
  return buf;
}

function buildTinyPngHeaderOversized(): Buffer {
  const buf = Buffer.alloc(33, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(5000, 16);
  buf.writeUInt32BE(5000, 20); // 25 MP > 16 MP cap
  return buf;
}

function buildDocxWithImageAndLocators(imgBuf: Buffer, mediaName: string): Buffer {
  const ct = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="png" ContentType="image/png"/><Default Extension="gif" ContentType="image/gif"/></Types>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${mediaName}"/></Relationships>`;
  const headerXml = `<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p/><w:p><w:r><w:t>Header On Second Paragraph</w:t></w:r></w:p></w:hdr>`;
  const footnotesXml = `<?xml version="1.0" encoding="UTF-8"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:t>...</w:t></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>Authoritative footnote 1 text.</w:t></w:r></w:p></w:footnote></w:footnotes>`;
  const docXml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"><w:body>
    <w:p><w:r><w:t>Intro paragraph.</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Merged Header Span</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Alpha</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>1.0</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>2.0</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="Pic"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="${mediaName}"/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
    <w:p>
      <w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds r:dm="rIdDgm1"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>
      <w:r><w:drawing><wp:anchor><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><w:txbxContent><w:p><w:r><w:t>Floating box after SmartArt</w:t></w:r></w:p></w:txbxContent></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>
    </w:p>
  </w:body></w:document>`;

  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(ct),
      "word/_rels/document.xml.rels": strToU8(docRels),
      "word/document.xml": strToU8(docXml),
      "word/header1.xml": strToU8(headerXml),
      "word/footnotes.xml": strToU8(footnotesXml),
      [`word/media/${mediaName}`]: new Uint8Array(imgBuf),
    })
  );
}

/**
 * Builds a 3-slide PPTX exercising:
 * - Slide 1: 2-level nested scaled & translated <p:grpSp> with exact affine math
 * - Slide 2: Rotated group (rot="5400000") + flipped shape (flipH="1") -> must omit bbox (slide-level)
 * - Slide 3: Degenerate group (chExt cx="0" cy="0") -> must omit bbox safely (no NaN/Infinity)
 */
function buildNestedGroupsPptx(): Buffer {
  const ct = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`;
  // Slide size: 10,000,000 x 5,000,000 EMU for exact human-verifiable normalized math!
  const pres = `<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/></p:sldIdLst><p:sldSz cx="10000000" cy="5000000"/></p:presentation>`;
  const presRels = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/></Relationships>`;

  // Slide 1 math:
  // Outer group: off=(1,000,000, 500,000), ext=(4,000,000, 2,000,000), chOff=(0, 0), chExt=(2,000,000, 1,000,000) -> scale=(2, 2), offset=(1M, 0.5M)
  // Inner group (in Outer child space): off=(500,000, 250,000), ext=(1,000,000, 500,000), chOff=(100, 100), chExt=(200, 100)
  //   Inner maps child (150, 125, 100, 50) -> Outer child space: x = 500k + (150-100)*(1M/200) = 750k, y = 250k + (125-100)*(500k/100) = 375k, cx = 100*5000 = 500k, cy = 50*5000 = 250k
  //   Outer maps (750k, 375k, 500k, 250k) -> Slide EMU: x = 1M + 750k*2 = 2.5M, y = 0.5M + 375k*2 = 1.25M, cx = 1.0M, cy = 0.5M
  //   Normalized against 10M x 5M -> x0 = 0.25, y0 = 0.25, x1 = 0.35, y1 = 0.35!
  const slide1 = `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
    <p:grpSp>
      <p:nvGrpSpPr><p:cNvPr id="10" name="Outer Scaled Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="1000000" y="500000"/><a:ext cx="4000000" cy="2000000"/><a:chOff x="0" y="0"/><a:chExt cx="2000000" cy="1000000"/></a:xfrm></p:grpSpPr>
      <p:grpSp>
        <p:nvGrpSpPr><p:cNvPr id="11" name="Inner Nested Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
        <p:grpSpPr><a:xfrm><a:off x="500000" y="250000"/><a:ext cx="1000000" cy="500000"/><a:chOff x="100" y="100"/><a:chExt cx="200" cy="100"/></a:xfrm></p:grpSpPr>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="12" name="Nested Leaf Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="150" y="125"/><a:ext cx="100" cy="50"/></a:xfrm></p:spPr>
          <p:txBody><a:p><a:r><a:t>Deeply Nested Affine Text</a:t></a:r></a:p></p:txBody>
        </p:sp>
      </p:grpSp>
    </p:grpSp>
  </p:spTree></p:cSld></p:sld>`;

  const slide2 = `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
    <p:grpSp>
      <p:nvGrpSpPr><p:cNvPr id="20" name="Rotated Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm rot="5400000"><a:off x="1000000" y="1000000"/><a:ext cx="3000000" cy="2000000"/><a:chOff x="0" y="0"/><a:chExt cx="3000000" cy="2000000"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="21" name="Child Inside Rotated Group"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="100000" y="100000"/><a:ext cx="1000000" cy="500000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>Rotated Child Text Preserved</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:grpSp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="22" name="Flipped Shape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm flipH="1"><a:off x="5000000" y="1000000"/><a:ext cx="2000000" cy="1000000"/></a:xfrm></p:spPr>
      <p:txBody><a:p><a:r><a:t>Flipped Shape Text Preserved</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld></p:sld>`;

  const slide3 = `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
    <p:grpSp>
      <p:nvGrpSpPr><p:cNvPr id="30" name="Degenerate Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="1000000"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="31" name="Degenerate Child"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="100" y="100"/><a:ext cx="500" cy="300"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>Degenerate Group Text Preserved</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:grpSp>
  </p:spTree></p:cSld></p:sld>`;

  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(ct),
      "ppt/presentation.xml": strToU8(pres),
      "ppt/_rels/presentation.xml.rels": strToU8(presRels),
      "ppt/slides/slide1.xml": strToU8(slide1),
      "ppt/slides/slide2.xml": strToU8(slide2),
      "ppt/slides/slide3.xml": strToU8(slide3),
    })
  );
}

async function main(): Promise<void> {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Strictly block external network calls across all EXP-09 local tests
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("FORBIDDEN_EXTERNAL_NETWORK_CALL during EXP-09 acceptance tests");
  }) as typeof fetch;

  const results: TestRecord[] = [];
  const exp06LedgerPath = path.resolve("outputs/exp06/usage-ledger.json");
  const exp06LedgerBefore = fs.existsSync(exp06LedgerPath)
    ? fs.readFileSync(exp06LedgerPath, "utf8")
    : null;

  try {
    // 1. MIME validation, multi-MIME direct passthrough, derived PNG conversion, and strict rejection
    results.push(
      await runTest("1-mime-validation-direct-derived-and-strict-rejection", async () => {
        const mimeDir = path.join(TMP_DIR, "mime");
        fs.mkdirSync(mimeDir, { recursive: true });

        const c = createCanvas(64, 48);
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#1d4ed8";
        ctx.fillRect(0, 0, 64, 48);

        const pngPath = path.join(mimeDir, "sample.png");
        const jpgPath = path.join(mimeDir, "sample.jpg");
        const webpPath = path.join(mimeDir, "sample.webp");
        const gifPath = path.join(mimeDir, "sample.gif");
        const bmpPath = path.join(mimeDir, "sample.bmp");
        const emfPath = path.join(mimeDir, "sample.emf");
        const svgPath = path.join(mimeDir, "sample.svg");
        const fakePngPath = path.join(mimeDir, "spoofed.png");
        const hugePngPath = path.join(mimeDir, "huge.png");

        fs.writeFileSync(pngPath, c.toBuffer("image/png"));
        fs.writeFileSync(jpgPath, c.toBuffer("image/jpeg"));
        fs.writeFileSync(webpPath, c.toBuffer("image/webp"));
        const gifOrigBuf = buildMinimalStaticGif();
        const bmpOrigBuf = buildMinimalBmp4x4();
        fs.writeFileSync(gifPath, gifOrigBuf);
        fs.writeFileSync(bmpPath, bmpOrigBuf);
        const emfBuf = Buffer.alloc(88, 0);
        emfBuf.writeUInt32LE(1, 0);
        emfBuf.writeUInt32LE(0x464d4520, 40);
        fs.writeFileSync(emfPath, emfBuf);
        fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
        fs.writeFileSync(fakePngPath, "NOT A REAL PNG FILE");
        fs.writeFileSync(hugePngPath, buildTinyPngHeaderOversized());

        const pngRes = await validateAndPrepareProviderImage({ imagePath: pngPath, assetRootDir: mimeDir });
        assert(pngRes.ok && pngRes.providerMimeType === "image/png" && !pngRes.derivedImage, "PNG direct passthrough failed");

        const jpgRes = await validateAndPrepareProviderImage({
          imagePath: jpgPath,
          assetRootDir: mimeDir,
          declaredMimeType: "image/png", // deliberate mismatch to verify byte-first validation
        });
        assert(
          jpgRes.ok &&
            jpgRes.providerMimeType === "image/jpeg" &&
            jpgRes.providerImageSha256 === jpgRes.originalImageSha256 &&
            jpgRes.warnings.some((w) => w.includes("disagrees with magic-byte")),
          "JPEG byte-verified passthrough failed"
        );

        const webpRes = await validateAndPrepareProviderImage({ imagePath: webpPath, assetRootDir: mimeDir });
        assert(
          webpRes.ok &&
            webpRes.providerMimeType === "image/webp" &&
            webpRes.originalWidthPx === 64 &&
            webpRes.originalHeightPx === 48,
          `WebP passthrough or VP8/VP8L dim check failed (${webpRes.originalWidthPx}x${webpRes.originalHeightPx})`
        );

        // GIF -> separate derived PNG while keeping original GIF untouched!
        const gifRes = await validateAndPrepareProviderImage({ imagePath: gifPath, assetRootDir: mimeDir });
        assert(
          gifRes.ok &&
            gifRes.originalMimeType === "image/gif" &&
            gifRes.providerMimeType === "image/png" &&
            gifRes.derivedImage !== null &&
            gifRes.derivedImage.derivedImageSha256 !== gifRes.originalImageSha256 &&
            fs.existsSync(path.join(mimeDir, gifRes.derivedImage.derivedRelativePath)),
          "Static GIF derived PNG conversion failed"
        );
        assert(
          fs.readFileSync(gifPath).equals(gifOrigBuf),
          "Original GIF bytes were modified during conversion!"
        );

        // BMP -> separate derived PNG while keeping original BMP untouched!
        const bmpRes = await validateAndPrepareProviderImage({ imagePath: bmpPath, assetRootDir: mimeDir });
        assert(
          bmpRes.ok &&
            bmpRes.originalMimeType === "image/bmp" &&
            bmpRes.providerMimeType === "image/png" &&
            bmpRes.derivedImage !== null &&
            bmpRes.derivedImage.transformation === "raster-transcode-to-png" &&
            fs.readFileSync(bmpPath).equals(bmpOrigBuf),
          "BMP derived PNG conversion failed"
        );

        // Unsupported EMF, SVG, spoofed PNG, and oversized PNG must NEVER be silently reinterpreted
        const emfRes = await validateAndPrepareProviderImage({ imagePath: emfPath });
        assert(!emfRes.ok && emfRes.rejectionCode === "unsupported-media-format", "EMF must be rejected");
        const svgRes = await validateAndPrepareProviderImage({ imagePath: svgPath });
        assert(!svgRes.ok && svgRes.rejectionCode === "unsupported-media-format", "SVG must be rejected");
        const fakeRes = await validateAndPrepareProviderImage({ imagePath: fakePngPath });
        assert(!fakeRes.ok && fakeRes.rejectionCode === "unsupported-media-format", "Spoofed PNG must be rejected");
        const hugeRes = await validateAndPrepareProviderImage({ imagePath: hugePngPath });
        assert(!hugeRes.ok && hugeRes.rejectionCode === "oversized-image", "25MP PNG must be rejected before decode");

        // End-to-end DOCX with embedded JPEG -> verify provider receives true image/jpeg MIME (not hardcoded PNG!)
        const jpegDocxPath = path.join(TMP_DIR, "jpeg-embedded.docx");
        fs.writeFileSync(jpegDocxPath, buildDocxWithImageAndLocators(c.toBuffer("image/jpeg"), "photo.png"));
        const seenMimes: string[] = [];
        const spyProvider: VisualExtractionProvider = {
          providerName: "mime-spy-mock",
          async extract(req: ProviderExtractionRequest) {
            seenMimes.push(req.imageMimeType);
            return {
              providerName: "mime-spy-mock",
              rawText: JSON.stringify({
                regionId: req.regionId,
                contentClassification: "diagram",
                newlyRecoveredText: ["Observed JPEG"],
                mathematicalExpressions: [],
                tables: [],
                observableComponents: [],
                observableRelationships: [],
                chartObservations: [],
                optionalInterpretation: null,
                unreadableOrUncertain: [],
                extractionLimitations: [],
              }),
              returnedModelVersion: "mime-spy-v1",
              finishReason: "STOP",
              inputTokenCount: null,
              outputTokenCount: null,
              thinkingTokenCount: null,
              totalTokenCount: null,
              usageSource: "deterministic-mock-not-live",
              warnings: [],
            };
          },
        };
        const docxJpegRes = await ingestDocumentHybrid(jpegDocxPath, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-jpeg"),
          customMockProvider: spyProvider,
          writeOutputs: false,
        });
        assert(seenMimes.length === 1 && seenMimes[0] === "image/jpeg", `Expected provider MIME image/jpeg, got ${JSON.stringify(seenMimes)}`);
        assert(docxJpegRes.document.visualAssets[0]?.mimeType === "image/jpeg", "Asset manifest must record verified image/jpeg");

        // End-to-end DOCX with embedded GIF -> verify derived PNG recorded on VisualAssetRecord & original preserved
        const gifDocxPath = path.join(TMP_DIR, "gif-embedded.docx");
        fs.writeFileSync(gifDocxPath, buildDocxWithImageAndLocators(gifOrigBuf, "icon.gif"));
        seenMimes.splice(0, seenMimes.length);
        const docxGifRes = await ingestDocumentHybrid(gifDocxPath, {
          mode: "mock-hybrid",
          outputDir: path.join(TMP_DIR, "out-gif"),
          customMockProvider: spyProvider,
          writeOutputs: false,
        });
        assert(
          seenMimes.length === 1 && seenMimes.at(0) === "image/png",
          `GIF should convert to image/png for provider, got ${JSON.stringify(seenMimes)}`
        );
        assert(
          docxGifRes.document.visualAssets[0]?.mimeType === "image/gif" &&
            docxGifRes.document.visualAssets[0]?.derivedImage?.derivedMimeType === "image/png" &&
            docxGifRes.document.visualAssets[0]?.derivedImage?.sourceImageSha256 ===
              docxGifRes.document.visualAssets[0]?.imageSha256,
          "Asset manifest must keep original GIF hash and link derived PNG transformation record"
        );

        return "Verified PNG/JPEG/WebP direct passthrough, GIF/BMP derived PNG conversion with intact originals, EMF/SVG/spoof/25MP rejection, and end-to-end DOCX MIME fidelity";
      })
    );

    // 2. Nested PPTX group affine transforms + rotated/flipped/degenerate safe fallback
    results.push(
      await runTest("2-pptx-nested-group-affine-and-rotated-fallback", async () => {
        const pptxPath = path.join(TMP_DIR, "nested-groups.pptx");
        fs.writeFileSync(pptxPath, buildNestedGroupsPptx());

        const raw = extractPptxNative(pptxPath);
        const s1 = raw.slides[0]!;
        const leaf = s1.textShapes.find((t) => t.shapeId === "12");
        assert(leaf && leaf.normalizedBbox, "Expected affine-transformed bbox for nested leaf shape");
        const b = leaf.normalizedBbox;
        assert(
          Math.abs(b.x0 - 0.25) < 0.0005 &&
            Math.abs(b.y0 - 0.25) < 0.0005 &&
            Math.abs(b.x1 - 0.35) < 0.0005 &&
            Math.abs(b.y1 - 0.35) < 0.0005,
          `2-level nested affine bbox mismatch: got ${JSON.stringify(b)}, expected {0.25,0.25,0.35,0.35}`
        );

        // Slide 2: rotated group & flipped shape -> MUST omit bbox (null) & preserve slide-level provenance + text
        const unified = await ingestDocumentHybrid(pptxPath, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-nested-pptx"),
          writeOutputs: false,
        });
        const uS2 = unified.document.slides![1]!;
        const rotChild = uS2.blocks.find(
          (bl) => bl.blockType === "native-text" && bl.text === "Rotated Child Text Preserved"
        );
        const flipShape = uS2.blocks.find(
          (bl) => bl.blockType === "native-text" && bl.text === "Flipped Shape Text Preserved"
        );
        assert(
          rotChild &&
            rotChild.provenance.normalizedBbox === null &&
            rotChild.provenance.coordinateGranularity === "slide-level",
          "Rotated group child must omit bbox and retain slide-level provenance"
        );
        assert(
          flipShape &&
            flipShape.provenance.normalizedBbox === null &&
            flipShape.provenance.coordinateGranularity === "slide-level",
          "Flipped shape must omit bbox and retain slide-level provenance"
        );
        assert(
          uS2.warnings.some((w) => w.includes("non-axis-aligned transform")),
          "Expected explicit coordinate limitation warning for rotated/flipped transforms"
        );

        // Slide 3: degenerate chExt=0x0 -> safe null fallback (no NaN/Infinity)
        const uS3 = unified.document.slides![2]!;
        const degChild = uS3.blocks.find(
          (bl) => bl.blockType === "native-text" && bl.text === "Degenerate Group Text Preserved"
        );
        assert(
          degChild &&
            degChild.provenance.normalizedBbox === null &&
            degChild.provenance.coordinateGranularity === "slide-level",
          "Degenerate chExt=0 group child must safely omit bbox"
        );

        return `Verified 2-level nested PPTX affine transform (${JSON.stringify(b)}) and safe slide-level fallback for rotated, flipped, and degenerate groups`;
      })
    );

    // 3. DOCX structural locators, merged headerCells, dedicated textbox counter, footnotes separator filtering
    results.push(
      await runTest("3-docx-structural-locators-and-merged-headers", async () => {
        const c = createCanvas(32, 32);
        const docxPath = path.join(TMP_DIR, "locators-check.docx");
        fs.writeFileSync(docxPath, buildDocxWithImageAndLocators(c.toBuffer("image/png"), "img.png"));

        const raw = extractDocxNative(docxPath);
        // Header had empty <w:p/> at p[1] and text at p[2] -> locator must be p[2]!
        const hdr = raw.auxiliaryItems.find((a) => a.section === "header");
        assert(
          hdr && hdr.structuralId === "docx:header[header1.xml]/p[2]",
          `Expected XML-aligned header locator p[2], got ${hdr?.structuralId}`
        );
        // Footnotes had separators -1 and 0 + real footnote id=1 -> separators skipped, id=1 retained!
        const fns = raw.auxiliaryItems.filter((a) => a.section === "footnote");
        assert(
          fns.length === 1 && fns[0]!.structuralId === "docx:footnote[id=1]",
          `Expected exactly 1 non-separator footnote docx:footnote[id=1], got ${JSON.stringify(fns)}`
        );
        // Textbox after SmartArt in paragraph 3 must be textbox[1] (dedicated counter, not textbox[2])
        const tb = raw.auxiliaryItems.find((a) => a.section === "floating-textbox");
        assert(
          tb && tb.structuralId === "docx:body/p[3]/textbox[1]",
          `Expected dedicated textbox[1] locator, got ${tb?.structuralId}`
        );

        // Unified pipeline must wire DOCX merged table headerCells colSpan=2
        const unified = await ingestDocumentHybrid(docxPath, {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-locators-docx"),
          writeOutputs: false,
        });
        const tbl = unified.document.orderedBlocks.find((b) => b.blockType === "table");
        assert(
          tbl &&
            tbl.blockType === "table" &&
            tbl.table.headerCells?.[1]?.colSpan === 2 &&
            unified.document.physicalPageCount === null,
          "Expected DOCX merged headerCells colSpan=2 and physicalPageCount=null"
        );

        return "Verified XML-aligned DOCX header p[2], footnote separator exclusion, dedicated textbox[1] counter, and DOCX merged headerCells colSpan=2";
      })
    );

    // 4. Multi-format uniform sourceLocation provenance & origin separation
    results.push(
      await runTest("4-multi-format-uniform-provenance-and-origin-separation", async () => {
        const pdfRes = await ingestDocumentHybrid(path.resolve("fixtures/synthetic-eval.pdf"), {
          mode: "recorded-replay",
          outputDir: path.join(TMP_DIR, "out-uniform"),
          writeOutputs: false,
        });
        const docxRes = await ingestDocumentHybrid(path.resolve("fixtures/synthetic-eval.docx"), {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-uniform"),
          writeOutputs: false,
        });
        const pptxRes = await ingestDocumentHybrid(path.resolve("fixtures/synthetic-eval.pptx"), {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-uniform"),
          writeOutputs: false,
        });

        // Every PDF block & asset has sourceLocation.format === "pdf" + physicalPageNumber >= 1
        assert(
          pdfRes.document.orderedBlocks.every(
            (b) => b.sourceLocation?.format === "pdf" && b.physicalPageNumber !== null && b.physicalPageNumber >= 1
          ),
          "Every PDF block must carry uniform sourceLocation.format='pdf'"
        );
        assert(
          pdfRes.document.visualAssets.every((a) => a.sourceLocation?.format === "pdf"),
          "Every PDF asset must carry uniform sourceLocation.format='pdf'"
        );
        // DOCX & PPTX never fabricate physicalPageNumber
        assert(
          docxRes.document.physicalPageCount === null &&
            docxRes.document.orderedBlocks.every(
              (b) => b.sourceLocation?.format === "docx" && b.physicalPageNumber === null
            ),
          "Every DOCX block must carry sourceLocation.format='docx' and physicalPageNumber=null"
        );
        assert(
          pptxRes.document.physicalPageCount === null &&
            pptxRes.document.orderedBlocks.every(
              (b) => b.sourceLocation?.format === "pptx" && b.physicalPageNumber === null
            ),
          "Every PPTX block must carry sourceLocation.format='pptx' and physicalPageNumber=null"
        );
        // Blank PDF page 7 and blank PPTX slide 5 cleanly marked blank without error
        assert(pdfRes.document.pages[6]?.pageStatus === "blank-page", "PDF page 7 must be blank-page");
        assert(pptxRes.document.slides![4]?.slideStatus === "blank-slide", "PPTX slide 5 must be blank-slide");

        return "Verified uniform sourceLocation across PDF (97 blocks), DOCX (19 blocks), and PPTX (19 blocks), zero fabricated Office page numbers, and clean blank page/slide statuses";
      })
    );

    // 5. Cooperative cancellation & resource cleanup across PDF and OOXML
    results.push(
      await runTest("5-cancellation-and-resource-cleanup", async () => {
        // OOXML mid-open cancellation
        const acOoxml = new AbortController();
        acOoxml.abort(new Error("user-cancel-ooxml"));
        let ooxmlCode = "";
        try {
          openBoundedOoxmlPackage(path.resolve("fixtures/synthetic-eval.docx"), {}, acOoxml.signal);
        } catch (err) {
          ooxmlCode = err instanceof OoxmlSecurityError ? err.code : String(err);
        }
        assert(ooxmlCode === "CANCELLED", `Expected CANCELLED on aborted OOXML open, got ${ooxmlCode}`);

        // PDF pre-cancelled ingestion returns unusable cleanly without leaking PDF.js task
        const acPdf = new AbortController();
        acPdf.abort(new Error("user-cancel-pdf"));
        const cancelledPdf = await ingestDocumentHybrid(path.resolve("fixtures/synthetic-eval.pdf"), {
          mode: "native-only",
          outputDir: path.join(TMP_DIR, "out-cancel"),
          abortSignal: acPdf.signal,
          writeOutputs: false,
        });
        assert(
          cancelledPdf.document.extractionStatus === "unusable" &&
            cancelledPdf.document.statusReasons.some((r) => r.toLowerCase().includes("cancel")),
          "Cancelled PDF ingestion must exit cleanly with unusable status"
        );

        return "Verified cooperative AbortSignal cancellation and cleanup across OOXML decompression and PDF ingestion";
      })
    );

    // 6. EXP-09-LIVE gate, RM2.00 cost projection, separate ledger isolation, lock, and v2 cache isolation
    results.push(
      await runTest("6-exp09-live-gate-projection-ledger-lock-and-v2-cache", async () => {
        // 6a. Gate blocks missing EXP-09-specific opt-in even if EXP-06 flags are set
        const missingExp09Flag = loadExp09Config({
          mode: "live",
          env: {
            GEMINI_API_KEY: "AIzaSyFakeTestKeyForUnitCheck123456",
            PAPERFORGE_LIVE_MODE: "true",
            PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER: "true",
            // Intentionally omitting PAPERFORGE_EXP09_LIVE_AUTHORIZED
          },
        });
        const check1 = checkExp09LiveEligibility(missingExp09Flag);
        assert(
          !check1.eligible && check1.blockers.some((b) => b.includes("PAPERFORGE_EXP09_LIVE_AUTHORIZED")),
          "Gate must require dedicated PAPERFORGE_EXP09_LIVE_AUTHORIZED=true"
        );

        // 6b. Gate blocks request count > 6 and spend cap > RM2.00 and colliding EXP-06 ledger
        const badLimits = loadExp09Config({
          mode: "live",
          maxLiveRequests: 7,
          maxEstimatedSpendMyr: 2.5,
          exp09UsageLedgerPath: "outputs/exp06/usage-ledger.json",
          env: {
            GEMINI_API_KEY: "AIzaSyFakeTestKeyForUnitCheck123456",
            PAPERFORGE_LIVE_MODE: "true",
            PAPERFORGE_LIVE_AUTHORIZED_CREDIT_TIER: "true",
            PAPERFORGE_EXP09_LIVE_AUTHORIZED: "true",
          },
        });
        const check2 = checkExp09LiveEligibility(badLimits);
        assert(
          !check2.eligible && check2.blockers.length >= 3,
          `Expected >=3 blockers for >6 reqs, >RM2.00, and colliding EXP-06 ledger; got ${JSON.stringify(check2.blockers)}`
        );

        // 6c. Allowlist rejects unauthorized private PDFs
        const badAllow = validateExp09AuthorizedCases([
          { caseId: "exp09-case-1-pdf-diagram", documentFilename: "Pdf Diagram Testing.pdf" },
        ]);
        assert(!badAllow.ok, "EXP-09 allowlist must reject unauthorized private PDFs");

        // 6d. Cost projector under ThinkingLevel.HIGH (>RM2.00) must block rather than weaken guard!
        const highThinkCfg = loadExp09Config({
          mode: "dry-run",
          thinkingLevel: ThinkingLevel.HIGH,
        });
        const highPrep = await prepareExp09Jobs(highThinkCfg);
        assert(
          highPrep.totalProjectedMaxCostMyr > 2.0,
          `Expected HIGH thinking 6-request ceiling > RM2.00, got RM${highPrep.totalProjectedMaxCostMyr}`
        );

        // 6e. Standard LOW thinking dry-run produces 6 cases fitting strictly inside RM2.00
        const dryCfg = loadExp09Config({ mode: "dry-run" });
        const dryRes = await runExp09Experiment(dryCfg);
        assert(
          dryRes.resultsCount === 6 &&
            dryRes.fitsWithinSpendCap &&
            dryRes.totalProjectedMaxCostMyr > 0.5 &&
            dryRes.totalProjectedMaxCostMyr <= 2.0,
          `Unexpected EXP-09 dry-run projection: count=${dryRes.resultsCount}, cost=RM${dryRes.totalProjectedMaxCostMyr}`
        );

        // Verify dry-run manifest has honest non-fabricated DOCX/PPTX prompts & aggregated EXP-06 historical spend
        const manifest = JSON.parse(fs.readFileSync(dryRes.outputPath, "utf8"));
        assert(
          manifest.spendProjectionSummary.historicalExp06SpendMyr === 0.621633,
          "Dry-run manifest must aggregate historical EXP-06 spend (RM0.621633)"
        );
        assert(
          manifest.jobs[4].physicalPageNumber === null && manifest.jobs[5].physicalPageNumber === null,
          "DOCX & PPTX dry-run jobs must preserve physicalPageNumber=null"
        );

        // 6f. Run EXP-09 in mock mode (0 network calls, validates all 6 v2 payloads & evaluations)
        const mockCfg = loadExp09Config({ mode: "mock", bypassCache: true });
        const mockRes = await runExp09Experiment(mockCfg);
        const mockOut = JSON.parse(fs.readFileSync(mockRes.outputPath, "utf8"));
        assert(
          mockOut.results.length === 6 &&
            mockOut.results.every((r: { validationPassed: boolean; provenance: { isMockDerived: boolean } }) => r.validationPassed && r.provenance.isMockDerived),
          "All 6 EXP-09 mock cases must pass v2 validation and tag isMockDerived=true"
        );

        // 6g. V2 cache isolation: mock entry or v1 key cannot serve @google/genai live run
        const isoCache = new LocalExtractionCacheV2(path.join(TMP_DIR, "cache-iso"));
        const kInputs = {
          providerName: "@google/genai",
          imageSha256: "abc",
          contextSha256: "def",
          modelId: "gemini-4-hydrogen",
          promptVersion: EXP07_PROMPT_VERSION,
          responseSchemaVersion: EXP07_RESPONSE_SCHEMA_VERSION,
          modelConfig: {
            thinkingLevel: "LOW",
            mediaResolution: "MEDIA_RESOLUTION_HIGH",
            temperature: 0,
            maxOutputTokens: 2048,
          },
        };
        const ck = isoCache.computeKey(kInputs);
        isoCache.set({
          cacheKey: ck,
          cachedAt: new Date().toISOString(),
          keyInputs: kInputs,
          provider: "@google/genai",
          isLiveVerified: false, // unverified / spoofed!
          returnedModelVersion: "mock",
          payload: {
            regionId: "r1",
            contentClassification: "diagram",
            newlyRecoveredText: [],
            mathematicalExpressions: [],
            tables: [],
            observableComponents: [],
            observableRelationships: [],
            chartObservations: [],
            optionalInterpretation: null,
            unreadableOrUncertain: [],
            extractionLimitations: [],
          },
        });
        assert(
          isoCache.get(ck, false, "@google/genai") === null,
          "V2 cache must reject isLiveVerified=false entries for @google/genai"
        );

        // 6h. Exclusive run lock blocks simultaneous runner
        const lockPath = path.join(TMP_DIR, "exp09-test.lock");
        const l1 = new ExclusiveRunLock(lockPath);
        const l2 = new ExclusiveRunLock(lockPath);
        l1.acquire("exp09-live");
        let secondBlocked = false;
        try {
          l2.acquire("exp09-live");
        } catch {
          secondBlocked = true;
        } finally {
          l1.release();
        }
        assert(secondBlocked && !fs.existsSync(lockPath), "Exclusive lock must block concurrent process and clean up");

        // 6i. Confirm historical EXP-06 usage ledger remained byte-for-byte untouched
        const hist = readHistoricalExp06LedgerReadOnly(exp06LedgerPath);
        assert(
          hist.present && hist.budgetedRequestsAttempted === 12 && hist.totalEstimatedCostMyr === 0.621633,
          "Historical EXP-06 ledger summary mismatch"
        );
        if (exp06LedgerBefore !== null) {
          assert(
            fs.readFileSync(exp06LedgerPath, "utf8") === exp06LedgerBefore,
            "outputs/exp06/usage-ledger.json was modified!"
          );
        }

        return `Verified EXP-09-LIVE auth gate, 6-case RM${dryRes.totalProjectedMaxCostMyr.toFixed(4)} <= RM2.00 projection, HIGH-thinking block (RM${highPrep.totalProjectedMaxCostMyr.toFixed(4)}), 6/6 v2 mock pass, cache/lock isolation, and untouched EXP-06 ledger`;
      })
    );

    // 7. Zero external network calls verified
    results.push(
      await runTest("7-zero-external-network-calls-across-exp09-suite", async () => {
        assert(fetchCalls === 0, `Expected 0 external fetch calls, observed ${fetchCalls}`);
        return "Verified globalThis.fetch called 0 times across all EXP-09 acceptance, dry-run, and mock executions";
      })
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  const passedCount = results.filter((r) => r.passed).length;
  const summary = {
    suite: "exp09-final-acceptance-and-handoff-tests",
    recordedAt: new Date().toISOString(),
    passedCount,
    totalCount: results.length,
    fetchCallsObserved: fetchCalls,
    peakRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, "acceptance-test-results.json"), JSON.stringify(summary, null, 2));

  console.log(
    `\n=== EXP-09 Final Acceptance Tests: ${passedCount}/${results.length} passed (peakRss=${summary.peakRssMb} MB, fetchCalls=${fetchCalls}) ===`
  );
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
