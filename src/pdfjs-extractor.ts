import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { createCanvas, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  IDENTITY_MATRIX,
  multiplyMatrix,
  normalizeRect,
  transformRect,
  type Matrix6,
} from "./geometry.js";
import {
  detectDocumentVisualRegions,
  type PageVisualInputs,
  type RawVectorPrimitive,
} from "./region-detector.js";
import type {
  CropArtifactRef,
  DocumentExtractionResult,
  EmbeddedImageCandidate,
  NativeTextBlock,
  NormalizedBBox,
  PageExtractionResult,
  ProposedVisualRegion,
  UnsupportedVisualOperatorRecord,
} from "./schema.js";

const PDFJS_ROOT = path.resolve("node_modules/pdfjs-dist");

export interface PdfJsExtractOptions {
  outputDir: string;
  renderDpi?: number;
  maxRenderPixels?: number;
  maxFileSizeBytes?: number;
  deadlineMs?: number;
  writeImages?: boolean;
  password?: string;
  abortSignal?: AbortSignal;
}

const DEFAULT_RENDER_DPI = 150;
const DEFAULT_MAX_RENDER_PIXELS = 16_000_000; // 4000 x 4000 cap
const DEFAULT_MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

const OPS = pdfjsLib.OPS;

// Undocumented internal pdfjs-dist 6.x DrawOPS encoding (verified in legacy/build/pdf.mjs)
const PAINT_OPS = new Set<number>([
  OPS.stroke,
  OPS.closeStroke,
  OPS.fill,
  OPS.eoFill,
  OPS.fillStroke,
  OPS.eoFillStroke,
  OPS.closeFillStroke,
  OPS.closeEOFillStroke,
  OPS.rawFillPath,
]);

const STROKE_OPS = new Set<number>([
  OPS.stroke,
  OPS.closeStroke,
  OPS.fillStroke,
  OPS.eoFillStroke,
  OPS.closeFillStroke,
  OPS.closeEOFillStroke,
]);

const FILL_OPS = new Set<number>([
  OPS.fill,
  OPS.eoFill,
  OPS.fillStroke,
  OPS.eoFillStroke,
  OPS.closeFillStroke,
  OPS.closeEOFillStroke,
  OPS.rawFillPath,
]);

// Visual operators not geometrically localized by the lightweight CTM/path inspector.
// Encountering them triggers an explicit limitation and safe full-page fallback.
const UNSUPPORTED_VISUAL_OPS = new Map<number, string>([
  [OPS.shadingFill, "shadingFill"],
  [OPS.paintXObject, "paintXObject"],
  [OPS.paintImageXObjectRepeat, "paintImageXObjectRepeat"],
  [OPS.paintImageMaskXObjectRepeat, "paintImageMaskXObjectRepeat"],
  [OPS.paintImageMaskXObjectGroup, "paintImageMaskXObjectGroup"],
  [OPS.paintInlineImageXObjectGroup, "paintInlineImageXObjectGroup"],
  [OPS.paintSolidColorImageMask, "paintSolidColorImageMask"],
]);

function computeRegionVisualHash(refCanvas: Canvas, bbox: NormalizedBBox): string {
  const w = refCanvas.width;
  const h = refCanvas.height;
  const sx = Math.max(0, Math.floor(bbox.x0 * w));
  const sy = Math.max(0, Math.floor(bbox.y0 * h));
  const sw = Math.max(1, Math.min(w - sx, Math.ceil((bbox.x1 - bbox.x0) * w)));
  const sh = Math.max(1, Math.min(h - sy, Math.ceil((bbox.y1 - bbox.y0) * h)));
  const thumb = createCanvas(16, 16);
  const tctx = thumb.getContext("2d");
  tctx.fillStyle = "#ffffff";
  tctx.fillRect(0, 0, 16, 16);
  tctx.drawImage(refCanvas, sx, sy, sw, sh, 0, 0, 16, 16);
  const rgba = tctx.getImageData(0, 0, 16, 16).data;
  // Quantize RGB to 4-bit buckets (16 levels) to tolerate sub-pixel rendering jitter across pages
  const q = Buffer.alloc(16 * 16 * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    q[j] = (rgba[i]! >> 4) & 0x0f;
    q[j + 1] = (rgba[i + 1]! >> 4) & 0x0f;
    q[j + 2] = (rgba[i + 2]! >> 4) & 0x0f;
  }
  return crypto.createHash("sha256").update(q).digest("hex").slice(0, 16);
}

function resizeCanvasPng(src: Canvas, targetW: number, targetH: number): Buffer {
  const tw = Math.max(1, Math.round(targetW));
  const th = Math.max(1, Math.round(targetH));
  if (tw >= src.width && th >= src.height) {
    return src.toBuffer("image/png");
  }
  const dst = createCanvas(tw, th);
  const ctx = dst.getContext("2d");
  ctx.drawImage(src, 0, 0, src.width, src.height, 0, 0, tw, th);
  return dst.toBuffer("image/png");
}

