import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { Element as XmlElement } from "@xmldom/xmldom";
import type { NormalizedBBox } from "../schema.js";
import {
  getAttrByLocalName,
  getDirectChildElements,
  getElementsByLocalName,
  inspectEmbeddedImageBytes,
  openBoundedOoxmlPackage,
  OoxmlSecurityError,
  parseOoxmlRelationships,
  parseSafeXml,
  type BoundedOoxmlPackage,
  type InspectedImageMetadata,
  type OoxmlSecurityLimits,
} from "./ooxml-security.js";

export interface PptxTextShapeItem {
  shapeId: string;
  shapeName: string;
  role: "title" | "body" | "shape-text" | "grouped-shape-text";
  groupId?: string;
  normalizedBbox: NormalizedBBox | null;
  text: string;
}

export interface PptxTableCell {
  displayText: string;
  status: "present" | "blank";
  rowSpan: number;
  colSpan: number;
}

export interface PptxTableItem {
  shapeId: string;
  shapeName: string;
  normalizedBbox: NormalizedBBox | null;
  headers: string[];
  headerCells: PptxTableCell[];
  rows: PptxTableCell[][];
  hasMergedCells: boolean;
}

export interface PptxChartSeries {
  name: string;
  categories: string[];
  values: string[];
}

export interface PptxChartItem {
  shapeId: string;
  shapeName: string;
  relationshipId: string;
  chartPartPath: string;
  normalizedBbox: NormalizedBBox | null;
  chartType: string;
  title: string | null;
  series: PptxChartSeries[];
}

export interface PptxImageItem {
  shapeId: string;
  shapeName: string;
  relationshipId: string;
  mediaPartPath: string;
  normalizedBbox: NormalizedBBox | null;
  altText: string | null;
  imageSha256: string;
  encodedBytes: number;
  inspected: InspectedImageMetadata;
  isDecorative: boolean;
  decorativeReason?: string;
  savedRelativePath: string | null;
}

export interface PptxConnectorItem {
  shapeId: string;
  shapeName: string;
  fromShapeId: string | null;
  toShapeId: string | null;
  hasStartArrow: boolean;
  hasEndArrow: boolean;
  normalizedBbox: NormalizedBBox | null;
}

export interface PptxGroupedShapeItem {
  groupId: string;
  groupName: string;
  normalizedBbox: NormalizedBBox | null;
  childShapeIds: string[];
  childTexts: string[];
}

export interface PptxUnsupportedVisualItem {
  shapeId: string;
  shapeName: string;
  featureKind:
    | "smartart"
    | "ole-object"
    | "editable-vector-flowchart"
    | "grouped-shape-layout"
    | "external-media-link"
    | "unsupported-media-format"
    | "missing-media-part"
    | "oversized-image";
  normalizedBbox: NormalizedBBox | null;
  summary: string;
  relationshipId?: string;
  mediaPartPath?: string;
}

export interface PptxSlideResult {
  slideNumber: number;
  slidePartPath: string;
  slideRelationshipId: string;
  isBlankSlide: boolean;
  textShapes: PptxTextShapeItem[];
  tables: PptxTableItem[];
  charts: PptxChartItem[];
  images: PptxImageItem[];
  connectors: PptxConnectorItem[];
  groupedShapes: PptxGroupedShapeItem[];
  unsupportedVisuals: PptxUnsupportedVisualItem[];
  speakerNotes: string | null;
  notesPartPath: string | null;
  warnings: string[];
}

export interface PptxNativeExtractionResult {
  filename: string;
  filePath: string;
  fileSizeBytes: number;
  fileHashSha256: string;
  processingDurationMs: number;
  zipEntryCount: number;
  totalDecompressedBytes: number;
  slideWidthEmu: number | null;
  slideHeightEmu: number | null;
  slideCount: number;
  slides: PptxSlideResult[];
  warnings: string[];
  limitations: string[];
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number(v.toFixed(4))));
}

type PptxCoordTransform =
  | {
      kind: "affine";
      scaleX: number;
      scaleY: number;
      offsetX: number;
      offsetY: number;
    }
  | {
      kind: "unsupported";
      reason: string;
    };

const IDENTITY_PPTX_TRANSFORM: PptxCoordTransform = {
  kind: "affine",
  scaleX: 1,
  scaleY: 1,
  offsetX: 0,
  offsetY: 0,
};

function getXfrmElement(containerEl: XmlElement): XmlElement | undefined {
  const spPr =
    getDirectChildElements(containerEl, "spPr")[0] ??
    getDirectChildElements(containerEl, "grpSpPr")[0];
  return (
    getDirectChildElements(spPr ?? null, "xfrm")[0] ??
    getDirectChildElements(containerEl, "xfrm")[0]
  );
}

