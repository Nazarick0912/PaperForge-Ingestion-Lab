import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import type {
  NormalizedBBox,
  SyntheticFixtureGroundTruth,
  SyntheticPageExpectation,
} from "./schema.js";

const FIXTURES_DIR = path.resolve("fixtures");
const OUTPUT_PDF = path.join(FIXTURES_DIR, "synthetic-eval.pdf");
const OUTPUT_GT = path.join(FIXTURES_DIR, "synthetic-eval.expected.json");

function pdfRectToNormalized(
  x: number,
  y: number,
  w: number,
  h: number,
  cropX0: number,
  cropY0: number,
  cropW: number,
  cropH: number,
  rotation: 0 | 90 = 0
): NormalizedBBox {
  const corners: Array<[number, number]> = [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
  ];
  const dispPts = corners.map(([px, py]): [number, number] => {
    // Local coords relative to CropBox bottom-left
    const rx = px - cropX0;
    const ry = py - cropY0;
    if (rotation === 0) {
      // Displayed top-left: dx = rx, dy = cropH - ry
      return [rx / cropW, (cropH - ry) / cropH];
    }
    // 90 degrees clockwise rotation:
    // Displayed width = cropH, displayed height = cropW
    // PDF bottom-left (0, 0) maps to displayed bottom-left? Wait:
    // Verify PDF spec + PDF.js viewport for Rotate=90 (clockwise):
    // Unrotated top-left (0, cropH) -> rotated top-right (cropH, 0)
    // Unrotated bottom-left (0, 0) -> rotated top-left (0, 0)
    // Unrotated bottom-right (cropW, 0) -> rotated bottom-left (0, cropW)
    // Unrotated top-right (cropW, cropH) -> rotated bottom-right (cropH, cropW)
    // So dx = ry, dy = rx! Let's verify against PDF.js viewport directly after generation.
    return [ry / cropH, rx / cropW];
  });
  const xs = dispPts.map((p) => p[0]);
  const ys = dispPts.map((p) => p[1]);
  return {
    x0: Number(Math.max(0, Math.min(...xs)).toFixed(4)),
    y0: Number(Math.max(0, Math.min(...ys)).toFixed(4)),
    x1: Number(Math.min(1, Math.max(...xs)).toFixed(4)),
    y1: Number(Math.min(1, Math.max(...ys)).toFixed(4)),
  };
}

function makeDecorativeLogoPng(): Buffer {
  const canvas = createCanvas(120, 80);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#1e3a5f";
  ctx.fillRect(0, 0, 120, 80);
  ctx.strokeStyle = "#d4af37";
  ctx.lineWidth = 4;
  ctx.strokeRect(4, 4, 112, 72);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 20px sans-serif";
  ctx.fillText("PF LAB", 22, 47);
  return canvas.toBuffer("image/png");
}

function makePhysicsDiagramPng(): Buffer {
  const canvas = createCanvas(520, 340);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(0, 0, 520, 340);
  ctx.strokeStyle = "#334155";
  ctx.lineWidth = 2;
  ctx.strokeRect(6, 6, 508, 328);

  // Inclined plane triangle
  ctx.fillStyle = "#cbd5e1";
  ctx.beginPath();
  ctx.moveTo(60, 290);
  ctx.lineTo(440, 290);
  ctx.lineTo(440, 110);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 3;
  ctx.stroke();

  // Block on slope
  ctx.save();
  ctx.translate(250, 200);
  ctx.rotate(-Math.atan2(180, 380));
  ctx.fillStyle = "#3b82f6";
  ctx.fillRect(-36, -42, 72, 42);
  ctx.strokeStyle = "#1e3a8a";
  ctx.lineWidth = 2;
  ctx.strokeRect(-36, -42, 72, 42);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 16px sans-serif";
  ctx.fillText("m = 5kg", -30, -16);
  ctx.restore();

  // Force vectors
  const drawArrow = (x1: number, y1: number, x2: number, y2: number, color: string, label: string) => {
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    const angle = Math.atan2(y2 - y1, x2 - x1);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - 12 * Math.cos(angle - 0.4), y2 - 12 * Math.sin(angle - 0.4));
    ctx.lineTo(x2 - 12 * Math.cos(angle + 0.4), y2 - 12 * Math.sin(angle + 0.4));
    ctx.closePath();
    ctx.fill();
    ctx.font = "bold 18px sans-serif";
    ctx.fillText(label, x2 + 6, y2 + 4);
  };

  drawArrow(245, 180, 245, 275, "#dc2626", "mg");
  drawArrow(245, 180, 205, 95, "#16a34a", "N");
  drawArrow(245, 180, 325, 142, "#9333ea", "F_app");

  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 16px sans-serif";
  ctx.fillText("theta = 25 deg", 105, 282);
  return canvas.toBuffer("image/png");
}