function slugify(filename: string): string {
  return path
    .basename(filename, path.extname(filename))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getEffectiveRenderScale(
  widthPt: number,
  heightPt: number,
  requestedDpi: number,
  maxRenderPixels: number
): { scale: number; effectiveDpi: number; clamped: boolean } {
  const requestedScale = requestedDpi / 72;
  const reqW = Math.max(1, Math.ceil(widthPt * requestedScale));
  const reqH = Math.max(1, Math.ceil(heightPt * requestedScale));
  if (reqW * reqH <= maxRenderPixels) {
    return { scale: requestedScale, effectiveDpi: requestedDpi, clamped: false };
  }
  const factor = Math.sqrt(maxRenderPixels / (reqW * reqH));
  const clampedScale = Math.max(0.1, requestedScale * factor);
  return {
    scale: clampedScale,
    effectiveDpi: Math.round(clampedScale * 72),
    clamped: true,
  };
}

function isNearWhiteRgb(rgb: [number, number, number]): boolean {
  return rgb[0] >= 0.96 && rgb[1] >= 0.96 && rgb[2] >= 0.96;
}

function extractTextBlocks(
  textContent: Awaited<ReturnType<pdfjsLib.PDFPageProxy["getTextContent"]>>,
  viewportTransform: Matrix6,
  dispW: number,
  dispH: number,
  pageNum: number
): { fullText: string; blocks: NativeTextBlock[] } {
  interface RawSpan {
    str: string;
    bbox: NormalizedBBox;
    rawBbox: [number, number, number, number];
    fontSizePt: number;
    fontName: string;
    hasEOL: boolean;
  }

  const spans: RawSpan[] = [];

  for (const item of textContent.items) {
    if (!("str" in item)) continue;
    const str = item.str;
    if (!str || str.trim().length === 0) continue;

    const tr = item.transform as number[];
    const a = tr[0] ?? 1;
    const b = tr[1] ?? 0;
    const c = tr[2] ?? 0;
    const d = tr[3] ?? 1;
    const e = tr[4] ?? 0;
    const f = tr[5] ?? 0;

    const baselineLen = Math.hypot(a, b) || 1;
    const ux = a / baselineLen;
    const uy = b / baselineLen;

    const upLen = Math.hypot(c, d);
    const vx = upLen > 1e-6 ? c / upLen : -uy;
    const vy = upLen > 1e-6 ? d / upLen : ux;

    const fontSizePt = item.height > 0 ? item.height : upLen || baselineLen;
    const w = item.width > 0 ? item.width : Math.max(fontSizePt * 0.5 * str.length, 1);

    // Build 4 corners in PDF user space accounting for descender (-0.2*h) & ascender (+0.85*h)
    const desc = 0.2 * fontSizePt;
    const asc = 0.85 * fontSizePt;
    const corners: Array<[number, number]> = [
      [e - desc * vx, f - desc * vy],
      [e + w * ux - desc * vx, f + w * uy - desc * vy],
      [e + w * ux + asc * vx, f + w * uy + asc * vy],
      [e + asc * vx, f + asc * vy],
    ];

    const rawXs = corners.map((p) => p[0]);
    const rawYs = corners.map((p) => p[1]);
    const rawMinX = Math.min(...rawXs);
    const rawMinY = Math.min(...rawYs);
    const rawMaxX = Math.max(...rawXs);
    const rawMaxY = Math.max(...rawYs);

    const dispCorners = corners.map(([px, py]) => [
      viewportTransform[0] * px + viewportTransform[2] * py + viewportTransform[4],
      viewportTransform[1] * px + viewportTransform[3] * py + viewportTransform[5],
    ]);
    const dx0 = Math.min(...dispCorners.map((p) => p[0]!));
    const dy0 = Math.min(...dispCorners.map((p) => p[1]!));
    const dx1 = Math.max(...dispCorners.map((p) => p[0]!));
    const dy1 = Math.max(...dispCorners.map((p) => p[1]!));

    const norm = normalizeRect(dx0, dy0, dx1, dy1, dispW, dispH);
    if (!norm) continue; // Strictly outside CropBox!

    spans.push({
      str,
      bbox: norm,
      rawBbox: [rawMinX, rawMinY, rawMaxX, rawMaxY],
      fontSizePt: Number(fontSizePt.toFixed(2)),
      fontName: item.fontName ?? "",
      hasEOL: Boolean(item.hasEOL),
    });
  }

  // Group spans on the same horizontal line into clean line-level NativeTextBlocks
  const blocks: NativeTextBlock[] = [];
  let cur: {
    texts: string[];
    bbox: NormalizedBBox;
    rawBbox: [number, number, number, number];
    fontSizePt: number;
    fontName: string;
  } | null = null;

  const flush = () => {
    if (!cur) return;
    const text = cur.texts.join(" ").replace(/\s+/g, " ").trim();
    if (text.length > 0) {
      blocks.push({
        id: `p${pageNum}-txt-${blocks.length + 1}`,
        text,
        bbox: cur.bbox,
        rawBbox: {
          x0: Number(cur.rawBbox[0].toFixed(2)),
          y0: Number(cur.rawBbox[1].toFixed(2)),
          x1: Number(cur.rawBbox[2].toFixed(2)),
          y1: Number(cur.rawBbox[3].toFixed(2)),
          space: "pdf-user-space-pt",
        },
        fontSizePt: cur.fontSizePt,
        fontName: cur.fontName,
        lineCount: 1,
      });
    }
    cur = null;
  };

  for (const s of spans) {
    if (!cur) {
      cur = {
        texts: [s.str],
        bbox: { ...s.bbox },
        rawBbox: [...s.rawBbox],
        fontSizePt: s.fontSizePt,
        fontName: s.fontName,
      };
    } else {
      const curMidY = (cur.bbox.y0 + cur.bbox.y1) / 2;
      const sMidY = (s.bbox.y0 + s.bbox.y1) / 2;
      const lineTol = Math.max(cur.bbox.y1 - cur.bbox.y0, s.bbox.y1 - s.bbox.y0, 0.012) * 0.6;
      const hGap = s.bbox.x0 - cur.bbox.x1;
      const sameLine = Math.abs(curMidY - sMidY) <= lineTol && hGap >= -0.01 && hGap <= 0.025;
      if (sameLine) {
        cur.texts.push(s.str);
        cur.bbox = {
          x0: Math.min(cur.bbox.x0, s.bbox.x0),
          y0: Math.min(cur.bbox.y0, s.bbox.y0),
          x1: Math.max(cur.bbox.x1, s.bbox.x1),
          y1: Math.max(cur.bbox.y1, s.bbox.y1),
        };
        cur.rawBbox = [
          Math.min(cur.rawBbox[0], s.rawBbox[0]),
          Math.min(cur.rawBbox[1], s.rawBbox[1]),
          Math.max(cur.rawBbox[2], s.rawBbox[2]),
          Math.max(cur.rawBbox[3], s.rawBbox[3]),
        ];
      } else {
        flush();
        cur = {
          texts: [s.str],
          bbox: { ...s.bbox },
          rawBbox: [...s.rawBbox],
          fontSizePt: s.fontSizePt,
          fontName: s.fontName,
        };
      }
    }
    if (s.hasEOL) {
      flush();
    }
  }
  flush();

  const fullText = blocks.map((b) => b.text).join("\n");
  return { fullText, blocks };
}

interface GraphicsState {
  ctm: Matrix6;
  fillRgb: [number, number, number];
  strokeRgb: [number, number, number];
  fillAlpha: number;
  strokeAlpha: number;
}

function inspectOperatorList(
  opList: Awaited<ReturnType<pdfjsLib.PDFPageProxy["getOperatorList"]>>,
  page: pdfjsLib.PDFPageProxy,
  refCanvas: Canvas,
  viewportTransform: Matrix6,
  dispW: number,
  dispH: number,
  renderDpi: number,
  pageNum: number
): {
  embeddedImages: EmbeddedImageCandidate[];
  vectorPrimitives: RawVectorPrimitive[];
  unsupportedVisualOperators: UnsupportedVisualOperatorRecord[];
  warnings: string[];
} {
  const embeddedImages: EmbeddedImageCandidate[] = [];
  const vectorPrimitives: RawVectorPrimitive[] = [];
  const unsupportedCounts = new Map<number, { name: string; count: number }>();
  const warnings: string[] = [];

  const recordUnsupported = (opCode: number, opName: string) => {
    const existing = unsupportedCounts.get(opCode);
    if (existing) existing.count++;
    else unsupportedCounts.set(opCode, { name: opName, count: 1 });
  };

  const stack: GraphicsState[] = [];
  let state: GraphicsState = {
    ctm: [...IDENTITY_MATRIX] as Matrix6,
    fillRgb: [0, 0, 0],
    strokeRgb: [0, 0, 0],
    fillAlpha: 1,
    strokeAlpha: 1,
  };

  const pushState = () => {
    stack.push({
      ctm: [...state.ctm] as Matrix6,
      fillRgb: [...state.fillRgb] as [number, number, number],
      strokeRgb: [...state.strokeRgb] as [number, number, number],
      fillAlpha: state.fillAlpha,
      strokeAlpha: state.strokeAlpha,
    });
  };

  const popState = () => {
    const prev = stack.pop();
    if (prev) state = prev;
  };

  const parseHexOrRgb = (args: unknown[]): [number, number, number] | null => {
    if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("#") && args[0].length === 7) {
      const hex = args[0];
      return [
        parseInt(hex.slice(1, 3), 16) / 255,
        parseInt(hex.slice(3, 5), 16) / 255,
        parseInt(hex.slice(5, 7), 16) / 255,
      ];
    }
    if (args.length >= 3 && typeof args[0] === "number" && typeof args[1] === "number" && typeof args[2] === "number") {
      const scale = args[0] > 1 || args[1] > 1 || args[2] > 1 ? 255 : 1;
      return [args[0] / scale, args[1] / scale, args[2] / scale];
    }
    if (args.length === 1 && typeof args[0] === "number") {
      const g = args[0] > 1 ? args[0] / 255 : args[0];
      return [g, g, g];
    }
    return null;
  };

  let imgIdx = 0;

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i]!;
    const args = (opList.argsArray[i] ?? []) as unknown[];

    switch (fn) {
      case OPS.save:
        pushState();
        break;
      case OPS.restore:
        popState();
        break;
      case OPS.transform: {
        if (args.length >= 6) {
          const m: Matrix6 = [
            Number(args[0]),
            Number(args[1]),
            Number(args[2]),
            Number(args[3]),
            Number(args[4]),
            Number(args[5]),
          ];
          state.ctm = multiplyMatrix(state.ctm, m);
        }
        break;
      }
      case OPS.paintFormXObjectBegin: {
        pushState();
        const matrix = args[0] as number[] | null | undefined;
        if (Array.isArray(matrix) && matrix.length === 6) {
          state.ctm = multiplyMatrix(state.ctm, matrix as Matrix6);
        }
        break;
      }
      case OPS.paintFormXObjectEnd:
        popState();
        break;
      case OPS.setFillRGBColor:
      case OPS.setFillGray: {
        const rgbVal = parseHexOrRgb(args);
        if (rgbVal) state.fillRgb = rgbVal;
        break;
      }
      case OPS.setStrokeRGBColor:
      case OPS.setStrokeGray: {
        const rgbVal = parseHexOrRgb(args);
        if (rgbVal) state.strokeRgb = rgbVal;
        break;
      }
      case OPS.setFillTransparent:
        state.fillAlpha = 0;
        break;
      case OPS.setStrokeTransparent:
        state.strokeAlpha = 0;
        break;
      case OPS.setGState: {
        const entries = Array.isArray(args[0]) ? (args[0] as Array<[string, unknown]>) : [];
        for (const entry of entries) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const [key, val] = entry;
          if (key === "ca" && typeof val === "number") {
            state.fillAlpha = val;
          } else if (key === "CA" && typeof val === "number") {
            state.strokeAlpha = val;
          }
        }
        break;
      }
      case OPS.paintImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintInlineImageXObject: {
        const objId = typeof args[0] === "string" ? args[0] : undefined;
        const inlineData = typeof args[0] === "object" && args[0] !== null ? (args[0] as { width?: number; height?: number }) : undefined;

        let pixelWidth: number | undefined = inlineData?.width;
        let pixelHeight: number | undefined = inlineData?.height;
        if (objId) {
          try {
            const obj = page.objs.has(objId)
              ? (page.objs.get(objId) as { width?: number; height?: number } | undefined)
              : page.commonObjs.has(objId)
                ? (page.commonObjs.get(objId) as { width?: number; height?: number } | undefined)
                : undefined;
            if (obj) {
              pixelWidth = obj.width;
              pixelHeight = obj.height;
            }
          } catch {
            // Object might not be resolved yet prior to render; still recover bbox via CTM
          }
        }

        const totalMatrix = multiplyMatrix(viewportTransform, state.ctm);
        const [dx0, dy0, dx1, dy1] = transformRect(totalMatrix, 0, 0, 1, 1);
        const [rx0, ry0, rx1, ry1] = transformRect(state.ctm, 0, 0, 1, 1);
        const norm = normalizeRect(dx0, dy0, dx1, dy1, dispW, dispH);
        if (norm) {
          imgIdx++;
          const placedWidthIn = ((norm.x1 - norm.x0) * dispW) / 72;
          const placedHeightIn = ((norm.y1 - norm.y0) * dispH) / 72;
          const nativeDpiX =
            pixelWidth && placedWidthIn > 0.01 ? Number((pixelWidth / placedWidthIn).toFixed(1)) : undefined;
          const nativeDpiY =
            pixelHeight && placedHeightIn > 0.01 ? Number((pixelHeight / placedHeightIn).toFixed(1)) : undefined;
          const effectiveNativeDpi =
            nativeDpiX !== undefined && nativeDpiY !== undefined
              ? Number(Math.min(nativeDpiX, nativeDpiY).toFixed(1))
              : undefined;
          const lowResolutionWarning =
            effectiveNativeDpi !== undefined && effectiveNativeDpi < Math.min(130, renderDpi)
              ? `Native embedded raster resolution (~${effectiveNativeDpi} DPI, ${pixelWidth}x${pixelHeight} px) is below target render DPI (${renderDpi}); upscaling does not restore optical detail.`
              : undefined;

          // Compute content hash for decorative deduplication (position + visual content)
          const contentHash = computeRegionVisualHash(refCanvas, norm);

          embeddedImages.push({
            id: `p${pageNum}-img-${imgIdx}`,
            bbox: norm,
            rawBbox: {
              x0: Number(rx0.toFixed(2)),
              y0: Number(ry0.toFixed(2)),
              x1: Number(rx1.toFixed(2)),
              y1: Number(ry1.toFixed(2)),
              space: "pdf-user-space-pt",
            },
            pixelWidth,
            pixelHeight,
            nativeDpiX,
            nativeDpiY,
            effectiveNativeDpi,
            lowResolutionWarning,
            contentHash,
            objectKey: objId,
            isFullPageCandidate: false,
            isDecorativeCandidate: false,
          });
        }
        break;
      }
      case OPS.constructPath: {
        // pdfjs-dist 6.x layout: args = [paintOp, [Float32Array], [minX, minY, maxX, maxY]]
        if (args.length < 3 || typeof args[0] !== "number") {
          recordUnsupported(fn, "constructPath(unexpected-arg-shape)");
          warnings.push("Unexpected OPS.constructPath argument layout; pdfjs-dist internal format may have changed.");
          break;
        }
        const paintOp = args[0];
        if (!PAINT_OPS.has(paintOp)) {
          // Clipping-only or endPath — not a painted graphic
          break;
        }
        const pathBufWrapper = Array.isArray(args[1]) ? args[1] : null;
        const pathData = pathBufWrapper && pathBufWrapper[0] ? (pathBufWrapper[0] as Float32Array | number[]) : null;
        const minMax = args[2] as number[] | null | undefined;
        if (!minMax || minMax.length < 4) break;

        const hasStroke = STROKE_OPS.has(paintOp) && state.strokeAlpha > 0;
        const hasFill = FILL_OPS.has(paintOp) && state.fillAlpha > 0;
        if (!hasStroke && !hasFill) break;

        let hasCurves = false;
        let segmentCount = 0;
        if (pathData && pathData.length > 0) {
          for (let k = 0; k < pathData.length; ) {
            const cmd = pathData[k++];
            if (cmd === 0 || cmd === 1) {
              k += 2;
              segmentCount++;
            } else if (cmd === 2) {
              k += 6;
              hasCurves = true;
              segmentCount++;
            } else if (cmd === 3) {
              k += 4;
              hasCurves = true;
              segmentCount++;
            } else if (cmd === 4) {
              // closePath
            } else {
              break;
            }
          }
        }

        const totalMatrix = multiplyMatrix(viewportTransform, state.ctm);
        const [dx0, dy0, dx1, dy1] = transformRect(
          totalMatrix,
          minMax[0]!,
          minMax[1]!,
          minMax[2]!,
          minMax[3]!
        );
        const norm = normalizeRect(dx0, dy0, dx1, dy1, dispW, dispH);
        if (!norm) break;

        const isWhiteFillOnly = hasFill && !hasStroke && isNearWhiteRgb(state.fillRgb);
        vectorPrimitives.push({
          bbox: norm,
          hasStroke,
          hasFill,
          hasCurves,
          isWhiteOrNearWhiteFillOnly: isWhiteFillOnly,
          segmentCount: Math.max(1, segmentCount),
        });
        break;
      }
      default: {
        const unsupName = UNSUPPORTED_VISUAL_OPS.get(fn);
        if (unsupName) {
          recordUnsupported(fn, unsupName);
        }
        break;
      }
    }
  }

  const unsupportedVisualOperators: UnsupportedVisualOperatorRecord[] = [...unsupportedCounts.entries()].map(
    ([opCode, info]) => ({
      opCode,
      opName: info.name,
      count: info.count,
    })
  );

  return { embeddedImages, vectorPrimitives, unsupportedVisualOperators, warnings };
}