function detectUnsupportedXfrmFlags(xfrm: XmlElement): string | null {
  const rawRot = getAttrByLocalName(xfrm, "rot");
  const rot = rawRot !== null ? Number(rawRot) : 0;
  const flipH = getAttrByLocalName(xfrm, "flipH");
  const flipV = getAttrByLocalName(xfrm, "flipV");
  const isRotated = Number.isFinite(rot) && Math.abs(rot % (360 * 60_000)) > 0;
  const isFlipH = flipH === "1" || flipH?.toLowerCase() === "true";
  const isFlipV = flipV === "1" || flipV?.toLowerCase() === "true";
  if (!isRotated && !isFlipH && !isFlipV) return null;
  const flags: string[] = [];
  if (isRotated) flags.push(`rot=${rot}`);
  if (isFlipH) flags.push("flipH=1");
  if (isFlipV) flags.push("flipV=1");
  return flags.join(", ");
}

/**
 * Composes an ECMA-376 <p:grpSp> child-space transform (off/ext + chOff/chExt) onto its parent transform.
 * - Axis-aligned scale + translate groups compose cleanly to arbitrary nesting depth.
 * - Rotated, flipped, or degenerate (chExt <= 0) groups return an explicit unsupported sentinel so
 *   callers NEVER emit inaccurate normalized bounding boxes.
 */
function composeGroupTransform(
  grpNode: XmlElement,
  parentTransform: PptxCoordTransform,
  slideWarnings: string[],
  slideNumber: number,
  groupName: string
): PptxCoordTransform {
  if (parentTransform.kind === "unsupported") {
    return parentTransform;
  }
  const xfrm = getXfrmElement(grpNode);
  if (!xfrm) {
    return parentTransform;
  }
  const unsupportedFlags = detectUnsupportedXfrmFlags(xfrm);
  if (unsupportedFlags) {
    const reason = `Slide ${slideNumber} grouped shape "${groupName}" uses unsupported non-axis-aligned transform (${unsupportedFlags}); omitting child normalizedBbox and preserving slide-level provenance.`;
    slideWarnings.push(reason);
    return { kind: "unsupported", reason };
  }
  const off = getDirectChildElements(xfrm, "off")[0];
  const ext = getDirectChildElements(xfrm, "ext")[0];
  if (!off || !ext) {
    return parentTransform;
  }
  const gx = Number(getAttrByLocalName(off, "x"));
  const gy = Number(getAttrByLocalName(off, "y"));
  const gcx = Number(getAttrByLocalName(ext, "cx"));
  const gcy = Number(getAttrByLocalName(ext, "cy"));
  if (![gx, gy, gcx, gcy].every(Number.isFinite) || gcx <= 0 || gcy <= 0) {
    const reason = `Slide ${slideNumber} grouped shape "${groupName}" has invalid group extents (cx=${gcx}, cy=${gcy}); falling back to slide-level provenance.`;
    slideWarnings.push(reason);
    return { kind: "unsupported", reason };
  }

  const chOff = getDirectChildElements(xfrm, "chOff")[0];
  const chExt = getDirectChildElements(xfrm, "chExt")[0];
  if (!chOff && !chExt) {
    // Omitted chOff/chExt defaults to identity mapping relative to group space
    return parentTransform;
  }
  if (!chOff || !chExt) {
    const reason = `Slide ${slideNumber} grouped shape "${groupName}" specifies partial chOff/chExt; falling back to slide-level provenance.`;
    slideWarnings.push(reason);
    return { kind: "unsupported", reason };
  }
  const chx = Number(getAttrByLocalName(chOff, "x"));
  const chy = Number(getAttrByLocalName(chOff, "y"));
  const chcx = Number(getAttrByLocalName(chExt, "cx"));
  const chcy = Number(getAttrByLocalName(chExt, "cy"));
  if (![chx, chy, chcx, chcy].every(Number.isFinite) || chcx <= 0 || chcy <= 0) {
    const reason = `Slide ${slideNumber} grouped shape "${groupName}" has non-positive child coordinate extents (chExt=${chcx}x${chcy}); omitting child normalizedBbox and preserving slide-level provenance.`;
    slideWarnings.push(reason);
    return { kind: "unsupported", reason };
  }

  const localScaleX = gcx / chcx;
  const localScaleY = gcy / chcy;
  const localOffsetX = gx - chx * localScaleX;
  const localOffsetY = gy - chy * localScaleY;

  return {
    kind: "affine",
    scaleX: parentTransform.scaleX * localScaleX,
    scaleY: parentTransform.scaleY * localScaleY,
    offsetX: parentTransform.offsetX + parentTransform.scaleX * localOffsetX,
    offsetY: parentTransform.offsetY + parentTransform.scaleY * localOffsetY,
  };
}