function makeEquationPng(): Buffer {
  const canvas = createCanvas(640, 140);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 640, 140);
  ctx.strokeStyle = "#cbd5e1";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(2, 2, 636, 136);

  ctx.fillStyle = "#0f172a";
  ctx.font = "italic 58px serif";
  ctx.fillText("∫", 48, 92);
  ctx.font = "22px serif";
  ctx.fillText("∞", 78, 38);
  ctx.fillText("0", 78, 114);

  ctx.font = "italic 34px serif";
  ctx.fillText("e", 118, 80);
  ctx.font = "22px serif";
  ctx.fillText("−αx²", 136, 56);
  ctx.font = "italic 34px serif";
  ctx.fillText("dx  =", 194, 80);

  // Fraction
  ctx.font = "32px serif";
  ctx.fillText("√π", 322, 58);
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(298, 72);
  ctx.lineTo(395, 72);
  ctx.stroke();
  ctx.fillText("2√α", 312, 108);

  ctx.font = "24px serif";
  ctx.fillText(",   Re(α) > 0", 422, 82);
  return canvas.toBuffer("image/png");
}

function makeFullPageScanPng(): Buffer {
  const canvas = createCanvas(1224, 1584); // 144 DPI letter
  const ctx = canvas.getContext("2d");
  // Slight off-white paper scan tone
  ctx.fillStyle = "#f4f2ec";
  ctx.fillRect(0, 0, 1224, 1584);

  // Outer faint scan edge shadow
  ctx.strokeStyle = "#b8b4aa";
  ctx.lineWidth = 10;
  ctx.strokeRect(18, 18, 1188, 1548);

  ctx.fillStyle = "#1a1a1a";
  ctx.font = "bold 34px serif";
  ctx.fillText("MOCK SCANNED EXAMINATION PAPER — SECTION B", 120, 130);
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#1a1a1a";
  ctx.beginPath();
  ctx.moveTo(110, 155);
  ctx.lineTo(1110, 155);
  ctx.stroke();

  ctx.font = "26px serif";
  ctx.fillText("Question 1. [8 marks]", 120, 230);
  ctx.fillText("The diagram below (not drawn to scale) shows triangle ABC with AB = 12 cm,", 120, 275);
  ctx.fillText("BC = 9 cm, and angle ABC = 60 degrees. Calculate the exact length of AC.", 120, 315);

  // Geometry triangle inside scanned page
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(260, 740);
  ctx.lineTo(860, 740);
  ctx.lineTo(680, 410);
  ctx.closePath();
  ctx.stroke();
  ctx.font = "bold 26px serif";
  ctx.fillText("A", 225, 750);
  ctx.fillText("B", 880, 750);
  ctx.fillText("C", 672, 390);
  ctx.fillText("12 cm", 510, 785);
  ctx.fillText("9 cm", 795, 575);
  ctx.fillText("60°", 770, 720);

  ctx.font = "26px serif";
  ctx.fillText("Question 2. [6 marks]", 120, 920);
  ctx.fillText("State two reasons why scanned PDFs without an OCR text layer require", 120, 965);
  ctx.fillText("full-page vision routing rather than native text extraction.", 120, 1005);

  // Answer lines
  ctx.strokeStyle = "#64748b";
  ctx.lineWidth = 1.5;
  for (let i = 0; i < 6; i++) {
    const y = 1090 + i * 62;
    ctx.beginPath();
    ctx.moveTo(120, y);
    ctx.lineTo(1090, y);
    ctx.stroke();
  }
  return canvas.toBuffer("image/png");
}

function makeBarChartPng(): Buffer {
  const canvas = createCanvas(480, 320);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 480, 320);
  ctx.strokeStyle = "#334155";
  ctx.lineWidth = 2;
  ctx.strokeRect(4, 4, 472, 312);

  // Axes
  ctx.beginPath();
  ctx.moveTo(60, 40);
  ctx.lineTo(60, 260);
  ctx.lineTo(440, 260);
  ctx.stroke();

  const bars = [
    { label: "Q1", val: 140, color: "#2563eb" },
    { label: "Q2", val: 195, color: "#059669" },
    { label: "Q3", val: 110, color: "#d97706" },
    { label: "Q4", val: 175, color: "#7c3aed" },
  ];
  bars.forEach((b, idx) => {
    const x = 95 + idx * 82;
    ctx.fillStyle = b.color;
    ctx.fillRect(x, 260 - b.val, 52, b.val);
    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 18px sans-serif";
    ctx.fillText(b.label, x + 12, 286);
  });
  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 20px sans-serif";
  ctx.fillText("Rotated Page Score Distribution", 90, 30);
  return canvas.toBuffer("image/png");
}

