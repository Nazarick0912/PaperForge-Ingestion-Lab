import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { strToU8, zipSync } from "fflate";

const FIXTURES_DIR = path.resolve("fixtures");

function renderDiagramPng(): Buffer {
  const c = createCanvas(480, 320);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(0, 0, 480, 320);
  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 3;
  ctx.strokeRect(8, 8, 464, 304);

  // Inclined plane triangle
  ctx.fillStyle = "#cbd5e1";
  ctx.beginPath();
  ctx.moveTo(60, 260);
  ctx.lineTo(400, 260);
  ctx.lineTo(400, 120);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Block on incline
  ctx.fillStyle = "#3b82f6";
  ctx.fillRect(210, 155, 64, 38);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 14px sans-serif";
  ctx.fillText("m=5kg", 218, 179);

  // Force labels
  ctx.fillStyle = "#15803d";
  ctx.font = "bold 16px sans-serif";
  ctx.fillText("N", 205, 118);
  ctx.fillStyle = "#dc2626";
  ctx.fillText("mg", 242, 245);
  ctx.fillStyle = "#7e22ce";
  ctx.fillText("F_app", 300, 136);
  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 14px sans-serif";
  ctx.fillText("theta = 25 deg", 105, 250);
  return c.toBuffer("image/png");
}

function renderScreenshotPng(): Buffer {
  const c = createCanvas(520, 160);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 520, 160);
  ctx.fillStyle = "#1e3a8a";
  ctx.fillRect(0, 0, 520, 36);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 15px sans-serif";
  ctx.fillText("Examination Rubric — Screenshot", 16, 23);
  ctx.fillStyle = "#0f172a";
  ctx.font = "14px sans-serif";
  ctx.fillText("Quiz Rule: Show all intermediate steps and SI units.", 16, 76);
  ctx.fillText("Full credit requires exact numeric precision (1 decimal place).", 16, 108);
  ctx.strokeStyle = "#94a3b8";
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, 518, 158);
  return c.toBuffer("image/png");
}

function renderCornerLogoPng(): Buffer {
  const c = createCanvas(96, 48);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, 96, 48);
  ctx.strokeStyle = "#f59e0b";
  ctx.lineWidth = 3;
  ctx.strokeRect(3, 3, 90, 42);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 16px sans-serif";
  ctx.fillText("PF LAB", 16, 30);
  return c.toBuffer("image/png");
}

/** Minimal valid EMF magic header (record type 1 + signature ' EMF' at byte 40) to test unsupported vector format detection. */
function buildMinimalEmfPlaceholder(): Buffer {
  const buf = Buffer.alloc(88, 0);
  buf.writeUInt32LE(1, 0); // EMR_HEADER
  buf.writeUInt32LE(88, 4); // nSize
  buf.writeUInt32LE(0x464d4520, 40); // ' EMF' signature
  return buf;
}