function extractNormalizedXfrm(
  containerEl: XmlElement,
  slideW: number | null,
  slideH: number | null,
  parentTransform: PptxCoordTransform = IDENTITY_PPTX_TRANSFORM,
  slideWarnings?: string[],
  shapeLabel?: string
): NormalizedBBox | null {
  if (!slideW || !slideH || slideW <= 0 || slideH <= 0) return null;
  if (parentTransform.kind === "unsupported") {
    return null;
  }
  const xfrm = getXfrmElement(containerEl);
  if (!xfrm) return null;
  const unsupportedFlags = detectUnsupportedXfrmFlags(xfrm);
  if (unsupportedFlags) {
    if (slideWarnings && shapeLabel) {
      slideWarnings.push(
        `${shapeLabel} uses unsupported non-axis-aligned transform (${unsupportedFlags}); omitting normalizedBbox and preserving slide-level provenance.`
      );
    }
    return null;
  }
  const off = getDirectChildElements(xfrm, "off")[0];
  const ext = getDirectChildElements(xfrm, "ext")[0];
  if (!off || !ext) return null;
  const x = Number(getAttrByLocalName(off, "x"));
  const y = Number(getAttrByLocalName(off, "y"));
  const cx = Number(getAttrByLocalName(ext, "cx"));
  const cy = Number(getAttrByLocalName(ext, "cy"));
  if (![x, y, cx, cy].every(Number.isFinite) || cx <= 0 || cy <= 0) return null;

  const slideX = x * parentTransform.scaleX + parentTransform.offsetX;
  const slideY = y * parentTransform.scaleY + parentTransform.offsetY;
  const slideCx = cx * parentTransform.scaleX;
  const slideCy = cy * parentTransform.scaleY;
  if (![slideX, slideY, slideCx, slideCy].every(Number.isFinite) || slideCx <= 0 || slideCy <= 0) {
    return null;
  }

  return {
    x0: clamp01(slideX / slideW),
    y0: clamp01(slideY / slideH),
    x1: clamp01((slideX + slideCx) / slideW),
    y1: clamp01((slideY + slideCy) / slideH),
  };
}

function extractDrawingText(txBodyEl: XmlElement | undefined): string {
  if (!txBodyEl) return "";
  const lines: string[] = [];
  for (const p of getDirectChildElements(txBodyEl, "p")) {
    const pieces: string[] = [];
    for (const child of getDirectChildElements(p)) {
      const ln = child.localName || child.nodeName.split(":").pop();
      if (ln === "r" || ln === "fld") {
        const tEl = getDirectChildElements(child, "t")[0];
        if (tEl && tEl.textContent) pieces.push(tEl.textContent);
      } else if (ln === "br") {
        pieces.push("\n");
      }
    }
    const line = pieces.join("").replace(/[ \t]+/g, " ").trim();
    if (line.length > 0) lines.push(line);
  }
  return lines.join("\n").trim();
}

function parsePptxTable(
  tblEl: XmlElement,
  shapeId: string,
  shapeName: string,
  normalizedBbox: NormalizedBBox | null
): PptxTableItem {
  const trEls = getDirectChildElements(tblEl, "tr");
  const allRows: PptxTableCell[][] = [];
  let hasMergedCells = false;

  for (const tr of trEls) {
    const row: PptxTableCell[] = [];
    for (const tc of getDirectChildElements(tr, "tc")) {
      const hMerge = getAttrByLocalName(tc, "hMerge");
      const vMerge = getAttrByLocalName(tc, "vMerge");
      const colSpan = Math.max(1, Number(getAttrByLocalName(tc, "gridSpan") ?? "1") || 1);
      const rowSpan = Math.max(1, Number(getAttrByLocalName(tc, "rowSpan") ?? "1") || 1);
      if (colSpan > 1 || rowSpan > 1 || hMerge === "1" || vMerge === "1") {
        hasMergedCells = true;
      }
      const text = extractDrawingText(getDirectChildElements(tc, "txBody")[0]);
      if ((hMerge === "1" || vMerge === "1") && text.length === 0) {
        continue;
      }
      row.push({
        displayText: text,
        status: text.length > 0 ? "present" : "blank",
        rowSpan,
        colSpan,
      });
    }
    allRows.push(row);
  }

  const headerCells = allRows[0] ?? [];
  const headers = headerCells.map((c) => c.displayText);
  return {
    shapeId,
    shapeName,
    normalizedBbox,
    headers,
    headerCells,
    rows: allRows.slice(1),
    hasMergedCells,
  };
}