function computeNonWhitePixelFraction(canvas: Canvas): number {
  const w = canvas.width;
  const h = canvas.height;
  if (w === 0 || h === 0) return 0;
  const ctx = canvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, w, h).data;
  // Subsample stride for speed while still checking every 4th pixel
  let sampled = 0;
  let nonWhite = 0;
  for (let i = 0; i < imgData.length; i += 16) {
    const r = imgData[i]!;
    const g = imgData[i + 1]!;
    const b = imgData[i + 2]!;
    sampled++;
    if (r < 245 || g < 245 || b < 245) {
      nonWhite++;
    }
  }
  return sampled > 0 ? nonWhite / sampled : 0;
}

function drawAnnotatedOverlay(
  refCanvas: Canvas,
  pageResult: PageExtractionResult
): Buffer {
  const w = refCanvas.width;
  const h = refCanvas.height;
  const bannerH = 34;
  const out = createCanvas(w, h + bannerH);
  const ctx: SKRSContext2D = out.getContext("2d");

  // Top status banner
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, w, bannerH);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 15px sans-serif";
  const activeCount = pageResult.proposedVisualRegions.filter((r) => r.includedForVision).length;
  const decoCount = pageResult.proposedVisualRegions.filter((r) => r.isDecorative).length;
  ctx.fillText(
    `PDF.js | Page ${pageResult.pageNumber} | Route: ${pageResult.pageRouting} | Regions: ${activeCount} | Deco: ${decoCount} | Text: ${pageResult.nativeTextCharCount} ch`,
    12,
    22
  );

  // Draw unmodified page below banner
  ctx.drawImage(refCanvas, 0, bannerH);

  // 1. Native text blocks (subtle blue outline)
  ctx.save();
  ctx.strokeStyle = "rgba(37, 99, 235, 0.55)";
  ctx.lineWidth = 1.2;
  for (const tb of pageResult.nativeTextBlocks) {
    const x = tb.bbox.x0 * w;
    const y = bannerH + tb.bbox.y0 * h;
    const bw = Math.max(1, (tb.bbox.x1 - tb.bbox.x0) * w);
    const bh = Math.max(1, (tb.bbox.y1 - tb.bbox.y0) * h);
    ctx.strokeRect(x, y, bw, bh);
  }
  ctx.restore();

  // 2. Proposed visual regions color-coded by category
  const drawRegion = (r: ProposedVisualRegion) => {
    const x = r.bbox.x0 * w;
    const y = bannerH + r.bbox.y0 * h;
    const bw = Math.max(2, (r.bbox.x1 - r.bbox.x0) * w);
    const bh = Math.max(2, (r.bbox.y1 - r.bbox.y0) * h);

    let stroke = "#dc2626";
    let fill = "rgba(220, 38, 38, 0.10)";
    let dashed = false;
    let tag: string = r.kind;

    if (r.kind === "table") {
      stroke = "#16a34a";
      fill = "rgba(22, 163, 74, 0.12)";
    } else if (r.kind === "decorative" || r.isDecorative) {
      stroke = "#9333ea";
      fill = "rgba(147, 51, 234, 0.10)";
      dashed = true;
      tag = "DECO";
    } else if (r.kind === "uncertain") {
      stroke = "#d97706";
      fill = "rgba(217, 119, 6, 0.12)";
      dashed = true;
      tag = "UNCERTAIN";
    } else if (r.kind === "full-page") {
      stroke = "#ea580c";
      fill = "rgba(234, 88, 12, 0.06)";
    }

    ctx.save();
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, bw, bh);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2.5;
    if (dashed) ctx.setLineDash([7, 4]);
    ctx.strokeRect(x, y, bw, bh);
    ctx.setLineDash([]);

    const shortId = r.id.match(/p\d+-r\d+/)?.[0] ?? r.id;
    const label = `${shortId} [${tag}]`;
    ctx.font = "bold 12px sans-serif";
    const textW = ctx.measureText(label).width + 8;
    const lblY = Math.max(bannerH + 2, y - 16);
    ctx.fillStyle = stroke;
    ctx.fillRect(x, lblY, textW, 16);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(label, x + 4, lblY + 12);
    ctx.restore();
  };

  for (const r of pageResult.proposedVisualRegions) {
    drawRegion(r);
  }

  return out.toBuffer("image/png");
}