function buildSyntheticDocx(): { buffer: Buffer; diagramSha: string; screenshotSha: string; emfSha: string } {
  const diagramPng = renderDiagramPng();
  const screenshotPng = renderScreenshotPng();
  const emfBuf = buildMinimalEmfPlaceholder();
  const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="emf" ContentType="image/x-emf"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
  <Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
  <Relationship Id="rIdImg2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image2.png"/>
  <Relationship Id="rIdImg3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image3.emf"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/></w:style>
</w:styles>`;

  const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>PaperForge EXP-08 Header — PHY-201</w:t></w:r></w:p>
</w:hdr>`;

  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>Practice Assessment Footer — Do Not Distribute</w:t></w:r></w:p>
</w:ftr>`;

  const commentsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:comment w:id="0" w:author="Instructor" w:date="2026-12-04T08:00:00Z">
    <w:p><w:r><w:t>Verify decimal precision in Table 1 before publishing.</w:t></w:r></w:p>
  </w:comment>
</w:comments>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
  xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
  xmlns:o="urn:schemas-microsoft-com:office:office">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>PaperForge EXP-08 Synthetic Word Assessment</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>1. Core Mechanics Concepts</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Analyze the forces acting on a 5 kg block resting on a 25-degree incline.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Show all steps clearly with SI units.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Identify all force vectors acting on the block.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Resolve gravitational force mg into components.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr>
      <w:r><w:t>Mass m = 5.0 kg</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr>
      <w:r><w:t>Incline angle theta = 25 deg</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>2. Experimental Data Table</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Group</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Temp (C)</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Pressure (kPa)</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Yield (%)</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Phase I</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Controlled Ambient (20.0 C / 101.3 kPa)</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>84.2</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>45.5</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>118.6</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>91.7</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Control D</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>15.0</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>98.0</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>72.8</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:extent cx="4572000" cy="3048000"/>
            <wp:docPr id="1" name="Diagram 1" descr="Free-body force diagram on incline"/>
            <a:graphic>
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic>
                  <pic:nvPicPr><pic:cNvPr id="1" name="image1.png"/></pic:nvPicPr>
                  <pic:blipFill><a:blip r:embed="rIdImg1"/></pic:blipFill>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Caption"/></w:pPr>
      <w:r><w:t>Figure 1: Free-body diagram on a 25-degree incline.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:extent cx="4953000" cy="1524000"/>
            <wp:docPr id="2" name="Rubric Screenshot" descr="Screenshot containing quiz rubric text"/>
            <a:graphic>
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic>
                  <pic:nvPicPr><pic:cNvPr id="2" name="image2.png"/></pic:nvPicPr>
                  <pic:blipFill><a:blip r:embed="rIdImg2"/></pic:blipFill>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Caption"/></w:pPr>
      <w:r><w:t>Figure 2: Embedded screenshot of examination rubric instructions.</w:t></w:r>
    </w:p>
    <w:p>
      <m:oMathPara>
        <m:oMath>
          <m:r><m:t>x = </m:t></m:r>
          <m:f>
            <m:num>
              <m:r><m:t>-b ± </m:t></m:r>
              <m:rad>
                <m:e>
                  <m:sSup><m:e><m:r><m:t>b</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup>
                  <m:r><m:t> - 4ac</m:t></m:r>
                </m:e>
              </m:rad>
            </m:num>
            <m:den><m:r><m:t>2a</m:t></m:r></m:den>
          </m:f>
        </m:oMath>
      </m:oMathPara>
    </w:p>
    <w:p>
      <w:r><w:t>Show all steps clearly with SI units.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:anchor>
            <wp:extent cx="2000000" cy="1000000"/>
            <wp:docPr id="3" name="Unsupported EMF Graphic"/>
            <a:graphic>
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic>
                  <pic:nvPicPr><pic:cNvPr id="3" name="image3.emf"/></pic:nvPicPr>
                  <pic:blipFill><a:blip r:embed="rIdImg3"/></pic:blipFill>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:anchor>
        </w:drawing>
      </w:r>
      <w:r>
        <w:drawing>
          <wp:anchor>
            <wp:docPr id="4" name="Floating Callout Box"/>
            <a:graphic>
              <a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">
                <wps:wsp>
                  <wps:txbx>
                    <w:txbxContent>
                      <w:p><w:r><w:t>Callout note inside floating text box.</w:t></w:r></w:p>
                    </w:txbxContent>
                  </wps:txbx>
                </wps:wsp>
              </a:graphicData>
            </a:graphic>
          </wp:anchor>
        </w:drawing>
      </w:r>
      <w:r>
        <w:object>
          <o:OLEObject Type="Embed" ProgID="Equation.DSMT4"/>
        </w:object>
      </w:r>
    </w:p>
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rId3"/>
      <w:footerReference w:type="default" r:id="rId4"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const zipped = zipSync(
    {
      "[Content_Types].xml": strToU8(contentTypes),
      "_rels/.rels": strToU8(rootRels),
      "word/_rels/document.xml.rels": strToU8(docRels),
      "word/styles.xml": strToU8(stylesXml),
      "word/numbering.xml": strToU8(numberingXml),
      "word/header1.xml": strToU8(headerXml),
      "word/footer1.xml": strToU8(footerXml),
      "word/comments.xml": strToU8(commentsXml),
      "word/document.xml": strToU8(documentXml),
      "word/media/image1.png": new Uint8Array(diagramPng),
      "word/media/image2.png": new Uint8Array(screenshotPng),
      "word/media/image3.emf": new Uint8Array(emfBuf),
    },
    { level: 6, mtime: new Date("2026-12-04T00:00:00Z") }
  );

  return {
    buffer: Buffer.from(zipped),
    diagramSha: sha(diagramPng),
    screenshotSha: sha(screenshotPng),
    emfSha: sha(emfBuf),
  };
}

function buildSyntheticPptx(): { buffer: Buffer; diagramSha: string; logoSha: string } {
  const diagramPng = renderDiagramPng();
  const logoPng = renderCornerLogoPng();
  const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide4.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide5.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide6.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>
  <Override PartName="/ppt/notesSlides/notesSlide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>
  <Override PartName="/ppt/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;

  // Note intentional slide reordering in sldIdLst:
  // Presentation Slide 1 -> rIdS1 (slide1.xml)
  // Presentation Slide 2 -> rIdS3 (slide3.xml)
  // Presentation Slide 3 -> rIdS2 (slide2.xml)
  // Presentation Slide 4 -> rIdS4 (slide4.xml)
  // Presentation Slide 5 -> rIdS5 (slide5.xml)
  // Presentation Slide 6 -> rIdS6 (slide6.xml)
  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation
  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster1"/></p:sldMasterIdLst>
  <p:sldIdLst>
    <p:sldId id="256" r:id="rIdS1"/>
    <p:sldId id="257" r:id="rIdS3"/>
    <p:sldId id="258" r:id="rIdS2"/>
    <p:sldId id="259" r:id="rIdS4"/>
    <p:sldId id="260" r:id="rIdS5"/>
    <p:sldId id="261" r:id="rIdS6"/>
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`;

  const presentationRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdMaster1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  <Relationship Id="rIdS1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rIdS2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
  <Relationship Id="rIdS3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>
  <Relationship Id="rIdS4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide4.xml"/>
  <Relationship Id="rIdS5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide5.xml"/>
  <Relationship Id="rIdS6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide6.xml"/>
</Relationships>`;

  const slideMasterXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="Master Title"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Click to edit Master title style</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sldMaster>`;

  const slideLayoutXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="Layout Placeholder"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Layout Template Footer Placeholder</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sldLayout>`;

  const logoPicXml = `
      <p:pic>
        <p:nvPicPr>
          <p:cNvPr id="99" name="Corner Logo" descr="PF LAB decorative header badge"/>
          <p:cNvPicPr/>
          <p:nvPr/>
        </p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdLogo"/></p:blipFill>
        <p:spPr><a:xfrm><a:off x="10800000" y="180000"/><a:ext cx="1100000" cy="500000"/></a:xfrm></p:spPr>
      </p:pic>`;

  // Slide 1 (Presentation Slide 1): Title + body + repeated decorative logo + speaker notes
  const slide1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="600000" y="450000"/><a:ext cx="9600000" cy="900000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>PaperForge EXP-08 Synthetic Presentation</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body 1"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="600000" y="1600000"/><a:ext cx="9600000" cy="1400000"/></a:xfrm></p:spPr>
        <p:txBody>
          <a:p><a:r><a:t>Slide 1 introduces mechanics concepts, native tables, charts, and vector shapes.</a:t></a:r></a:p>
          <a:p><a:r><a:t>All physical slide order must follow presentation.xml relationships.</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      ${logoPicXml}
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const slide1Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/>
  <Relationship Id="rIdNotes1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`;

  const notes1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Speaker note for Slide 1: Emphasize SI units before advancing.</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>`;

  // slide3.xml -> Presentation Slide 2 (REORDERED!): Embedded diagram + native merged table + logo + notes
  const slide3Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 2"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="600000" y="300000"/><a:ext cx="9600000" cy="750000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>Slide 2 (Reordered slide3.xml): Diagram and Table</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:pic>
        <p:nvPicPr>
          <p:cNvPr id="4" name="Force Diagram" descr="Figure 1: Free-body diagram on a 25-degree incline."/>
          <p:cNvPicPr/>
          <p:nvPr/>
        </p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdDiagram"/></p:blipFill>
        <p:spPr><a:xfrm><a:off x="600000" y="1300000"/><a:ext cx="4800000" cy="3200000"/></a:xfrm></p:spPr>
      </p:pic>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="5" name="Yield Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="5700000" y="1300000"/><a:ext cx="5800000" cy="2400000"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
            <a:tbl>
              <a:tr h="450000">
                <a:tc><a:txBody><a:p><a:r><a:t>Trial</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc gridSpan="2"><a:txBody><a:p><a:r><a:t>Conditions (C / kPa)</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc hMerge="1"><a:txBody><a:p/></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>Yield (%)</a:t></a:r></a:p></a:txBody></a:tc>
              </a:tr>
              <a:tr h="450000">
                <a:tc><a:txBody><a:p><a:r><a:t>Baseline A</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>20.0</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>101.3</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>84.2</a:t></a:r></a:p></a:txBody></a:tc>
              </a:tr>
              <a:tr h="450000">
                <a:tc><a:txBody><a:p><a:r><a:t>Control D</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>15.0</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>98.0</a:t></a:r></a:p></a:txBody></a:tc>
                <a:tc><a:txBody><a:p><a:r><a:t>72.8</a:t></a:r></a:p></a:txBody></a:tc>
              </a:tr>
            </a:tbl>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
      ${logoPicXml}
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const slide3Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/>
  <Relationship Id="rIdDiagram" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/diagram.png"/>
  <Relationship Id="rIdNotes3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide3.xml"/>
</Relationships>`;

  const notes3Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Speaker note for Slide 2: Compare Baseline A (84.2%) against Control D (72.8%).</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>`;

  // slide2.xml -> Presentation Slide 3 (REORDERED!): Native chart + grouped shapes + logo
  const slide2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 3"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="600000" y="300000"/><a:ext cx="9600000" cy="750000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>Slide 3 (Reordered slide2.xml): Native Chart and Grouped Shapes</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="6" name="Yield Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="600000" y="1300000"/><a:ext cx="5500000" cy="3600000"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">
            <c:chart r:id="rIdChart1"/>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
      <p:grpSp>
        <p:nvGrpSpPr><p:cNvPr id="20" name="Telemetry Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
        <p:grpSpPr><a:xfrm><a:off x="6500000" y="1500000"/><a:ext cx="4800000" cy="2400000"/></a:xfrm></p:grpSpPr>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="21" name="Sensor Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="6600000" y="1600000"/><a:ext cx="2000000" cy="800000"/></a:xfrm></p:spPr>
          <p:txBody><a:p><a:r><a:t>Sensor Unit</a:t></a:r></a:p></p:txBody>
        </p:sp>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="22" name="Logger Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="9000000" y="1600000"/><a:ext cx="2000000" cy="800000"/></a:xfrm></p:spPr>
          <p:txBody><a:p><a:r><a:t>Data Logger</a:t></a:r></a:p></p:txBody>
        </p:sp>
      </p:grpSp>
      ${logoPicXml}
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const slide2Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/>
  <Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>
</Relationships>`;

  const chart1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <c:chart>
    <c:title><c:tx><c:rich><a:p><a:r><a:t>Experimental Yield by Condition</a:t></a:r></a:p></c:rich></c:tx></c:title>
    <c:plotArea>
      <c:barChart>
        <c:ser>
          <c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>Yield (%)</c:v></c:pt></c:strCache></c:strRef></c:tx>
          <c:cat>
            <c:strRef><c:strCache>
              <c:pt idx="0"><c:v>Baseline A</c:v></c:pt>
              <c:pt idx="1"><c:v>Elevated B</c:v></c:pt>
              <c:pt idx="2"><c:v>Catalyst C</c:v></c:pt>
              <c:pt idx="3"><c:v>Control D</c:v></c:pt>
            </c:strCache></c:strRef>
          </c:cat>
          <c:val>
            <c:numRef><c:numCache>
              <c:pt idx="0"><c:v>84.2</c:v></c:pt>
              <c:pt idx="1"><c:v>91.7</c:v></c:pt>
              <c:pt idx="2"><c:v>96.4</c:v></c:pt>
              <c:pt idx="3"><c:v>72.8</c:v></c:pt>
            </c:numCache></c:numRef>
          </c:val>
        </c:ser>
      </c:barChart>
    </c:plotArea>
  </c:chart>
</c:chartSpace>`;

  // Slide 4: Editable shapes and connectors forming a simple 3-step flowchart + repeated decorative logo
  const slide4Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 4"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="600000" y="300000"/><a:ext cx="9600000" cy="750000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>Slide 4: Editable Flowchart Shapes and Connectors</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="10" name="Step 1 Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="1000000" y="1800000"/><a:ext cx="2600000" cy="900000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>1. Load Source</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="11" name="Step 2 Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="4600000" y="1800000"/><a:ext cx="2600000" cy="900000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>2. Parse Native</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="12" name="Step 3 Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="8200000" y="1800000"/><a:ext cx="2600000" cy="900000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>3. Route Visuals</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:cxnSp>
        <p:nvCxnSpPr>
          <p:cNvPr id="13" name="Connector 1-2"/>
          <p:cNvCxnSpPr><a:stCxn id="10" idx="3"/><a:endCxn id="11" idx="1"/></p:cNvCxnSpPr>
          <p:nvPr/>
        </p:nvCxnSpPr>
        <p:spPr><a:xfrm><a:off x="3600000" y="2200000"/><a:ext cx="1000000" cy="100000"/></a:xfrm><a:ln><a:tailEnd type="triangle"/></a:ln></p:spPr>
      </p:cxnSp>
      <p:cxnSp>
        <p:nvCxnSpPr>
          <p:cNvPr id="14" name="Connector 2-3"/>
          <p:cNvCxnSpPr><a:stCxn id="11" idx="3"/><a:endCxn id="12" idx="1"/></p:cNvCxnSpPr>
          <p:nvPr/>
        </p:nvCxnSpPr>
        <p:spPr><a:xfrm><a:off x="7200000" y="2200000"/><a:ext cx="1000000" cy="100000"/></a:xfrm><a:ln><a:tailEnd type="triangle"/></a:ln></p:spPr>
      </p:cxnSp>
      ${logoPicXml}
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const slide4Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/>
</Relationships>`;

  // Slide 5: Intentionally empty slide (must not be treated as extraction error!)
  const slide5Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree/></p:cSld>
</p:sld>`;

  // Slide 6: Unsupported SmartArt diagram + embedded OLE object
  const slide6Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 6"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="600000" y="300000"/><a:ext cx="9600000" cy="750000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>Slide 6: Unsupported SmartArt and OLE Object</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="30" name="SmartArt Cycle"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="600000" y="1400000"/><a:ext cx="5000000" cy="3000000"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">
            <dgm:relIds r:dm="rIdDgm1"/>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="31" name="Embedded Worksheet OLE"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="6000000" y="1400000"/><a:ext cx="4800000" cy="3000000"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole">
            <p:oleObj name="Embedded Excel Sheet" progId="Excel.Sheet.12"/>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const slide6Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`;

  const zipped = zipSync(
    {
      "[Content_Types].xml": strToU8(contentTypes),
      "_rels/.rels": strToU8(rootRels),
      "ppt/presentation.xml": strToU8(presentationXml),
      "ppt/_rels/presentation.xml.rels": strToU8(presentationRels),
      "ppt/slideMasters/slideMaster1.xml": strToU8(slideMasterXml),
      "ppt/slideLayouts/slideLayout1.xml": strToU8(slideLayoutXml),
      "ppt/slides/slide1.xml": strToU8(slide1Xml),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(slide1Rels),
      "ppt/slides/slide2.xml": strToU8(slide2Xml),
      "ppt/slides/_rels/slide2.xml.rels": strToU8(slide2Rels),
      "ppt/slides/slide3.xml": strToU8(slide3Xml),
      "ppt/slides/_rels/slide3.xml.rels": strToU8(slide3Rels),
      "ppt/slides/slide4.xml": strToU8(slide4Xml),
      "ppt/slides/_rels/slide4.xml.rels": strToU8(slide4Rels),
      "ppt/slides/slide5.xml": strToU8(slide5Xml),
      "ppt/slides/slide6.xml": strToU8(slide6Xml),
      "ppt/slides/_rels/slide6.xml.rels": strToU8(slide6Rels),
      "ppt/notesSlides/notesSlide1.xml": strToU8(notes1Xml),
      "ppt/notesSlides/notesSlide3.xml": strToU8(notes3Xml),
      "ppt/charts/chart1.xml": strToU8(chart1Xml),
      "ppt/media/diagram.png": new Uint8Array(diagramPng),
      "ppt/media/logo.png": new Uint8Array(logoPng),
    },
    { level: 6, mtime: new Date("2026-12-04T00:00:00Z") }
  );

  return {
    buffer: Buffer.from(zipped),
    diagramSha: sha(diagramPng),
    logoSha: sha(logoPng),
  };
}