function parseChartXml(
  pkg: BoundedOoxmlPackage,
  chartPartPath: string,
  shapeId: string,
  shapeName: string,
  relationshipId: string,
  normalizedBbox: NormalizedBBox | null,
  maxXmlBytes?: number
): PptxChartItem | null {
  const buf = pkg.entries.get(chartPartPath);
  if (!buf) return null;
  const doc = parseSafeXml(buf, chartPartPath, maxXmlBytes);

  const titleEl = getElementsByLocalName(doc.documentElement, "title")[0];
  const titleTexts = titleEl
    ? getElementsByLocalName(titleEl, "t")
        .map((t) => (t.textContent ?? "").trim())
        .filter(Boolean)
    : [];
  const title = titleTexts.length > 0 ? titleTexts.join(" ") : null;

  const plotArea = getElementsByLocalName(doc.documentElement, "plotArea")[0];
  let chartType = "unknown-chart";
  let chartEl: XmlElement | null = null;
  if (plotArea) {
    for (const ch of getDirectChildElements(plotArea)) {
      const ln = ch.localName || ch.nodeName.split(":").pop() || "";
      if (ln.endsWith("Chart")) {
        chartType = ln;
        chartEl = ch;
        break;
      }
    }
  }

  const series: PptxChartSeries[] = [];
  if (chartEl) {
    for (const serEl of getDirectChildElements(chartEl, "ser")) {
      const txEl = getDirectChildElements(serEl, "tx")[0];
      const serNameV = txEl ? getElementsByLocalName(txEl, "v")[0]?.textContent?.trim() : null;
      const catEl = getDirectChildElements(serEl, "cat")[0];
      const valEl = getDirectChildElements(serEl, "val")[0];
      const categories = catEl
        ? getElementsByLocalName(catEl, "v").map((v) => (v.textContent ?? "").trim())
        : [];
      const values = valEl
        ? getElementsByLocalName(valEl, "v").map((v) => (v.textContent ?? "").trim())
        : [];
      series.push({
        name: serNameV || `Series ${series.length + 1}`,
        categories,
        values,
      });
    }
  }

  return {
    shapeId,
    shapeName,
    relationshipId,
    chartPartPath,
    normalizedBbox,
    chartType,
    title,
    series,
  };
}

function isEdgeMargin(b: NormalizedBBox | null): boolean {
  if (!b) return false;
  return b.y1 <= 0.16 || b.y0 >= 0.84 || b.x1 <= 0.14 || b.x0 >= 0.86;
}

function quantizeImageSlot(sha: string, b: NormalizedBBox | null): string {
  if (!b) return `${sha}@no-bbox`;
  const q = (v: number) => Math.round(v * 25);
  return `${sha}@${q(b.x0)},${q(b.y0)},${q(b.x1)},${q(b.y1)}`;
}