async function main(): Promise<void> {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });

  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle("PaperForge EXP-05 Synthetic Evaluation Fixture");
  pdfDoc.setAuthor("PaperForge Ingestion Lab");

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const logoImg = await pdfDoc.embedPng(makeDecorativeLogoPng());
  const physicsImg = await pdfDoc.embedPng(makePhysicsDiagramPng());
  const eqImg = await pdfDoc.embedPng(makeEquationPng());
  const scanImg = await pdfDoc.embedPng(makeFullPageScanPng());
  const barChartImg = await pdfDoc.embedPng(makeBarChartPng());

  const W = 612;
  const H = 792;

  const logoRect = { x: 520, y: 734, w: 54, h: 36 };
  const logoNorm = pdfRectToNormalized(logoRect.x, logoRect.y, logoRect.w, logoRect.h, 0, 0, W, H, 0);

  const expectations: SyntheticPageExpectation[] = [];

  // PAGE 1: Sparse Title Page (native-only)
  {
    const page = pdfDoc.addPage([W, H]);
    page.drawText("PaperForge EXP-05", { x: 165, y: 500, size: 30, font: fontBold, color: rgb(0.1, 0.15, 0.25) });
    page.drawText("Synthetic Ground-Truth Evaluation Suite", { x: 152, y: 455, size: 17, font: fontRegular, color: rgb(0.25, 0.3, 0.35) });
    page.drawText("11 Controlled Extraction Scenarios", { x: 205, y: 420, size: 13, font: fontRegular, color: rgb(0.35, 0.4, 0.45) });

    expectations.push({
      pageNumber: 1,
      scenario: "Sparse title page (few characters, no visual elements)",
      expectedRouting: "native-only",
      expectedTextSubstrings: ["PaperForge EXP-05", "Synthetic Ground-Truth Evaluation Suite", "11 Controlled Extraction Scenarios"],
      expectedRegions: [],
      decorativeRegions: [],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 2: Pure Native Text + Repeated Decorative Logo (native-only)
  {
    const page = pdfDoc.addPage([W, H]);
    page.drawImage(logoImg, { x: logoRect.x, y: logoRect.y, width: logoRect.w, height: logoRect.h });
    page.drawText("Section 1: Pure Native Text Extraction", { x: 64, y: 720, size: 18, font: fontBold });
    const paragraphs = [
      "This page contains exclusively native PDF text along with a repeated decorative",
      "header badge in the upper-right corner. A robust visual-region detector should",
      "recognize that the badge repeats identically across multiple pages in the margin",
      "and avoid routing this pure-text page to multimodal vision processing.",
      "",
      "Key properties verified on this page:",
      "1. Accurate character sequence and reading order recovery.",
      "2. Tight normalized bounding boxes aligned to displayed top-left coordinates.",
      "3. Decorative header logo suppression preventing unnecessary image crops.",
      "4. Clean native-only routing with zero missed diagrams or tables.",
    ];
    paragraphs.forEach((line, idx) => {
      if (line.length > 0) {
        page.drawText(line, { x: 64, y: 675 - idx * 24, size: 12, font: fontRegular });
      }
    });

    expectations.push({
      pageNumber: 2,
      scenario: "Pure native text with repeated decorative corner logo",
      expectedRouting: "native-only",
      expectedTextSubstrings: [
        "Section 1: Pure Native Text Extraction",
        "repeated decorative",
        "Clean native-only routing",
      ],
      expectedRegions: [],
      decorativeRegions: [
        {
          id: "syn-p2-deco-logo",
          kind: "decorative",
          bbox: logoNorm,
          description: "Repeated PF LAB corner logo",
          mustDetect: false,
        },
      ],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 3: Native Text + Embedded Raster Diagram + Adjacent Text + Caption (native-plus-regions)
  {
    const page = pdfDoc.addPage([W, H]);
    page.drawImage(logoImg, { x: logoRect.x, y: logoRect.y, width: logoRect.w, height: logoRect.h });
    page.drawText("Section 2: Embedded Raster Diagram with Adjacent Text", { x: 64, y: 720, size: 16, font: fontBold });
    page.drawText("Analyze the forces acting on the 5 kg block resting on the frictionless incline.", {
      x: 64,
      y: 688,
      size: 11.5,
      font: fontRegular,
    });

    const diag = { x: 64, y: 420, w: 280, h: 185 };
    page.drawImage(physicsImg, { x: diag.x, y: diag.y, width: diag.w, height: diag.h });
    page.drawText("Figure 1: Free-body diagram on a 25-degree incline.", {
      x: 64,
      y: 398,
      size: 10.5,
      font: fontBold,
    });

    // Adjacent right-column text next to the visual region
    const sideText = [
      "Adjacent explanation:",
      "The normal force N acts",
      "perpendicular to the plane,",
      "while gravity mg points",
      "vertically downward.",
      "Compute net acceleration",
      "when F_app = 30 N.",
    ];
    sideText.forEach((line, idx) => {
      page.drawText(line, { x: 372, y: 585 - idx * 20, size: 11, font: fontRegular });
    });

    page.drawText("Concluding native prose below the visual region should remain cleanly extracted.", {
      x: 64,
      y: 320,
      size: 11.5,
      font: fontRegular,
    });

    expectations.push({
      pageNumber: 3,
      scenario: "Native text alongside embedded raster diagram, caption, and adjacent text",
      expectedRouting: "native-plus-regions",
      expectedTextSubstrings: [
        "Section 2: Embedded Raster Diagram with Adjacent Text",
        "Figure 1: Free-body diagram",
        "Adjacent explanation:",
        "Concluding native prose",
      ],
      expectedRegions: [
        {
          id: "syn-p3-raster-diagram",
          kind: "embedded-image",
          // Diagram + caption directly underneath
          bbox: pdfRectToNormalized(64, 392, 280, 213, 0, 0, W, H, 0),
          description: "Embedded physics free-body raster diagram and Figure 1 caption",
          mustDetect: true,
        },
      ],
      decorativeRegions: [
        {
          id: "syn-p3-deco-logo",
          kind: "decorative",
          bbox: logoNorm,
          description: "Repeated PF LAB corner logo",
          mustDetect: false,
        },
      ],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 4: Vector-Only Flowchart (native-plus-regions)
  {
    const page = pdfDoc.addPage([W, H]);
    page.drawImage(logoImg, { x: logoRect.x, y: logoRect.y, width: logoRect.w, height: logoRect.h });
    page.drawText("Section 3: Vector-Only Flowchart", { x: 64, y: 720, size: 16, font: fontBold });
    page.drawText("The flowchart below consists strictly of PDF vector paths and native node labels:", {
      x: 64,
      y: 690,
      size: 11.5,
      font: fontRegular,
    });

    const nodes = [
      { x: 196, y: 590, w: 220, h: 46, text: "1. Load PDF Snapshot", fill: rgb(0.9, 0.95, 1.0) },
      { x: 196, y: 495, w: 220, h: 46, text: "2. Extract Text & Ops", fill: rgb(0.9, 0.98, 0.92) },
      { x: 196, y: 400, w: 220, h: 46, text: "3. Group Visual Regions", fill: rgb(1.0, 0.96, 0.88) },
      { x: 196, y: 305, w: 220, h: 46, text: "4. Emit Routing Plan", fill: rgb(0.96, 0.92, 1.0) },
    ];
    for (const n of nodes) {
      page.drawRectangle({
        x: n.x,
        y: n.y,
        width: n.w,
        height: n.h,
        color: n.fill,
        borderColor: rgb(0.15, 0.25, 0.4),
        borderWidth: 1.8,
      });
      page.drawText(n.text, { x: n.x + 28, y: n.y + 18, size: 12, font: fontBold, color: rgb(0.1, 0.1, 0.15) });
    }
    // Arrows connecting nodes + feedback loop arrow on the right
    const arrowsY: Array<[number, number]> = [
      [590, 541],
      [495, 446],
      [400, 351],
    ];
    for (const [yStart, yEnd] of arrowsY) {
      page.drawLine({ start: { x: 306, y: yStart }, end: { x: 306, y: yEnd }, thickness: 2, color: rgb(0.15, 0.25, 0.4) });
      page.drawLine({ start: { x: 300, y: yEnd + 8 }, end: { x: 306, y: yEnd }, thickness: 2, color: rgb(0.15, 0.25, 0.4) });
      page.drawLine({ start: { x: 312, y: yEnd + 8 }, end: { x: 306, y: yEnd }, thickness: 2, color: rgb(0.15, 0.25, 0.4) });
    }
    // Side feedback connector
    page.drawLine({ start: { x: 416, y: 423 }, end: { x: 465, y: 423 }, thickness: 1.6, color: rgb(0.6, 0.2, 0.2) });
    page.drawLine({ start: { x: 465, y: 423 }, end: { x: 465, y: 518 }, thickness: 1.6, color: rgb(0.6, 0.2, 0.2) });
    page.drawLine({ start: { x: 465, y: 518 }, end: { x: 416, y: 518 }, thickness: 1.6, color: rgb(0.6, 0.2, 0.2) });
    page.drawText("retry", { x: 472, y: 468, size: 10, font: fontRegular, color: rgb(0.6, 0.2, 0.2) });

    page.drawText("Figure 2: Vector-only ingestion flowchart.", { x: 196, y: 278, size: 11, font: fontBold });

    expectations.push({
      pageNumber: 4,
      scenario: "Vector-only flowchart with boxes, arrows, labels, and caption",
      expectedRouting: "native-plus-regions",
      expectedTextSubstrings: [
        "Section 3: Vector-Only Flowchart",
        "1. Load PDF Snapshot",
        "4. Emit Routing Plan",
        "Figure 2: Vector-only ingestion flowchart.",
      ],
      expectedRegions: [
        {
          id: "syn-p4-vector-flowchart",
          kind: "vector-graphic",
          bbox: pdfRectToNormalized(196, 274, 305, 362, 0, 0, W, H, 0),
          description: "Vector-only flowchart (4 boxes, arrows, retry branch, Figure 2 caption)",
          mustDetect: true,
        },
      ],
      decorativeRegions: [
        {
          id: "syn-p4-deco-logo",
          kind: "decorative",
          bbox: logoNorm,
          description: "Repeated PF LAB corner logo",
          mustDetect: false,
        },
      ],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 5: Vector Table with Positioned Text (native-plus-regions)
  {
    const page = pdfDoc.addPage([W, H]);
    page.drawImage(logoImg, { x: logoRect.x, y: logoRect.y, width: logoRect.w, height: logoRect.h });
    page.drawText("Section 4: Vector Table with Positioned Text", { x: 64, y: 720, size: 16, font: fontBold });
    page.drawText("Table 1 summarizes laboratory measurements across four test conditions.", {
      x: 64,
      y: 690,
      size: 11.5,
      font: fontRegular,
    });

    const tx = 72;
    const ty = 430;
    const colWidths = [120, 110, 110, 128];
    const rowHeight = 36;
    const rows = [
      ["Condition", "Temp (C)", "Pressure (kPa)", "Yield (%)"],
      ["Baseline A", "20.0", "101.3", "84.2"],
      ["Elevated B", "45.5", "118.6", "91.7"],
      ["Catalyst C", "45.5", "101.3", "96.4"],
      ["Control D", "15.0", "98.0", "72.8"],
    ];
    const totalW = colWidths.reduce((a, b) => a + b, 0);
    const totalH = rows.length * rowHeight;

    // Header fill
    page.drawRectangle({
      x: tx,
      y: ty + totalH - rowHeight,
      width: totalW,
      height: rowHeight,
      color: rgb(0.88, 0.92, 0.97),
    });

    // Horizontal lines
    for (let r = 0; r <= rows.length; r++) {
      const y = ty + r * rowHeight;
      page.drawLine({ start: { x: tx, y }, end: { x: tx + totalW, y }, thickness: 1.2, color: rgb(0.15, 0.15, 0.2) });
    }
    // Vertical lines
    let cx = tx;
    for (let c = 0; c <= colWidths.length; c++) {
      page.drawLine({ start: { x: cx, y: ty }, end: { x: cx, y: ty + totalH }, thickness: 1.2, color: rgb(0.15, 0.15, 0.2) });
      if (c < colWidths.length) cx += colWidths[c]!;
    }
    // Cell text
    rows.forEach((row, rIdx) => {
      let cellX = tx;
      const cellY = ty + totalH - (rIdx + 1) * rowHeight + 13;
      row.forEach((cell, cIdx) => {
        page.drawText(cell, {
          x: cellX + 8,
          y: cellY,
          size: 11,
          font: rIdx === 0 ? fontBold : fontRegular,
        });
        cellX += colWidths[cIdx]!;
      });
    });

    page.drawText("Table 1: Experimental yield measurements under controlled conditions.", {
      x: 72,
      y: 406,
      size: 10.5,
      font: fontBold,
    });

    expectations.push({
      pageNumber: 5,
      scenario: "Vector-ruled table with positioned cell text and caption",
      expectedRouting: "native-plus-regions",
      expectedTextSubstrings: [
        "Section 4: Vector Table with Positioned Text",
        "Baseline A",
        "96.4",
        "Table 1: Experimental yield measurements",
      ],
      expectedRegions: [
        {
          id: "syn-p5-vector-table",
          kind: "table",
          bbox: pdfRectToNormalized(tx, ty - 28, totalW, totalH + 28, 0, 0, W, H, 0),
          description: "4x5 vector-ruled table with header shading and Table 1 caption",
          mustDetect: true,
        },
      ],
      decorativeRegions: [
        {
          id: "syn-p5-deco-logo",
          kind: "decorative",
          bbox: logoNorm,
          description: "Repeated PF LAB corner logo",
          mustDetect: false,
        },
      ],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 6: Mathematical Expression Represented Visually (native-plus-regions)
  {
    const page = pdfDoc.addPage([W, H]);
    page.drawText("Section 5: Mathematical Expressions Represented Visually", { x: 64, y: 720, size: 16, font: fontBold });
    page.drawText("Part A: Evaluate the Gaussian integral shown in the embedded formula image:", {
      x: 64,
      y: 682,
      size: 11.5,
      font: fontRegular,
    });

    // Visual equation 1: rasterized formula
    const eqBox = { x: 116, y: 560, w: 380, h: 83 };
    page.drawImage(eqImg, { x: eqBox.x, y: eqBox.y, width: eqBox.w, height: eqBox.h });

    page.drawText("Part B: Vector-drawn fraction and square-root expression:", {
      x: 64,
      y: 495,
      size: 11.5,
      font: fontRegular,
    });

    // Visual equation 2: vector radical + fraction bar + positioned numerator/denominator
    // x = ( -b +- sqrt(b^2 - 4ac) ) / (2a)
    page.drawRectangle({ x: 140, y: 375, width: 320, height: 82, borderColor: rgb(0.65, 0.7, 0.78), borderWidth: 1.0, color: rgb(0.98, 0.99, 1.0) });
    page.drawText("x  =", { x: 168, y: 410, size: 16, font: fontBold });
    // Fraction bar
    page.drawLine({ start: { x: 215, y: 416 }, end: { x: 425, y: 416 }, thickness: 1.8, color: rgb(0, 0, 0) });
    // Numerator: -b +/- sqrt(b^2 - 4ac)
    page.drawText("-b  +/-", { x: 228, y: 426, size: 15, font: fontRegular });
    // Vector radical symbol
    page.drawLine({ start: { x: 288, y: 432 }, end: { x: 294, y: 424 }, thickness: 1.6, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: 294, y: 424 }, end: { x: 304, y: 448 }, thickness: 1.6, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: 304, y: 448 }, end: { x: 414, y: 448 }, thickness: 1.6, color: rgb(0, 0, 0) });
    page.drawText("b", { x: 312, y: 426, size: 15, font: fontRegular });
    page.drawText("2", { x: 322, y: 435, size: 10, font: fontRegular });
    page.drawText("-  4ac", { x: 334, y: 426, size: 15, font: fontRegular });
    // Denominator
    page.drawText("2a", { x: 306, y: 392, size: 15, font: fontRegular });

    expectations.push({
      pageNumber: 6,
      scenario: "Mathematical expressions represented visually (raster + vector equation)",
      expectedRouting: "native-plus-regions",
      expectedTextSubstrings: [
        "Section 5: Mathematical Expressions Represented Visually",
        "Gaussian integral",
        "Vector-drawn fraction",
      ],
      expectedRegions: [
        {
          id: "syn-p6-raster-equation",
          kind: "embedded-image",
          bbox: pdfRectToNormalized(eqBox.x, eqBox.y, eqBox.w, eqBox.h, 0, 0, W, H, 0),
          description: "Rasterized Gaussian integral formula",
          mustDetect: true,
        },
        {
          id: "syn-p6-vector-equation",
          kind: "vector-graphic",
          bbox: pdfRectToNormalized(140, 375, 320, 82, 0, 0, W, H, 0),
          description: "Vector-drawn quadratic formula with fraction bar and radical path",
          mustDetect: true,
        },
      ],
      decorativeRegions: [],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 7: Completely Blank Page (blank-page)
  {
    pdfDoc.addPage([W, H]);
    expectations.push({
      pageNumber: 7,
      scenario: "Completely blank page (no text, no images, no paths)",
      expectedRouting: "blank-page",
      expectedTextSubstrings: [],
      expectedRegions: [],
      decorativeRegions: [],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 8: Small But Meaningful Visual Element + Repeated Decorative Logo (native-plus-regions)
  {
    const page = pdfDoc.addPage([W, H]);
    page.drawImage(logoImg, { x: logoRect.x, y: logoRect.y, width: logoRect.w, height: logoRect.h });
    page.drawText("Section 6: Small Meaningful Visual Element vs Repeated Logo", { x: 64, y: 720, size: 16, font: fontBold });
    page.drawText("Question 4: Identify the digital logic gate shown below and determine", {
      x: 64,
      y: 676,
      size: 12,
      font: fontRegular,
    });
    page.drawText("its output Y when inputs A = 1 and B = 0.", { x: 64, y: 656, size: 12, font: fontRegular });

    // Small meaningful vector logic gate (NAND gate) ~ 62 x 34 pt in the question body!
    const gx = 160;
    const gy = 590;
    // Inputs A and B wires
    page.drawLine({ start: { x: gx, y: gy + 24 }, end: { x: gx + 18, y: gy + 24 }, thickness: 1.6, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: gx, y: gy + 10 }, end: { x: gx + 18, y: gy + 10 }, thickness: 1.6, color: rgb(0, 0, 0) });
    // Gate body (box + curved nose approximated cleanly with polygon/ellipse)
    page.drawRectangle({ x: gx + 18, y: gy + 4, width: 22, height: 26, borderColor: rgb(0, 0, 0), borderWidth: 1.6, color: rgb(0.95, 0.97, 1.0) });
    page.drawEllipse({ x: gx + 40, y: gy + 17, xScale: 10, yScale: 13, borderColor: rgb(0, 0, 0), borderWidth: 1.6, color: rgb(0.95, 0.97, 1.0) });
    // Inversion bubble
    page.drawCircle({ x: gx + 54, y: gy + 17, size: 3.5, borderColor: rgb(0, 0, 0), borderWidth: 1.6, color: rgb(1, 1, 1) });
    // Output wire Y
    page.drawLine({ start: { x: gx + 58, y: gy + 17 }, end: { x: gx + 76, y: gy + 17 }, thickness: 1.6, color: rgb(0, 0, 0) });
    page.drawText("A", { x: gx - 12, y: gy + 20, size: 10, font: fontBold });
    page.drawText("B", { x: gx - 12, y: gy + 6, size: 10, font: fontBold });
    page.drawText("Y", { x: gx + 80, y: gy + 13, size: 10, font: fontBold });

    page.drawText("Notice that the corner logo is similar in size (~54x36 pt) but repeats across pages,", {
      x: 64,
      y: 530,
      size: 11,
      font: fontRegular,
    });
    page.drawText("whereas the logic gate symbol (~76x30 pt) is unique content essential to Question 4.", {
      x: 64,
      y: 512,
      size: 11,
      font: fontRegular,
    });

    expectations.push({
      pageNumber: 8,
      scenario: "Small meaningful logic gate symbol + repeated decorative corner logo",
      expectedRouting: "native-plus-regions",
      expectedTextSubstrings: [
        "Section 6: Small Meaningful Visual Element",
        "Question 4: Identify the digital logic gate",
      ],
      expectedRegions: [
        {
          id: "syn-p8-small-logic-gate",
          kind: "vector-graphic",
          bbox: pdfRectToNormalized(gx - 12, gy + 4, 102, 26, 0, 0, W, H, 0),
          description: "Small unique NAND logic gate vector symbol with A/B/Y labels",
          mustDetect: true,
        },
      ],
      decorativeRegions: [
        {
          id: "syn-p8-deco-logo",
          kind: "decorative",
          bbox: logoNorm,
          description: "Repeated PF LAB corner logo",
          mustDetect: false,
        },
      ],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 9: Full-Page Image (full-page-vision)
  {
    const page = pdfDoc.addPage([W, H]);
    page.drawImage(scanImg, { x: 0, y: 0, width: W, height: H });
    expectations.push({
      pageNumber: 9,
      scenario: "Full-page scanned raster exam image with zero native text",
      expectedRouting: "full-page-vision",
      expectedTextSubstrings: [],
      expectedRegions: [
        {
          id: "syn-p9-full-page-scan",
          kind: "full-page",
          bbox: { x0: 0, y0: 0, x1: 1, y1: 1 },
          description: "Full-page raster image covering entire page",
          mustDetect: true,
        },
      ],
      decorativeRegions: [],
      rotation: 0,
      displayedWidthPt: W,
      displayedHeightPt: H,
    });
  }

  // PAGE 10: Rotated Page (90 degrees clockwise -> displayed 792 x 612 landscape)
  {
    const page = pdfDoc.addPage([W, H]);
    page.setRotation(degrees(90));
    // With Rotate=90 (clockwise), PDF +Y points rightward on displayed page, PDF +X points downward on displayed page!
    // To draw upright text on displayed page (reading left-to-right along PDF +Y), rotate text +90 degrees in PDF user space?
    // Let's verify: in PDF user space, rotating a vector (1,0) by +90 deg gives (0,1), which points along +Y = rightward on displayed page!
    // Wait: rotating (0,1) [up of glyph] by +90 deg gives (-1,0) = -X = upward on displayed page!
    // YES! So drawText(..., { rotate: degrees(90) }) renders upright left-to-right on a Rotate=90 page!
    page.drawText("Section 7: Rotated Page (Rotate = 90 deg)", {
      x: 90,
      y: 64,
      size: 16,
      font: fontBold,
      rotate: degrees(90),
    });
    page.drawText("This page has MediaBox 612x792 and /Rotate 90, displaying as 792x612 landscape.", {
      x: 122,
      y: 64,
      size: 11.5,
      font: fontRegular,
      rotate: degrees(90),
    });
    page.drawText("Bounding boxes must normalize in displayed landscape coordinates.", {
      x: 144,
      y: 64,
      size: 11.5,
      font: fontRegular,
      rotate: degrees(90),
    });

    // Draw bar chart rotated +90 deg so it stands upright in displayed right half:
    // Image bottom-left in PDF space at (x=490, y=420) with rotate=+90 deg, width=290 (goes along +Y: 420..710), height=195 (goes along -X: 490..295)
    // So in unrotated PDF user space its occupied rectangle is x in [295, 490], y in [420, 710].
    page.drawImage(barChartImg, {
      x: 490,
      y: 420,
      width: 290,
      height: 195,
      rotate: degrees(90),
    });

    expectations.push({
      pageNumber: 10,
      scenario: "Rotated page (/Rotate 90, displayed 792x612) with upright text and raster chart",
      expectedRouting: "native-plus-regions",
      expectedTextSubstrings: [
        "Section 7: Rotated Page",
        "792x612 landscape",
      ],
      expectedRegions: [
        {
          id: "syn-p10-rotated-chart",
          kind: "embedded-image",
          bbox: pdfRectToNormalized(295, 420, 195, 290, 0, 0, W, H, 90),
          description: "Bar chart on 90-degree rotated page in displayed top-left normalized coords",
          mustDetect: true,
        },
      ],
      decorativeRegions: [],
      rotation: 90,
      displayedWidthPt: H,
      displayedHeightPt: W,
    });
  }

  // PAGE 11: Cropped Page (/CropBox inset and offset inside /MediaBox)
  {
    const page = pdfDoc.addPage([W, H]);
    const cropX = 72;
    const cropY = 100;
    const cropW = 468;
    const cropH = 592;
    page.setCropBox(cropX, cropY, cropW, cropH);

    // Out-of-crop elements (outside CropBox, should NOT appear in displayed page!)
    page.drawText("HIDDEN PRINTER CROP HEADER OUTSIDE CROPBOX", { x: 80, y: 740, size: 12, font: fontBold, color: rgb(0.7, 0, 0) });
    page.drawRectangle({ x: 10, y: 10, width: 45, height: 45, color: rgb(0.9, 0.2, 0.2) });

    // Visible content inside CropBox [72..540, 100..692]
    page.drawText("Section 8: Cropped Page (/CropBox Inset)", { x: 100, y: 642, size: 15, font: fontBold });
    page.drawText("MediaBox is 612x792, but CropBox is [72, 100, 540, 692] (468x592).", {
      x: 100,
      y: 616,
      size: 11,
      font: fontRegular,
    });
    page.drawText("Normalized coordinates must use the displayed CropBox origin and size.", {
      x: 100,
      y: 598,
      size: 11,
      font: fontRegular,
    });

    // Vector bar chart strictly inside CropBox: x in [120..460], y in [260..500]
    const cx0 = 130;
    const cy0 = 260;
    const cw = 320;
    const ch = 220;
    page.drawRectangle({
      x: cx0,
      y: cy0,
      width: cw,
      height: ch,
      borderColor: rgb(0.2, 0.25, 0.35),
      borderWidth: 1.5,
      color: rgb(0.97, 0.98, 1.0),
    });
    // Axes
    page.drawLine({ start: { x: cx0 + 40, y: cy0 + 35 }, end: { x: cx0 + 40, y: cy0 + 195 }, thickness: 1.5, color: rgb(0.1, 0.1, 0.1) });
    page.drawLine({ start: { x: cx0 + 40, y: cy0 + 35 }, end: { x: cx0 + 295, y: cy0 + 35 }, thickness: 1.5, color: rgb(0.1, 0.1, 0.1) });
    const vBars = [
      { h: 80, c: rgb(0.2, 0.45, 0.85), lbl: "A" },
      { h: 135, c: rgb(0.15, 0.65, 0.45), lbl: "B" },
      { h: 105, c: rgb(0.85, 0.5, 0.15), lbl: "C" },
      { h: 150, c: rgb(0.55, 0.25, 0.75), lbl: "D" },
    ];
    vBars.forEach((b, i) => {
      const bx = cx0 + 65 + i * 56;
      page.drawRectangle({ x: bx, y: cy0 + 35, width: 34, height: b.h, color: b.c, borderColor: rgb(0.1, 0.1, 0.1), borderWidth: 1 });
      page.drawText(b.lbl, { x: bx + 12, y: cy0 + 18, size: 10, font: fontBold });
    });
    page.drawText("Figure 3: Vector chart inside inset CropBox.", { x: cx0, y: cy0 - 20, size: 10.5, font: fontBold });

    expectations.push({
      pageNumber: 11,
      scenario: "Cropped page (/CropBox [72,100,540,692]) with out-of-crop decoy and vector chart",
      expectedRouting: "native-plus-regions",
      expectedTextSubstrings: [
        "Section 8: Cropped Page",
        "468x592",
        "Figure 3: Vector chart inside inset CropBox.",
      ],
      expectedRegions: [
        {
          id: "syn-p11-cropped-chart",
          kind: "vector-graphic",
          bbox: pdfRectToNormalized(cx0, cy0 - 24, cw, ch + 24, cropX, cropY, cropW, cropH, 0),
          description: "Vector bar chart + Figure 3 caption normalized to displayed CropBox",
          mustDetect: true,
        },
      ],
      decorativeRegions: [],
      rotation: 0,
      displayedWidthPt: cropW,
      displayedHeightPt: cropH,
    });
  }

  const pdfBytes = await pdfDoc.save();
  fs.writeFileSync(OUTPUT_PDF, pdfBytes);

  const hash = crypto.createHash("sha256").update(pdfBytes).digest("hex");
  const groundTruth: SyntheticFixtureGroundTruth = {
    filename: path.basename(OUTPUT_PDF),
    fileHashSha256: hash,
    pageCount: expectations.length,
    pages: expectations,
  };
  fs.writeFileSync(OUTPUT_GT, JSON.stringify(groundTruth, null, 2));

  console.log(`Generated ${OUTPUT_PDF} (${pdfBytes.length} bytes, sha256=${hash})`);
  console.log(`Generated ${OUTPUT_GT} (${expectations.length} pages)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