function main(): void {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  const docx = buildSyntheticDocx();
  const pptx = buildSyntheticPptx();

  const docxPath = path.join(FIXTURES_DIR, "synthetic-eval.docx");
  const pptxPath = path.join(FIXTURES_DIR, "synthetic-eval.pptx");
  fs.writeFileSync(docxPath, docx.buffer);
  fs.writeFileSync(pptxPath, pptx.buffer);

  const docxSha = crypto.createHash("sha256").update(docx.buffer).digest("hex");
  const pptxSha = crypto.createHash("sha256").update(pptx.buffer).digest("hex");

  const docxExpected = {
    schemaVersion: "exp08-docx-expected-v1",
    filename: "synthetic-eval.docx",
    fileHashSha256: docxSha,
    expectedBodyParagraphsOrdered: [
      { role: "title", text: "PaperForge EXP-08 Synthetic Word Assessment" },
      { role: "heading", headingLevel: 1, text: "1. Core Mechanics Concepts" },
      { role: "paragraph", text: "Analyze the forces acting on a 5 kg block resting on a 25-degree incline." },
      { role: "paragraph", text: "Show all steps clearly with SI units." },
      { role: "list-item", listFormat: "decimal", text: "Identify all force vectors acting on the block." },
      { role: "list-item", listFormat: "decimal", text: "Resolve gravitational force mg into components." },
      { role: "list-item", listFormat: "bullet", text: "Mass m = 5.0 kg" },
      { role: "list-item", listFormat: "bullet", text: "Incline angle theta = 25 deg" },
      { role: "heading", headingLevel: 2, text: "2. Experimental Data Table" },
      { role: "caption", text: "Figure 1: Free-body diagram on a 25-degree incline." },
      { role: "caption", text: "Figure 2: Embedded screenshot of examination rubric instructions." },
      { role: "paragraph", text: "Show all steps clearly with SI units." },
    ],
    expectedRepeatedTextOccurrences: {
      text: "Show all steps clearly with SI units.",
      count: 2,
    },
    expectedTable: {
      headers: ["Group", "Temp (C)", "Pressure (kPa)", "Yield (%)"],
      mergedCells: [
        { row: 0, col: 0, text: "Phase I", rowSpan: 2, colSpan: 1 },
        { row: 0, col: 1, text: "Controlled Ambient (20.0 C / 101.3 kPa)", rowSpan: 1, colSpan: 2 },
      ],
      requiredCellStrings: ["84.2", "45.5", "118.6", "91.7", "Control D", "15.0", "98.0", "72.8"],
    },
    expectedEmbeddedImages: [
      {
        relationshipId: "rIdImg1",
        mediaPath: "word/media/image1.png",
        mimeType: "image/png",
        widthPx: 480,
        heightPx: 320,
        imageSha256: docx.diagramSha,
        caption: "Figure 1: Free-body diagram on a 25-degree incline.",
        supportedForVision: true,
      },
      {
        relationshipId: "rIdImg2",
        mediaPath: "word/media/image2.png",
        mimeType: "image/png",
        widthPx: 520,
        heightPx: 160,
        imageSha256: docx.screenshotSha,
        caption: "Figure 2: Embedded screenshot of examination rubric instructions.",
        supportedForVision: true,
      },
      {
        relationshipId: "rIdImg3",
        mediaPath: "word/media/image3.emf",
        mimeType: "image/x-emf",
        imageSha256: docx.emfSha,
        supportedForVision: false,
      },
    ],
    expectedOmmlEquationSubstrings: ["x =", "-b", "b^2", "4ac", "2a"],
    expectedAuxiliaryContent: {
      header: "PaperForge EXP-08 Header — PHY-201",
      footer: "Practice Assessment Footer — Do Not Distribute",
      comment: "Verify decimal precision in Table 1 before publishing.",
      floatingTextBox: "Callout note inside floating text box.",
    },
    expectedUnsupportedElements: ["image/x-emf", "floating-textbox", "ole-object"],
  };

  const pptxExpected = {
    schemaVersion: "exp08-pptx-expected-v1",
    filename: "synthetic-eval.pptx",
    fileHashSha256: pptxSha,
    expectedSlideCount: 6,
    expectedSlideSequence: [
      {
        slideNumber: 1,
        partPath: "ppt/slides/slide1.xml",
        title: "PaperForge EXP-08 Synthetic Presentation",
        speakerNotes: "Speaker note for Slide 1: Emphasize SI units before advancing.",
      },
      {
        slideNumber: 2,
        partPath: "ppt/slides/slide3.xml",
        title: "Slide 2 (Reordered slide3.xml): Diagram and Table",
        hasDiagramImageSha256: pptx.diagramSha,
        tableHeaders: ["Trial", "Conditions (C / kPa)", "Yield (%)"],
        tableHeaderColSpan: 2,
        speakerNotes: "Speaker note for Slide 2: Compare Baseline A (84.2%) against Control D (72.8%).",
      },
      {
        slideNumber: 3,
        partPath: "ppt/slides/slide2.xml",
        title: "Slide 3 (Reordered slide2.xml): Native Chart and Grouped Shapes",
        chartTitle: "Experimental Yield by Condition",
        chartCategories: ["Baseline A", "Elevated B", "Catalyst C", "Control D"],
        chartValues: ["84.2", "91.7", "96.4", "72.8"],
        groupedShapeTexts: ["Sensor Unit", "Data Logger"],
      },
      {
        slideNumber: 4,
        partPath: "ppt/slides/slide4.xml",
        title: "Slide 4: Editable Flowchart Shapes and Connectors",
        flowchartNodes: ["1. Load Source", "2. Parse Native", "3. Route Visuals"],
        expectedConnectorPairs: [
          ["10", "11"],
          ["11", "12"],
        ],
      },
      {
        slideNumber: 5,
        partPath: "ppt/slides/slide5.xml",
        isBlankSlide: true,
      },
      {
        slideNumber: 6,
        partPath: "ppt/slides/slide6.xml",
        title: "Slide 6: Unsupported SmartArt and OLE Object",
        expectedUnsupported: ["smartart", "ole-object"],
      },
    ],
    expectedDecorativeLogoSha256: pptx.logoSha,
    expectedDecorativeLogoOccurrences: 4,
    forbiddenMasterBoilerplate: [
      "Click to edit Master title style",
      "Layout Template Footer Placeholder",
    ],
  };

  fs.writeFileSync(
    path.join(FIXTURES_DIR, "exp08-docx-expected.json"),
    JSON.stringify(docxExpected, null, 2)
  );
  fs.writeFileSync(
    path.join(FIXTURES_DIR, "exp08-pptx-expected.json"),
    JSON.stringify(pptxExpected, null, 2)
  );

  console.log(`Generated ${docxPath} (${docx.buffer.length} B, sha256=${docxSha.slice(0, 12)}...)`);
  console.log(`Generated ${pptxPath} (${pptx.buffer.length} B, sha256=${pptxSha.slice(0, 12)}...)`);
}

main();