export function extractPptxNative(
  filePath: string,
  options: {
    assetOutputDir?: string;
    existingPackage?: BoundedOoxmlPackage;
    limits?: Partial<OoxmlSecurityLimits>;
    abortSignal?: AbortSignal;
  } = {}
): PptxNativeExtractionResult {
  const start = performance.now();
  const pkg =
    options.existingPackage ??
    openBoundedOoxmlPackage(filePath, options.limits, options.abortSignal);

  const warnings: string[] = [...pkg.warnings];
  const limitations: string[] = [
    "Slide masters and slide layouts are intentionally excluded from slide content extraction to prevent template boilerplate leakage.",
    "Editable PowerPoint vector shapes, connectors, grouped shapes, SmartArt, and OLE objects cannot be faithfully rasterized without an Office renderer; PDF-export fallback is recommended when visual rendering is required.",
  ];

  const presBuf = pkg.entries.get("ppt/presentation.xml");
  if (!presBuf) {
    throw new OoxmlSecurityError(
      "MISSING_REQUIRED_PART",
      'PPTX package is missing required "ppt/presentation.xml" part.'
    );
  }

  const presXml = parseSafeXml(presBuf, "ppt/presentation.xml", options.limits?.maxXmlBytes);
  parseOoxmlRelationships(pkg, "", "_rels/.rels", warnings);
  const presRels = parseOoxmlRelationships(
    pkg,
    "ppt/presentation.xml",
    "ppt/_rels/presentation.xml.rels",
    warnings
  );

  const sldSzEl = getElementsByLocalName(presXml.documentElement, "sldSz")[0];
  const slideWidthEmu = sldSzEl ? Number(getAttrByLocalName(sldSzEl, "cx")) || null : null;
  const slideHeightEmu = sldSzEl ? Number(getAttrByLocalName(sldSzEl, "cy")) || null : null;

  // Resolve slides strictly through <p:sldIdLst> + presentation.xml.rels (NEVER filename sort!)
  const sldIdLstEl = getElementsByLocalName(presXml.documentElement, "sldIdLst")[0];
  const sldIdEls = getDirectChildElements(sldIdLstEl ?? null, "sldId");

  if (options.assetOutputDir) {
    fs.mkdirSync(options.assetOutputDir, { recursive: true });
  }

  const slides: PptxSlideResult[] = [];
  let savedAssetSeq = 0;

  for (let idx = 0; idx < sldIdEls.length; idx++) {
    if (options.abortSignal?.aborted) {
      throw new OoxmlSecurityError("CANCELLED", "PPTX extraction cancelled via AbortSignal.");
    }
    const slideNumber = idx + 1;
    const sldIdEl = sldIdEls[idx]!;
    const relId = getAttrByLocalName(sldIdEl, "id") ?? "";
    // <p:sldId id="256" r:id="rIdS1"/> — specifically locate r:id (not numeric id attribute!)
    let rId = "";
    for (let a = 0; a < sldIdEl.attributes.length; a++) {
      const attr = sldIdEl.attributes.item(a);
      if (!attr) continue;
      if (attr.name === "r:id" || (attr.localName === "id" && attr.prefix)) {
        rId = attr.value;
        break;
      }
    }
    if (!rId) rId = relId;

    const rel = presRels.get(rId);
    if (!rel || rel.targetMode === "External" || !rel.resolvedPartPath) {
      warnings.push(`Slide ${slideNumber} relationship "${rId}" is missing or external; skipped.`);
      continue;
    }

    const slidePartPath = rel.resolvedPartPath;
    const slideBuf = pkg.entries.get(slidePartPath);
    if (!slideBuf) {
      warnings.push(`Slide ${slideNumber} part "${slidePartPath}" missing from archive.`);
      continue;
    }

    const slideXml = parseSafeXml(slideBuf, slidePartPath, options.limits?.maxXmlBytes);
    const slideBase = path.posix.basename(slidePartPath);
    const slideDir = path.posix.dirname(slidePartPath);
    const slideRelsPath = `${slideDir}/_rels/${slideBase}.rels`;
    const slideWarnings: string[] = [];
    const slideRels = parseOoxmlRelationships(pkg, slidePartPath, slideRelsPath, slideWarnings);

    const spTree = getElementsByLocalName(slideXml.documentElement, "spTree")[0];
    const textShapes: PptxTextShapeItem[] = [];
    const tables: PptxTableItem[] = [];
    const charts: PptxChartItem[] = [];
    const images: PptxImageItem[] = [];
    const connectors: PptxConnectorItem[] = [];
    const groupedShapes: PptxGroupedShapeItem[] = [];
    const unsupportedVisuals: PptxUnsupportedVisualItem[] = [];

    const inspectShapeTree = (
      container: XmlElement | undefined,
      parentGroupId?: string,
      currentTransform: PptxCoordTransform = IDENTITY_PPTX_TRANSFORM
    ) => {
      if (!container) return;
      for (const node of getDirectChildElements(container)) {
        const ln = node.localName || node.nodeName.split(":").pop();

        if (ln === "sp") {
          const cNvPr = getElementsByLocalName(node, "cNvPr")[0];
          const shapeId = getAttrByLocalName(cNvPr ?? null, "id") ?? `sp-${textShapes.length + 1}`;
          const shapeName = getAttrByLocalName(cNvPr ?? null, "name") ?? `Shape ${shapeId}`;
          const phEl = getElementsByLocalName(node, "ph")[0];
          const phType = (getAttrByLocalName(phEl ?? null, "type") ?? "").toLowerCase();
          const bbox = extractNormalizedXfrm(
            node,
            slideWidthEmu,
            slideHeightEmu,
            currentTransform,
            slideWarnings,
            `Slide ${slideNumber} shape "${shapeName}" (id=${shapeId})`
          );
          const text = extractDrawingText(getDirectChildElements(node, "txBody")[0]);
          if (text.length > 0) {
            const role: PptxTextShapeItem["role"] = parentGroupId
              ? "grouped-shape-text"
              : phType === "title" || phType === "ctrtitle"
                ? "title"
                : phType === "body" || phType === "subtitle"
                  ? "body"
                  : "shape-text";
            textShapes.push({
              shapeId,
              shapeName,
              role,
              groupId: parentGroupId,
              normalizedBbox: bbox,
              text,
            });
          }
        } else if (ln === "pic") {
          const cNvPr = getElementsByLocalName(node, "cNvPr")[0];
          const shapeId = getAttrByLocalName(cNvPr ?? null, "id") ?? `pic-${images.length + 1}`;
          const shapeName = getAttrByLocalName(cNvPr ?? null, "name") ?? `Picture ${shapeId}`;
          const altText = getAttrByLocalName(cNvPr ?? null, "descr") ?? null;
          const bbox = extractNormalizedXfrm(
            node,
            slideWidthEmu,
            slideHeightEmu,
            currentTransform,
            slideWarnings,
            `Slide ${slideNumber} picture "${shapeName}" (id=${shapeId})`
          );
          const blip = getElementsByLocalName(node, "blip")[0];
          const rEmbed = getAttrByLocalName(blip ?? null, "embed");
          const rLink = getAttrByLocalName(blip ?? null, "link");
          const imgRid = rEmbed || rLink;
          if (!imgRid) continue;

          const imgRel = slideRels.get(imgRid);
          if (!imgRel || imgRel.targetMode === "External" || rLink) {
            const msg = `Slide ${slideNumber} (${shapeName}): blocked external/linked image relationship (${imgRid}); external resources are never fetched.`;
            slideWarnings.push(msg);
            unsupportedVisuals.push({
              shapeId,
              shapeName,
              featureKind: "external-media-link",
              normalizedBbox: bbox,
              summary: msg,
              relationshipId: imgRid,
            });
            continue;
          }
          const mediaPath = imgRel.resolvedPartPath;
          const mediaBuf = mediaPath ? pkg.entries.get(mediaPath) : undefined;
          if (!mediaPath || !mediaBuf) {
            const msg = `Slide ${slideNumber} (${shapeName}): missing media part "${mediaPath ?? imgRel.target}" (${imgRid}).`;
            slideWarnings.push(msg);
            unsupportedVisuals.push({
              shapeId,
              shapeName,
              featureKind: "missing-media-part",
              normalizedBbox: bbox,
              summary: msg,
              relationshipId: imgRid,
              mediaPartPath: mediaPath ?? undefined,
            });
            continue;
          }

          const inspected = inspectEmbeddedImageBytes(mediaBuf, mediaPath, options.limits);
          slideWarnings.push(...inspected.warnings);
          const imgSha = crypto.createHash("sha256").update(mediaBuf).digest("hex");

          let savedRelPath: string | null = null;
          if (options.assetOutputDir) {
            savedAssetSeq += 1;
            const safeExt =
              inspected.mimeType === "image/png"
                ? ".png"
                : inspected.mimeType === "image/jpeg"
                  ? ".jpg"
                  : inspected.mimeType === "image/gif"
                    ? ".gif"
                    : inspected.mimeType === "image/webp"
                      ? ".webp"
                      : path.posix.extname(mediaPath).replace(/[^a-zA-Z0-9.]/g, "") || ".bin";
            const safeName = `pptx-s${String(slideNumber).padStart(2, "0")}-asset-${String(savedAssetSeq).padStart(3, "0")}-${shapeId}${safeExt}`;
            fs.writeFileSync(path.join(options.assetOutputDir, safeName), mediaBuf);
            savedRelPath = safeName;
          }

          images.push({
            shapeId,
            shapeName,
            relationshipId: imgRid,
            mediaPartPath: mediaPath,
            normalizedBbox: bbox,
            altText,
            imageSha256: imgSha,
            encodedBytes: mediaBuf.length,
            inspected,
            isDecorative: false,
            savedRelativePath: savedRelPath,
          });
        } else if (ln === "cxnSp") {
          const cNvPr = getElementsByLocalName(node, "cNvPr")[0];
          const shapeId = getAttrByLocalName(cNvPr ?? null, "id") ?? `cxn-${connectors.length + 1}`;
          const shapeName = getAttrByLocalName(cNvPr ?? null, "name") ?? `Connector ${shapeId}`;
          const stCxn = getElementsByLocalName(node, "stCxn")[0];
          const endCxn = getElementsByLocalName(node, "endCxn")[0];
          const headEnd = getElementsByLocalName(node, "headEnd")[0];
          const tailEnd = getElementsByLocalName(node, "tailEnd")[0];
          const headType = getAttrByLocalName(headEnd ?? null, "type") ?? "none";
          const tailType = getAttrByLocalName(tailEnd ?? null, "type") ?? "none";
          const bbox = extractNormalizedXfrm(
            node,
            slideWidthEmu,
            slideHeightEmu,
            currentTransform,
            slideWarnings,
            `Slide ${slideNumber} connector "${shapeName}" (id=${shapeId})`
          );

          connectors.push({
            shapeId,
            shapeName,
            fromShapeId: getAttrByLocalName(stCxn ?? null, "id"),
            toShapeId: getAttrByLocalName(endCxn ?? null, "id"),
            hasStartArrow: headType !== "none",
            hasEndArrow: tailType !== "none",
            normalizedBbox: bbox,
          });
        } else if (ln === "grpSp") {
          const cNvPr = getElementsByLocalName(node, "cNvPr")[0];
          const groupId = getAttrByLocalName(cNvPr ?? null, "id") ?? `grp-${groupedShapes.length + 1}`;
          const groupName = getAttrByLocalName(cNvPr ?? null, "name") ?? `Group ${groupId}`;
          const bbox = extractNormalizedXfrm(
            node,
            slideWidthEmu,
            slideHeightEmu,
            currentTransform,
            slideWarnings,
            `Slide ${slideNumber} group "${groupName}" (id=${groupId})`
          );
          const childTransform = composeGroupTransform(
            node,
            currentTransform,
            slideWarnings,
            slideNumber,
            groupName
          );
          const beforeTextCount = textShapes.length;
          inspectShapeTree(node, groupId, childTransform);
          const groupChildren = textShapes.slice(beforeTextCount);
          groupedShapes.push({
            groupId,
            groupName,
            normalizedBbox: bbox,
            childShapeIds: groupChildren.map((c) => c.shapeId),
            childTexts: groupChildren.map((c) => c.text),
          });
          const msg = `Slide ${slideNumber} grouped shape "${groupName}" (id=${groupId}): child text extracted (${groupChildren.length} shapes), but visual composite geometry requires PDF-export fallback for pixel-level rendering.`;
          slideWarnings.push(msg);
          unsupportedVisuals.push({
            shapeId: groupId,
            shapeName: groupName,
            featureKind: "grouped-shape-layout",
            normalizedBbox: bbox,
            summary: msg,
          });
        } else if (ln === "graphicFrame") {
          const cNvPr = getElementsByLocalName(node, "cNvPr")[0];
          const shapeId = getAttrByLocalName(cNvPr ?? null, "id") ?? `gf-${slideNumber}`;
          const shapeName = getAttrByLocalName(cNvPr ?? null, "name") ?? `Graphic ${shapeId}`;
          const bbox = extractNormalizedXfrm(
            node,
            slideWidthEmu,
            slideHeightEmu,
            currentTransform,
            slideWarnings,
            `Slide ${slideNumber} graphicFrame "${shapeName}" (id=${shapeId})`
          );

          const tblEl = getElementsByLocalName(node, "tbl")[0];
          if (tblEl) {
            tables.push(parsePptxTable(tblEl, shapeId, shapeName, bbox));
            continue;
          }

          const chartEl = getElementsByLocalName(node, "chart")[0];
          if (chartEl) {
            const chartRid = getAttrByLocalName(chartEl, "id");
            const chartRel = chartRid ? slideRels.get(chartRid) : undefined;
            if (chartRid && chartRel && chartRel.targetMode === "Internal" && chartRel.resolvedPartPath) {
              const parsedChart = parseChartXml(
                pkg,
                chartRel.resolvedPartPath,
                shapeId,
                shapeName,
                chartRid,
                bbox,
                options.limits?.maxXmlBytes
              );
              if (parsedChart) {
                charts.push(parsedChart);
                continue;
              }
            }
            const msg = `Slide ${slideNumber} (${shapeName}): native chart reference could not be resolved; PDF-export fallback recommended.`;
            slideWarnings.push(msg);
            continue;
          }

          if (getElementsByLocalName(node, "relIds").length > 0) {
            const msg = `Slide ${slideNumber} (${shapeName}): unsupported SmartArt diagram cannot be faithfully rendered without Office; export to PDF for visual extraction.`;
            slideWarnings.push(msg);
            unsupportedVisuals.push({
              shapeId,
              shapeName,
              featureKind: "smartart",
              normalizedBbox: bbox,
              summary: msg,
            });
            continue;
          }

          const oleObj = getElementsByLocalName(node, "oleObj")[0];
          if (oleObj) {
            const progId = getAttrByLocalName(oleObj, "progId") ?? "unknown-OLE";
            const msg = `Slide ${slideNumber} (${shapeName}): unsupported embedded OLE object (progId="${progId}") never executed; export to PDF for visual recovery.`;
            slideWarnings.push(msg);
            unsupportedVisuals.push({
              shapeId,
              shapeName,
              featureKind: "ole-object",
              normalizedBbox: bbox,
              summary: msg,
            });
          }
        }
      }
    };

    inspectShapeTree(spTree);

    // If connectors connect editable shapes (flowchart/diagram built natively in PowerPoint),
    // record explicit limitation noting visual layout cannot be rendered natively without Office/PDF export
    if (connectors.length > 0) {
      const msg = `Slide ${slideNumber} contains ${connectors.length} editable shape connector(s) forming a native PowerPoint vector diagram; node texts and connector links were recovered natively, but visual rendering requires PDF-export fallback.`;
      slideWarnings.push(msg);
      unsupportedVisuals.push({
        shapeId: `slide-${slideNumber}-connectors`,
        shapeName: `Slide ${slideNumber} Editable Flowchart Connectors`,
        featureKind: "editable-vector-flowchart",
        normalizedBbox: null,
        summary: msg,
      });
    }

    // Speaker notes resolved via slide .rels (strictly separate from slide body)
    let speakerNotes: string | null = null;
    let notesPartPath: string | null = null;
    for (const r of slideRels.values()) {
      if (r.targetMode === "Internal" && r.resolvedPartPath && r.type.toLowerCase().includes("notesslide")) {
        notesPartPath = r.resolvedPartPath;
        const nBuf = pkg.entries.get(notesPartPath);
        if (nBuf) {
          const nXml = parseSafeXml(nBuf, notesPartPath, options.limits?.maxXmlBytes);
          const noteSpTree = getElementsByLocalName(nXml.documentElement, "spTree")[0];
          const noteChunks: string[] = [];
          for (const nsp of getElementsByLocalName(noteSpTree ?? null, "sp")) {
            const ph = getElementsByLocalName(nsp, "ph")[0];
            const phType = (getAttrByLocalName(ph ?? null, "type") ?? "").toLowerCase();
            if (phType === "sldnum" || phType === "hdr" || phType === "ftr" || phType === "dt") continue;
            const txt = extractDrawingText(getDirectChildElements(nsp, "txBody")[0]);
            if (txt) noteChunks.push(txt);
          }
          if (noteChunks.length > 0) {
            speakerNotes = noteChunks.join("\n").trim();
          }
        }
        break;
      }
    }

    const isBlankSlide =
      textShapes.length === 0 &&
      tables.length === 0 &&
      charts.length === 0 &&
      images.length === 0 &&
      connectors.length === 0 &&
      groupedShapes.length === 0 &&
      unsupportedVisuals.length === 0;

    warnings.push(...slideWarnings);
    slides.push({
      slideNumber,
      slidePartPath,
      slideRelationshipId: rId,
      isBlankSlide,
      textShapes,
      tables,
      charts,
      images,
      connectors,
      groupedShapes,
      unsupportedVisuals,
      speakerNotes,
      notesPartPath,
      warnings: slideWarnings,
    });
  }

  // Cross-slide decorative logo detection (matching BOTH SHA-256 content hash AND edge-margin quantized slot across >=3 slides)
  if (slides.length >= 3) {
    const slotSlideHits = new Map<string, Set<number>>();
    for (const sl of slides) {
      for (const img of sl.images) {
        if (!isEdgeMargin(img.normalizedBbox)) continue;
        const slot = quantizeImageSlot(img.imageSha256, img.normalizedBbox);
        const s = slotSlideHits.get(slot) ?? new Set<number>();
        s.add(sl.slideNumber);
        slotSlideHits.set(slot, s);
      }
    }
    for (const sl of slides) {
      for (const img of sl.images) {
        if (!isEdgeMargin(img.normalizedBbox)) continue;
        const slot = quantizeImageSlot(img.imageSha256, img.normalizedBbox);
        const hits = slotSlideHits.get(slot)?.size ?? 0;
        if (hits >= 3) {
          img.isDecorative = true;
          img.decorativeReason = `Repeated identical image (sha256=${img.imageSha256.slice(0, 8)}) in edge-margin slot across ${hits}/${slides.length} slides`;
        }
      }
      // Re-evaluate blank status if a slide had ONLY decorative logos
      if (
        !sl.isBlankSlide &&
        sl.textShapes.length === 0 &&
        sl.tables.length === 0 &&
        sl.charts.length === 0 &&
        sl.connectors.length === 0 &&
        sl.groupedShapes.length === 0 &&
        sl.unsupportedVisuals.length === 0 &&
        sl.images.every((i) => i.isDecorative)
      ) {
        sl.isBlankSlide = true;
      }
    }
  }

  return {
    filename: pkg.filename,
    filePath: pkg.filePath,
    fileSizeBytes: pkg.fileSizeBytes,
    fileHashSha256: pkg.fileHashSha256,
    processingDurationMs: Number((performance.now() - start).toFixed(2)),
    zipEntryCount: pkg.entryCount,
    totalDecompressedBytes: pkg.totalDecompressedBytes,
    slideWidthEmu,
    slideHeightEmu,
    slideCount: slides.length,
    slides,
    warnings,
    limitations,
  };
}