function cropRegionPng(refCanvas: Canvas, bbox: NormalizedBBox): { buffer: Buffer; width: number; height: number } {
  const w = refCanvas.width;
  const h = refCanvas.height;
  const sx = Math.max(0, Math.floor(bbox.x0 * w));
  const sy = Math.max(0, Math.floor(bbox.y0 * h));
  const ex = Math.min(w, Math.ceil(bbox.x1 * w));
  const ey = Math.min(h, Math.ceil(bbox.y1 * h));
  const cw = Math.max(1, ex - sx);
  const ch = Math.max(1, ey - sy);
  const crop = createCanvas(cw, ch);
  const ctx = crop.getContext("2d");
  ctx.drawImage(refCanvas, sx, sy, cw, ch, 0, 0, cw, ch);
  return { buffer: crop.toBuffer("image/png"), width: cw, height: ch };
}

export async function extractWithPdfJs(
  filePath: string,
  options: PdfJsExtractOptions
): Promise<DocumentExtractionResult> {
  const startTotal = performance.now();
  const renderDpi = options.renderDpi ?? DEFAULT_RENDER_DPI;
  const maxRenderPixels = options.maxRenderPixels ?? DEFAULT_MAX_RENDER_PIXELS;
  const maxFileSizeBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;
  const writeImages = options.writeImages ?? true;

  if (!fs.existsSync(filePath)) {
    throw new Error(`Input PDF not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    throw new Error(`Input PDF is empty (0 bytes): ${filePath}`);
  }
  if (stat.size > maxFileSizeBytes) {
    throw new Error(
      `Input PDF exceeds maxFileSizeBytes (${stat.size} > ${maxFileSizeBytes}): ${filePath}`
    );
  }

  const rawBuf = fs.readFileSync(filePath);
  const fileHashSha256 = crypto.createHash("sha256").update(rawBuf).digest("hex");
  const filename = path.basename(filePath);
  const docSlug = slugify(filename);
  const docOutDir = path.join(options.outputDir, docSlug);

  if (writeImages) {
    fs.mkdirSync(path.join(docOutDir, "pages"), { recursive: true });
    fs.mkdirSync(path.join(docOutDir, "annotated"), { recursive: true });
    fs.mkdirSync(path.join(docOutDir, "crops"), { recursive: true });
    fs.mkdirSync(path.join(docOutDir, "fullpage"), { recursive: true });
  }

  const deadlineAt = options.deadlineMs ? startTotal + options.deadlineMs : null;
  const checkDeadline = (stage: string) => {
    if (options.abortSignal?.aborted) {
      throw new Error(`PDF extraction cancelled via AbortSignal during ${stage}`);
    }
    if (deadlineAt !== null && performance.now() > deadlineAt) {
      throw new Error(`Extraction deadline (${options.deadlineMs}ms) exceeded during ${stage}`);
    }
  };

  const docWarnings: string[] = [];
  const dataUint8 = new Uint8Array(rawBuf);

  const loadingTask = pdfjsLib.getDocument({
    data: dataUint8,
    password: options.password,
    verbosity: pdfjsLib.VerbosityLevel.ERRORS,
    cMapUrl: pathToFileURL(path.join(PDFJS_ROOT, "cmaps")).href + "/",
    cMapPacked: true,
    standardFontDataUrl: pathToFileURL(path.join(PDFJS_ROOT, "standard_fonts")).href + "/",
    iccUrl: pathToFileURL(path.join(PDFJS_ROOT, "iccs")).href + "/",
    wasmUrl: pathToFileURL(path.join(PDFJS_ROOT, "wasm")).href + "/",
    useWorkerFetch: false,
    useSystemFonts: false,
    enableXfa: false,
    maxImageSize: maxRenderPixels,
  });

  let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
  const onAbort = () => {
    void loadingTask.destroy().catch(() => {});
  };
  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      onAbort();
    } else {
      options.abortSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    checkDeadline("document-open");
    pdfDoc = await loadingTask.promise;
    const numPages = pdfDoc.numPages;

    interface StagedPage {
      pageNumber: number;
      dimensions: PageExtractionResult["dimensions"];
      rotation: number;
      extractDurationMs: number;
      visualInput: PageVisualInputs;
      refCanvas: Canvas;
      effectiveDpi: number;
      pageWarnings: string[];
    }

    const stagedPages: StagedPage[] = [];

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      checkDeadline(`page-${pageNum}-start`);
      const pStart = performance.now();
      const page = await pdfDoc.getPage(pageNum);
      const pageWarnings: string[] = [];

      try {
        const viewport1x = page.getViewport({ scale: 1 });
        const dispW = viewport1x.width;
        const dispH = viewport1x.height;
        const viewBox = page.view as [number, number, number, number];
        const rotation = page.rotate;

        // 1. Native text extraction
        const textContent = await page.getTextContent({ includeMarkedContent: false });
        const { fullText, blocks } = extractTextBlocks(
          textContent,
          viewport1x.transform as Matrix6,
          dispW,
          dispH,
          pageNum
        );

        // 2. Render reference page at bounded DPI (also resolves image XObjects in page.objs!)
        const { scale, effectiveDpi, clamped } = getEffectiveRenderScale(
          dispW,
          dispH,
          renderDpi,
          maxRenderPixels
        );
        if (clamped) {
          pageWarnings.push(
            `Render DPI clamped from ${renderDpi} to ${effectiveDpi} to respect maxRenderPixels=${maxRenderPixels}`
          );
        }
        const renderViewport = page.getViewport({ scale });
        const canvasW = Math.max(1, Math.ceil(renderViewport.width));
        const canvasH = Math.max(1, Math.ceil(renderViewport.height));
        const refCanvas = createCanvas(canvasW, canvasH);
        const refCtx = refCanvas.getContext("2d");
        // White paper background so transparent PDFs don't render black
        refCtx.fillStyle = "#ffffff";
        refCtx.fillRect(0, 0, canvasW, canvasH);

        await page.render({
          canvasContext: refCtx as never,
          viewport: renderViewport,
          canvas: refCanvas as never,
        }).promise;

        checkDeadline(`page-${pageNum}-post-render`);

        // 3. Operator list inspection for embedded images & vector drawing primitives
        const opList = await page.getOperatorList();
        const { embeddedImages, vectorPrimitives, unsupportedVisualOperators, warnings } = inspectOperatorList(
          opList,
          page,
          refCanvas,
          viewport1x.transform as Matrix6,
          dispW,
          dispH,
          effectiveDpi,
          pageNum
        );
        pageWarnings.push(...warnings);

        const nonWhitePixelFraction = computeNonWhitePixelFraction(refCanvas);

        stagedPages.push({
          pageNumber: pageNum,
          dimensions: {
            displayedWidthPt: Number(dispW.toFixed(2)),
            displayedHeightPt: Number(dispH.toFixed(2)),
            mediaBox: [viewBox[0], viewBox[1], viewBox[2], viewBox[3]],
            cropBox: [viewBox[0], viewBox[1], viewBox[2], viewBox[3]],
            coordinateSystem: "normalized-top-left-displayed",
            nativeCoordinateSystem: "pdf-user-space-bottom-left-pt",
          },
          rotation,
          extractDurationMs: performance.now() - pStart,
          visualInput: {
            pageNumber: pageNum,
            extractedNativeText: fullText,
            nativeTextBlocks: blocks,
            embeddedImages,
            vectorPrimitives,
            unsupportedVisualOperators,
            nonWhitePixelFraction,
          },
          refCanvas,
          effectiveDpi,
          pageWarnings,
        });
      } finally {
        page.cleanup();
      }
    }

    // Cross-page visual region detection & routing
    const detectionStart = performance.now();
    const detections = detectDocumentVisualRegions(
      docSlug,
      stagedPages.map((sp) => sp.visualInput)
    );
    const detectionPerPageMs = (performance.now() - detectionStart) / Math.max(1, stagedPages.length);

    const pageResults: PageExtractionResult[] = [];

    for (let i = 0; i < stagedPages.length; i++) {
      checkDeadline(`page-${i + 1}-artifacts`);
      const sp = stagedPages[i]!;
      const det = detections[i]!;
      const artStart = performance.now();

      const pageTag = `page-${String(sp.pageNumber).padStart(2, "0")}`;
      const artifacts: PageExtractionResult["artifacts"] = {
        referenceImageWidth: sp.refCanvas.width,
        referenceImageHeight: sp.refCanvas.height,
      };

      const pageResult: PageExtractionResult = {
        pageNumber: sp.pageNumber,
        dimensions: sp.dimensions,
        rotation: sp.rotation,
        processingDurationMs: 0,
        extractedNativeText: sp.visualInput.extractedNativeText,
        nativeTextCharCount: sp.visualInput.extractedNativeText.length,
        nativeTextBlocks: sp.visualInput.nativeTextBlocks,
        embeddedImageCandidates: det.embeddedImageCandidates,
        vectorDrawingCandidates: det.vectorDrawingCandidates,
        tableCandidates: det.tableCandidates,
        proposedVisualRegions: det.proposedVisualRegions,
        unsupportedVisualOperators:
          (sp.visualInput.unsupportedVisualOperators?.length ?? 0) > 0
            ? sp.visualInput.unsupportedVisualOperators
            : undefined,
        pageRouting: det.pageRouting,
        routingReasons: det.routingReasons,
        limitations: [
          ...det.limitations,
          ...sp.pageWarnings,
          "Vector geometry extracted via pdfjs-dist 6.x internal OPS.constructPath argument layout (undocumented, version-coupled).",
        ],
        artifacts,
      };

      if (writeImages) {
        // Save reference page image
        const refRel = path.join(docSlug, "pages", `${pageTag}.png`).replace(/\\/g, "/");
        fs.writeFileSync(path.join(options.outputDir, refRel), sp.refCanvas.toBuffer("image/png"));
        artifacts.referenceImagePath = refRel;

        // Save annotated overlay
        const annRel = path.join(docSlug, "annotated", `${pageTag}-annotated.png`).replace(/\\/g, "/");
        fs.writeFileSync(
          path.join(options.outputDir, annRel),
          drawAnnotatedOverlay(sp.refCanvas, pageResult)
        );
        artifacts.annotatedImagePath = annRel;

        // Save full-page fallback if recommended (avoid upscaling single full-page low-DPI scans above native pixels)
        if (det.pageRouting === "full-page-vision" || det.pageRouting === "native-plus-full-page") {
          const fpRel = path.join(docSlug, "fullpage", `${pageTag}-fullpage.png`).replace(/\\/g, "/");
          const singleFullScan =
            det.pageRouting === "full-page-vision" &&
            det.embeddedImageCandidates.length === 1 &&
            det.embeddedImageCandidates[0]!.isFullPageCandidate &&
            det.embeddedImageCandidates[0]!.pixelWidth &&
            det.embeddedImageCandidates[0]!.pixelHeight
              ? det.embeddedImageCandidates[0]!
              : null;

          if (
            singleFullScan &&
            singleFullScan.pixelWidth! < sp.refCanvas.width &&
            singleFullScan.pixelHeight! < sp.refCanvas.height
          ) {
            const nativeBuf = resizeCanvasPng(
              sp.refCanvas,
              singleFullScan.pixelWidth!,
              singleFullScan.pixelHeight!
            );
            fs.writeFileSync(path.join(options.outputDir, fpRel), nativeBuf);
            artifacts.fullPageFallbackWidth = singleFullScan.pixelWidth!;
            artifacts.fullPageFallbackHeight = singleFullScan.pixelHeight!;
            artifacts.fullPageFallbackDpi = singleFullScan.effectiveNativeDpi;
            artifacts.fullPageNativeSourceDpi = singleFullScan.effectiveNativeDpi;
          } else {
            fs.writeFileSync(path.join(options.outputDir, fpRel), sp.refCanvas.toBuffer("image/png"));
            artifacts.fullPageFallbackWidth = sp.refCanvas.width;
            artifacts.fullPageFallbackHeight = sp.refCanvas.height;
            artifacts.fullPageFallbackDpi = sp.effectiveDpi;
            if (singleFullScan?.effectiveNativeDpi) {
              artifacts.fullPageNativeSourceDpi = singleFullScan.effectiveNativeDpi;
            }
          }
          artifacts.fullPageFallbackPath = fpRel;
        }

        // Save individual crops for included non-full-page visual regions
        for (const region of pageResult.proposedVisualRegions) {
          if (!region.includedForVision || region.kind === "full-page") continue;
          const cropped = cropRegionPng(sp.refCanvas, region.bbox);
          const cropRel = path.join(docSlug, "crops", `${region.id}.png`).replace(/\\/g, "/");
          fs.writeFileSync(path.join(options.outputDir, cropRel), cropped.buffer);
          // Match source embedded image DPI if this region wraps an embedded raster image
          const srcImgs = det.embeddedImageCandidates.filter((im) =>
            region.sourceCandidateIds.includes(im.id)
          );
          const minNativeDpi = srcImgs
            .map((im) => im.effectiveNativeDpi)
            .filter((v): v is number => v !== undefined)
            .sort((a, b) => a - b)[0];
          const ref: CropArtifactRef = {
            regionId: region.id,
            sourceDocument: filename,
            pageNumber: sp.pageNumber,
            normalizedBbox: region.bbox,
            relativePath: cropRel,
            pixelWidth: cropped.width,
            pixelHeight: cropped.height,
            dpi: sp.effectiveDpi,
            nativeSourceDpi: minNativeDpi,
            upscaledFromNative: minNativeDpi !== undefined ? sp.effectiveDpi > minNativeDpi * 1.1 : undefined,
          };
          region.crop = ref;
        }
      }

      pageResult.processingDurationMs = Number(
        (sp.extractDurationMs + detectionPerPageMs + (performance.now() - artStart)).toFixed(2)
      );
      pageResults.push(pageResult);
    }

    const totalMs = Number((performance.now() - startTotal).toFixed(2));
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

    const docResult: DocumentExtractionResult = {
      schemaVersion: "exp05-v1",
      filename,
      filePath,
      fileSizeBytes: stat.size,
      fileHashSha256,
      parserName: "pdfjs-dist",
      parserVersion: pdfjsLib.version,
      runtimeInfo: `Node.js ${process.version} (${process.platform}/${process.arch}) + @napi-rs/canvas`,
      physicalPageCount: numPages,
      processingDurationMs: totalMs,
      renderDpi,
      maxRenderPixels,
      peakRssMb: rssMb,
      extractionWarnings: docWarnings,
      pages: pageResults,
    };

    if (writeImages) {
      fs.writeFileSync(
        path.join(docOutDir, "extraction.json"),
        JSON.stringify(docResult, null, 2)
      );
    }

    return docResult;
  } finally {
    if (options.abortSignal) {
      options.abortSignal.removeEventListener("abort", onAbort);
    }
    try {
      if (pdfDoc) {
        await pdfDoc.cleanup();
      }
      await loadingTask.destroy();
    } catch {
      // Ignore cleanup errors on already-failed loading tasks
    }
  }
}
